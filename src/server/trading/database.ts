import { createRequire } from "node:module";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import initSqlJs, { type Database as SqlDatabase, type SqlJsStatic, type SqlValue } from "sql.js";
import { config } from "./env";

const require = createRequire(import.meta.url);
const databaseFile = path.join(config.dataDir, "trading.db");
let database: SqlDatabase;
let sqlModule: SqlJsStatic;
let legacyOwnerId = 1;
const scopedDatabase = new AsyncLocalStorage<SqlDatabase>();
const databaseFiles = new WeakMap<SqlDatabase, string>();
const tenantDatabases = new Map<number, SqlDatabase>();

const schema = `
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('admin','operator','viewer')),
    active INTEGER NOT NULL DEFAULT 1,
    token_version INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS admins (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS permissions (
    role TEXT NOT NULL,
    permission TEXT NOT NULL,
    PRIMARY KEY(role, permission)
  );
  CREATE TABLE IF NOT EXISTS user_permissions (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    permission TEXT NOT NULL,
    PRIMARY KEY(user_id, permission)
  );
  CREATE TABLE IF NOT EXISTS encrypted_api_credentials (
    id INTEGER PRIMARY KEY CHECK(id = 1),
    api_key_ciphertext TEXT NOT NULL,
    api_secret_ciphertext TEXT NOT NULL,
    environment TEXT NOT NULL CHECK(environment IN ('testnet','real')),
    validated_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS bot_settings (
    id INTEGER PRIMARY KEY CHECK(id = 1),
    settings_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS signals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    symbol TEXT NOT NULL,
    direction TEXT NOT NULL,
    status TEXT NOT NULL,
    entry REAL NOT NULL,
    stop_loss REAL NOT NULL,
    take_profits_json TEXT NOT NULL,
    timeframe TEXT NOT NULL,
    confirmations_json TEXT NOT NULL,
    reasons_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    dedupe_key TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS signals_created_at_idx ON signals(created_at DESC);
  CREATE INDEX IF NOT EXISTS signals_dedupe_idx ON signals(dedupe_key, created_at);
  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    symbol TEXT NOT NULL,
    exchange_order_id TEXT,
    side TEXT NOT NULL,
    type TEXT NOT NULL,
    status TEXT NOT NULL,
    quantity REAL NOT NULL,
    price REAL NOT NULL DEFAULT 0,
    payload_json TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS trade_protection (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    symbol TEXT NOT NULL,
    direction TEXT NOT NULL CHECK(direction IN ('LONG','SHORT')),
    entry_order_id TEXT NOT NULL UNIQUE,
    entry_price REAL NOT NULL,
    stop_loss REAL NOT NULL,
    tp1_price REAL,
    tp2_price REAL,
    tp3_price REAL,
    stop_order_id TEXT,
    tp1_order_id TEXT,
    tp2_order_id TEXT,
    tp3_order_id TEXT,
    tp1_done INTEGER NOT NULL DEFAULT 0,
    tp2_done INTEGER NOT NULL DEFAULT 0,
    tp3_done INTEGER NOT NULL DEFAULT 0,
    protected_quantity REAL NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS trade_protection_symbol_idx ON trade_protection(symbol);
  CREATE TABLE IF NOT EXISTS trade_management (
    entry_order_id TEXT PRIMARY KEY,
    symbol TEXT NOT NULL,
    direction TEXT NOT NULL CHECK(direction IN ('LONG','SHORT')),
    auto_break_even INTEGER NOT NULL DEFAULT 1,
    trailing_enabled INTEGER NOT NULL DEFAULT 0,
    trailing_activation TEXT NOT NULL DEFAULT 'TP1',
    trailing_callback_rate REAL NOT NULL DEFAULT 0.5,
    trailing_activation_price REAL,
    trailing_order_id TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS positions (
    symbol TEXT NOT NULL,
    direction TEXT NOT NULL,
    quantity REAL NOT NULL,
    entry_price REAL NOT NULL,
    mark_price REAL NOT NULL,
    unrealized_pnl REAL NOT NULL,
    leverage INTEGER NOT NULL,
    margin_mode TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY(symbol,direction)
  );
  CREATE TABLE IF NOT EXISTS trade_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    symbol TEXT NOT NULL,
    direction TEXT NOT NULL,
    status TEXT NOT NULL,
    entry REAL NOT NULL,
    exit REAL,
    quantity REAL NOT NULL,
    leverage INTEGER NOT NULL,
    pnl REAL NOT NULL DEFAULT 0,
    exchange_order_id TEXT,
    origin TEXT NOT NULL DEFAULT 'unknown',
    created_at TEXT NOT NULL,
    closed_at TEXT
  );
  CREATE INDEX IF NOT EXISTS trades_created_at_idx ON trade_history(created_at DESC);
  CREATE TABLE IF NOT EXISTS performance (
    day TEXT PRIMARY KEY,
    realized_pnl REAL NOT NULL DEFAULT 0,
    trade_count INTEGER NOT NULL DEFAULT 0,
    wins INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    level TEXT NOT NULL CHECK(level IN ('info','warning','error','trade')),
    message TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  PRAGMA user_version = 5;
`;

export async function initializeDatabase(): Promise<void> {
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  sqlModule = await initSqlJs({
    locateFile: (file) => require.resolve(`sql.js/dist/${file}`),
  });
  const existing = readFileSyncIfPresent(databaseFile);
  database = existing ? new sqlModule.Database(existing) : new sqlModule.Database();
  databaseFiles.set(database, databaseFile);
  database.exec(schema);
  migrateUserProfile(database);
  migratePositions(database);
  migrateSignals(database);
  migrateTradeOrigin(database);
  seedPermissions();
  ensureSettings(database);
  persistDatabase();
}

function ensureSettings(db: SqlDatabase): void {
  const settings = db.exec("SELECT id FROM bot_settings WHERE id = 1");
  if (settings.length > 0 && settings[0]?.values.length) return;
  const now = new Date().toISOString();
  const initial = {
    environment: config.defaultEnvironment,
    botStatus: "stopped",
    autoTrading: false,
    liveTradingEnabled: false,
    directionTimeframe: "4h",
    confirmationTimeframe: "1h",
    setupTimeframe: "15m",
    riskPerTradePct: 0.5,
    dailyLossLimitPct: 3,
    maxPositions: 3,
    leverage: 3,
    marginMode: "ISOLATED",
    trailingStopEnabled: false,
    trailingStopDistancePct: 0.5,
    trailingActivation: "TP1",
    symbols: ["BTCUSDT", "ETHUSDT"],
    structureFilter: true,
    orderBlockFilter: true,
    liquiditySweepFilter: true,
    updatedAt: now,
  };
  db.run(
    "INSERT INTO bot_settings (id, settings_json, updated_at) VALUES (1, ?, ?)",
    [JSON.stringify(initial), now],
  );
}

function migrateUserProfile(db: SqlDatabase): void {
  const columns = db.exec("PRAGMA table_info(users)");
  const names = new Set(
    (columns[0]?.values ?? []).map((column) => String(column[1])),
  );
  if (!names.has("full_name")) {
    db.run("ALTER TABLE users ADD COLUMN full_name TEXT NOT NULL DEFAULT ''");
  }
  if (!names.has("username")) {
    db.run("ALTER TABLE users ADD COLUMN username TEXT NOT NULL DEFAULT ''");
  }
  db.run(
    "CREATE UNIQUE INDEX IF NOT EXISTS users_username_unique ON users(username COLLATE NOCASE) WHERE username <> ''",
  );
}

function migratePositions(db: SqlDatabase): void {
  const columns = db.exec("PRAGMA table_info(positions)");
  const primaryKeys = (columns[0]?.values ?? [])
    .filter((column) => Number(column[5]) > 0)
    .map((column) => String(column[1]))
    .sort();
  if (primaryKeys.join(",") === "direction,symbol") return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS positions_migration (
      symbol TEXT NOT NULL,
      direction TEXT NOT NULL,
      quantity REAL NOT NULL,
      entry_price REAL NOT NULL,
      mark_price REAL NOT NULL,
      unrealized_pnl REAL NOT NULL,
      leverage INTEGER NOT NULL,
      margin_mode TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(symbol,direction)
    );
    INSERT OR REPLACE INTO positions_migration
      (symbol,direction,quantity,entry_price,mark_price,unrealized_pnl,leverage,margin_mode,updated_at)
      SELECT symbol,direction,quantity,entry_price,mark_price,unrealized_pnl,leverage,margin_mode,updated_at FROM positions;
    DROP TABLE positions;
    ALTER TABLE positions_migration RENAME TO positions;
  `);
}

function migrateSignals(db: SqlDatabase): void {
  const columns = db.exec("PRAGMA table_info(signals)");
  const names = new Set(
    (columns[0]?.values ?? []).map((column) => String(column[1])),
  );
  if (!names.has("confidence")) return;
  db.exec(`
    DROP TABLE IF EXISTS signals_migration;
    CREATE TABLE signals_migration (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      symbol TEXT NOT NULL,
      direction TEXT NOT NULL,
      status TEXT NOT NULL,
      entry REAL NOT NULL,
      stop_loss REAL NOT NULL,
      take_profits_json TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      confirmations_json TEXT NOT NULL,
      reasons_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      dedupe_key TEXT NOT NULL
    );
    INSERT INTO signals_migration
      (id,symbol,direction,status,entry,stop_loss,take_profits_json,timeframe,
       confirmations_json,reasons_json,created_at,dedupe_key)
      SELECT id,symbol,direction,status,entry,stop_loss,take_profits_json,timeframe,
       confirmations_json,reasons_json,created_at,dedupe_key FROM signals;
    DROP TABLE signals;
    ALTER TABLE signals_migration RENAME TO signals;
    CREATE INDEX IF NOT EXISTS signals_created_at_idx ON signals(created_at DESC);
    CREATE INDEX IF NOT EXISTS signals_dedupe_idx ON signals(dedupe_key, created_at);
  `);
}

function migrateTradeOrigin(db: SqlDatabase): void {
  const columns = db.exec("PRAGMA table_info(trade_history)");
  const names = new Set((columns[0]?.values ?? []).map((row) => String(row[1])));
  if (!names.has("origin")) {
    db.exec("ALTER TABLE trade_history ADD COLUMN origin TEXT NOT NULL DEFAULT 'unknown'");
  }
}

function readFileSyncIfPresent(file: string): Uint8Array | null {
  try {
    return readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function setLegacyTenantOwner(userId: number): void {
  legacyOwnerId = userId;
}

export async function withRootDatabase<T>(
  callback: () => T | Promise<T>,
): Promise<T> {
  if (!database) throw new Error("Database has not been initialized.");
  return await scopedDatabase.run(database, callback);
}

async function getTenantDatabase(userId: number): Promise<SqlDatabase> {
  const cached = tenantDatabases.get(userId);
  if (cached) return cached;
  if (!sqlModule) throw new Error("Database has not been initialized.");
  const tenantDir = path.join(config.dataDir, "users", String(userId));
  const tenantFile = path.join(tenantDir, "trading.db");
  mkdirSync(tenantDir, { recursive: true, mode: 0o700 });
  const existing = readFileSyncIfPresent(tenantFile);
  const tenant = existing
    ? new sqlModule.Database(existing)
    : new sqlModule.Database();
  databaseFiles.set(tenant, tenantFile);
  tenant.exec(schema);
  migrateUserProfile(tenant);
  migratePositions(tenant);
  migrateSignals(tenant);
  migrateTradeOrigin(tenant);
  seedPermissionsFor(tenant);
  ensureSettings(tenant);
  tenantDatabases.set(userId, tenant);
  persistDatabaseFor(tenant);
  return tenant;
}

export async function withUserDatabase<T>(
  userId: number,
  callback: () => T | Promise<T>,
): Promise<T> {
  if (!Number.isSafeInteger(userId) || userId < 1) {
    throw new Error("A valid account is required for the trading database.");
  }
  const tenant =
    userId === legacyOwnerId ? database : await getTenantDatabase(userId);
  if (!tenant) throw new Error("Database has not been initialized.");
  return await scopedDatabase.run(tenant, callback);
}

function seedPermissions(): void {
  seedPermissionsFor(database);
}

function seedPermissionsFor(db: SqlDatabase): void {
  for (const [role, permission] of [
    ["admin", "*"],
    ["operator", "read"],
    ["operator", "scan"],
    ["operator", "trade"],
    ["viewer", "read"],
  ]) {
    db.run(
      "INSERT OR IGNORE INTO permissions(role, permission) VALUES (?, ?)",
      [role, permission],
    );
  }
}

export function getDatabase(): SqlDatabase {
  const current = scopedDatabase.getStore() ?? database;
  if (!current) throw new Error("Database has not been initialized.");
  return current;
}

export function all<T extends Record<string, unknown> = Record<string, unknown>>(
  sql: string,
  params: SqlValue[] = [],
): T[] {
  const statement = getDatabase().prepare(sql);
  try {
    statement.bind(params);
    const result: T[] = [];
    while (statement.step()) result.push(statement.getAsObject() as T);
    return result;
  } finally {
    statement.free();
  }
}

export function first<T extends Record<string, unknown> = Record<string, unknown>>(
  sql: string,
  params: SqlValue[] = [],
): T | undefined {
  return all<T>(sql, params)[0];
}

export function run(sql: string, params: SqlValue[] = []): void {
  getDatabase().run(sql, params);
  persistDatabase();
}

export function persistDatabase(): void {
  persistDatabaseFor(getDatabase());
}

function persistDatabaseFor(db: SqlDatabase): void {
  const file = databaseFiles.get(db) ?? databaseFile;
  const target = db.export();
  const temp = `${file}.tmp`;
  writeFileSync(temp, target, { mode: 0o600 });
  renameSync(temp, file);
  chmodSync(file, 0o600);
}

export function insertId(): number {
  const row = first<{ id: number }>("SELECT last_insert_rowid() AS id");
  return Number(row?.id ?? 0);
}

export function closeDatabase(): void {
  if (database) database.close();
  for (const tenant of tenantDatabases.values()) tenant.close();
  tenantDatabases.clear();
}

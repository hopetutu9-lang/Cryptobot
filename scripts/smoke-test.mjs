import assert from "node:assert/strict";
import { build } from "esbuild";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import initSqlJs from "sql.js";

const dir = await mkdtemp(path.join(os.tmpdir(), "binance-bot-test-"));
const require = createRequire(import.meta.url);
const SQL = await initSqlJs({
  locateFile: (file) => require.resolve(`sql.js/dist/${file}`),
});
const legacyDatabase = new SQL.Database();
legacyDatabase.exec(`
  CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    token_version INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE TABLE positions (
    symbol TEXT PRIMARY KEY,
    direction TEXT NOT NULL,
    quantity REAL NOT NULL,
    entry_price REAL NOT NULL,
    mark_price REAL NOT NULL,
    unrealized_pnl REAL NOT NULL,
    leverage INTEGER NOT NULL,
    margin_mode TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  INSERT INTO positions VALUES ('BTCUSDT','LONG',0.01,50000,50100,1,3,'ISOLATED','2026-01-01T00:00:00.000Z');
  CREATE TABLE signals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    symbol TEXT NOT NULL,
    direction TEXT NOT NULL,
    status TEXT NOT NULL,
    confidence REAL NOT NULL,
    entry REAL NOT NULL,
    stop_loss REAL NOT NULL,
    take_profits_json TEXT NOT NULL,
    timeframe TEXT NOT NULL,
    confirmations_json TEXT NOT NULL,
    reasons_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    dedupe_key TEXT NOT NULL
  );
  INSERT INTO signals VALUES (1,'ETHUSDT','LONG','rejected',87.5,2500,2400,'[]','4H / 1H / 15M','[]','[\"legacy rejection\"]','2026-01-01T00:00:00.000Z','legacy-signal');
  PRAGMA user_version = 1;
`);
await writeFile(path.join(dir, "trading.db"), legacyDatabase.export());
legacyDatabase.close();
const port = 18000 + Math.floor(Math.random() * 10000);
const env = {
  ...process.env,
  NODE_ENV: "production",
  PORT: String(port),
  DATA_DIR: dir,
  ADMIN_EMAIL: "admin@example.test",
  ADMIN_PASSWORD: "Safe-Test-Password-2026!",
  JWT_SECRET: randomBytes(32).toString("hex"),
  ENCRYPTION_KEY: randomBytes(32).toString("hex"),
  DEFAULT_ENVIRONMENT: "testnet",
  ENABLE_LIVE_TRADING: "false",
};
const child = spawn(process.execPath, ["--import", "tsx", "src/server/index.ts"], {
  env,
  stdio: ["ignore", "ignore", "pipe"],
});
let stderr = "";
child.stderr.setEncoding("utf8");
child.stderr.on("data", (chunk) => { stderr += chunk; });
const base = `http://127.0.0.1:${port}`;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
try {
  Object.assign(process.env, env);
  const compiled = await build({
    entryPoints: ["src/server/trading/credentials.ts"],
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
  });
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString("base64")}`;
  const { encryptSecret, decryptSecret } = await import(moduleUrl);
  const sampleSecret = randomBytes(28).toString("hex");
  const encryptedSecret = encryptSecret(sampleSecret);
  assert.notEqual(encryptedSecret, sampleSecret);
  assert.equal(decryptSecret(encryptedSecret), sampleSecret, "AES-256-GCM credentials should round-trip");
  assert.throws(() => decryptSecret(encryptedSecret.replace(/.$/, "A")), "Modified ciphertext should fail authentication");
  let health;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Server exited early: ${stderr}`);
    try {
      health = await fetch(`${base}/api/healthz`);
      if (health.ok) break;
    } catch {}
    await wait(200);
  }
  assert.equal(health?.status, 200, "Health endpoint should return HTTP 200");
  assert.deepEqual(await health.json(), { status: "ok" });
  const login = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD }),
  });
  assert.equal(login.status, 200, "Bootstrapped administrator should be able to log in");
  const cookie = login.headers.get("set-cookie");
  assert.match(cookie ?? "", /HttpOnly/i, "Login cookie must be HttpOnly");
  assert.match(cookie ?? "", /Secure/i, "Production cookie must be secure");
  assert.match(cookie ?? "", /SameSite/i);
  const cookieValue = cookie.split(";")[0];
  const session = await fetch(`${base}/api/auth/me`, { headers: { cookie: cookieValue } });
  assert.equal(session.status, 200, "Session endpoint should accept the login cookie");
  const identity = await session.json();
  assert.equal(identity.email, env.ADMIN_EMAIL);
  assert.equal(identity.role, "admin");
  assert.equal(identity.fullName, "Administrator");
  const settingsResponse = await fetch(`${base}/api/settings`, { headers: { cookie: cookieValue } });
  assert.equal(settingsResponse.status, 200);
  const settings = await settingsResponse.json();
  assert.equal(settings.environment, "testnet", "New installs should default to Futures Testnet");
  assert.equal(settings.liveTradingEnabled, false, "Live trading should default to disabled");

  async function register(fullName, email, username) {
    const response = await fetch(`${base}/api/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        fullName,
        email,
        username,
        password: "User-Test-Password-2026!",
      }),
    });
    assert.equal(response.status, 201, `Registration should succeed for ${username}`);
    const result = await response.json();
    assert.equal(result.fullName, fullName);
    assert.equal(result.username, username.toLowerCase());
    const setCookie = response.headers.get("set-cookie");
    assert.match(setCookie ?? "", /HttpOnly/i);
    return setCookie.split(";")[0];
  }
  const firstUserCookie = await register("User One", "one@example.test", "user_one");
  const secondUserCookie = await register("User Two", "two@example.test", "user_two");
  const duplicate = await fetch(`${base}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      fullName: "Duplicate User",
      email: "other@example.test",
      username: "user_one",
      password: "User-Test-Password-2026!",
    }),
  });
  assert.equal(duplicate.status, 409, "Duplicate usernames should be rejected");

  const loginByUsername = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "user_one", password: "User-Test-Password-2026!" }),
  });
  assert.equal(loginByUsername.status, 200, "Users should be able to log in by username");

  const firstSettingsResponse = await fetch(`${base}/api/settings`, {
    headers: { cookie: firstUserCookie },
  });
  const firstSettings = await firstSettingsResponse.json();
  assert.equal(firstSettingsResponse.status, 200);
  const customized = {
    environment: firstSettings.environment,
    autoTrading: false,
    liveTradingEnabled: false,
    directionTimeframe: firstSettings.directionTimeframe,
    confirmationTimeframe: firstSettings.confirmationTimeframe,
    setupTimeframe: firstSettings.setupTimeframe,
    riskPerTradePct: 0.7,
    dailyLossLimitPct: firstSettings.dailyLossLimitPct,
    maxPositions: firstSettings.maxPositions,
    leverage: firstSettings.leverage,
    marginMode: firstSettings.marginMode,
    trailingStopEnabled: firstSettings.trailingStopEnabled,
    trailingStopDistancePct: firstSettings.trailingStopDistancePct,
    trailingActivation: firstSettings.trailingActivation,
    symbols: ["SOLUSDT"],
    structureFilter: firstSettings.structureFilter,
    orderBlockFilter: firstSettings.orderBlockFilter,
    liquiditySweepFilter: firstSettings.liquiditySweepFilter,
    liveTradingConfirmed: false,
  };
  const updateSettings = await fetch(`${base}/api/settings`, {
    method: "PUT",
    headers: { cookie: firstUserCookie, "content-type": "application/json" },
    body: JSON.stringify(customized),
  });
  assert.equal(updateSettings.status, 200, "A user should be able to save their own settings");
  const secondSettingsResponse = await fetch(`${base}/api/settings`, {
    headers: { cookie: secondUserCookie },
  });
  const secondSettings = await secondSettingsResponse.json();
  assert.equal(secondSettingsResponse.status, 200);
  assert.notDeepEqual(secondSettings.symbols, ["SOLUSDT"], "User settings must be isolated");
  assert.notEqual(secondSettings.riskPerTradePct, 0.7, "Risk settings must be isolated");
  const profile = await fetch(`${base}/api/profile`, {
    method: "PUT",
    headers: { cookie: firstUserCookie, "content-type": "application/json" },
    body: JSON.stringify({ fullName: "Updated User One", username: "updated_one" }),
  });
  assert.equal(profile.status, 200, "Users should be able to update their profile");
  const userAdminProbe = await fetch(`${base}/api/users`, {
    headers: { cookie: firstUserCookie },
  });
  assert.equal(userAdminProbe.status, 403, "Operators must not access administrator user management");
  const invalidManualOrder = await fetch(`${base}/api/manual/orders`, {
    method: "POST",
    headers: { cookie: firstUserCookie, "content-type": "application/json" },
    body: JSON.stringify({ symbol: "BTCUSDT" }),
  });
  assert.equal(invalidManualOrder.status, 400, "Manual order inputs should be validated before exchange execution");
  const validManualWithoutCredentials = await fetch(`${base}/api/manual/orders`, {
    method: "POST",
    headers: { cookie: firstUserCookie, "content-type": "application/json" },
    body: JSON.stringify({
      symbol: "BTCUSDT",
      direction: "LONG",
      orderType: "MARKET",
      sizeMode: "quantity",
      quantity: 0.01,
      leverage: 3,
      marginMode: "ISOLATED",
      stopLoss: 60000,
      takeProfits: [70000],
    }),
  });
  assert.equal(validManualWithoutCredentials.status, 409, "Manual trading must stop without the user's Binance credentials");
  const adminUsers = await fetch(`${base}/api/users`, { headers: { cookie: cookieValue } });
  assert.equal(adminUsers.status, 200);
  const users = await adminUsers.json();
  assert.ok(users.some((user) => user.email === "one@example.test"));
  assert.ok(users.some((user) => user.email === "two@example.test"));

  const db = await readFile(path.join(dir, "trading.db"));
  assert.ok(db.length > 0, "SQLite database file should be persisted");
  assert.equal((await stat(path.join(dir, "trading.db"))).isFile(), true);
  const migratedDatabase = new SQL.Database(db);
  const migratedSignalColumns = migratedDatabase.exec("PRAGMA table_info(signals)")[0].values;
  assert.equal(
    migratedSignalColumns.some((column) => column[1] === "confidence"),
    false,
    "Legacy signal-score storage should be removed by migration",
  );
  assert.deepEqual(
    migratedDatabase.exec("SELECT symbol,reasons_json FROM signals WHERE id = 1")[0].values[0],
    ["ETHUSDT", '["legacy rejection"]'],
    "Legacy signal history should survive the score-column migration",
  );
  assert.deepEqual(
    migratedDatabase.exec("SELECT symbol,direction FROM positions")[0].values,
    [["BTCUSDT", "LONG"]],
    "Legacy one-way position data should survive the hedge-mode schema migration",
  );
  migratedDatabase.close();
  for (const userId of [2, 3]) {
    const tenantFile = path.join(dir, "users", String(userId), "trading.db");
    assert.equal((await stat(tenantFile)).isFile(), true, "Each registered account should receive a persisted tenant database");
  }
  console.log("PASS: startup, legacy SQLite migrations and data preservation, admin bootstrap, registration, username login, profile updates, tenant isolation, role checks, AES-GCM, secure sessions, and safe Testnet defaults");
} finally {
  child.kill("SIGTERM");
  await Promise.race([new Promise((resolve) => child.once("exit", resolve)), wait(5000)]);
  await rm(dir, { recursive: true, force: true });
}

import { all, getDatabase, run, withRootDatabase, withUserDatabase } from "./database";
import { readSettings, writeSettings } from "./account";
import { scanSymbol } from "./strategy";
import { executeSignal, maintainTradeProtection } from "./execution";
import { config } from "./env";
import { HttpError } from "./types";
import { ensureUserDataStream } from "./user-data-stream";
import { eligibleUsdtPerpetualSymbols } from "./exchange";
import type { BotSettings } from "./types";

let busy = false;
const symbolCursors = new WeakMap<object, { environment: string; cursor: number }>();
let scanBackoffUntil = 0;

export async function scanEligibleMarkets(
  settings: BotSettings,
  options: {
    symbols?: string[];
    maxSymbols?: number;
    executeAccepted?: boolean;
  } = {},
): Promise<{
  discovered: number;
  eligible: number;
  scanned: number;
  failed: number;
  complete: boolean;
  refreshedAt: string;
  rateLimited: boolean;
  signals: Awaited<ReturnType<typeof scanSymbol>>[];
}> {
  if (Date.now() < scanBackoffUntil) {
    const known = await eligibleUsdtPerpetualSymbols(settings.environment).catch(() => ({
      symbols: [] as string[],
      discovered: 0,
      eligible: 0,
      refreshedAt: new Date().toISOString(),
    }));
    return {
      discovered: known.discovered,
      eligible: known.eligible,
      scanned: 0,
      failed: 0,
      complete: false,
      refreshedAt: known.refreshedAt,
      rateLimited: true,
      signals: [],
    };
  }
  const universe = await eligibleUsdtPerpetualSymbols(settings.environment);
  const requested = options.symbols?.length
    ? [...new Set(options.symbols)].filter((symbol) => universe.symbols.includes(symbol))
    : null;
  const allSymbols = requested ?? universe.symbols;
  const autoBatch = options.maxSymbols === undefined
    ? allSymbols.length
    : allSymbols.length
      ? Math.min(allSymbols.length, Math.max(1, Math.floor(options.maxSymbols)))
      : 0;
  const database = getDatabase();
  let cursorState = symbolCursors.get(database);
  if (!cursorState || cursorState.environment !== settings.environment) {
    cursorState = { environment: settings.environment, cursor: 0 };
    symbolCursors.set(database, cursorState);
  }
  const start = requested ? 0 : cursorState.cursor % Math.max(universe.symbols.length, 1);
  const selected = requested
    ? requested
    : Array.from({ length: autoBatch }, (_, index) =>
        universe.symbols[(start + index) % universe.symbols.length]!,
      );
  let next = 0;
  let assigned = 0;
  let failed = 0;
  let rateLimited = false;
  const signals: Awaited<ReturnType<typeof scanSymbol>>[] = [];
  const concurrency = Math.min(3, selected.length);
  const worker = async () => {
    while (!rateLimited) {
      const index = next++;
      if (index >= selected.length) return;
      const symbol = selected[index]!;
      assigned += 1;
      try {
        const current = readSettings();
        const signal = await scanSymbol(symbol, current, current.environment);
        if (signal) {
          signals.push(signal);
          if (signal.status === "accepted" && options.executeAccepted) {
            try {
              await executeSignal(signal);
            } catch (error) {
              failed += 1;
              recordLog(
                "warning",
                error instanceof HttpError
                  ? `Automatic entry skipped for ${symbol}: ${error.message}`
                  : `Automatic entry skipped for ${symbol} after an exchange error.`,
              );
            }
          }
        }
      } catch (error) {
        failed += 1;
        recordLog(
          "error",
          error instanceof HttpError
            ? `Market scan failed for ${symbol}: ${error.message}`
            : `Market scan failed for ${symbol}.`,
        );
        if (error instanceof HttpError && error.status === 429) {
          rateLimited = true;
          scanBackoffUntil = Date.now() + 60_000;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  if (!requested && universe.symbols.length) {
    cursorState.cursor = (start + assigned) % universe.symbols.length;
  }
  return {
    discovered: universe.discovered,
    eligible: universe.eligible,
    scanned: assigned,
    failed,
    complete: assigned === selected.length && !rateLimited,
    refreshedAt: universe.refreshedAt,
    rateLimited,
    signals,
  };
}

export function recordLog(
  level: "info" | "warning" | "error" | "trade",
  message: string,
): void {
  const safe = message
    .replace(/(?:api[_ -]?key|secret|signature|token)[=: ]+[^\s,;]+/gi, "[redacted]")
    .slice(0, 300);
  run("INSERT INTO logs(level,message,created_at) VALUES (?,?,?)", [
    level,
    safe,
    new Date().toISOString(),
  ]);
}

async function runUserAutomationCycle(): Promise<void> {
  try {
    await maintainTradeProtection();
  } catch (error) {
    recordLog(
      "error",
      error instanceof HttpError
        ? `Trade protection check failed: ${error.message}`
        : "Trade protection check failed because of an exchange or database error.",
    );
  }
  const settings = readSettings();
  if (settings.botStatus !== "running" || !settings.autoTrading) return;
  if (
    settings.environment === "real" &&
    (!config.enableLiveTrading || !settings.liveTradingEnabled)
  ) {
    writeSettings({ ...settings, autoTrading: false });
    recordLog("error", "Live trading gate is off. Automatic entries were disabled.");
    return;
  }
  const current = readSettings();
  await scanEligibleMarkets(current, { maxSymbols: 80, executeAccepted: true });
}

export async function runAutomationCycle(): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    const users = await withRootDatabase(() =>
      all<{ id: number }>(
        "SELECT id FROM users WHERE active = 1 AND role IN ('admin','operator') ORDER BY id",
      ),
    );
    for (const user of users) {
      try {
        await ensureUserDataStream(Number(user.id));
      } catch (error) {
        await withUserDatabase(Number(user.id), () =>
          recordLog(
            "warning",
            error instanceof HttpError
              ? `Binance event stream unavailable: ${error.message}`
              : "Binance event stream is unavailable; periodic account reconciliation remains active.",
          ),
        ).catch(() => undefined);
      }
      try {
        await withUserDatabase(Number(user.id), runUserAutomationCycle);
      } catch (error) {
        await withUserDatabase(Number(user.id), () => recordLog(
          "error",
          error instanceof HttpError
            ? `Automation cycle recovered after an error: ${error.message}`
            : "Automation cycle recovered after an unexpected per-user error.",
        )).catch(() => undefined);
      }
    }
  } finally {
    busy = false;
  }
}

export function startAutomationScheduler(): NodeJS.Timeout {
  return setInterval(() => {
    void runAutomationCycle().catch(() => {
      try {
        recordLog("error", "Automation cycle recovered after an unexpected server error.");
      } catch {
        // Database failures are reported to stderr by the server logger; do not let
        // a secondary logging failure create an unhandled rejection.
      }
    });
  }, 30_000);
}

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

process.env.NODE_ENV = "test";
process.env.ADMIN_PASSWORD = "Safe-Test-Password-2026!";
process.env.JWT_SECRET = "12345678901234567890123456789012";
process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const databaseDir = await mkdtemp(path.join(os.tmpdir(), "binance-smc-strategy-test-"));
process.env.DATA_DIR = databaseDir;

const [{ analyzeSmcCandles, saveSignal }, { closeDatabase, initializeDatabase }] =
  await Promise.all([
    import("../src/server/trading/strategy.ts"),
    import("../src/server/trading/database.ts"),
  ]);
await initializeDatabase();

function candle(index, open, close, high, low, closed = true) {
  return {
    openTime: index,
    open,
    high,
    low,
    close,
    volume: 1,
    closeTime: index + 1,
    closed,
  };
}

function directionalCandles(count, bearish = false) {
  return Array.from({ length: count }, (_, index) => {
    const midpoint =
      100 + (bearish ? -1 : 1) * index * 0.15 + Math.sin(index * Math.PI / 2) * 1.5;
    const open = midpoint;
    const close = midpoint + (bearish ? -0.1 : 0.1);
    return candle(
      index,
      open,
      close,
      Math.max(open, close) + 0.5,
      Math.min(open, close) - 0.5,
    );
  });
}

function pivotIndexes(candles) {
  const highs = [];
  const lows = [];
  for (let index = 2; index < candles.length - 2; index += 1) {
    const before = candles.slice(index - 2, index);
    const after = candles.slice(index + 1, index + 3);
    if (before.every((item) => candles[index].high > item.high) &&
        after.every((item) => candles[index].high > item.high)) highs.push(index);
    if (before.every((item) => candles[index].low < item.low) &&
        after.every((item) => candles[index].low < item.low)) lows.push(index);
  }
  return { highs, lows };
}

function setupCandles(bearish = false) {
  const baseline = directionalCandles(44, bearish);
  const confirmedReference = baseline.slice(0, 43);
  const { highs, lows } = pivotIndexes(confirmedReference);
  const sweepLevel = bearish
    ? confirmedReference[highs.at(-1)].high
    : confirmedReference[lows.at(-1)].low;
  const priorHigh = Math.max(...baseline.map((item) => item.high));
  const priorLow = Math.min(...baseline.map((item) => item.low));
  const sweep = bearish
    ? candle(44, sweepLevel - 1, sweepLevel - 0.1, sweepLevel + 2, sweepLevel - 0.5)
    : candle(44, sweepLevel + 1, sweepLevel + 0.1, sweepLevel + 0.5, sweepLevel - 2);
  const pause = bearish
    ? candle(45, sweep.close + 0.2, sweep.close + 0.1, sweep.close + 0.4, sweep.close - 0.5)
    : candle(45, sweep.close - 0.2, sweep.close - 0.1, sweep.close + 0.5, sweep.close - 0.4);
  const breakCandle = bearish
    ? candle(46, priorLow + 2, priorLow - 3, priorLow + 2, priorLow - 4)
    : candle(46, priorHigh - 2, priorHigh + 3, priorHigh + 4, priorHigh - 2);
  const retestConfirmation = bearish
    ? candle(47, breakCandle.close + 1, breakCandle.close + 0.2, breakCandle.close + 1.5, breakCandle.close - 0.5)
    : candle(47, breakCandle.close - 1, breakCandle.close - 0.2, breakCandle.close + 1, breakCandle.close - 1.5);
  const livePrice = (sweep.low + sweep.high) / 2;
  const liveCandle = candle(48, livePrice, livePrice, sweep.high, sweep.low, false);
  return [...baseline, sweep, pause, breakCandle, retestConfirmation, liveCandle];
}

const bullish = analyzeSmcCandles(
  "BTCUSDT",
  directionalCandles(50),
  directionalCandles(50, true),
  setupCandles(),
);
assert.equal(bullish.status, "accepted", `Bullish SMC setup should pass: ${bullish.reasons.join(" ")}`);
assert.equal(bullish.direction, "LONG");
assert.ok(bullish.confirmations.some((item) => item.includes("sell-side liquidity sweep")));
assert.ok(bullish.confirmations.some((item) => item.includes("BOS") || item.includes("CHoCH")));
assert.ok(bullish.confirmations.some((item) => item.includes("Order Block")));
assert.ok(bullish.reasons.some((item) => item.startsWith("Context:")), "Opposing 1H context is informative, not a blocker");
assert.equal("confidence" in bullish, false, "Signals must not expose a confidence score");

const bearish = analyzeSmcCandles(
  "ETHUSDT",
  directionalCandles(50, true),
  [],
  setupCandles(true),
  { directionTimeframe: "6h", confirmationTimeframe: "2h", setupTimeframe: "30m" },
);
assert.equal(bearish.status, "accepted", `Bearish SMC setup should pass: ${bearish.reasons.join(" ")}`);
assert.equal(bearish.direction, "SHORT");
assert.equal(bearish.timeframe, "6H / 2H / 30M");
assert.ok(bearish.confirmations.some((item) => item.includes("buy-side liquidity sweep")));
assert.ok(bearish.confirmations.some((item) => item.includes("Order Block")));
assert.equal("confidence" in bearish, false);

const flat = Array.from({ length: 50 }, (_, index) =>
  candle(index, 100, 100, 101, 99),
);
const rejected = analyzeSmcCandles("XRPUSDT", flat, [], flat);
assert.equal(rejected.status, "rejected");
assert.ok(rejected.reasons.some((item) => item.includes("market structure does not establish")));
assert.ok(rejected.reasons.some((item) => item.includes("liquidity sweep")));
assert.equal("confidence" in rejected, false);

const firstSaved = saveSignal("BTCUSDT", bullish);
const duplicateSaved = saveSignal("BTCUSDT", bullish);
assert.ok(firstSaved, "The first valid setup should be persisted");
assert.equal(duplicateSaved, null, "Repeated active setup must not generate another signal");
closeDatabase();
await rm(databaseDir, { recursive: true, force: true });
console.log("PASS: bullish and bearish SMC confirmation, non-blocking 1H context, configurable intervals, closed-candle checks, explicit rejection reasons, no score/confidence, duplicate signal suppression");

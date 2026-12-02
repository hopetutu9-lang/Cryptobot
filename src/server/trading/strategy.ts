import { all, first, run, insertId } from "./database";
import { marketCandles } from "./exchange";
import type { BotSettings, Candle, EnvironmentName, SignalRecord } from "./types";

type Direction = "bullish" | "bearish" | "neutral";
type TradeDirection = "LONG" | "SHORT";

interface SwingSet {
  highs: number[];
  lows: number[];
}

interface BreakEvent {
  direction: TradeDirection;
  kind: "BOS" | "CHoCH";
  index: number;
  level: number;
}

interface Zone {
  low: number;
  high: number;
  candleIndex: number;
}

interface Sweep {
  found: boolean;
  price: number;
  index: number;
}

function pivots(candles: Candle[], span = 2): SwingSet {
  const highs: number[] = [];
  const lows: number[] = [];
  for (let index = span; index < candles.length - span; index += 1) {
    const candle = candles[index]!;
    const neighbors = [
      ...candles.slice(index - span, index),
      ...candles.slice(index + 1, index + span + 1),
    ];
    if (neighbors.every((item) => candle.high > item.high)) highs.push(index);
    if (neighbors.every((item) => candle.low < item.low)) lows.push(index);
  }
  return { highs, lows };
}

function trendFromSwings(candles: Candle[]): Direction {
  if (candles.length < 20) return "neutral";
  const { highs, lows } = pivots(candles);
  if (highs.length < 2 || lows.length < 2) return "neutral";
  const [previousHigh, lastHigh] = highs.slice(-2).map((index) => candles[index]!.high);
  const [previousLow, lastLow] = lows.slice(-2).map((index) => candles[index]!.low);
  if (lastHigh! > previousHigh! && lastLow! > previousLow!) return "bullish";
  if (lastHigh! < previousHigh! && lastLow! < previousLow!) return "bearish";
  return "neutral";
}

function lastPivotLevel(candles: Candle[], side: "high" | "low"): number | null {
  const { highs, lows } = pivots(candles);
  const indexes = side === "high" ? highs : lows;
  const index = indexes.at(-1);
  if (index === undefined) return null;
  return side === "high" ? candles[index]!.high : candles[index]!.low;
}

function findRecentBreak(candles: Candle[]): BreakEvent | null {
  let lastEvent: BreakEvent | null = null;
  const start = Math.max(20, candles.length - 8);
  for (let index = start; index < candles.length; index += 1) {
    const prior = candles.slice(0, index);
    const high = lastPivotLevel(prior, "high");
    const low = lastPivotLevel(prior, "low");
    if (high === null || low === null) continue;
    const priorTrend = trendFromSwings(prior);
    const close = candles[index]!.close;
    if (close > high) {
      lastEvent = {
        direction: "LONG",
        kind: priorTrend === "bearish" ? "CHoCH" : "BOS",
        index,
        level: high,
      };
    } else if (close < low) {
      lastEvent = {
        direction: "SHORT",
        kind: priorTrend === "bullish" ? "CHoCH" : "BOS",
        index,
        level: low,
      };
    }
  }
  return lastEvent;
}

function findSweep(candles: Candle[], direction: TradeDirection): Sweep {
  const reference = candles.slice(0, -5);
  const level = lastPivotLevel(reference, direction === "LONG" ? "low" : "high");
  if (level === null) return { found: false, price: 0, index: -1 };
  const start = Math.max(0, candles.length - 5);
  for (let index = candles.length - 1; index >= start; index -= 1) {
    const candle = candles[index]!;
    if (direction === "LONG" && candle.low < level && candle.close > level) {
      return { found: true, price: candle.low, index };
    }
    if (direction === "SHORT" && candle.high > level && candle.close < level) {
      return { found: true, price: candle.high, index };
    }
  }
  return { found: false, price: level, index: -1 };
}

function findOrderBlock(
  candles: Candle[],
  event: BreakEvent | null,
  direction: TradeDirection,
): Zone | null {
  if (!event || event.direction !== direction) return null;
  const start = Math.max(0, event.index - 30);
  for (let index = event.index - 1; index >= start; index -= 1) {
    const candle = candles[index]!;
    const opposing =
      direction === "LONG" ? candle.close < candle.open : candle.close > candle.open;
    if (!opposing) continue;
    const brokenThrough = candles
      .slice(index + 1, event.index + 1)
      .some((after) =>
        direction === "LONG" ? after.close > candle.high : after.close < candle.low,
      );
    const invalidated = candles
      .slice(index + 1)
      .some((after) =>
        direction === "LONG" ? after.close < candle.low : after.close > candle.high,
      );
    if (!brokenThrough || invalidated) continue;
    return {
      low: candle.low,
      high: candle.high,
      candleIndex: index,
    };
  }
  return null;
}

function isInZone(price: number, zone: Zone): boolean {
  return price >= zone.low && price <= zone.high;
}

export function analyzeSmcCandles(
  symbol: string,
  fourHourInput: Candle[],
  oneHourInput: Candle[],
  fifteenMinuteInput: Candle[],
  timeframes: {
    directionTimeframe?: string;
    confirmationTimeframe?: string;
    setupTimeframe?: string;
  } = {},
): Omit<SignalRecord, "id" | "createdAt"> {
  const directionTimeframe = (timeframes.directionTimeframe ?? "4h").toUpperCase();
  const confirmationTimeframe = (timeframes.confirmationTimeframe ?? "1h").toUpperCase();
  const setupTimeframe = (timeframes.setupTimeframe ?? "15m").toUpperCase();
  const fourHour = fourHourInput.filter((candle) => candle.closed);
  const oneHour = oneHourInput.filter((candle) => candle.closed);
  const fifteenMinute = fifteenMinuteInput.filter((candle) => candle.closed);
  const reasons: string[] = [];
  const confirmations: string[] = [];
  const minimums: Array<[string, number, number]> = [
    [directionTimeframe, fourHour.length, 30],
    [setupTimeframe, fifteenMinute.length, 30],
  ];
  for (const [timeframe, actual, required] of minimums) {
    if (actual < required) {
      reasons.push(`Rejected: only ${actual} closed ${timeframe} candles are available; ${required} are required for structure analysis.`);
    }
  }

  const fourHourDirection = trendFromSwings(fourHour);
  const oneHourDirection = oneHour.length >= 20 ? trendFromSwings(oneHour) : "neutral";
  const fallbackClose = fifteenMinute.at(-1)?.close ?? fourHour.at(-1)?.close ?? 0;
  const fallbackOpen = fifteenMinute.at(-1)?.open ?? fallbackClose;
  const direction: TradeDirection =
    fourHourDirection === "bearish" ||
    (fourHourDirection === "neutral" && fallbackClose < fallbackOpen)
      ? "SHORT"
      : "LONG";
  if (fourHourDirection === "neutral") {
    reasons.push(`Rejected: ${directionTimeframe} market structure does not establish a bullish or bearish direction.`);
  } else {
    confirmations.push(`${directionTimeframe} market direction is ${fourHourDirection}.`);
  }
  if (oneHourDirection === (direction === "LONG" ? "bullish" : "bearish")) {
    confirmations.push(`${confirmationTimeframe} structure supports the ${direction.toLowerCase()} direction.`);
  } else {
    reasons.push(`Context: ${confirmationTimeframe} structure is ${oneHourDirection}${oneHour.length < 20 ? " because there is not enough closed data" : ""}; it is informational and does not block a valid ${directionTimeframe} setup.`);
  }

  const event = findRecentBreak(fifteenMinute);
  const sweep = findSweep(fifteenMinute, direction);
  if (sweep.found) confirmations.push(`${setupTimeframe} ${direction === "LONG" ? "sell-side" : "buy-side"} liquidity sweep confirmed on a closed candle.`);
  else reasons.push(`Rejected: no closed-candle ${direction === "LONG" ? "sell-side" : "buy-side"} liquidity sweep is present in the recent ${setupTimeframe} structure.`);

  const validStructure = event?.direction === direction;
  if (validStructure) confirmations.push(`${setupTimeframe} ${event.kind} confirmed; either BOS or CHoCH is sufficient.`);
  else reasons.push(`Rejected: no bullish/bearish BOS or CHoCH is confirmed by a closed ${setupTimeframe} candle.`);

  const zone = findOrderBlock(fifteenMinute, event, direction);
  if (zone) confirmations.push(`A valid, unbroken ${setupTimeframe} Order Block was identified.`);
  else reasons.push("Rejected: no valid, unbroken 15M Order Block follows the confirmed structure break.");

  const liveReference = fifteenMinuteInput.at(-1);
  const livePrice = liveReference?.close ?? fallbackClose;
  const returnedToBlock = Boolean(zone && isInZone(livePrice, zone));
  if (returnedToBlock) confirmations.push("Live price has returned to the validated Order Block.");
  else reasons.push("Rejected: live price has not returned to the validated Order Block.");

  const lastClosed = fifteenMinute.at(-1);
  const entryConfirmed = Boolean(
    zone &&
      lastClosed &&
      (direction === "LONG"
        ? lastClosed.close > lastClosed.open && lastClosed.close >= zone.low
        : lastClosed.close < lastClosed.open && lastClosed.close <= zone.high),
  );
  if (entryConfirmed) confirmations.push(`Basic ${setupTimeframe} directional candle confirmation is present.`);
  else reasons.push(`Rejected: a closed ${setupTimeframe} candle has not confirmed entry direction at the Order Block.`);

  const safeZone = zone ?? { low: fallbackClose, high: fallbackClose, candleIndex: -1 };
  const entry = livePrice > 0 && Number.isFinite(livePrice)
    ? livePrice
    : (safeZone.low + safeZone.high) / 2;
  const sweepPrice = sweep.found ? sweep.price : entry;
  const padding = Math.max(entry * 0.0005, 0.00000001);
  const stopLoss = direction === "LONG"
    ? Math.min(safeZone.low, sweepPrice) - padding
    : Math.max(safeZone.high, sweepPrice) + padding;
  const risk = Math.abs(entry - stopLoss);
  const takeProfits = risk > 0
    ? [1, 2, 3].map((multiple) =>
        direction === "LONG" ? entry + risk * multiple : entry - risk * multiple,
      )
    : [];

  const rejected = reasons.some((reason) => reason.startsWith("Rejected:"));
  return {
    symbol,
    direction,
    status: rejected ? "rejected" : "accepted",
    entry,
    stopLoss,
    takeProfits,
    timeframe: `${directionTimeframe} / ${confirmationTimeframe} / ${setupTimeframe}`,
    confirmations,
    reasons: reasons.length ? reasons : ["Accepted: all mandatory SMC conditions passed."],
  };
}

export async function scanSymbol(
  symbol: string,
  settings: BotSettings,
  environment: EnvironmentName,
): Promise<SignalRecord | null> {
  const [fourHour, oneHour, fifteenMinute] = await Promise.all([
    marketCandles(environment, symbol, settings.directionTimeframe, 100),
    marketCandles(environment, symbol, settings.confirmationTimeframe, 100),
    marketCandles(environment, symbol, settings.setupTimeframe, 100),
  ]);
  const candidate = analyzeSmcCandles(symbol, fourHour, oneHour, fifteenMinute, settings);
  return saveSignal(symbol, candidate);
}

export function saveSignal(
  symbol: string,
  value: Omit<SignalRecord, "id" | "createdAt">,
): SignalRecord | null {
  const tick = Math.max(Math.abs(value.entry) * 0.0005, 0.00000001);
  const key = [
    symbol,
    value.direction,
    Math.round(value.entry / tick),
    Math.round(value.stopLoss / tick),
  ].join(":");
  const duplicate = first<{ id: number }>(
    value.status === "accepted"
      ? "SELECT id FROM signals WHERE dedupe_key = ? AND status IN ('accepted','open') ORDER BY id DESC LIMIT 1"
      : "SELECT id FROM signals WHERE dedupe_key = ? AND created_at >= ? ORDER BY id DESC LIMIT 1",
    value.status === "accepted"
      ? [key]
      : [key, new Date(Date.now() - 15 * 60 * 1000).toISOString()],
  );
  if (duplicate) return null;
  const createdAt = new Date().toISOString();
  run(
    `INSERT INTO signals
      (symbol,direction,status,entry,stop_loss,take_profits_json,timeframe,confirmations_json,reasons_json,created_at,dedupe_key)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [
      value.symbol,
      value.direction,
      value.status,
      value.entry,
      value.stopLoss,
      JSON.stringify(value.takeProfits),
      value.timeframe,
      JSON.stringify(value.confirmations),
      JSON.stringify(value.reasons),
      createdAt,
      key,
    ],
  );
  const id = insertId();
  return { ...value, id, createdAt };
}

export function storedSignals(status: string | undefined, limit: number): SignalRecord[] {
  const rows = all<{
    id: number;
    symbol: string;
    direction: TradeDirection;
    status: SignalRecord["status"];
    entry: number;
    stop_loss: number;
    take_profits_json: string;
    timeframe: string;
    confirmations_json: string;
    reasons_json: string;
    created_at: string;
  }>(
    status && status !== "all"
      ? "SELECT * FROM signals WHERE status = ? ORDER BY id DESC LIMIT ?"
      : "SELECT * FROM signals ORDER BY id DESC LIMIT ?",
    status && status !== "all" ? [status, limit] : [limit],
  );
  return rows.map((row) => ({
    id: row.id,
    symbol: row.symbol,
    direction: row.direction,
    status: row.status,
    entry: row.entry,
    stopLoss: row.stop_loss,
    takeProfits: JSON.parse(row.take_profits_json) as number[],
    timeframe: row.timeframe,
    confirmations: JSON.parse(row.confirmations_json) as string[],
    reasons: JSON.parse(row.reasons_json) as string[],
    createdAt: row.created_at,
  }));
}

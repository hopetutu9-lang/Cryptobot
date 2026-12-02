import { all, first, getDatabase, insertId, run } from "./database";
import { syncAccount, readSettings, writeSettings } from "./account";
import { config } from "./env";
import { futuresRequest, getSavedCredentials, publicFuturesRequest } from "./exchange";
import { randomUUID } from "node:crypto";
import type { BotSettings, SignalRecord } from "./types";
import { HttpError } from "./types";

const closeLocks = new WeakMap<object, Set<string>>();

async function withPositionLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const database = getDatabase();
  const locks = closeLocks.get(database) ?? new Set<string>();
  closeLocks.set(database, locks);
  if (locks.has(key)) throw new HttpError(409, "A close action for this position is already in progress.");
  locks.add(key);
  try {
    return await operation();
  } finally {
    locks.delete(key);
  }
}

interface SymbolFilter {
  filterType: string;
  stepSize?: string;
  minQty?: string;
  maxQty?: string;
  tickSize?: string;
  minPrice?: string;
  maxPrice?: string;
  minNotional?: string;
  notional?: string;
}

interface ExchangeInfo {
  symbols: Array<{
    symbol: string;
    status?: string;
    contractType?: string;
    quoteAsset?: string;
    filters: SymbolFilter[];
  }>;
}

interface ExchangeOrder {
  orderId: number | string;
  status: string;
  executedQty?: string;
  avgPrice?: string;
  cumQuote?: string;
  origQty?: string;
  price?: string;
  updateTime?: number;
  symbol?: string;
  side?: string;
  type?: string;
  stopPrice?: string;
  activatePrice?: string;
  callbackRate?: string;
  positionSide?: string;
  closePosition?: boolean | string;
  reduceOnly?: boolean | string;
  clientOrderId?: string;
}

interface ExchangeAlgoOrder {
  algoId: number;
  clientAlgoId: string;
  algoType: string;
  orderType: string;
  symbol: string;
  side: string;
  positionSide?: string;
  algoStatus: string;
  actualOrderId?: string;
  actualPrice?: string;
  actualQty?: string;
  quantity?: string;
  triggerPrice?: string;
  activatePrice?: string;
  callbackRate?: string;
  activatePrice?: string;
  callbackRate?: string;
  workingType?: string;
  closePosition?: boolean | string;
  reduceOnly?: boolean | string;
  updateTime?: number;
}

function decimalPlaces(value: string): number {
  const normalized = value.replace(/0+$/, "");
  return normalized.includes(".") ? normalized.length - normalized.indexOf(".") - 1 : 0;
}

export function formatStep(value: number, step: string): string {
  const precision = decimalPlaces(step);
  const increment = Number(step);
  if (!Number.isFinite(value) || !Number.isFinite(increment) || increment <= 0) {
    throw new HttpError(400, "Binance returned an invalid quantity or price increment.");
  }
  const floored = Math.floor(value / increment + 1e-10) * increment;
  const factor = 10 ** precision;
  const normalized = Math.floor(floored * factor + 1e-8) / factor;
  return normalized.toFixed(precision);
}

async function exchangeFilters(symbol: string, marketOrder = false) {
  const settings = readSettings();
  const info = await publicFuturesRequest<ExchangeInfo>(
    settings.environment,
    "/fapi/v1/exchangeInfo",
  );
  const entry = info.symbols.find((item) => item.symbol === symbol);
  if (!entry) throw new HttpError(400, `Binance does not list ${symbol} for USDT-M futures.`);
  if (
    entry.status !== "TRADING" ||
    entry.contractType !== "PERPETUAL" ||
    entry.quoteAsset !== "USDT"
  ) {
    throw new HttpError(400, `${symbol} is not an active USDT perpetual contract.`);
  }
  const lot = entry.filters.find((filter) => filter.filterType === "LOT_SIZE");
  const marketLot = entry.filters.find((filter) => filter.filterType === "MARKET_LOT_SIZE");
  const selectedLot = marketOrder && Number(marketLot?.stepSize) > 0 ? marketLot : lot;
  const price = entry.filters.find((filter) => filter.filterType === "PRICE_FILTER");
  const notional = entry.filters.find(
    (filter) => filter.filterType === "MIN_NOTIONAL" || filter.filterType === "NOTIONAL",
  );
  if (!selectedLot?.stepSize || !price?.tickSize) {
    throw new HttpError(502, `Binance did not return quantity and price precision for ${symbol}.`);
  }
  return {
    stepSize: selectedLot.stepSize,
    minQty: Number(selectedLot.minQty ?? 0),
    maxQty: Number(selectedLot.maxQty ?? Number.POSITIVE_INFINITY),
    tickSize: price.tickSize,
    minPrice: Number(price.minPrice ?? 0),
    maxPrice: Number(price.maxPrice ?? Number.POSITIVE_INFINITY),
    minNotional: Number(notional?.minNotional ?? notional?.notional ?? 5),
  };
}

function formatPrice(value: number, tick: string): string {
  const precision = decimalPlaces(tick);
  const increment = Number(tick);
  if (!Number.isFinite(value) || !Number.isFinite(increment) || increment <= 0) {
    throw new HttpError(400, "Binance returned an invalid price increment.");
  }
  const factor = 10 ** precision;
  const rounded = Math.round(value / increment) * increment;
  return (Math.round(rounded * factor) / factor).toFixed(precision);
}

function tradingGate(settings: BotSettings): void {
  if (settings.botStatus !== "running") {
    throw new HttpError(409, "Bot is not running. Start the bot before placing an automatic entry.");
  }
  if (!settings.autoTrading) {
    throw new HttpError(409, "Automatic trading is disabled.");
  }
  if (
    settings.environment === "real" &&
    (!config.enableLiveTrading || !settings.liveTradingEnabled)
  ) {
    throw new HttpError(403, "Real trading is locked. Enable the deployment gate and confirm live trading as admin.");
  }
}

async function checkRiskGuards(
  settings: BotSettings,
  symbol: string,
): Promise<{ walletBalance: number; availableMargin: number }> {
  const account = await syncAccount();
  if (!account.connected || account.walletBalance === null || account.availableMargin === null) {
    throw new HttpError(409, "Binance account is not connected.");
  }
  if (account.environment !== settings.environment) {
    throw new HttpError(409, "Saved Binance credentials do not match the selected environment.");
  }
  if (account.positions.length >= settings.maxPositions) {
    throw new HttpError(409, "Maximum open position limit reached.");
  }
  if (account.positions.some((position) => position.symbol === symbol)) {
    throw new HttpError(409, `An open position already exists for ${symbol}.`);
  }
  const day = new Date().toISOString().slice(0, 10);
  const daily = all<{ pnl: number }>(
    "SELECT pnl FROM trade_history WHERE status = 'closed' AND substr(closed_at,1,10) = ?",
    [day],
  ).reduce((sum, trade) => sum + Number(trade.pnl), 0);
  if (daily <= -(account.walletBalance * settings.dailyLossLimitPct) / 100) {
    const next = { ...settings, botStatus: "paused" as const, autoTrading: false };
    writeSettings(next);
    log("warning", "Daily loss limit reached. Automatic entries were paused.");
    throw new HttpError(409, "Daily loss limit reached. Automatic entries are paused.");
  }
  if (account.availableMargin <= 0) {
    throw new HttpError(409, "Binance reports no available margin.");
  }
  return {
    walletBalance: account.walletBalance,
    availableMargin: account.availableMargin,
  };
}

function log(
  level: "info" | "warning" | "error" | "trade",
  message: string,
): void {
  const clean = message
    .replace(/(?:api[_ -]?key|secret|signature|token)[=: ]+[^\s,;]+/gi, "[redacted]")
    .slice(0, 300);
  run("INSERT INTO logs(level,message,created_at) VALUES (?,?,?)", [
    level,
    clean,
    new Date().toISOString(),
  ]);
}

function saveOrder(symbol: string, order: ExchangeOrder, side: string, type: string): void {
  run(
    `INSERT INTO orders(symbol,exchange_order_id,side,type,status,quantity,price,payload_json,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    [
      symbol,
      String(order.orderId),
      side,
      type,
      order.status,
      Number(order.executedQty ?? order.origQty ?? 0),
      Number(order.avgPrice ?? order.price ?? 0),
      JSON.stringify(order),
      new Date().toISOString(),
    ],
  );
}

function normalizeAlgoOrder(order: ExchangeAlgoOrder, stored = false): ExchangeOrder {
  return {
    orderId: stored ? `algo:${order.algoId}` : order.algoId,
    status: order.algoStatus,
    executedQty: order.actualQty,
    avgPrice: order.actualPrice,
    origQty: order.quantity,
    updateTime: order.updateTime,
    symbol: order.symbol,
    side: order.side,
    type: order.orderType,
    stopPrice: order.triggerPrice,
    activatePrice: order.activatePrice,
    callbackRate: order.callbackRate,
    positionSide: order.positionSide,
    closePosition: order.closePosition,
    reduceOnly: order.reduceOnly,
  };
}

function storedAlgoId(value: string | number): string | null {
  const text = String(value);
  return text.startsWith("algo:") ? text.slice(5) : null;
}

async function queryAlgoOrder(
  credentials: NonNullable<ReturnType<typeof getSavedCredentials>>,
  symbol: string,
  algoIdOrClientId: string | number,
): Promise<ExchangeAlgoOrder> {
  const key = /^\d+$/.test(String(algoIdOrClientId)) ? "algoId" : "clientAlgoId";
  return futuresRequest<ExchangeAlgoOrder>(credentials, "GET", "/fapi/v1/algoOrder", {
    symbol,
    [key]: String(algoIdOrClientId),
  });
}

async function openAlgoOrders(
  credentials: NonNullable<ReturnType<typeof getSavedCredentials>>,
  symbol?: string,
): Promise<ExchangeAlgoOrder[]> {
  return futuresRequest<ExchangeAlgoOrder[]>(credentials, "GET", "/fapi/v1/openAlgoOrders", {
    algoType: "CONDITIONAL",
    ...(symbol ? { symbol } : {}),
  });
}

async function placeAlgoOrder(
  credentials: NonNullable<ReturnType<typeof getSavedCredentials>>,
  values: Record<string, string | number | boolean>,
): Promise<ExchangeAlgoOrder> {
  const clientAlgoId = `smc_${randomUUID().replaceAll("-", "").slice(0, 28)}`;
  let result: ExchangeAlgoOrder;
  try {
    result = await futuresRequest<ExchangeAlgoOrder>(
      credentials,
      "POST",
      "/fapi/v1/algoOrder",
      { algoType: "CONDITIONAL", ...values, clientAlgoId },
    );
  } catch (error) {
    if (error instanceof HttpError && error.status < 500 && error.status !== 408) throw error;
    // A timeout after submission is ambiguous. Query Binance by the idempotency key;
    // never blindly repeat a conditional-order POST.
    try {
      result = await queryAlgoOrder(credentials, String(values.symbol), clientAlgoId);
    } catch {
      throw new HttpError(
        502,
        `Binance did not confirm the conditional order; its status remains uncertain. ${publicError(error)}`,
      );
    }
  }
  if (!Number.isSafeInteger(Number(result.algoId)) || Number(result.algoId) <= 0) {
    throw new HttpError(502, "Binance did not return a valid conditional Algo Order ID.");
  }
  let verified: ExchangeAlgoOrder;
  try {
    verified = await queryAlgoOrder(credentials, result.symbol || String(values.symbol), result.algoId);
  } catch {
    throw new HttpError(502, "Binance accepted an Algo Order request, but its status could not be verified.");
  }
  if (!["NEW", "WORKING"].includes(String(verified.algoStatus).toUpperCase())) {
    throw new HttpError(
      502,
      `Binance Algo Order ${verified.algoId} is ${verified.algoStatus || "not active"}; protection was not confirmed.`,
    );
  }
  return verified;
}

async function placeRegularOrder(
  credentials: NonNullable<ReturnType<typeof getSavedCredentials>>,
  values: Record<string, string | number | boolean>,
): Promise<ExchangeOrder> {
  const clientOrderId = String(values.newClientOrderId ?? "");
  try {
    return await futuresRequest<ExchangeOrder>(credentials, "POST", "/fapi/v1/order", values);
  } catch (error) {
    if (error instanceof HttpError && error.status < 500 && error.status !== 408) throw error;
    if (!clientOrderId) throw error;
    try {
      return await futuresRequest<ExchangeOrder>(credentials, "GET", "/fapi/v1/order", {
        symbol: String(values.symbol),
        origClientOrderId: clientOrderId,
      });
    } catch {
      throw new HttpError(
        502,
        `Binance entry/close order status is uncertain after the request failed; it was not repeated. ${publicError(error)}`,
      );
    }
  }
}

async function queryStoredOrder(
  credentials: NonNullable<ReturnType<typeof getSavedCredentials>>,
  symbol: string,
  id: string | number,
): Promise<ExchangeOrder> {
  const algoId = storedAlgoId(id);
  if (algoId) {
    return normalizeAlgoOrder(await queryAlgoOrder(credentials, symbol, algoId), true);
  }
  return futuresRequest<ExchangeOrder>(credentials, "GET", "/fapi/v1/order", {
    symbol,
    orderId: String(id),
  });
}

async function queryStoredOrderState(
  credentials: NonNullable<ReturnType<typeof getSavedCredentials>>,
  symbol: string,
  id: string | number,
): Promise<ExchangeOrder> {
  const algoId = storedAlgoId(id);
  if (!algoId) {
    return futuresRequest<ExchangeOrder>(credentials, "GET", "/fapi/v1/order", {
      symbol,
      orderId: String(id),
    });
  }
  const algo = await queryAlgoOrder(credentials, symbol, algoId);
  if (String(algo.algoStatus).toUpperCase() === "FINISHED" && algo.actualOrderId) {
    return futuresRequest<ExchangeOrder>(credentials, "GET", "/fapi/v1/order", {
      symbol,
      orderId: algo.actualOrderId,
    });
  }
  return normalizeAlgoOrder(algo, true);
}

async function cancelStoredOrder(
  credentials: NonNullable<ReturnType<typeof getSavedCredentials>>,
  symbol: string,
  id: string | number,
): Promise<void> {
  const algoId = storedAlgoId(id);
  if (algoId) {
    await futuresRequest(credentials, "DELETE", "/fapi/v1/algoOrder", { symbol, algoId });
    return;
  }
  await futuresRequest(credentials, "DELETE", "/fapi/v1/order", { symbol, orderId: String(id) });
}

async function activeConditionalOrders(
  credentials: NonNullable<ReturnType<typeof getSavedCredentials>>,
  symbol: string,
): Promise<ExchangeOrder[]> {
  const [regular, algo] = await Promise.all([
    futuresRequest<ExchangeOrder[]>(credentials, "GET", "/fapi/v1/openOrders", { symbol }),
    openAlgoOrders(credentials, symbol),
  ]);
  return [...regular, ...algo.map((order) => normalizeAlgoOrder(order, true))];
}

function saveAlgoOrder(order: ExchangeAlgoOrder): void {
  saveOrder(order.symbol, normalizeAlgoOrder(order, true), order.side, `ALGO_${order.orderType}`);
}

async function confirmedEntryPrice(
  credentials: NonNullable<ReturnType<typeof getSavedCredentials>>,
  symbol: string,
  order: ExchangeOrder,
): Promise<number> {
  const filled = Number(order.executedQty ?? 0);
  const direct = Number(order.avgPrice ?? 0);
  const quote = Number(order.cumQuote ?? 0);
  if (filled > 0 && Number.isFinite(direct) && direct > 0) return direct;
  if (filled > 0 && Number.isFinite(quote) && quote > 0) return quote / filled;
  const details = await futuresRequest<ExchangeOrder>(credentials, "GET", "/fapi/v1/order", {
    symbol,
    orderId: String(order.orderId),
  });
  const detailPrice = Number(details.avgPrice ?? 0);
  const detailQuote = Number(details.cumQuote ?? 0);
  const detailFilled = Number(details.executedQty ?? filled);
  if (detailFilled > 0 && Number.isFinite(detailPrice) && detailPrice > 0) return detailPrice;
  if (detailFilled > 0 && Number.isFinite(detailQuote) && detailQuote > 0) {
    return detailQuote / detailFilled;
  }
  throw new HttpError(502, "Binance reported an executed entry but did not confirm its average fill price.");
}

interface ProtectionRecordInput {
  symbol: string;
  direction: "LONG" | "SHORT";
  entryOrderId: number | string;
  entryPrice: number;
  stopLoss: number;
  takeProfits: number[];
  stopOrderId?: number | string | null;
  tpOrderIds?: Array<number | string | null>;
  protectedQuantity: number;
}

function saveProtectionRecord(input: ProtectionRecordInput): void {
  const now = new Date().toISOString();
  const ids = input.tpOrderIds ?? [];
  run(
    `INSERT INTO trade_protection
      (symbol,direction,entry_order_id,entry_price,stop_loss,tp1_price,tp2_price,tp3_price,
       stop_order_id,tp1_order_id,tp2_order_id,tp3_order_id,protected_quantity,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(entry_order_id) DO UPDATE SET
       entry_price=excluded.entry_price,stop_loss=excluded.stop_loss,
       tp1_price=excluded.tp1_price,tp2_price=excluded.tp2_price,tp3_price=excluded.tp3_price,
       stop_order_id=COALESCE(excluded.stop_order_id,trade_protection.stop_order_id),
       tp1_order_id=COALESCE(excluded.tp1_order_id,trade_protection.tp1_order_id),
       tp2_order_id=COALESCE(excluded.tp2_order_id,trade_protection.tp2_order_id),
       tp3_order_id=COALESCE(excluded.tp3_order_id,trade_protection.tp3_order_id),
       protected_quantity=MAX(excluded.protected_quantity,trade_protection.protected_quantity),
       updated_at=excluded.updated_at`,
    [
      input.symbol,
      input.direction,
      String(input.entryOrderId),
      input.entryPrice,
      input.stopLoss,
      input.takeProfits[0] ?? null,
      input.takeProfits[1] ?? null,
      input.takeProfits[2] ?? null,
      input.stopOrderId == null ? null : String(input.stopOrderId),
      ids[0] == null ? null : String(ids[0]),
      ids[1] == null ? null : String(ids[1]),
      ids[2] == null ? null : String(ids[2]),
      input.protectedQuantity,
      now,
    ],
  );
  const settings = readSettings();
  run(
    `INSERT OR IGNORE INTO trade_management
      (entry_order_id,symbol,direction,auto_break_even,trailing_enabled,
       trailing_activation,trailing_callback_rate,updated_at)
     VALUES (?,?,?,?,?,?,?,?)`,
    [
      String(input.entryOrderId),
      input.symbol,
      input.direction,
      1,
      settings.trailingStopEnabled ? 1 : 0,
      settings.trailingActivation,
      settings.trailingStopDistancePct,
      now,
    ],
  );
}

export async function executeSignal(signal: SignalRecord): Promise<void> {
  const settings = readSettings();
  tradingGate(settings);
  const credentials = getSavedCredentials();
  if (!credentials) throw new HttpError(409, "Connect Binance API credentials before automatic trading.");
  const account = await checkRiskGuards(settings, signal.symbol);
  const distance = Math.abs(signal.entry - signal.stopLoss);
  if (!Number.isFinite(distance) || distance <= 0 || signal.status !== "accepted") {
    throw new HttpError(400, "Signal is not valid for execution.");
  }

  const filters = await exchangeFilters(signal.symbol, true);
  const riskAmount = (account.walletBalance * settings.riskPerTradePct) / 100;
  const riskQuantity = riskAmount / distance;
  const maxNotionalQuantity =
    (account.availableMargin * settings.leverage * 0.9) / signal.entry;
  const quantity = Number(
    formatStep(Math.min(riskQuantity, maxNotionalQuantity), filters.stepSize),
  );
  if (quantity < filters.minQty || quantity > filters.maxQty || quantity * signal.entry < filters.minNotional) {
    throw new HttpError(409, `Calculated size for ${signal.symbol} is below Binance's minimum quantity or notional.`);
  }

  try {
    await futuresRequest(credentials, "POST", "/fapi/v1/leverage", {
      symbol: signal.symbol,
      leverage: settings.leverage,
    });
    try {
      await futuresRequest(credentials, "POST", "/fapi/v1/marginType", {
        symbol: signal.symbol,
        marginType: settings.marginMode,
      });
    } catch (error) {
      if (!(error instanceof HttpError) || !/no need to change margin type/i.test(error.message)) {
        throw error;
      }
    }

    const dualMode = await futuresRequest<{ dualSidePosition: boolean }>(
      credentials,
      "GET",
      "/fapi/v1/positionSide/dual",
    );
    const side = signal.direction === "LONG" ? "BUY" : "SELL";
    const exitSide = signal.direction === "LONG" ? "SELL" : "BUY";
    const entryOrder = await placeRegularOrder(credentials, {
        symbol: signal.symbol,
        side,
        type: "MARKET",
        quantity: formatStep(quantity, filters.stepSize),
        ...(dualMode.dualSidePosition ? { positionSide: signal.direction } : {}),
        newOrderRespType: "RESULT",
        newClientOrderId: `smc_${signal.id}_${Date.now()}`.slice(0, 36),
      });
    saveOrder(signal.symbol, entryOrder, side, "MARKET");
    if (!Number.isSafeInteger(Number(entryOrder.orderId)) || Number(entryOrder.orderId) <= 0) {
      throw new HttpError(502, "Binance did not confirm the automatic entry with an order ID.");
    }
    const filledQuantity = Number(entryOrder.executedQty ?? 0);
    if (!Number.isFinite(filledQuantity) || filledQuantity <= 0) {
      throw new HttpError(502, "Binance accepted the order but reported no executed quantity.");
    }
    const averagePrice = await confirmedEntryPrice(credentials, signal.symbol, entryOrder);

    run(
      `INSERT INTO trade_history(symbol,direction,status,entry,exit,quantity,leverage,pnl,exchange_order_id,origin,created_at)
       VALUES (?,?, 'open', ?, NULL, ?, ?, 0, ?, 'automatic', ?)`,
      [
        signal.symbol,
        signal.direction,
        averagePrice,
        filledQuantity,
        settings.leverage,
        String(entryOrder.orderId),
        new Date().toISOString(),
      ],
    );
    run("UPDATE signals SET status = 'open' WHERE id = ?", [signal.id]);

    let stopAlgo: ExchangeAlgoOrder;
    try {
      stopAlgo = await placeAlgoOrder(credentials, {
        symbol: signal.symbol,
        side: exitSide,
        type: "STOP_MARKET",
        triggerPrice: formatPrice(signal.stopLoss, filters.tickSize),
        closePosition: true,
        ...(dualMode.dualSidePosition ? { positionSide: signal.direction } : {}),
        workingType: "MARK_PRICE",
      });
    } catch (error) {
      const closeError = await closeExchangePosition(signal.symbol, signal.direction)
        .then(() => "")
        .catch((closeFailure) => publicError(closeFailure));
      throw new HttpError(
        502,
        closeError
          ? `Protective stop could not be placed and the emergency close was not confirmed: ${closeError}`
          : `Protective stop could not be placed; Binance confirmed an emergency close. ${publicError(error)}`,
      );
    }
    saveAlgoOrder(stopAlgo!);

    const partialOne = Number(formatStep(filledQuantity / 3, filters.stepSize));
    const partialTwo = Number(formatStep(filledQuantity / 3, filters.stepSize));
    const partialThree = Number(
      (filledQuantity - partialOne - partialTwo).toFixed(decimalPlaces(filters.stepSize)),
    );
    const partials = [partialOne, partialTwo, partialThree];
    let takeProfitPlaced = false;
    const tpOrderIds: Array<number | string | null> = [null, null, null];
    for (let index = 0; index < 3; index += 1) {
      const part = partials[index]!;
      if (part < filters.minQty) continue;
      const target = signal.takeProfits[index];
      if (!target || !Number.isFinite(target)) continue;
      try {
        const tp = await placeAlgoOrder(credentials, {
          symbol: signal.symbol,
          side: exitSide,
          type: "TAKE_PROFIT_MARKET",
          triggerPrice: formatPrice(target, filters.tickSize),
          quantity: formatStep(part, filters.stepSize),
          ...(dualMode.dualSidePosition
            ? { positionSide: signal.direction }
            : { reduceOnly: true }),
          workingType: "MARK_PRICE",
        });
        saveAlgoOrder(tp);
        tpOrderIds[index] = `algo:${tp.algoId}`;
        takeProfitPlaced = true;
      } catch (error) {
        log("warning", `Position opened for ${signal.symbol}; TP${index + 1} was rejected. Protective SL remains active.`);
      }
    }
    if (!takeProfitPlaced) {
      log("warning", `Position opened for ${signal.symbol}; Binance minimum quantity prevented TP1–TP3 placement. Protective SL remains active.`);
    }
    saveProtectionRecord({
      symbol: signal.symbol,
      direction: signal.direction,
      entryOrderId: entryOrder.orderId,
      entryPrice: averagePrice,
      stopLoss: signal.stopLoss,
      takeProfits: signal.takeProfits,
      stopOrderId: `algo:${stopAlgo!.algoId}`,
      tpOrderIds,
      protectedQuantity: filledQuantity,
    });
    log("trade", `Opened ${signal.direction} ${signal.symbol}; Binance confirmed the protective stop.`);
  } catch (error) {
    const latest = readSettings();
    if (error instanceof HttpError && /protective stop|no executed quantity/i.test(error.message)) {
      const next = { ...latest, botStatus: "emergency" as const, autoTrading: false };
      log("error", `Emergency halt for ${signal.symbol}: protective order confirmation failed. Review the open exchange position immediately.`);
      writeSettings(next);
    } else {
      // A rejected entry is recorded and retried on a later cycle; it does not disable automation.
      log("error", `Automatic entry for ${signal.symbol} failed: ${publicError(error)}`);
    }
    throw error;
  }
}

export interface ManualOrderInput {
  symbol: string;
  direction: "LONG" | "SHORT";
  orderType: "MARKET" | "LIMIT";
  sizeMode: "quantity" | "risk";
  quantity?: number;
  riskPercent?: number;
  limitPrice?: number;
  leverage: number;
  marginMode: "ISOLATED" | "CROSSED";
  stopLoss: number;
  takeProfits: number[];
}

export async function submitManualOrder(input: ManualOrderInput): Promise<{
  success: boolean;
  submitted: boolean;
  executed: boolean;
  orderId: number;
  status: string;
  executedQuantity: number;
  message: string;
}> {
  const settings = readSettings();
  if (settings.environment === "real" &&
      (!config.enableLiveTrading || !settings.liveTradingEnabled)) {
    throw new HttpError(403, "Real trading is locked by the deployment or account safety setting.");
  }
  const credentials = getSavedCredentials();
  if (!credentials) throw new HttpError(409, "Connect your Binance credentials before placing a manual order.");
  if (credentials.environment !== settings.environment) {
    throw new HttpError(409, "The Binance API connection does not match your selected environment.");
  }

  const account = await syncAccount();
  if (!account.connected || account.availableMargin === null || account.walletBalance === null) {
    throw new HttpError(409, "Binance did not return an available balance.");
  }
  if (account.positions.some((position) => position.symbol === input.symbol)) {
    throw new HttpError(409, `A position already exists for ${input.symbol}; reconcile or close it before adding another.`);
  }
  const expectedSide = input.direction === "LONG" ? "BUY" : "SELL";
  const pendingOrders = await futuresRequest<ExchangeOrder[]>(
    credentials,
    "GET",
    "/fapi/v1/openOrders",
    { symbol: input.symbol },
  );
  if (pendingOrders.some((order) =>
    order.type === "LIMIT" &&
    order.side === expectedSide &&
    (order.status === "NEW" || order.status === "PARTIALLY_FILLED") &&
    order.reduceOnly !== true &&
    order.reduceOnly !== "true",
  )) {
    throw new HttpError(409, `A pending ${input.direction} entry order already exists for ${input.symbol}.`);
  }
  const filters = await exchangeFilters(input.symbol, input.orderType === "MARKET");
  const marketFilters = input.orderType === "MARKET"
    ? filters
    : await exchangeFilters(input.symbol, true);
  const ticker = await publicFuturesRequest<{ price: string }>(
    settings.environment,
    `/fapi/v1/ticker/price?symbol=${encodeURIComponent(input.symbol)}`,
  );
  const referencePrice = input.orderType === "LIMIT" ? Number(input.limitPrice) : Number(ticker.price);
  if (!Number.isFinite(referencePrice) || referencePrice <= 0) {
    throw new HttpError(502, `Binance returned an invalid reference price for ${input.symbol}.`);
  }
  if (referencePrice < filters.minPrice || referencePrice > filters.maxPrice) {
    throw new HttpError(400, `Price is outside Binance's PRICE_FILTER range for ${input.symbol}.`);
  }
  const stopLoss = Number(formatPrice(input.stopLoss, filters.tickSize));
  if (stopLoss < filters.minPrice || stopLoss > filters.maxPrice) {
    throw new HttpError(400, `Stop Loss is outside Binance's PRICE_FILTER range for ${input.symbol}.`);
  }
  if ((input.direction === "LONG" && stopLoss >= referencePrice) ||
      (input.direction === "SHORT" && stopLoss <= referencePrice)) {
    throw new HttpError(400, "Stop Loss must be below the entry price for LONG and above it for SHORT.");
  }
  const targets = input.takeProfits.map((target) => Number(formatPrice(target, filters.tickSize)));
  if (targets.some((target) => target < filters.minPrice || target > filters.maxPrice)) {
    throw new HttpError(400, `A Take Profit is outside Binance's PRICE_FILTER range for ${input.symbol}.`);
  }
  if (targets.some((target) =>
    input.direction === "LONG" ? target <= referencePrice : target >= referencePrice,
  )) {
    throw new HttpError(400, "Take Profit levels must be beyond the entry in the trade direction.");
  }

  const riskDistance = Math.abs(referencePrice - stopLoss);
  const rawQuantity = input.sizeMode === "risk"
    ? (account.walletBalance * Number(input.riskPercent) / 100) / riskDistance
    : Number(input.quantity);
  const quantity = Number(formatStep(rawQuantity, filters.stepSize));
  if (!Number.isFinite(quantity) || quantity < filters.minQty || quantity > filters.maxQty) {
    throw new HttpError(400, `Quantity does not meet Binance's LOT_SIZE / MARKET_LOT_SIZE filters for ${input.symbol}.`);
  }
  const notional = quantity * referencePrice;
  if (notional < filters.minNotional) {
    throw new HttpError(400, `Order notional ${notional.toFixed(4)} USDT is below Binance's ${filters.minNotional} USDT minimum.`);
  }
  const requiredMargin = notional / input.leverage;
  if (requiredMargin > account.availableMargin * 0.98) {
    throw new HttpError(409, "The order exceeds available margin after the safety reserve.");
  }

  await futuresRequest(credentials, "POST", "/fapi/v1/leverage", {
    symbol: input.symbol,
    leverage: input.leverage,
  });
  try {
    await futuresRequest(credentials, "POST", "/fapi/v1/marginType", {
      symbol: input.symbol,
      marginType: input.marginMode,
    });
  } catch (error) {
    if (!(error instanceof HttpError) || !/no need to change margin type/i.test(error.message)) {
      throw error;
    }
  }
  const dualMode = await futuresRequest<{ dualSidePosition: boolean }>(
    credentials,
    "GET",
    "/fapi/v1/positionSide/dual",
  );
  const side = input.direction === "LONG" ? "BUY" : "SELL";
  const clientId = `manual_${randomUUID().replaceAll("-", "").slice(0, 25)}`;
  const orderParams: Record<string, string | number | boolean> = {
    symbol: input.symbol,
    side,
    type: input.orderType,
    quantity: formatStep(quantity, filters.stepSize),
    newClientOrderId: clientId,
    ...(dualMode.dualSidePosition ? { positionSide: input.direction } : {}),
    ...(input.orderType === "LIMIT"
      ? { price: formatPrice(referencePrice, filters.tickSize), timeInForce: "GTC" }
      : { newOrderRespType: "RESULT" }),
  };
  const order = await placeRegularOrder(credentials, orderParams);
  const orderId = Number(order.orderId);
  if (!Number.isSafeInteger(orderId) || orderId <= 0) {
    throw new HttpError(502, "Binance did not confirm the manual order with an order ID.");
  }
  saveOrder(input.symbol, order, side, `MANUAL_${input.orderType}`);
  const filled = Number(order.executedQty ?? 0);
  let fillPrice = referencePrice;
  let stopOrderId: number | string | null = null;
  const tpOrderIds: Array<number | string | null> = [null, null, null];
  if (filled > 0) {
    try {
      fillPrice = await confirmedEntryPrice(credentials, input.symbol, order);
    } catch (error) {
      const closeError = await closeExchangePosition(input.symbol, input.direction)
        .then(() => "")
        .catch((closeFailure) => publicError(closeFailure));
      throw new HttpError(
        502,
        closeError
          ? `Entry fill price could not be verified; emergency close also failed: ${closeError}`
          : `Entry fill price could not be verified; the position was emergency-closed. ${publicError(error)}`,
      );
    }
    run(
      `INSERT INTO trade_history(symbol,direction,status,entry,exit,quantity,leverage,pnl,exchange_order_id,origin,created_at)
       VALUES (?,?,'open',?,NULL,?,?,0,?,'manual',?)`,
      [
        input.symbol,
        input.direction,
        fillPrice,
        filled,
        input.leverage,
        String(orderId),
        new Date().toISOString(),
      ],
    );
    const exitSide = input.direction === "LONG" ? "SELL" : "BUY";
    try {
      const stop = await placeAlgoOrder(credentials, {
        symbol: input.symbol,
        side: exitSide,
        type: "STOP_MARKET",
        triggerPrice: formatPrice(stopLoss, filters.tickSize),
        closePosition: true,
        workingType: "MARK_PRICE",
        ...(dualMode.dualSidePosition ? { positionSide: input.direction } : {}),
      });
      saveAlgoOrder(stop);
      stopOrderId = `algo:${stop.algoId}`;
    } catch (error) {
      const closeError = await closeExchangePosition(input.symbol, input.direction)
        .then(() => "")
        .catch((closeFailure) => publicError(closeFailure));
      log("error", `Manual ${input.symbol} protection failed; emergency close ${closeError ? "also failed" : "was confirmed"}.`);
      throw new HttpError(
        502,
        closeError
          ? `Protective Stop Loss failed and the emergency close could not be confirmed: ${closeError}`
          : `Protective Stop Loss failed; Binance confirmed an emergency close. ${publicError(error)}`,
      );
    }
    const partial = Number(formatStep(filled / Math.max(targets.length, 1), marketFilters.stepSize));
    for (let index = 0; index < targets.length; index += 1) {
      const targetQty = index === targets.length - 1
        ? Number(formatStep(filled - partial * index, marketFilters.stepSize))
        : partial;
      if (targetQty < marketFilters.minQty || targetQty * targets[index]! < marketFilters.minNotional) continue;
      try {
        const targetOrder = await placeAlgoOrder(credentials, {
          symbol: input.symbol,
          side: exitSide,
          type: "TAKE_PROFIT_MARKET",
          triggerPrice: formatPrice(targets[index]!, filters.tickSize),
          quantity: formatStep(targetQty, marketFilters.stepSize),
          ...(dualMode.dualSidePosition ? { positionSide: input.direction } : { reduceOnly: true }),
          workingType: "MARK_PRICE",
        });
        saveAlgoOrder(targetOrder);
        tpOrderIds[index] = `algo:${targetOrder.algoId}`;
      } catch (error) {
        log("warning", `Manual position ${input.symbol} is protected by its Stop Loss; TP${index + 1} was not accepted by Binance.`);
      }
    }
  }
  saveProtectionRecord({
    symbol: input.symbol,
    direction: input.direction,
    entryOrderId: orderId,
    entryPrice: fillPrice,
    stopLoss,
    takeProfits: targets,
    stopOrderId,
    tpOrderIds,
    protectedQuantity: filled,
  });
  const executed = filled > 0;
  return {
    success: executed,
    submitted: true,
    executed,
    orderId,
    status: order.status,
    executedQuantity: filled,
    message: executed
      ? `Binance confirmed ${filled} ${input.symbol} contracts executed. Protective Stop Loss was confirmed.`
      : `Binance confirmed order ${orderId} as ${order.status}; no execution is reported yet.`,
  };
}

function publicError(error: unknown): string {
  return error instanceof HttpError
    ? error.message
    : "Exchange operation failed. Review Binance status and the server logs.";
}

export async function closeExchangePosition(
  symbol: string,
  direction?: "LONG" | "SHORT",
): Promise<{
  success: boolean;
  message: string;
  orderId: number | null;
}> {
  return withPositionLock(`${symbol}:${direction ?? "ALL"}`, async () => {
  const credentials = getSavedCredentials();
  if (!credentials) throw new HttpError(409, "Binance API is not connected.");
  const initialAccount = await syncAccount();
  const positions = initialAccount.positions.filter(
    (item) => item.symbol === symbol && (!direction || item.direction === direction),
  );
  if (!positions.length) {
    return { success: true, message: `Binance confirms ${symbol} has no open position to close.`, orderId: null };
  }
  const filters = await exchangeFilters(symbol, true);
  const mode = await futuresRequest<{ dualSidePosition: boolean }>(
    credentials,
    "GET",
    "/fapi/v1/positionSide/dual",
  );
  let finalOrderId: number | null = null;
  for (const initialPosition of positions) {
    const closeDirection = initialPosition.direction;
    const side = closeDirection === "LONG" ? "SELL" : "BUY";
    const samePosition = (order: ExchangeOrder) =>
      !mode.dualSidePosition ||
      order.positionSide === closeDirection ||
      order.positionSide === "BOTH";
    const active = await activeConditionalOrders(credentials, symbol);
    const conflicting = active.filter((order) =>
      samePosition(order) &&
      order.side === side &&
      (
        order.reduceOnly === true ||
        order.reduceOnly === "true" ||
        /TAKE_PROFIT|TRAILING_STOP/.test(String(order.type))
      ),
    );
    for (const order of conflicting) {
      await cancelStoredOrder(credentials, symbol, order.orderId).catch(() => undefined);
    }
    const afterCancel = await activeConditionalOrders(credentials, symbol);
    if (afterCancel.some((order) =>
      samePosition(order) &&
      order.side === side &&
      (
        order.reduceOnly === true ||
        order.reduceOnly === "true" ||
        /TAKE_PROFIT|TRAILING_STOP/.test(String(order.type))
      ),
    )) {
      throw new HttpError(
        502,
        `Binance still shows a reduce-only close order for ${symbol} ${closeDirection}; no duplicate market close was sent.`,
      );
    }

    let confirmedFill = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const currentAccount = await syncAccount();
      const current = currentAccount.positions.find(
        (item) => item.symbol === symbol && item.direction === closeDirection,
      );
      if (!current) {
        confirmedFill = true;
        break;
      }
      const quantity = Number(formatStep(current.quantity, filters.stepSize));
      if (quantity < filters.minQty) {
        throw new HttpError(502, `Binance position quantity for ${symbol} is below its close step; remaining exposure is not confirmed closed.`);
      }
      const result = await placeRegularOrder(credentials, {
        symbol,
        side,
        type: "MARKET",
        quantity: formatStep(quantity, filters.stepSize),
        ...(mode.dualSidePosition ? { positionSide: closeDirection } : { reduceOnly: true }),
        newOrderRespType: "RESULT",
        newClientOrderId: `close_${randomUUID().replaceAll("-", "").slice(0, 25)}`,
      });
      const executedQuantity = Number(result.executedQty ?? 0);
      if (!Number.isSafeInteger(Number(result.orderId)) || Number(result.orderId) <= 0 || executedQuantity <= 0) {
        throw new HttpError(502, `Binance has not confirmed an executed close for ${symbol} ${closeDirection}.`);
      }
      finalOrderId = Number(result.orderId);
      saveOrder(symbol, result, side, "MARKET_CLOSE");
      const price = await confirmedEntryPrice(credentials, symbol, result);
      const pnl = closeDirection === "LONG"
        ? (price - current.entryPrice) * executedQuantity
        : (current.entryPrice - price) * executedQuantity;
      const trade = first<{ id: number }>(
        "SELECT id FROM trade_history WHERE symbol = ? AND direction = ? AND status = 'open' ORDER BY id DESC LIMIT 1",
        [symbol, closeDirection],
      );
      if (trade) {
        run(
          "UPDATE trade_history SET pnl = pnl + ?, exit = ? WHERE id = ?",
          [pnl, price, trade.id],
        );
      }
      const afterFill = await syncAccount();
      const remaining = afterFill.positions.find(
        (item) => item.symbol === symbol && item.direction === closeDirection,
      );
      if (!remaining) {
        confirmedFill = true;
        break;
      }
    }
    const finalAccount = await syncAccount();
    const remaining = finalAccount.positions.find(
      (item) => item.symbol === symbol && item.direction === closeDirection,
    );
    if (remaining || !confirmedFill) {
      throw new HttpError(
        502,
        `Binance still reports ${remaining?.quantity ?? "unknown"} ${symbol} ${closeDirection} exposure after close attempts; it is not marked closed.`,
      );
    }
    const remainingOrders = await activeConditionalOrders(credentials, symbol);
    const obsolete = remainingOrders.filter((order) =>
      samePosition(order) &&
      (
        order.closePosition === true ||
        order.closePosition === "true" ||
        /STOP|TAKE_PROFIT|TRAILING_STOP/.test(String(order.type)) ||
        order.reduceOnly === true ||
        order.reduceOnly === "true"
      ),
    );
    for (const order of obsolete) {
      await cancelStoredOrder(credentials, symbol, order.orderId).catch(() => undefined);
    }
    const trade = first<{ id: number }>(
      "SELECT id FROM trade_history WHERE symbol = ? AND direction = ? AND status = 'open' ORDER BY id DESC LIMIT 1",
      [symbol, closeDirection],
    );
    if (trade) run(
      "UPDATE trade_history SET status = 'closed', closed_at = ? WHERE id = ?",
      [new Date().toISOString(), trade.id],
    );
    run("UPDATE signals SET status = 'closed' WHERE symbol = ? AND direction = ? AND status = 'open'", [
      symbol,
      closeDirection,
    ]);
  }
  await syncAccount();
  log("trade", `Binance confirmed a close execution for ${symbol}.`);
  return {
    success: true,
    message: `Binance confirms ${symbol} ${direction ?? "position"} exposure is closed.`,
    orderId: finalOrderId,
  };
  });
}

export async function closePositionPartially(
  symbol: string,
  direction: "LONG" | "SHORT",
  amount: { percentage?: number; quantity?: number },
): Promise<{ success: true; orderId: number; executedQuantity: number; remainingQuantity: number }> {
  return withPositionLock(`${symbol}:${direction}`, async () => {
    const credentials = getSavedCredentials();
    if (!credentials) throw new HttpError(409, "Binance API is not connected.");
    const account = await syncAccount();
    const position = account.positions.find((item) =>
      item.symbol === symbol && item.direction === direction,
    );
    if (!position) throw new HttpError(409, `No ${direction} position exists for ${symbol}.`);
    const filters = await exchangeFilters(symbol, true);
    const quantity = Number(formatStep(
      amount.quantity ?? position.quantity * Number(amount.percentage) / 100,
      filters.stepSize,
    ));
    if (
      !Number.isFinite(quantity) ||
      quantity < filters.minQty ||
      quantity > position.quantity - Number(filters.stepSize) ||
      quantity * position.markPrice < filters.minNotional
    ) {
      throw new HttpError(400, `Partial-close quantity must meet Binance filters and remain smaller than the live ${symbol} position.`);
    }
    const mode = await futuresRequest<{ dualSidePosition: boolean }>(
      credentials,
      "GET",
      "/fapi/v1/positionSide/dual",
    );
    const side = direction === "LONG" ? "SELL" : "BUY";
    const matchesDirection = (order: ExchangeOrder) =>
      !mode.dualSidePosition || order.positionSide === direction || order.positionSide === "BOTH";
    const open = await activeConditionalOrders(credentials, symbol);
    const replaceable = open.filter((order) =>
      matchesDirection(order) &&
      order.side === side &&
      (/TAKE_PROFIT|TRAILING_STOP/.test(String(order.type)) ||
        order.reduceOnly === true ||
        order.reduceOnly === "true"),
    );
    for (const order of replaceable) {
      await cancelStoredOrder(credentials, symbol, order.orderId).catch(() => undefined);
    }
    const afterCancel = await activeConditionalOrders(credentials, symbol);
    if (replaceable.some((old) => afterCancel.some((now) => String(now.orderId) === String(old.orderId)))) {
      throw new HttpError(502, `Binance still shows an old partial-exit order for ${symbol}; no close order was sent.`);
    }
    const result = await placeRegularOrder(credentials, {
      symbol,
      side,
      type: "MARKET",
      quantity: formatStep(quantity, filters.stepSize),
      ...(mode.dualSidePosition ? { positionSide: direction } : { reduceOnly: true }),
      newOrderRespType: "RESULT",
      newClientOrderId: `partial_${randomUUID().replaceAll("-", "").slice(0, 24)}`,
    });
    const executedQuantity = Number(result.executedQty ?? 0);
    const orderId = Number(result.orderId);
    if (!Number.isSafeInteger(orderId) || orderId <= 0 || executedQuantity <= 0) {
      throw new HttpError(502, `Binance did not confirm a partial close for ${symbol} ${direction}.`);
    }
    saveOrder(symbol, result, side, "MARKET_PARTIAL_CLOSE");
    const fillPrice = await confirmedEntryPrice(credentials, symbol, result);
    const realized = direction === "LONG"
      ? (fillPrice - position.entryPrice) * executedQuantity
      : (position.entryPrice - fillPrice) * executedQuantity;
    const trade = first<{ id: number }>(
      "SELECT id FROM trade_history WHERE symbol = ? AND direction = ? AND status = 'open' ORDER BY id DESC LIMIT 1",
      [symbol, direction],
    );
    if (trade) run("UPDATE trade_history SET pnl = pnl + ?, exit = ? WHERE id = ?", [
      realized,
      fillPrice,
      trade.id,
    ]);
    const after = await syncAccount();
    const remaining = after.positions.find((item) =>
      item.symbol === symbol && item.direction === direction,
    );
    if (remaining && remaining.quantity >= position.quantity - Number(filters.stepSize)) {
      throw new HttpError(502, `Binance accepted partial-close order ${orderId}, but the live remaining quantity did not decrease.`);
    }
    if (!remaining && trade) {
      run("UPDATE trade_history SET status = 'closed', closed_at = ? WHERE id = ?", [
        new Date().toISOString(),
        trade.id,
      ]);
    }
    if (remaining) {
      await maintainTradeProtection();
      const latest = await syncAccount();
      const protectedPosition = latest.positions.find((item) =>
        item.symbol === symbol && item.direction === direction,
      );
      const remainingOrders = await activeConditionalOrders(credentials, symbol);
      const stopIsActive = remainingOrders.some((order) =>
        matchesDirection(order) &&
        order.side === side &&
        order.type === "STOP_MARKET" &&
        (order.closePosition === true || order.closePosition === "true"),
      );
      if (protectedPosition && !stopIsActive) {
        throw new HttpError(502, `Partial close was confirmed, but the remaining ${symbol} position has no confirmed Stop Loss.`);
      }
      return {
        success: true,
        orderId,
        executedQuantity,
        remainingQuantity: protectedPosition?.quantity ?? 0,
      };
    }
    return { success: true, orderId, executedQuantity, remainingQuantity: 0 };
  });
}

export async function modifyPositionProtection(
  symbol: string,
  direction: "LONG" | "SHORT",
  stopLoss: number,
  takeProfits: number[],
): Promise<{ success: boolean; message: string }> {
  const credentials = getSavedCredentials();
  if (!credentials) throw new HttpError(409, "Binance API is not connected.");
  const account = await syncAccount();
  const position = account.positions.find(
    (item) => item.symbol === symbol && item.direction === direction,
  );
  if (!position) throw new HttpError(409, `No ${direction} position exists for ${symbol}.`);
  const filters = await exchangeFilters(symbol);
  const normalizedStop = Number(formatPrice(stopLoss, filters.tickSize));
  if (direction === "LONG" ? normalizedStop >= position.markPrice : normalizedStop <= position.markPrice) {
    throw new HttpError(400, "Stop Loss must remain on the protective side of the current mark price.");
  }
  const dualMode = await futuresRequest<{ dualSidePosition: boolean }>(
    credentials,
    "GET",
    "/fapi/v1/positionSide/dual",
  );
  const exitSide = direction === "LONG" ? "SELL" : "BUY";
  const open = await activeConditionalOrders(credentials, symbol);
  const matching = open.filter((order) =>
    !dualMode.dualSidePosition || order.positionSide === direction || order.positionSide === "BOTH",
  );
  const oldStops = matching.filter((order) =>
    order.type === "STOP_MARKET" && Number(order.stopPrice) > 0,
  );
  const oldStopPrices = oldStops.map((order) => Number(order.stopPrice));
  if (oldStopPrices.length && (
    direction === "LONG"
      ? normalizedStop < Math.max(...oldStopPrices)
      : normalizedStop > Math.min(...oldStopPrices)
  )) {
    throw new HttpError(400, "The requested Stop Loss would increase risk; it may only stay the same or move toward profit.");
  }
  const targets = takeProfits.map((target) => Number(formatPrice(target, filters.tickSize)));
  if (targets.some((target) => direction === "LONG" ? target <= position.markPrice : target >= position.markPrice)) {
    throw new HttpError(400, "Take Profit levels must be beyond the current price in the trade direction.");
  }
  if (targets.some((target, index) => index > 0 && (
    direction === "LONG" ? target <= targets[index - 1]! : target >= targets[index - 1]!
  ))) {
    throw new HttpError(400, "Take Profit levels must be ordered from nearest to farthest.");
  }
  const newStop = await placeAlgoOrder(credentials, {
    symbol,
    side: exitSide,
    type: "STOP_MARKET",
    triggerPrice: formatPrice(normalizedStop, filters.tickSize),
    closePosition: true,
    workingType: "MARK_PRICE",
    ...(dualMode.dualSidePosition ? { positionSide: direction } : {}),
  });
  saveAlgoOrder(newStop);
  const oldTargets = matching.filter((order) => /TAKE_PROFIT|TRAILING_STOP/.test(String(order.type)));
  const newStopId = `algo:${newStop.algoId}`;
  for (const oldStop of oldStops) {
    if (String(oldStop.orderId) === newStopId) continue;
    await cancelStoredOrder(credentials, symbol, oldStop.orderId).catch(() => undefined);
  }
  const afterStopReplace = await activeConditionalOrders(credentials, symbol);
  if (oldStops.some((oldStop) =>
    String(oldStop.orderId) !== newStopId &&
    afterStopReplace.some((order) => String(order.orderId) === String(oldStop.orderId)),
  )) {
    throw new HttpError(502, `The new Stop Loss is active, but Binance still shows an old Stop Loss for ${symbol}.`);
  }
  for (const oldTarget of oldTargets) {
    await cancelStoredOrder(credentials, symbol, oldTarget.orderId).catch(() => undefined);
  }
  const afterTargetCancel = await activeConditionalOrders(credentials, symbol);
  if (afterTargetCancel.some((order) =>
    (!dualMode.dualSidePosition || order.positionSide === direction || order.positionSide === "BOTH") &&
    /TAKE_PROFIT|TRAILING_STOP/.test(String(order.type)),
  )) {
    throw new HttpError(502, `The replacement Stop Loss is active, but Binance still has old target or trailing orders for ${symbol}.`);
  }
  const part = Number(formatStep(position.quantity / Math.max(targets.length, 1), filters.stepSize));
  const tpOrderIds: Array<string | null> = [null, null, null];
  for (let index = 0; index < targets.length; index += 1) {
    const quantity = index === targets.length - 1
      ? Number(formatStep(position.quantity - part * index, filters.stepSize))
      : part;
    if (quantity < filters.minQty) continue;
    const target = await placeAlgoOrder(credentials, {
      symbol,
      side: exitSide,
      type: "TAKE_PROFIT_MARKET",
      triggerPrice: formatPrice(targets[index]!, filters.tickSize),
      quantity: formatStep(quantity, filters.stepSize),
      ...(dualMode.dualSidePosition ? { positionSide: direction } : { reduceOnly: true }),
      workingType: "MARK_PRICE",
    });
    saveAlgoOrder(target);
    tpOrderIds[index] = `algo:${target.algoId}`;
  }
  const verifiedOrders = await activeConditionalOrders(credentials, symbol);
  if (!verifiedOrders.some((order) =>
    String(order.orderId) === newStopId &&
    order.type === "STOP_MARKET" &&
    Number(order.stopPrice) === normalizedStop,
  )) {
    throw new HttpError(502, `Binance no longer shows the replacement Stop Loss for ${symbol}.`);
  }
  const protection = first<{ id: number }>(
    "SELECT id FROM trade_protection WHERE symbol = ? AND direction = ? ORDER BY updated_at DESC LIMIT 1",
    [symbol, direction],
  );
  if (protection) {
    run(
      `UPDATE trade_protection SET stop_loss = ?, stop_order_id = ?, tp1_price = ?,
       tp2_price = ?, tp3_price = ?, tp1_order_id = ?, tp2_order_id = ?,
       tp3_order_id = ?, updated_at = ? WHERE id = ?`,
      [
        normalizedStop,
        `algo:${newStop.algoId}`,
        targets[0] ?? null,
        targets[1] ?? null,
        targets[2] ?? null,
        tpOrderIds[0],
        tpOrderIds[1],
        tpOrderIds[2],
        new Date().toISOString(),
        protection.id,
      ],
    );
  }
  return { success: true, message: `Binance confirmed the replacement Stop Loss and active Take Profit orders for ${symbol}.` };
}

export async function movePositionToBreakEven(
  symbol: string,
  direction: "LONG" | "SHORT",
): Promise<{ success: true; message: string }> {
  const credentials = getSavedCredentials();
  if (!credentials) throw new HttpError(409, "Binance API is not connected.");
  const account = await syncAccount();
  const position = account.positions.find((item) =>
    item.symbol === symbol && item.direction === direction,
  );
  if (!position) throw new HttpError(409, `No ${direction} position exists for ${symbol}.`);
  if (direction === "LONG" ? position.entryPrice >= position.markPrice : position.entryPrice <= position.markPrice) {
    throw new HttpError(409, "Break Even would trigger immediately at the current mark price; the existing Stop Loss was left in place.");
  }
  const protection = first<{
    id: number;
    entry_order_id: string;
    stop_loss: number;
    stop_order_id: string | null;
  }>(
    "SELECT id,entry_order_id,stop_loss,stop_order_id FROM trade_protection WHERE symbol = ? AND direction = ? ORDER BY updated_at DESC LIMIT 1",
    [symbol, direction],
  );
  if (!protection) throw new HttpError(409, `No saved protection record exists for ${symbol} ${direction}; reconcile the position first.`);
  const alreadyAtOrBeyondBreakEven = direction === "LONG"
    ? Number(protection.stop_loss) >= position.entryPrice
    : Number(protection.stop_loss) <= position.entryPrice;
  if (alreadyAtOrBeyondBreakEven) {
    return { success: true, message: `The ${direction} ${symbol} Stop Loss is already at or beyond break even.` };
  }
  const mode = await futuresRequest<{ dualSidePosition: boolean }>(
    credentials,
    "GET",
    "/fapi/v1/positionSide/dual",
  );
  const stopId = await moveStopLoss(
    credentials,
    { symbol, direction, entryOrderId: protection.entry_order_id },
    position,
    position.entryPrice,
    protection.stop_order_id,
    (await exchangeFilters(symbol)).tickSize,
    mode.dualSidePosition,
  );
  run(
    "UPDATE trade_protection SET stop_loss = ?, stop_order_id = ?, updated_at = ? WHERE id = ?",
    [position.entryPrice, stopId || protection.stop_order_id, new Date().toISOString(), protection.id],
  );
  return { success: true, message: `Binance confirmed ${direction} ${symbol} protection at break even.` };
}

export async function updatePositionManagement(
  symbol: string,
  direction: "LONG" | "SHORT",
  input: {
    autoBreakEven: boolean;
    trailingEnabled: boolean;
    trailingActivation: "IMMEDIATE" | "TP1" | "TP2";
    callbackRate: number;
    activationPrice?: number | null;
  },
): Promise<{ success: true; message: string }> {
  if (!Number.isFinite(input.callbackRate) || input.callbackRate < 0.1 || input.callbackRate > 20) {
    throw new HttpError(400, "Binance trailing callback rate must be between 0.1% and 20%.");
  }
  const credentials = getSavedCredentials();
  if (!credentials) throw new HttpError(409, "Binance API is not connected.");
  const account = await syncAccount();
  const position = account.positions.find((item) =>
    item.symbol === symbol && item.direction === direction,
  );
  if (!position) throw new HttpError(409, `No ${direction} position exists for ${symbol}.`);
  const protection = first<{ id: number; entry_order_id: string }>(
    "SELECT id,entry_order_id FROM trade_protection WHERE symbol = ? AND direction = ? ORDER BY updated_at DESC LIMIT 1",
    [symbol, direction],
  );
  if (!protection) throw new HttpError(409, `No saved protection record exists for ${symbol} ${direction}; reconcile the position first.`);
  const filters = await exchangeFilters(symbol, true);
  const activationPrice = input.activationPrice == null || input.activationPrice <= 0
    ? null
    : Number(formatPrice(input.activationPrice, filters.tickSize));
  if (activationPrice !== null && (
    direction === "LONG"
      ? activationPrice <= position.markPrice
      : activationPrice >= position.markPrice
  )) {
    throw new HttpError(400, "A trailing activation price must be above the mark for LONG and below it for SHORT.");
  }
  const mode = await futuresRequest<{ dualSidePosition: boolean }>(
    credentials,
    "GET",
    "/fapi/v1/positionSide/dual",
  );
  const side = direction === "LONG" ? "SELL" : "BUY";
  const matchesDirection = (order: ExchangeOrder) =>
    !mode.dualSidePosition || order.positionSide === direction || order.positionSide === "BOTH";
  const active = await activeConditionalOrders(credentials, symbol);
  const stopIsActive = active.some((order) =>
    matchesDirection(order) &&
    order.side === side &&
    order.type === "STOP_MARKET" &&
    (order.closePosition === true || order.closePosition === "true"),
  );
  if (!stopIsActive) {
    throw new HttpError(409, `Cannot change trailing management: Binance has no confirmed Stop Loss for ${symbol} ${direction}.`);
  }
  const oldTrails = active.filter((order) =>
    matchesDirection(order) && order.side === side && order.type === "TRAILING_STOP_MARKET",
  );
  for (const order of oldTrails) {
    await cancelStoredOrder(credentials, symbol, order.orderId).catch(() => undefined);
  }
  const afterCancel = await activeConditionalOrders(credentials, symbol);
  if (oldTrails.some((old) => afterCancel.some((order) => String(order.orderId) === String(old.orderId)))) {
    throw new HttpError(502, `Binance did not confirm cancellation of the old trailing order for ${symbol}.`);
  }

  let trailingOrderId: string | null = null;
  const currentlyArmed = input.trailingActivation === "IMMEDIATE";
  if (input.trailingEnabled && currentlyArmed) {
    const trailing = await placeAlgoOrder(credentials, {
      symbol,
      side,
      type: "TRAILING_STOP_MARKET",
      quantity: formatStep(position.quantity, filters.stepSize),
      ...(activationPrice === null ? {} : { activatePrice: formatPrice(activationPrice, filters.tickSize) }),
      callbackRate: input.callbackRate,
      workingType: "MARK_PRICE",
      ...(mode.dualSidePosition ? { positionSide: direction } : { reduceOnly: true }),
    });
    saveAlgoOrder(trailing);
    trailingOrderId = `algo:${trailing.algoId}`;
  }
  run(
    `INSERT INTO trade_management
      (entry_order_id,symbol,direction,auto_break_even,trailing_enabled,
       trailing_activation,trailing_callback_rate,trailing_activation_price,
       trailing_order_id,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(entry_order_id) DO UPDATE SET
       auto_break_even=excluded.auto_break_even,
       trailing_enabled=excluded.trailing_enabled,
       trailing_activation=excluded.trailing_activation,
       trailing_callback_rate=excluded.trailing_callback_rate,
       trailing_activation_price=excluded.trailing_activation_price,
       trailing_order_id=excluded.trailing_order_id,
       updated_at=excluded.updated_at`,
    [
      protection.entry_order_id,
      symbol,
      direction,
      input.autoBreakEven ? 1 : 0,
      input.trailingEnabled ? 1 : 0,
      input.trailingActivation,
      input.callbackRate,
      activationPrice,
      trailingOrderId,
      new Date().toISOString(),
    ],
  );
  return {
    success: true,
    message: input.trailingEnabled
      ? currentlyArmed
        ? `Binance confirmed the native trailing order for ${direction} ${symbol}.`
        : `Trailing management is saved; Binance will receive the trailing order after ${input.trailingActivation}.`
      : `Break Even and trailing settings were updated for ${direction} ${symbol}.`,
  };
}

export function getPositionManagement(
  symbol: string,
  direction: "LONG" | "SHORT",
): {
  autoBreakEven: boolean;
  trailingEnabled: boolean;
  trailingActivation: "IMMEDIATE" | "TP1" | "TP2";
  callbackRate: number;
  activationPrice: number | null;
} {
  const row = first<{
    auto_break_even: number;
    trailing_enabled: number;
    trailing_activation: string;
    trailing_callback_rate: number;
    trailing_activation_price: number | null;
  }>(
    "SELECT auto_break_even,trailing_enabled,trailing_activation,trailing_callback_rate,trailing_activation_price FROM trade_management WHERE symbol = ? AND direction = ? ORDER BY updated_at DESC LIMIT 1",
    [symbol, direction],
  );
  return {
    autoBreakEven: row ? Boolean(row.auto_break_even) : true,
    trailingEnabled: row ? Boolean(row.trailing_enabled) : false,
    trailingActivation: row && ["IMMEDIATE", "TP1", "TP2"].includes(row.trailing_activation)
      ? row.trailing_activation as "IMMEDIATE" | "TP1" | "TP2"
      : "TP1",
    callbackRate: Number(row?.trailing_callback_rate ?? 0.5),
    activationPrice: row?.trailing_activation_price == null ? null : Number(row.trailing_activation_price),
  };
}

export async function getPositionProtectionDetails(
  positions: Awaited<ReturnType<typeof syncAccount>>["positions"],
): Promise<Array<Awaited<ReturnType<typeof syncAccount>>["positions"][number] & {
  protectionStatus: "PROTECTED" | "UNPROTECTED" | "PENDING";
  stopLossPrice: number | null;
  stopLossStatus: string;
  stopLossOrderId: string | null;
  takeProfitStatuses: Array<{ level: number; price: number | null; status: string; orderId: string | null }>;
  breakEven: boolean | null;
  trailingStatus: string;
  trailingActivationPrice: number | null;
  trailingCallbackRate: number | null;
}>> {
  const credentials = getSavedCredentials();
  if (!credentials) return positions.map((position) => ({
    ...position,
    protectionStatus: "PENDING",
    stopLossPrice: null,
    stopLossStatus: "N/A",
    stopLossOrderId: null,
    takeProfitStatuses: [],
    breakEven: null,
    trailingStatus: "N/A",
    trailingActivationPrice: null,
    trailingCallbackRate: null,
  }));
  let dualMode: { dualSidePosition: boolean };
  try {
    dualMode = await futuresRequest(credentials, "GET", "/fapi/v1/positionSide/dual");
  } catch {
    return positions.map((position) => ({
      ...position,
      protectionStatus: "PENDING",
      stopLossPrice: null,
      stopLossStatus: "PENDING",
      stopLossOrderId: null,
      takeProfitStatuses: [],
      breakEven: null,
      trailingStatus: "PENDING",
      trailingActivationPrice: null,
      trailingCallbackRate: null,
    }));
  }
  return Promise.all(positions.map(async (position) => {
    try {
      const [orders, protection] = await Promise.all([
        activeConditionalOrders(credentials, position.symbol),
        Promise.resolve(first<Record<string, unknown>>(
          "SELECT * FROM trade_protection WHERE symbol = ? AND direction = ? ORDER BY updated_at DESC LIMIT 1",
          [position.symbol, position.direction],
        )),
      ]);
      const exitSide = position.direction === "LONG" ? "SELL" : "BUY";
      const belongs = (order: ExchangeOrder) =>
        order.side === exitSide &&
        (!dualMode.dualSidePosition || order.positionSide === position.direction || order.positionSide === "BOTH");
      const stop = orders.find((order) =>
        belongs(order) &&
        order.type === "STOP_MARKET" &&
        (order.closePosition === true || order.closePosition === "true" ||
          order.reduceOnly === true || order.reduceOnly === "true"),
      );
      const targetIds = [protection?.tp1_order_id, protection?.tp2_order_id, protection?.tp3_order_id];
      const targetPrices = [protection?.tp1_price, protection?.tp2_price, protection?.tp3_price];
      const targetDone = [protection?.tp1_done, protection?.tp2_done, protection?.tp3_done];
      const targets = await Promise.all(targetIds.map(async (id, index) => {
        if (targetDone[index]) {
          return { level: index + 1, price: Number(targetPrices[index]) || null, status: "FILLED", orderId: id == null ? null : String(id) };
        }
        const active = id == null ? null : orders.find((item) => String(item.orderId) === String(id));
        if (active) {
          return { level: index + 1, price: Number(targetPrices[index]) || Number(active.stopPrice) || null, status: active.status, orderId: String(active.orderId) };
        }
        if (id != null) {
          const state = await queryStoredOrderState(credentials, position.symbol, String(id)).catch(() => null);
          if (state) return { level: index + 1, price: Number(targetPrices[index]) || null, status: state.status, orderId: String(id) };
        }
        return targetPrices[index] == null
          ? null
          : { level: index + 1, price: Number(targetPrices[index]) || null, status: "NOT_ACTIVE", orderId: id == null ? null : String(id) };
      }));
      const trailing = orders.find((order) =>
        belongs(order) && order.type === "TRAILING_STOP_MARKET",
      );
      const stopPrice = Number(stop?.stopPrice ?? 0);
      return {
        ...position,
        protectionStatus: stop ? "PROTECTED" as const : "UNPROTECTED" as const,
        stopLossPrice: stop && Number.isFinite(stopPrice) && stopPrice > 0 ? stopPrice : null,
        stopLossStatus: stop?.status ?? "MISSING",
        stopLossOrderId: stop ? String(stop.orderId) : null,
        takeProfitStatuses: targets.filter((target): target is NonNullable<typeof target> => target !== null),
        breakEven: stopPrice > 0
          ? position.direction === "LONG" ? stopPrice >= position.entryPrice : stopPrice <= position.entryPrice
          : null,
        trailingStatus: trailing?.status ?? "NOT_ACTIVE",
        trailingActivationPrice: Number(trailing?.activatePrice) > 0 ? Number(trailing?.activatePrice) : null,
        trailingCallbackRate: Number(trailing?.callbackRate) > 0 ? Number(trailing?.callbackRate) : null,
      };
    } catch {
      return {
        ...position,
        protectionStatus: "PENDING" as const,
        stopLossPrice: null,
        stopLossStatus: "PENDING",
        stopLossOrderId: null,
        takeProfitStatuses: [],
        breakEven: null,
        trailingStatus: "PENDING",
        trailingActivationPrice: null,
        trailingCallbackRate: null,
      };
    }
  }));
}

export async function maintainTradeProtection(): Promise<void> {
  const credentials = getSavedCredentials();
  if (!credentials) return;
  const records = all<Record<string, unknown>>(
    "SELECT * FROM trade_protection ORDER BY updated_at ASC LIMIT 100",
  );
  const account = await syncAccount();
  const settings = readSettings();
  for (const raw of records) {
    const record = {
      id: Number(raw.id),
      symbol: String(raw.symbol),
      direction: String(raw.direction) as "LONG" | "SHORT",
      entryOrderId: String(raw.entry_order_id),
      entryPrice: Number(raw.entry_price),
      stopLoss: Number(raw.stop_loss),
      tpPrices: [
        raw.tp1_price === null ? null : Number(raw.tp1_price),
        raw.tp2_price === null ? null : Number(raw.tp2_price),
        raw.tp3_price === null ? null : Number(raw.tp3_price),
      ],
      stopOrderId: raw.stop_order_id == null ? null : String(raw.stop_order_id),
      tpOrderIds: [
        raw.tp1_order_id == null ? null : String(raw.tp1_order_id),
        raw.tp2_order_id == null ? null : String(raw.tp2_order_id),
        raw.tp3_order_id == null ? null : String(raw.tp3_order_id),
      ],
      tpDone: [Boolean(raw.tp1_done), Boolean(raw.tp2_done), Boolean(raw.tp3_done)],
      protectedQuantity: Number(raw.protected_quantity),
    };
    try {
      let management = first<{
        auto_break_even: number;
        trailing_enabled: number;
        trailing_activation: string;
        trailing_callback_rate: number;
        trailing_activation_price: number | null;
        trailing_order_id: string | null;
      }>("SELECT * FROM trade_management WHERE entry_order_id = ?", [record.entryOrderId]);
      if (!management) {
        run(
          `INSERT OR IGNORE INTO trade_management
           (entry_order_id,symbol,direction,auto_break_even,trailing_enabled,
            trailing_activation,trailing_callback_rate,updated_at)
           VALUES (?,?,?,?,?,?,?,?)`,
          [
            record.entryOrderId,
            record.symbol,
            record.direction,
            1,
            settings.trailingStopEnabled ? 1 : 0,
            settings.trailingActivation,
            settings.trailingStopDistancePct,
            new Date().toISOString(),
          ],
        );
        management = first("SELECT * FROM trade_management WHERE entry_order_id = ?", [
          record.entryOrderId,
        ]);
      }
      const position = account.positions.find(
        (item) => item.symbol === record.symbol && item.direction === record.direction,
      );
      const entryOrder = await futuresRequest<ExchangeOrder & { status: string }>(
        credentials,
        "GET",
        "/fapi/v1/order",
        { symbol: record.symbol, orderId: record.entryOrderId },
      );
      const executedQuantity = Number(entryOrder.executedQty ?? 0);
      if (!position) {
        const open = await activeConditionalOrders(credentials, record.symbol).catch(() => []);
        const oldIds = [record.stopOrderId, ...record.tpOrderIds].filter(Boolean);
        for (const id of oldIds) {
          if (!open.some((order) => String(order.orderId) === id)) continue;
          await cancelStoredOrder(credentials, record.symbol, id!).catch(() => undefined);
        }
        continue;
      }
      if (executedQuantity > 0) {
        const savedTrade = first<{ id: number }>(
          "SELECT id FROM trade_history WHERE exchange_order_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1",
          [record.entryOrderId],
        );
        if (!savedTrade) {
          run(
            `INSERT INTO trade_history(symbol,direction,status,entry,exit,quantity,leverage,pnl,exchange_order_id,created_at)
             VALUES (?,?,'open',?,NULL,?,?,0,?,?)`,
            [
              record.symbol,
              record.direction,
              Number(entryOrder.avgPrice ?? record.entryPrice),
              executedQuantity,
              position.leverage,
              record.entryOrderId,
              new Date().toISOString(),
            ],
          );
        }
      }

      const filters = await exchangeFilters(record.symbol, true);
      const dualMode = await futuresRequest<{ dualSidePosition: boolean }>(
        credentials,
        "GET",
        "/fapi/v1/positionSide/dual",
      );
      const exitSide = record.direction === "LONG" ? "SELL" : "BUY";
      let active = await activeConditionalOrders(credentials, record.symbol);
      const belongsToPosition = (order: ExchangeOrder) =>
        !dualMode.dualSidePosition || order.positionSide === record.direction || order.positionSide === "BOTH";
      let currentStopId = record.stopOrderId;
      const stopStillOpen = currentStopId && active.some(
        (order) => String(order.orderId) === currentStopId && belongsToPosition(order),
      );
      const equivalentStop = active.find((order) =>
        belongsToPosition(order) &&
        order.side === exitSide &&
        order.type === "STOP_MARKET" &&
        (order.closePosition === true || order.closePosition === "true"),
      );
      if (!stopStillOpen && equivalentStop) {
        currentStopId = String(equivalentStop.orderId);
        run(
          "UPDATE trade_protection SET stop_order_id = ?, updated_at = ? WHERE id = ?",
          [currentStopId, new Date().toISOString(), record.id],
        );
      } else if (!stopStillOpen) {
        const stopAlreadyTriggered =
          record.direction === "LONG"
            ? record.stopLoss >= position.markPrice
            : record.stopLoss <= position.markPrice;
        if (stopAlreadyTriggered) {
          await closeExchangePosition(record.symbol, record.direction);
          log("error", `Protection recovery closed ${record.direction} ${record.symbol}; the saved Stop Loss was already crossed.`);
          continue;
        }
        const stop = await placeAlgoOrder(credentials, {
          symbol: record.symbol,
          side: exitSide,
          type: "STOP_MARKET",
          triggerPrice: formatPrice(record.stopLoss, filters.tickSize),
          closePosition: true,
          workingType: "MARK_PRICE",
          ...(dualMode.dualSidePosition ? { positionSide: record.direction } : {}),
        });
        active = await activeConditionalOrders(credentials, record.symbol);
        if (currentStopId) {
          await cancelStoredOrder(credentials, record.symbol, currentStopId).catch(() => undefined);
        }
        saveAlgoOrder(stop);
        currentStopId = `algo:${stop.algoId}`;
        run(
          "UPDATE trade_protection SET stop_order_id = ?, updated_at = ? WHERE id = ?",
          [currentStopId, new Date().toISOString(), record.id],
        );
      }

      const targetOrderStates: Array<string | null> = [];
      for (let index = 0; index < 3; index += 1) {
        const orderId = record.tpOrderIds[index];
        if (!orderId) {
          targetOrderStates[index] = null;
          continue;
        }
        const state = await queryStoredOrderState(credentials, record.symbol, orderId).catch(() => null);
        targetOrderStates[index] = state?.status ?? null;
        if (state?.status === "FILLED" && !record.tpDone[index]) {
          record.tpDone[index] = true;
          run(
            `UPDATE trade_protection SET tp${index + 1}_done = 1, updated_at = ? WHERE id = ?`,
            [new Date().toISOString(), record.id],
          );
        }
      }

      if (record.tpPrices[2] !== null && targetOrderStates[2] === "FILLED") {
        await closeExchangePosition(record.symbol, record.direction);
        log("trade", `TP3 execution detected for ${record.direction} ${record.symbol}; Binance confirmed the remaining position was closed.`);
        continue;
      }

      const breakEvenTarget = management?.auto_break_even
        ? record.tpDone[1]
          ? record.tpPrices[0]
          : record.tpDone[0]
            ? record.entryPrice
            : null
        : null;
      if (breakEvenTarget !== null) {
        const improvesStop = record.direction === "LONG"
          ? breakEvenTarget > record.stopLoss
          : breakEvenTarget < record.stopLoss;
        if (improvesStop) {
          const previousStopId = currentStopId;
          currentStopId = await moveStopLoss(
            credentials,
            record,
            position,
            breakEvenTarget,
            currentStopId,
            filters.tickSize,
            dualMode.dualSidePosition,
          );
          if (currentStopId && currentStopId !== previousStopId) {
            record.stopLoss = breakEvenTarget;
          }
        }
      }

      const trailActivation = management?.trailing_activation ?? settings.trailingActivation;
      const trailArmed = Boolean(management?.trailing_enabled) &&
        (
          trailActivation === "IMMEDIATE" ||
          (trailActivation === "TP1" && record.tpDone[0]) ||
          (trailActivation === "TP2" && record.tpDone[1])
        );
      if (trailArmed) {
        active = await activeConditionalOrders(credentials, record.symbol);
        const activeTrail = active.some((order) =>
          order.type === "TRAILING_STOP_MARKET" &&
          order.side === exitSide &&
          belongsToPosition(order),
        );
        if (!activeTrail) {
          const trailing = await placeAlgoOrder(credentials, {
            symbol: record.symbol,
            side: exitSide,
            type: "TRAILING_STOP_MARKET",
            quantity: formatStep(position.quantity, filters.stepSize),
            callbackRate: Number(management?.trailing_callback_rate ?? settings.trailingStopDistancePct),
            workingType: "MARK_PRICE",
            ...(Number(management?.trailing_activation_price) > 0
              ? { activatePrice: formatPrice(Number(management.trailing_activation_price), filters.tickSize) }
              : {}),
            ...(dualMode.dualSidePosition
              ? { positionSide: record.direction }
              : { reduceOnly: true }),
          });
          saveAlgoOrder(trailing);
          run(
            "UPDATE trade_management SET trailing_order_id = ?, updated_at = ? WHERE entry_order_id = ?",
            [`algo:${trailing.algoId}`, new Date().toISOString(), record.entryOrderId],
          );
          log("trade", `Binance confirmed a native trailing stop for ${record.direction} ${record.symbol}.`);
        }
      }

      const needsTargetRefresh =
        executedQuantity > record.protectedQuantity + Number(filters.stepSize) ||
        position.quantity < record.protectedQuantity - Number(filters.stepSize);
      if (needsTargetRefresh) {
        const retiringIds: string[] = [];
        for (let index = 0; index < 3; index += 1) {
          const id = record.tpOrderIds[index];
          if (!id || record.tpDone[index]) continue;
          retiringIds.push(id);
          await cancelStoredOrder(credentials, record.symbol, id).catch(() => undefined);
          record.tpOrderIds[index] = null;
        }
        active = await activeConditionalOrders(credentials, record.symbol);
        if (retiringIds.some((id) => active.some((order) => String(order.orderId) === id))) {
          throw new HttpError(502, `Binance still shows an old Take Profit for ${record.symbol}; replacement targets were not sent.`);
        }
      }
      const activeTargets = record.tpPrices
        .map((price, index) => ({ price, index }))
        .filter((item) => item.price !== null && !record.tpDone[item.index]);
      const baseQuantity = position.quantity;
      for (let activeIndex = 0; activeIndex < activeTargets.length; activeIndex += 1) {
        const { price, index } = activeTargets[activeIndex]!;
        if (record.tpOrderIds[index]) continue;
        const isLast = activeIndex === activeTargets.length - 1;
        const quantity = isLast
          ? Number(formatStep(baseQuantity - Number(formatStep(baseQuantity / activeTargets.length, filters.stepSize)) * (activeTargets.length - 1), filters.stepSize))
          : Number(formatStep(baseQuantity / activeTargets.length, filters.stepSize));
        if (quantity < filters.minQty) continue;
        const targetOrder = await placeAlgoOrder(credentials, {
          symbol: record.symbol,
          side: exitSide,
          type: "TAKE_PROFIT_MARKET",
          triggerPrice: formatPrice(price!, filters.tickSize),
          quantity: formatStep(quantity, filters.stepSize),
          ...(dualMode.dualSidePosition
            ? { positionSide: record.direction }
            : { reduceOnly: true }),
          workingType: "MARK_PRICE",
        });
        saveAlgoOrder(targetOrder);
        record.tpOrderIds[index] = `algo:${targetOrder.algoId}`;
      }
      run(
        `UPDATE trade_protection SET stop_loss = ?, stop_order_id = ?, tp1_order_id = ?, tp2_order_id = ?, tp3_order_id = ?, protected_quantity = ?, updated_at = ? WHERE id = ?`,
        [
          record.stopLoss,
          currentStopId,
          record.tpOrderIds[0],
          record.tpOrderIds[1],
          record.tpOrderIds[2],
          position.quantity,
          new Date().toISOString(),
          record.id,
        ],
      );
    } catch (error) {
      log("error", `Trade protection reconciliation failed for ${record.symbol}: ${publicError(error)}`);
      const latestAccount = await syncAccount().catch(() => null);
      const current = latestAccount?.positions.find(
        (item) => item.symbol === record.symbol && item.direction === record.direction,
      );
      if (current) {
        const activeOrders = await activeConditionalOrders(credentials, record.symbol).catch(() => null);
        const hasActiveProtection = activeOrders?.some((order) =>
          order.type === "STOP_MARKET" &&
          (order.closePosition === true || order.closePosition === "true") &&
          (order.side === (record.direction === "LONG" ? "SELL" : "BUY")) &&
          (!order.positionSide || order.positionSide === "BOTH" || order.positionSide === record.direction),
        ) ?? false;
        if (hasActiveProtection) continue;
        const closeError = await closeExchangePosition(record.symbol, record.direction)
          .then(() => "")
          .catch((closeFailure) => publicError(closeFailure));
        log("error", closeError
          ? `Protection recovery failed for ${record.symbol}; emergency close was not confirmed: ${closeError}`
          : `Binance confirmed emergency close of ${record.symbol} after protection recovery failed.`);
      }
    }
  }

  const knownPositions = new Set(
    records.map((record) => `${String(record.symbol)}:${String(record.direction)}`),
  );
  for (const position of account.positions) {
    if (knownPositions.has(`${position.symbol}:${position.direction}`)) continue;
    try {
      const [orders, dualMode] = await Promise.all([
        activeConditionalOrders(credentials, position.symbol),
        futuresRequest<{ dualSidePosition: boolean }>(
          credentials,
          "GET",
          "/fapi/v1/positionSide/dual",
        ),
      ]);
      const stop = orders.find((order) =>
        order.type === "STOP_MARKET" &&
        (order.closePosition === true || order.closePosition === "true") &&
        order.side === (position.direction === "LONG" ? "SELL" : "BUY") &&
        (!dualMode.dualSidePosition || order.positionSide === position.direction || order.positionSide === "BOTH") &&
        Number(order.stopPrice) > 0,
      );
      if (stop) {
        saveProtectionRecord({
          symbol: position.symbol,
          direction: position.direction,
          entryOrderId: `reconciled_${position.symbol}_${position.direction}_${Date.now()}`,
          entryPrice: position.entryPrice,
          stopLoss: Number(stop.stopPrice),
          takeProfits: [],
          stopOrderId: storedAlgoId(stop.orderId) ? stop.orderId : `algo:${stop.orderId}`,
          protectedQuantity: position.quantity,
        });
        log("warning", `An existing protective Stop Loss was linked to the untracked ${position.direction} ${position.symbol} position.`);
      } else {
        await closeExchangePosition(position.symbol, position.direction);
        log("error", `Unprotected ${position.direction} ${position.symbol} position was emergency-closed because no active protective Stop Loss could be recovered.`);
      }
    } catch (error) {
      log("error", `Could not verify protection for untracked ${position.symbol}; emergency close attempted: ${publicError(error)}`);
      await closeExchangePosition(position.symbol, position.direction).catch((closeFailure) => {
        log("error", `Emergency close could not be confirmed for unprotected ${position.symbol}: ${publicError(closeFailure)}`);
      });
    }
  }
}

async function moveStopLoss(
  credentials: NonNullable<ReturnType<typeof getSavedCredentials>>,
  record: { symbol: string; direction: "LONG" | "SHORT"; entryOrderId: string },
  position: Awaited<ReturnType<typeof syncAccount>>["positions"][number],
  requestedStop: number,
  oldStopId: string | null,
  tickSize: string,
  hedgeMode: boolean,
): Promise<string> {
  const stop = Number(formatPrice(requestedStop, tickSize));
  if (record.direction === "LONG" ? stop >= position.markPrice : stop <= position.markPrice) {
    return oldStopId ?? "";
  }
  const result = await placeAlgoOrder(credentials, {
    symbol: record.symbol,
    side: record.direction === "LONG" ? "SELL" : "BUY",
    type: "STOP_MARKET",
    triggerPrice: formatPrice(stop, tickSize),
    closePosition: true,
    workingType: "MARK_PRICE",
    ...(hedgeMode ? { positionSide: record.direction } : {}),
  });
  saveAlgoOrder(result);
  const newId = `algo:${result.algoId}`;
  if (oldStopId) {
    await cancelStoredOrder(credentials, record.symbol, oldStopId).catch(() => undefined);
  }
  const active = await activeConditionalOrders(credentials, record.symbol);
  if (oldStopId && active.some((order) => String(order.orderId) === oldStopId)) {
    throw new HttpError(502, "The new Stop Loss is active, but Binance still shows the previous Stop Loss.");
  }
  if (!active.some((order) => String(order.orderId) === newId)) {
    throw new HttpError(502, "Binance did not show the replacement Stop Loss as active.");
  }
  return newId;
}

export async function listExchangeOrders() {
  const credentials = getSavedCredentials();
  if (!credentials) return [];
  const orders = await futuresRequest<ExchangeOrder[]>(
    credentials,
    "GET",
    "/fapi/v1/openOrders",
  );
  const conditional = await openAlgoOrders(credentials);
  return [...orders, ...conditional.map((order) => normalizeAlgoOrder(order, true))].map((order) => ({
    symbol: order.symbol,
    orderId: order.orderId,
    side: order.side,
    type: order.type,
    status: order.status,
    quantity: Number(order.origQty ?? order.executedQty ?? 0),
    price: Number(order.price ?? order.stopPrice ?? 0),
    updateTime: order.updateTime,
    isAlgoOrder: String(order.orderId).startsWith("algo:"),
  }));
}

export async function setExchangeLeverage(symbol: string, leverage: number) {
  const credentials = getSavedCredentials();
  if (!credentials) throw new HttpError(409, "Connect Binance API before changing leverage.");
  const result = await futuresRequest<{ leverage: number }>(
    credentials,
    "POST",
    "/fapi/v1/leverage",
    { symbol, leverage },
  );
  return { success: true, message: `${symbol} leverage set to ${result.leverage}x.`, orderId: null };
}

export async function setExchangeMarginMode(
  symbol: string,
  marginMode: "ISOLATED" | "CROSSED",
) {
  const credentials = getSavedCredentials();
  if (!credentials) throw new HttpError(409, "Connect Binance API before changing margin mode.");
  try {
    await futuresRequest(credentials, "POST", "/fapi/v1/marginType", {
      symbol,
      marginType: marginMode,
    });
  } catch (error) {
    if (!(error instanceof HttpError) || !/no need to change margin type/i.test(error.message)) {
      throw error;
    }
  }
  return { success: true, message: `${symbol} margin mode set to ${marginMode}.`, orderId: null };
}

export async function validateCredentials(
  apiKey: string,
  apiSecret: string,
  environment: "testnet" | "real",
): Promise<void> {
  const account = await futuresRequest<{ canTrade: boolean }>(
    { apiKey, apiSecret, environment },
    "GET",
    "/fapi/v2/account",
  );
  if (account.canTrade === false) {
    throw new HttpError(403, "The Binance API key does not have USDT-M futures trading enabled.");
  }
}

export function persistCredentials(
  apiKeyCiphertext: string,
  apiSecretCiphertext: string,
  environment: "testnet" | "real",
): void {
  const now = new Date().toISOString();
  run(
    `INSERT INTO encrypted_api_credentials
      (id,api_key_ciphertext,api_secret_ciphertext,environment,validated_at,updated_at)
      VALUES (1,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        api_key_ciphertext=excluded.api_key_ciphertext,
        api_secret_ciphertext=excluded.api_secret_ciphertext,
        environment=excluded.environment,
        validated_at=excluded.validated_at,
        updated_at=excluded.updated_at`,
    [apiKeyCiphertext, apiSecretCiphertext, environment, now, now],
  );
  const settings = readSettings();
  writeSettings({ ...settings, environment });
  log("info", `Binance ${environment} credentials were validated and encrypted.`);
}

export function disconnectCredentials(): void {
  run("DELETE FROM encrypted_api_credentials WHERE id = 1");
  const settings = readSettings();
  writeSettings({ ...settings, autoTrading: false });
  log("warning", "Binance API credentials were disconnected. Automatic trading is disabled.");
}

export function createTradeRecordFromRejected(
  symbol: string,
  direction: "LONG" | "SHORT",
  entry: number,
  quantity: number,
  reason: string,
): void {
  run(
    `INSERT INTO trade_history(symbol,direction,status,entry,exit,quantity,leverage,pnl,created_at)
     VALUES (?,?,'rejected',?,NULL,?,?,0,?)`,
    [symbol, direction, entry, quantity, readSettings().leverage, new Date().toISOString()],
  );
  const id = insertId();
  log("warning", `Rejected trade ${id} (${symbol}): ${reason}`);
}

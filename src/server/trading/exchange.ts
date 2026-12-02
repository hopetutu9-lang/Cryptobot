import { createHmac } from "node:crypto";
import { first } from "./database";
import { decryptSecret } from "./credentials";
import type { Candle, CredentialsRecord, EnvironmentName } from "./types";
import { HttpError } from "./types";

const hosts: Record<EnvironmentName, string> = {
  testnet: "https://testnet.binancefuture.com",
  real: "https://fapi.binance.com",
};
const timestampOffsets: Record<EnvironmentName, number> = { testnet: 0, real: 0 };
const timestampSyncedAt: Record<EnvironmentName, number> = { testnet: 0, real: 0 };

export interface Ticker {
  symbol: string;
  lastPrice: number;
  changePercent: number;
  quoteVolume: number;
  highPrice: number;
  lowPrice: number;
}

export interface EligibleSymbolSet {
  symbols: string[];
  discovered: number;
  eligible: number;
  refreshedAt: string;
}

type RawTicker = {
  symbol: string;
  lastPrice: string;
  priceChangePercent: string;
  quoteVolume: string;
  highPrice: string;
  lowPrice: string;
};

const symbolCache = new Map<EnvironmentName, {
  value: EligibleSymbolSet;
  expiresAt: number;
}>();
const SYMBOL_CACHE_TTL = 15 * 60 * 1000;

export function getSavedCredentials(): CredentialsRecord | null {
  const row = first<{
    api_key_ciphertext: string;
    api_secret_ciphertext: string;
    environment: EnvironmentName;
  }>("SELECT api_key_ciphertext, api_secret_ciphertext, environment FROM encrypted_api_credentials WHERE id = 1");
  if (!row) return null;
  return {
    apiKey: decryptSecret(row.api_key_ciphertext),
    apiSecret: decryptSecret(row.api_secret_ciphertext),
    environment: row.environment,
  };
}

export async function futuresRequest<T>(
  credentials: CredentialsRecord,
  method: "GET" | "POST" | "DELETE",
  endpoint: string,
  values: Record<string, string | number | boolean> = {},
): Promise<T> {
  await syncBinanceClock(credentials.environment);
  const canRetry = method === "GET" || method === "DELETE";
  let timestampRetry = false;
  let lastError: unknown;
  const maxAttempts = canRetry ? 4 : 2;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(values)) params.set(key, String(value));
    params.set("timestamp", String(Date.now() + timestampOffsets[credentials.environment]));
    params.set("recvWindow", "10000");
    const signature = createHmac("sha256", credentials.apiSecret)
      .update(params.toString())
      .digest("hex");
    params.set("signature", signature);

    let response: Response;
    try {
      response = await fetch(`${hosts[credentials.environment]}${endpoint}?${params.toString()}`, {
        method,
        headers: { "X-MBX-APIKEY": credentials.apiKey, Accept: "application/json" },
        signal: AbortSignal.timeout(15000),
      });
    } catch (error) {
      lastError = error;
      if (!canRetry || attempt >= 2) {
        if (error instanceof DOMException && error.name === "TimeoutError") {
          throw new HttpError(504, "Binance did not respond before the request timed out.");
        }
        throw new HttpError(502, "Could not reach Binance. Check the exchange connection and try again.");
      }
      await delay(250 * (attempt + 1));
      continue;
    }

    const data = await response.json().catch(() => null) as
      | { code?: number; msg?: string }
      | null;
    if (!response.ok) {
      if (response.status === 429 || response.status === 418) {
        throw new HttpError(429, `Binance rate limit response ${response.status}; wait before retrying.`);
      }
      if (data?.code === -1021 && !timestampRetry) {
        timestampRetry = true;
        timestampSyncedAt[credentials.environment] = 0;
        await syncBinanceClock(credentials.environment, true);
        attempt -= 1;
        continue;
      }
      if (response.status >= 500 && canRetry && attempt < 2) {
        lastError = new HttpError(502, `Binance temporary server error (${response.status}).`);
        await delay(300 * (attempt + 1));
        continue;
      }
      const message = typeof data?.msg === "string" ? safeExchangeMessage(data.msg) : "";
      const code = typeof data?.code === "number" ? `${data.code}: ` : "";
      throw new HttpError(
        response.status >= 500 ? 502 : response.status,
        `${code}${message || `Binance rejected the request (${response.status}).`}`,
      );
    }
    return data as T;
  }
  throw lastError instanceof Error
    ? lastError
    : new HttpError(502, "Binance request did not complete.");
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function syncBinanceClock(
  environment: EnvironmentName,
  force = false,
): Promise<void> {
  if (!force && Date.now() - timestampSyncedAt[environment] < 5 * 60 * 1000) return;
  const sampleStarted = Date.now();
  const server = await publicFuturesRequest<{ serverTime: number }>(
    environment,
    "/fapi/v1/time",
  );
  const sampleEnded = Date.now();
  if (!Number.isFinite(server.serverTime)) {
    throw new HttpError(502, "Binance server time response was invalid.");
  }
  timestampOffsets[environment] = Number(server.serverTime) - Math.floor((sampleStarted + sampleEnded) / 2);
  timestampSyncedAt[environment] = sampleEnded;
}

function safeExchangeMessage(message: string): string {
  return message
    .replace(/(?:api[_ -]?key|secret|signature|token)[=: ]+[^\s,;]+/gi, "[redacted]")
    .slice(0, 200);
}

export async function publicFuturesRequest<T>(
  environment: EnvironmentName,
  endpoint: string,
): Promise<T> {
  let lastStatus = 0;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let response: Response;
    try {
      response = await fetch(`${hosts[environment]}${endpoint}`, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      if (attempt === 2) throw new HttpError(502, "Could not load Binance futures market data.");
      await delay(300 * 2 ** attempt);
      continue;
    }
    if (response.ok) return await response.json() as T;
    lastStatus = response.status;
    if (response.status === 418) {
      throw new HttpError(429, "Binance returned HTTP 418; market scans are backing off to avoid extending the IP ban.");
    }
    if (response.status !== 429 || attempt === 2) {
      throw new HttpError(
        response.status === 429 ? 429 : 502,
        response.status === 429
          ? "Binance market data is rate limited; scanning will resume after backoff."
          : `Binance market data request failed (${response.status}).`,
      );
    }
    const retrySeconds = Number(response.headers.get("retry-after"));
    const wait = Number.isFinite(retrySeconds) && retrySeconds > 0
      ? Math.min(10_000, retrySeconds * 1000)
      : 500 * 2 ** attempt;
    await delay(wait);
  }
  throw new HttpError(lastStatus === 429 ? 429 : 502, "Binance market data request did not complete.");
}

export async function eligibleUsdtPerpetualSymbols(
  environment: EnvironmentName,
  forceRefresh = false,
): Promise<EligibleSymbolSet> {
  const cached = symbolCache.get(environment);
  if (!forceRefresh && cached && cached.expiresAt > Date.now()) return cached.value;
  try {
    const info = await publicFuturesRequest<{
      symbols: Array<{
        symbol: string;
        status: string;
        contractType: string;
        quoteAsset: string;
      }>;
    }>(environment, "/fapi/v1/exchangeInfo");
    const symbols = info.symbols
      .filter((item) =>
        item.quoteAsset === "USDT" &&
        item.contractType === "PERPETUAL" &&
        item.status === "TRADING",
      )
      .map((item) => item.symbol)
      .sort();
    const value = {
      symbols,
      discovered: info.symbols.length,
      eligible: symbols.length,
      refreshedAt: new Date().toISOString(),
    };
    symbolCache.set(environment, { value, expiresAt: Date.now() + SYMBOL_CACHE_TTL });
    return value;
  } catch (error) {
    if (cached) return cached.value;
    throw error;
  }
}

export async function createUserDataListenKey(
  credentials: CredentialsRecord,
): Promise<string> {
  let response: Response;
  try {
    response = await fetch(`${hosts[credentials.environment]}/fapi/v1/listenKey`, {
      method: "POST",
      headers: { "X-MBX-APIKEY": credentials.apiKey, Accept: "application/json" },
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw new HttpError(502, "Could not create the Binance account event stream.");
  }
  const data = await response.json().catch(() => null) as { listenKey?: string; msg?: string } | null;
  if (!response.ok || !data?.listenKey) {
    throw new HttpError(
      response.status >= 500 ? 502 : response.status || 502,
      data?.msg ? safeExchangeMessage(data.msg) : "Binance did not provide an account event stream key.",
    );
  }
  return data.listenKey;
}

export async function keepAliveUserDataListenKey(
  credentials: CredentialsRecord,
  listenKey: string,
): Promise<void> {
  let response: Response;
  try {
    response = await fetch(
      `${hosts[credentials.environment]}/fapi/v1/listenKey?listenKey=${encodeURIComponent(listenKey)}`,
      {
        method: "PUT",
        headers: { "X-MBX-APIKEY": credentials.apiKey, Accept: "application/json" },
        signal: AbortSignal.timeout(15000),
      },
    );
  } catch {
    throw new HttpError(502, "Could not renew the Binance account event stream.");
  }
  if (!response.ok) {
    throw new HttpError(
      response.status >= 500 ? 502 : response.status,
      "Binance rejected the account event stream renewal.",
    );
  }
}

export function userDataStreamUrl(environment: EnvironmentName, listenKey: string): string {
  const streamHost = environment === "testnet"
    ? "wss://stream.binancefuture.com"
    : "wss://fstream.binance.com";
  return `${streamHost}/ws/${encodeURIComponent(listenKey)}`;
}

export async function marketTickers(environment: EnvironmentName): Promise<Ticker[]> {
  const [rows, eligible] = await Promise.all([
    publicFuturesRequest<RawTicker[]>(environment, "/fapi/v1/ticker/24hr"),
    eligibleUsdtPerpetualSymbols(environment),
  ]);
  const eligibleSymbols = new Set(eligible.symbols);
  return rows
    .filter((row) => eligibleSymbols.has(row.symbol))
    .map((row) => ({
      symbol: row.symbol,
      lastPrice: Number(row.lastPrice),
      changePercent: Number(row.priceChangePercent),
      quoteVolume: Number(row.quoteVolume),
      highPrice: Number(row.highPrice),
      lowPrice: Number(row.lowPrice),
    }))
    .filter((row) => Number.isFinite(row.lastPrice))
    .sort((a, b) => b.quoteVolume - a.quoteVolume);
}

export async function marketCandles(
  environment: EnvironmentName,
  symbol: string,
  interval: string,
  limit: number,
): Promise<Candle[]> {
  const query = new URLSearchParams({ symbol, interval, limit: String(limit) });
  const rows = await publicFuturesRequest<unknown[][]>(
    environment,
    `/fapi/v1/klines?${query.toString()}`,
  );
  const now = Date.now();
  return rows.map((row) => {
    const closeTime = Number(row[6]);
    return {
      openTime: Number(row[0]),
      open: Number(row[1]),
      high: Number(row[2]),
      low: Number(row[3]),
      close: Number(row[4]),
      volume: Number(row[5]),
      closeTime,
      closed: closeTime < now,
    };
  });
}

export function publicHost(environment: EnvironmentName): string {
  return hosts[environment];
}

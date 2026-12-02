import assert from "node:assert/strict";

process.env.NODE_ENV = "test";
process.env.ADMIN_PASSWORD = "Safe-Test-Password-2026!";
process.env.JWT_SECRET = "12345678901234567890123456789012";
process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

const { eligibleUsdtPerpetualSymbols, marketTickers, publicFuturesRequest } =
  await import("../src/server/trading/exchange.ts");

const exchangeSymbols = [
  { symbol: "BTCUSDT", quoteAsset: "USDT", contractType: "PERPETUAL", status: "TRADING" },
  { symbol: "ETHUSDT", quoteAsset: "USDT", contractType: "PERPETUAL", status: "TRADING" },
  { symbol: "SOLUSDT", quoteAsset: "USDT", contractType: "PERPETUAL", status: "TRADING" },
  { symbol: "BTCUSDC", quoteAsset: "USDC", contractType: "PERPETUAL", status: "TRADING" },
  { symbol: "OLDUSDT", quoteAsset: "USDT", contractType: "PERPETUAL", status: "BREAK" },
  { symbol: "DELIVERYUSDT", quoteAsset: "USDT", contractType: "CURRENT_QUARTER", status: "TRADING" },
];
let calls = 0;
globalThis.fetch = async (url) => {
  const endpoint = new URL(url).pathname;
  if (endpoint.endsWith("/exchangeInfo")) {
    calls += 1;
    return new Response(JSON.stringify({ symbols: exchangeSymbols }), { status: 200 });
  }
  if (endpoint.endsWith("/ticker/24hr")) {
    return new Response(JSON.stringify([
      { symbol: "BTCUSDT", lastPrice: "50000", priceChangePercent: "1.5", quoteVolume: "10", highPrice: "51000", lowPrice: "49000" },
      { symbol: "BTCUSDC", lastPrice: "50000", priceChangePercent: "1", quoteVolume: "10", highPrice: "51000", lowPrice: "49000" },
    ]), { status: 200 });
  }
  if (endpoint.endsWith("/retry-test")) {
    calls += 1;
    if (calls === 2) return new Response(JSON.stringify({ ok: true }), { status: 429, headers: { "retry-after": "0.001" } });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }
  if (endpoint.endsWith("/ban-test")) return new Response("{}", { status: 418 });
  throw new Error(`Unexpected mocked Binance endpoint: ${endpoint}`);
};

calls = 0;
const universe = await eligibleUsdtPerpetualSymbols("testnet", true);
assert.deepEqual(universe.symbols, ["BTCUSDT", "ETHUSDT", "SOLUSDT"]);
assert.equal(universe.discovered, 6);
assert.equal(universe.eligible, 3);
assert.ok(universe.refreshedAt);
const tickers = await marketTickers("testnet");
assert.deepEqual(tickers.map((ticker) => ticker.symbol), ["BTCUSDT"]);

calls = 1;
assert.deepEqual(await publicFuturesRequest("testnet", "/fapi/v1/retry-test"), { ok: true });
assert.equal(calls, 3, "HTTP 429 should retry once, then return the successful response");
await assert.rejects(
  publicFuturesRequest("testnet", "/fapi/v1/ban-test"),
  /HTTP 418/,
  "HTTP 418 should stop requests immediately to avoid extending an IP ban",
);

console.log("PASS: exchangeInfo eligibility filters, full-universe discovery, ticker filtering, HTTP 429 retry, and HTTP 418 backoff");

import { createServer } from "node:http";
import type { Request } from "express";
import WebSocket, { WebSocketServer, type RawData } from "ws";
import app from "./app";
import { logger } from "./lib/logger";
import { bootstrapAdmin, readSession } from "./trading/auth";
import { config } from "./trading/env";
import {
  closeDatabase,
  first,
  initializeDatabase,
  persistDatabase,
} from "./trading/database";
import { readSettings } from "./trading/account";
import { startAutomationScheduler } from "./trading/engine";
import { shutdownUserDataStreams } from "./trading/user-data-stream";
import type { Role } from "./trading/types";

const server = createServer(app);
const webSockets = new WebSocketServer({ noServer: true });
const browserClients = new Set<WebSocket>();
let upstream: WebSocket | null = null;
let reconnectTimer: NodeJS.Timeout | null = null;
let reconnectDelay = 1000;
let shuttingDown = false;

function parseCookieHeader(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index > 0) {
      const name = part.slice(0, index).trim();
      const value = part.slice(index + 1).trim();
      try {
        cookies[name] = decodeURIComponent(value);
      } catch {
        return {};
      }
    }
  }
  return cookies;
}

function hasValidSession(request: import("node:http").IncomingMessage): boolean {
  const session = readSession({
    cookies: parseCookieHeader(request.headers.cookie),
  } as unknown as Request);
  if (!session) return false;
  const user = first<{
    role: Role;
    token_version: number;
  }>("SELECT role,token_version FROM users WHERE id = ? AND active = 1", [session.id]);
  return Boolean(
    user &&
      user.role === session.role &&
      Number(user.token_version) === session.tokenVersion,
  );
}

function sendToClients(message: unknown): void {
  const serialized = JSON.stringify(message);
  for (const client of browserClients) {
    if (client.readyState === WebSocket.OPEN) client.send(serialized);
  }
}

function handleUpstreamMessage(data: RawData): void {
  try {
    const rows = JSON.parse(data.toString()) as Array<{
      s?: string;
      c?: string;
      o?: string;
      h?: string;
      l?: string;
      q?: string;
    }>;
    if (!Array.isArray(rows)) return;
    const settings = readSettings();
    const symbols = new Set([...settings.symbols, "BTCUSDT", "ETHUSDT"]);
    const tickers = rows
      .filter((row) => row.s && symbols.has(row.s))
      .map((row) => ({
        symbol: row.s!,
        lastPrice: Number(row.c),
        changePercent:
          Number(row.o) > 0
            ? ((Number(row.c) - Number(row.o)) / Number(row.o)) * 100
            : 0,
        highPrice: Number(row.h),
        lowPrice: Number(row.l),
        quoteVolume: Number(row.q),
      }));
    if (tickers.length) {
      sendToClients({ type: "tickers", data: tickers, updatedAt: new Date().toISOString() });
    }
  } catch {
    logger.warn("Ignored an invalid upstream market data message");
  }
}

function connectMarketFeed(): void {
  if (shuttingDown) return;
  upstream = new WebSocket("wss://fstream.binance.com/ws/!miniTicker@arr");
  upstream.on("open", () => {
    reconnectDelay = 1000;
    logger.info("Connected to Binance public futures market stream");
    sendToClients({ type: "feed", connected: true });
  });
  upstream.on("message", handleUpstreamMessage);
  upstream.on("error", () => {
    logger.warn("Binance public market stream is temporarily unavailable");
  });
  upstream.on("close", () => {
    sendToClients({ type: "feed", connected: false });
    if (shuttingDown) return;
    reconnectTimer = setTimeout(connectMarketFeed, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 30_000);
  });
}

server.on("upgrade", (request, socket, head) => {
  const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
  if (pathname !== "/ws" || !hasValidSession(request)) {
    socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  webSockets.handleUpgrade(request, socket, head, (client) => {
    webSockets.emit("connection", client, request);
  });
});

webSockets.on("connection", (client) => {
  browserClients.add(client);
  const settings = readSettings();
  client.send(
    JSON.stringify({
      type: "state",
      data: {
        status: settings.botStatus,
        autoTrading: settings.autoTrading,
        environment: settings.environment,
        liveTradingEnabled: settings.liveTradingEnabled,
        entriesHalted: settings.botStatus === "emergency",
      },
    }),
  );
  client.on("close", () => browserClients.delete(client));
  client.on("error", () => browserClients.delete(client));
});

async function start(): Promise<void> {
  await initializeDatabase();
  await bootstrapAdmin();
  const scheduler = startAutomationScheduler();
  server.listen(config.port, "0.0.0.0", () => {
    logger.info({ port: config.port }, "Binance trading API listening");
  });
  connectMarketFeed();

  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "Shutting down Binance trading API");
    clearInterval(scheduler);
    shutdownUserDataStreams();
    if (reconnectTimer) clearTimeout(reconnectTimer);
    upstream?.close();
    for (const client of browserClients) client.close(1001, "Server shutting down");
    server.close(() => {
      persistDatabase();
      closeDatabase();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
}

start().catch((error: unknown) => {
  logger.error(
    { errorType: error instanceof Error ? error.name : "unknown" },
    "Binance trading API startup failed",
  );
  process.exit(1);
});

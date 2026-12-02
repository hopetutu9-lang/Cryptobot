import { createHash } from "node:crypto";
import WebSocket from "ws";
import { logger } from "../lib/logger";
import { withUserDatabase } from "./database";
import {
  createUserDataListenKey,
  getSavedCredentials,
  keepAliveUserDataListenKey,
  userDataStreamUrl,
} from "./exchange";
import { maintainTradeProtection } from "./execution";
import { syncAccount } from "./account";
import type { CredentialsRecord } from "./types";

interface UserStream {
  userId: number;
  fingerprint: string;
  credentials: CredentialsRecord;
  listenKey: string;
  socket: WebSocket | null;
  keepAliveTimer: NodeJS.Timeout;
  reconnectTimer: NodeJS.Timeout | null;
  reconnectDelay: number;
  handlingEvent: boolean;
  stopped: boolean;
}

const streams = new Map<number, UserStream>();

export async function ensureUserDataStream(userId: number): Promise<void> {
  const credentials = await withUserDatabase(userId, () => getSavedCredentials());
  if (!credentials) {
    stopUserDataStream(userId);
    return;
  }
  const fingerprint = createHash("sha256")
    .update(credentials.apiKey)
    .digest("hex")
    .slice(0, 20);
  const current = streams.get(userId);
  if (current?.fingerprint === fingerprint && !current.stopped) return;
  stopUserDataStream(userId);
  const listenKey = await createUserDataListenKey(credentials);
  const stream: UserStream = {
    userId,
    fingerprint,
    credentials,
    listenKey,
    socket: null,
    keepAliveTimer: setInterval(() => {
      void keepAliveUserDataListenKey(credentials, listenKey).catch(() => {
        scheduleReconnect(stream);
      });
    }, 25 * 60 * 1000),
    reconnectTimer: null,
    reconnectDelay: 1000,
    handlingEvent: false,
    stopped: false,
  };
  streams.set(userId, stream);
  connect(stream);
}

function connect(stream: UserStream): void {
  if (stream.stopped) return;
  const socket = new WebSocket(
    userDataStreamUrl(stream.credentials.environment, stream.listenKey),
  );
  stream.socket = socket;
  socket.on("open", () => {
    stream.reconnectDelay = 1000;
    logger.info({ userId: stream.userId }, "Connected a Binance account event stream");
  });
  socket.on("message", (raw) => {
    let event: { e?: string };
    try {
      event = JSON.parse(raw.toString()) as { e?: string };
    } catch {
      return;
    }
    if (event.e === "listenKeyExpired") {
      scheduleReconnect(stream);
      return;
    }
    if (event.e !== "ORDER_TRADE_UPDATE" && event.e !== "ACCOUNT_UPDATE") return;
    if (stream.handlingEvent) return;
    stream.handlingEvent = true;
    void withUserDatabase(stream.userId, async () => {
      await syncAccount();
      await maintainTradeProtection();
    }).catch(() => {
      logger.warn({ userId: stream.userId }, "Binance account event reconciliation failed");
    }).finally(() => {
      stream.handlingEvent = false;
    });
  });
  socket.on("error", () => {
    logger.warn({ userId: stream.userId }, "Binance account event stream encountered a connection error");
  });
  socket.on("close", () => scheduleReconnect(stream));
}

function scheduleReconnect(stream: UserStream): void {
  if (stream.stopped || stream.reconnectTimer) return;
  stream.socket?.terminate();
  stream.reconnectTimer = setTimeout(() => {
    stream.reconnectTimer = null;
    void reconnect(stream);
  }, stream.reconnectDelay);
  stream.reconnectDelay = Math.min(stream.reconnectDelay * 2, 30_000);
}

async function reconnect(stream: UserStream): Promise<void> {
  if (stream.stopped) return;
  try {
    const currentCredentials = await withUserDatabase(
      stream.userId,
      () => getSavedCredentials(),
    );
    if (!currentCredentials) {
      stopUserDataStream(stream.userId);
      return;
    }
    const fingerprint = createHash("sha256")
      .update(currentCredentials.apiKey)
      .digest("hex")
      .slice(0, 20);
    if (fingerprint !== stream.fingerprint) {
      stopUserDataStream(stream.userId);
      await ensureUserDataStream(stream.userId);
      return;
    }
    stream.credentials = currentCredentials;
    stream.listenKey = await createUserDataListenKey(currentCredentials);
    connect(stream);
    clearInterval(stream.keepAliveTimer);
    stream.keepAliveTimer = setInterval(() => {
      void keepAliveUserDataListenKey(stream.credentials, stream.listenKey).catch(() => {
        scheduleReconnect(stream);
      });
    }, 25 * 60 * 1000);
  } catch {
    scheduleReconnect(stream);
  }
}

export function stopUserDataStream(userId: number): void {
  const stream = streams.get(userId);
  if (!stream) return;
  stream.stopped = true;
  clearInterval(stream.keepAliveTimer);
  if (stream.reconnectTimer) clearTimeout(stream.reconnectTimer);
  stream.socket?.terminate();
  streams.delete(userId);
}

export function shutdownUserDataStreams(): void {
  for (const userId of streams.keys()) stopUserDataStream(userId);
}

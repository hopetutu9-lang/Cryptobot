export type EnvironmentName = "testnet" | "real";
export type Role = "admin" | "operator" | "viewer";
export type BotStatus = "stopped" | "running" | "paused" | "emergency";

export interface BotSettings {
  environment: EnvironmentName;
  botStatus: BotStatus;
  autoTrading: boolean;
  liveTradingEnabled: boolean;
  directionTimeframe: "4h" | "6h" | "12h" | "1d";
  confirmationTimeframe: "1h" | "2h" | "4h";
  setupTimeframe: "15m" | "30m" | "1h";
  riskPerTradePct: number;
  dailyLossLimitPct: number;
  maxPositions: number;
  leverage: number;
  marginMode: "ISOLATED" | "CROSSED";
  trailingStopEnabled: boolean;
  trailingStopDistancePct: number;
  trailingActivation: "TP1" | "TP2";
  symbols: string[];
  structureFilter: boolean;
  orderBlockFilter: boolean;
  liquiditySweepFilter: boolean;
  updatedAt: string;
}

export interface SessionUser {
  id: number;
  email: string;
  fullName: string;
  username: string;
  role: Role;
  tokenVersion: number;
}

export interface Candle {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  closeTime: number;
  closed: boolean;
}

export interface SignalRecord {
  id: number;
  symbol: string;
  direction: "LONG" | "SHORT";
  status: "accepted" | "rejected" | "open" | "closed";
  entry: number;
  stopLoss: number;
  takeProfits: number[];
  timeframe: string;
  confirmations: string[];
  reasons: string[];
  createdAt: string;
}

export interface CredentialsRecord {
  apiKey: string;
  apiSecret: string;
  environment: EnvironmentName;
}

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

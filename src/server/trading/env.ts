import path from "node:path";

function requiredSecret(name: string, minLength = 1): string {
  const value = process.env[name]?.trim();
  if (!value || value.length < minLength) {
    throw new Error(`${name} must be set to a value of at least ${minLength} characters.`);
  }
  return value;
}

const environment = process.env.DEFAULT_ENVIRONMENT?.toLowerCase() ?? "testnet";
if (environment !== "testnet" && environment !== "real") {
  throw new Error("DEFAULT_ENVIRONMENT must be either testnet or real.");
}

const encryptionKey = requiredSecret("ENCRYPTION_KEY");
if (!/^[a-fA-F0-9]{64}$/.test(encryptionKey)) {
  throw new Error("ENCRYPTION_KEY must contain exactly 64 hexadecimal characters.");
}

export const config = {
  nodeEnv: process.env.NODE_ENV ?? "development",
  adminEmail: (process.env.ADMIN_EMAIL ?? "turikumwenayofabrice3@gmail.com").trim().toLowerCase(),
  adminPassword: requiredSecret("ADMIN_PASSWORD", 12),
  jwtSecret: requiredSecret("JWT_SECRET", 32),
  encryptionKey,
  dataDir: path.resolve(process.env.DATA_DIR ?? "./data"),
  defaultEnvironment: environment as "testnet" | "real",
  enableLiveTrading: process.env.ENABLE_LIVE_TRADING === "true",
  secureCookies: process.env.NODE_ENV === "production",
  port: Number(process.env.PORT ?? 5000),
};

if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(config.adminEmail)) {
  throw new Error("ADMIN_EMAIL must be a valid email address.");
}

if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
  throw new Error("PORT must be a valid TCP port.");
}

if (config.defaultEnvironment === "real" && !config.enableLiveTrading) {
  config.defaultEnvironment = "testnet";
}

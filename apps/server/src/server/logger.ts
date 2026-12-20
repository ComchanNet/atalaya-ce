import pino from "pino";

const globalForLogger = globalThis as unknown as { atalayaLogger?: pino.Logger };

export const logger: pino.Logger =
  globalForLogger.atalayaLogger ??
  (globalForLogger.atalayaLogger = pino({
    level: process.env.LOG_LEVEL ?? "info",
    base: { service: "atalaya-server" },
    redact: {
      paths: [
        "password",
        "*.password",
        "newPassword",
        "*.newPassword",
        "headers.cookie",
        "headers.authorization",
        "FIREBASE_SERVICE_ACCOUNT",
        "*.FIREBASE_SERVICE_ACCOUNT",
        "token",
        "*.token",
        "tokens",
        "*.tokens",
      ],
      censor: "[redacted]",
    },
  }));

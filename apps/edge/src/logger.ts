import pino from "pino";

export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  base: { service: "atalaya-edge" },
  redact: {
    paths: ["apiKey", "*.apiKey", "headers.authorization", "password", "*.password", "*.*.password"],
    censor: "[redacted]",
  },
});

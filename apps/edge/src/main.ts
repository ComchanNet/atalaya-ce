import { access, constants, mkdir } from "node:fs/promises";
import { loadConfig } from "./config";
import { logger } from "./logger";
import { listSerialDevices } from "./serial";
import { GatewayClient } from "./ws-client";

const AGENT_VERSION = process.env.ATALAYA_EDGE_VERSION ?? "0.0.0-dev";

async function main() {
  const config = loadConfig();
  logger.level = config.LOG_LEVEL;
  logger.info({ version: AGENT_VERSION, server: config.wsUrl }, "atalaya edge starting");

  // The data dir holds the outbox and dedupe state (milestone 1). Never repeater passwords.
  await mkdir(config.ATALAYA_DATA_DIR, { recursive: true });
  await access(config.ATALAYA_DATA_DIR, constants.W_OK);

  const devices = await listSerialDevices().catch((err: Error) => {
    logger.warn({ err: err.message }, "could not list serial devices");
    return [];
  });
  logger.info({ devices }, `found ${devices.length} serial device(s)`);

  const client = new GatewayClient({
    url: config.wsUrl,
    apiKey: config.ATALAYA_API_KEY,
    agentVersion: AGENT_VERSION,
    logger,
  });
  client.start();

  const shutdown = async (signal: string) => {
    logger.info({ signal }, "shutting down");
    await client.stop();
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err: unknown) => {
  logger.fatal({ err: err instanceof Error ? err.message : err }, "edge failed to start");
  process.exit(1);
});

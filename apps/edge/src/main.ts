import { access, constants, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { configureSimulator } from "@atalaya/driver-meshcore/edge";
import {
  EDGE_REVISION,
  encode,
  COMPUTER_EDGE_PROTOCOL_VERSION,
  type Message,
  type ServerToEdgeType,
} from "@atalaya/protocol";
import { loadConfig } from "./config";
import { ServerConnection } from "./connection";
import { createInstaller } from "./flash";
import { edgeHealth, startHealthServer } from "./health";
import { logger } from "./logger";
import { Outbox } from "./outbox";
import { RadioManager, type Send } from "./radio/manager";
import { parseAllowedHosts } from "./rules";
import { listSerialDevices, type SerialDevice } from "./serial";

const AGENT_VERSION = process.env.ATALAYA_EDGE_VERSION ?? "0.0.0-dev";
const INVENTORY_INTERVAL_MS = 15_000;

async function ports(): Promise<SerialDevice[]> {
  return listSerialDevices().catch((err: Error) => {
    logger.warn({ err: err.message }, "could not list serial devices");
    return [];
  });
}

/** `dir`, created if need be, when the edge can write to it; otherwise null. */
async function writableDir(dir: string): Promise<string | null> {
  try {
    await mkdir(dir, { recursive: true });
    await access(dir, constants.W_OK);
    return dir;
  } catch {
    return null;
  }
}

async function main() {
  const config = loadConfig();
  logger.level = config.LOG_LEVEL;
  logger.info({ version: AGENT_VERSION, server: config.wsUrl }, "atalaya edge starting");

  // The data directory is optional. It holds the outbox of results not yet delivered, so they also
  // survive a restart (without it they wait in memory), and what simulated radios remember. Never
  // repeater passwords or the radios to use.
  const dataDir = await writableDir(config.ATALAYA_DATA_DIR);
  if (dataDir) {
    // Older versions kept the radio set here. The server sends it on every connect.
    await rm(join(dataDir, "radios.json"), { force: true }).catch(() => undefined);
  } else
    logger.info(
      { dir: config.ATALAYA_DATA_DIR },
      "no writable data directory: undelivered results are kept in memory only",
    );
  const outbox = new Outbox(dataDir);
  const outboxFailed = (err: Error) => logger.error({ err: err.message }, "outbox write failed");
  // Simulated repeaters keep their access lists here, as real ones keep them in flash.
  configureSimulator(dataDir ? { stateDir: join(dataDir, "simulator") } : {});

  // Set below; radios report only once the server has sent the set.
  const link: { connection?: ServerConnection } = {};
  const send: Send = (type, payload, opts) => {
    const frame = encode(type, payload);
    const transmit = (f: string) => link.connection?.sendFrame(f) ?? false;
    if (opts?.durable) void outbox.send(frame, transmit).catch(outboxFailed);
    else transmit(frame);
  };

  const radios = new RadioManager({
    allowedHosts: parseAllowedHosts(config.ATALAYA_ALLOWED_TCP_HOSTS),
    allowedMqttHosts: parseAllowedHosts(config.ATALAYA_ALLOWED_MQTT_HOSTS),
    agentVersion: AGENT_VERSION,
    logger,
    send,
    installer: createInstaller({ server: config.wsUrl, apiKey: config.ATALAYA_API_KEY }),
  });

  let lastInventory = JSON.stringify(await ports());

  // Handle server messages one at a time, so a sync is applied before the commands that follow it.
  let chain: Promise<unknown> = Promise.resolve();
  const handle = async (msg: Message<ServerToEdgeType>) => {
    switch (msg.type) {
      case "radio.sync":
        return send("radio.sync.ack", await radios.applySync(msg.payload));
      case "radio.test":
        // Tests run alongside other messages; they can take up to 20 s.
        void radios.test(msg.payload).then((r) => send("radio.test.result", r, { durable: true }));
        return;
      case "credential.set":
        // Never log this message: it carries a repeater admin password.
        return radios.setCredential(msg.payload.commandId, msg.payload.secret);
      case "cmd.request":
        return radios.command(msg.payload);
      case "cmd.cancel":
        return radios.cancel(msg.payload.commandId);
      case "edge.revoke":
        logger.error({ reason: msg.payload.reason }, "the server revoked this edge's key");
        await link.connection?.stop("revoked");
        return radios.stop();
    }
  };

  const connection = new ServerConnection({
    url: config.wsUrl,
    apiKey: config.ATALAYA_API_KEY,
    agentVersion: AGENT_VERSION,
    logger,
    hello: async () => {
      const serialPorts = await ports();
      lastInventory = JSON.stringify(serialPorts);
      return {
        protocolVersion: COMPUTER_EDGE_PROTOCOL_VERSION,
        agentVersion: AGENT_VERSION,
        technologies: ["meshcore"],
        serialPorts,
        radioSetVersion: radios.version,
        edgeRevision: EDGE_REVISION,
      };
    },
    onReady: () => {
      radios.reportAll();
      void outbox
        .flush((frame) => connection.sendFrame(frame))
        .then((n) => {
          if (n) logger.info({ count: n }, "delivered results from the outbox");
        })
        .catch(outboxFailed);
    },
    onClosed: () => void outbox.disconnected().catch(outboxFailed),
    onMessage: (msg) => {
      // At once: a message being handled may take a while.
      if (msg.type === "received") return outbox.received(msg.payload.id);
      chain = chain
        .then(() => handle(msg))
        .catch((err: Error) => logger.error({ type: msg.type, err: err.message }, "message failed"));
    },
  });
  link.connection = connection;
  connection.start();

  const inventory = setInterval(async () => {
    const current = await ports();
    const text = JSON.stringify(current);
    if (text !== lastInventory && connection.send("edge.inventory", { serialPorts: current }))
      lastInventory = text;
  }, INVENTORY_INTERVAL_MS);
  inventory.unref();

  startHealthServer(config.ATALAYA_HEALTH_PORT, () =>
    edgeHealth({
      server: connection.state,
      radios: radios.health(),
      graceMs: config.ATALAYA_HEALTH_RADIO_GRACE * 1000,
    }),
  );

  // Keep the process alive even when only timers that are unref'd remain (e.g. after revocation).
  const keepAlive = setInterval(() => undefined, 60 * 60_000);

  const shutdown = async (signal: string) => {
    logger.info({ signal }, "shutting down");
    clearInterval(keepAlive);
    clearInterval(inventory);
    await connection.stop();
    await radios.stop();
    await outbox.settled();
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err: unknown) => {
  logger.fatal({ err: err instanceof Error ? err.message : err }, "edge failed to start");
  process.exit(1);
});

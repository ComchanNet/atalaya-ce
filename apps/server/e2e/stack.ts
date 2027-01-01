// Starts everything the browser tests need, and stops it again: TimescaleDB and Redis in containers,
// the built server, and the built edge client.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startTestDatabase } from "@atalaya/db/testing";
import { sampleEsp32App, sampleMerged } from "@atalaya/driver-core/firmware-samples";
import { EDGE_WS_PATH, type EdgeDevice } from "@atalaya/protocol";
import { Redis } from "ioredis";
import { GenericContainer } from "testcontainers";
import { startSimulatedDevice, type SimulatedDevice } from "../test/simulated-device";

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));

const officialReleases = () => ({
  fetchedAt: Date.now(),
  releases: ["v1.21.0", "v1.20.0"].map((version) => ({
    version,
    stage: "release",
    publishedAt: "2026-12-03T10:00:00Z",
    page: `https://github.com/meshcore-dev/MeshCore/releases/tag/companion-${version}`,
    files: ["Heltec_v3", "heltec_v4", "RAK_4631"].map((board, i) => ({
      board,
      name: `${board}_companion_radio_usb-${version}-a292187.bin`,
      size: 1000,
      sha256: String(i).repeat(64),
      url: "https://github.com/meshcore-dev/MeshCore/releases/download/none",
    })),
  })),
});

/** The firmware with the edge built in, for a Heltec V4. Its bytes do not compress, as real ones. */
function edgeFirmware() {
  const app = sampleEsp32App({ size: 150_000 });
  randomBytes(140_000).copy(app, 4_096);
  const merged = sampleMerged(app);
  const asset = (bytes: Buffer, end: string) => ({
    name: `heltec_v4_companion_observer_mqtt-v1.19.0.2-atalaya-a292187${end}.bin`,
    size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    url: "https://github.com/ComchanNet/MeshCore/releases/download/none",
  });
  const file = {
    board: "heltec_v4_companion_observer_mqtt",
    ...asset(app, ""),
    merged: asset(merged, "-merged"),
  };
  const release = {
    version: "1.19.0.2",
    stage: "release",
    publishedAt: "2026-12-30T10:00:00Z",
    page: "https://github.com/ComchanNet/MeshCore/releases/tag/none",
    files: [file],
  };
  return { app, merged, file, list: { fetchedAt: Date.now(), releases: [release] } };
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

function run(name: string, script: string, cwd: string, env: Record<string, string>) {
  const child = spawn(process.execPath, [script], {
    cwd,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: "production", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  const keep = (chunk: Buffer) => (log = (log + chunk.toString()).slice(-20_000));
  child.stdout.on("data", keep);
  child.stderr.on("data", keep);
  return { name, child, log: () => log };
}

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((r) => child.once("exit", r));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
  await exited;
  clearTimeout(timer);
}

export interface Stack {
  url: string;
  databaseUrl: string;
  adminPassword: string;
  /** The newest firmware with the edge built in. */
  firmware: { app: Buffer; merged: Buffer };
  /** Runs the edge client with a key from the page. */
  startEdge: (apiKey: string) => void;
  /** Connects a simulated MeshCore device that runs the edge itself. */
  startDevice: (
    apiKey: string,
    device: EdgeDevice,
    answer?: Parameters<typeof startSimulatedDevice>[3],
  ) => SimulatedDevice;
  /** The database goes away, as when its host fails. */
  stopDatabase: () => Promise<void>;
  logs: () => string;
  stop: () => Promise<void>;
}

export async function startStack(): Promise<Stack> {
  const [pg, redis, port, dataDir] = await Promise.all([
    startTestDatabase(),
    new GenericContainer("redis:7-alpine").withExposedPorts(6379).start(),
    freePort(),
    mkdtemp(join(tmpdir(), "atalaya-e2e-")),
  ]);
  // The firmware releases as if just fetched: the tests ask GitHub nothing.
  const cache = new Redis(`redis://${redis.getHost()}:${redis.getMappedPort(6379)}`);
  await cache.set("atalaya:firmware-releases:1:official", JSON.stringify(officialReleases()));
  const { app, merged, file, list } = edgeFirmware();
  await cache.set("atalaya:firmware-releases:1:atalaya", JSON.stringify(list));
  await cache.set(`atalaya:firmware-edge:${file.sha256}`, app);
  await cache.set(`atalaya:firmware-edge:${file.merged.sha256}`, merged);
  cache.disconnect();
  const url = `http://localhost:${port}`;
  const adminPassword = randomBytes(12).toString("hex");
  const running = [
    run("server", "dist/server.js", at(".."), {
      PORT: String(port),
      DATABASE_URL: pg.getConnectionUri(),
      REDIS_URL: `redis://${redis.getHost()}:${redis.getMappedPort(6379)}`,
      ATALAYA_PUBLIC_URL: url,
      BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
      ATALAYA_ADMIN_PASSWORD: adminPassword,
      ATALAYA_DEV_RADIOS: "true",
      ATALAYA_MIGRATIONS_DIR: at("../../../packages/db/drizzle"),
      LOG_LEVEL: "warn",
    }),
  ];
  const logs = () => running.map((r) => `--- ${r.name}\n${r.log()}`).join("\n");
  const devices: SimulatedDevice[] = [];
  const stopAll = async () => {
    for (const d of devices) d.stop();
    // The edge first, then the server, then what it needs.
    for (const r of running.toReversed()) await stop(r.child);
    await Promise.all([pg.stop(), redis.stop(), rm(dataDir, { recursive: true, force: true })]);
  };

  const deadline = Date.now() + 60_000;
  for (;;) {
    const ok = await fetch(`${url}/api/health`).then(
      (r) => r.ok,
      () => false,
    );
    if (ok) break;
    if (Date.now() > deadline || running[0]!.child.exitCode !== null) {
      const text = logs();
      await stopAll();
      throw new Error(`the server did not start\n${text}`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return {
    url,
    databaseUrl: pg.getConnectionUri(),
    adminPassword,
    firmware: { app, merged },
    startEdge: (apiKey) =>
      void running.push(
        run("edge", "dist/main.js", at("../../edge"), {
          ATALAYA_URL: url,
          ATALAYA_ALLOW_INSECURE: "true",
          ATALAYA_API_KEY: apiKey,
          ATALAYA_DATA_DIR: dataDir,
          ATALAYA_HEALTH_PORT: "0",
          LOG_LEVEL: "info",
        }),
      ),
    startDevice: (apiKey, device, answer) => {
      const d = startSimulatedDevice(url.replace("http", "ws") + EDGE_WS_PATH, apiKey, device, answer);
      devices.push(d);
      return d;
    },
    stopDatabase: async () => {
      await pg.stop();
    },
    logs,
    stop: stopAll,
  };
}

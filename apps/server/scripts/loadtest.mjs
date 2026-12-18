// Load test (plan §14): many edges and repeaters against a running stack.
//
//   node scripts/loadtest.mjs seed    [--edges 500] [--per-edge 10] [--keys FILE]
//   node scripts/loadtest.mjs run     [--keys FILE] [--servers ws://localhost:3000,ws://localhost:3001]
//                                     [--op-ms 250] [--burst] [--settle 30] [--hold 60]
//   node scripts/loadtest.mjs cleanup
//
// `seed` writes the edges, radios and repeaters straight into the database, owned by a user that
// cannot sign in (`loadtest`), and the edge keys to FILE. `run` connects one fake edge per key,
// speaking the real edge protocol: it answers the radio sync, heartbeats and every command, taking
// --op-ms per operation, one command at a time per radio like a real companion radio. With
// --burst, it then asks for telemetry from every repeater at once (the worst case; normally they
// are spread over their interval) and reports how the stack kept up. `cleanup` removes it all.
//
// Talks to the database (DATABASE_URL) and Redis (REDIS_URL) the stack uses; defaults suit
// docker/compose.yaml. Not for production systems.
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { parseArgs } from "node:util";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import pg from "pg";
import WebSocket from "ws";

const { values: args, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    edges: { type: "string", default: "500" },
    "per-edge": { type: "string", default: "10" },
    keys: { type: "string", default: "loadtest-keys.json" },
    servers: { type: "string", default: "ws://localhost:3000,ws://localhost:3001" },
    "op-ms": { type: "string", default: "250" },
    burst: { type: "boolean", default: false },
    settle: { type: "string", default: "30" },
    hold: { type: "string", default: "60" },
    containers: {
      type: "string",
      default: "atalaya-server-1,atalaya-server-2-1,atalaya-postgres-1,atalaya-redis-1",
    },
  },
});
const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://atalaya:atalaya@localhost:5432/atalaya";
const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";
const OWNER = "loadtest";
const PROTOCOL_VERSION = 2;

const hex = (bytes) => randomBytes(bytes).toString("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (sorted, p) =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : NaN;
const summary = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return { n: s.length, p50: pct(s, 50), p95: pct(s, 95), p99: pct(s, 99), max: s.at(-1) };
};

// ---- seed ----------------------------------------------------------------------------------

async function seed() {
  const edgeCount = Number(args.edges);
  const perEdge = Number(args["per-edge"]);
  const db = new pg.Client({ connectionString: DATABASE_URL });
  await db.connect();
  const [{ n }] = (await db.query("SELECT count(*)::int AS n FROM edges WHERE owner_id = $1", [OWNER])).rows;
  if (n) throw new Error(`load-test data already exists (${n} edges); run cleanup first`);
  await db.query(
    `INSERT INTO users (id, name, email, username, display_username, email_verified, created_at, updated_at)
     VALUES ($1, 'Load test', 'loadtest@atalaya.invalid', $1, $1, true, now(), now())
     ON CONFLICT (id) DO NOTHING`,
    [OWNER],
  );
  const keys = [];
  await db.query("BEGIN");
  for (let e = 0; e < edgeCount; e++) {
    const prefix = hex(4);
    const key = `atl_edge_${prefix}_${randomBytes(32).toString("base64url")}`;
    const hash = createHash("sha256").update(key).digest("hex");
    const name = `Load edge ${String(e + 1).padStart(3, "0")}`;
    const {
      rows: [edge],
    } = await db.query(
      `INSERT INTO edges (owner_id, name, key_prefix, key_hash, radio_set_version)
       VALUES ($1, $2, $3, $4, 1) RETURNING id`,
      [OWNER, name, prefix, hash],
    );
    const {
      rows: [radio],
    } = await db.query(
      `INSERT INTO radios (edge_id, owner_id, name, technology, transport, transport_config, status, self_public_key)
       VALUES ($1, $2, $3, 'meshcore', 'tcp', $4, 'active', $5) RETURNING id`,
      [edge.id, OWNER, `${name} radio`, { kind: "tcp", host: "192.0.2.1", port: 5000 }, hex(32)],
    );
    const values = [];
    const params = [OWNER, radio.id];
    for (let r = 0; r < perEdge; r++) {
      params.push(hex(32), `${name} rpt ${r + 1}`);
      values.push(
        `($1, $2, 'meshcore', $${params.length - 1}, $${params.length}, 'v1.9.0', 'ready', true, 60)`,
      );
    }
    await db.query(
      `INSERT INTO repeaters (owner_id, radio_id, technology, public_key, name, firmware_version, status, telemetry_enabled, telemetry_interval_min)
       VALUES ${values.join(",")}`,
      params,
    );
    keys.push(key);
  }
  await db.query("COMMIT");
  writeFileSync(args.keys, JSON.stringify(keys), { mode: 0o600 });
  console.log(
    `seeded ${edgeCount} edges, ${edgeCount} radios, ${edgeCount * perEdge} repeaters; keys in ${args.keys}`,
  );
  await db.end();
}

// ---- run -----------------------------------------------------------------------------------

/** One fake edge: the edge side of the protocol, with a radio that does one command at a time. */
class FakeEdge {
  constructor(url, key, stats, opMs) {
    Object.assign(this, { url, key, stats, opMs });
    this.queue = Promise.resolve();
  }

  send(type, payload, replyTo) {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(
      JSON.stringify({
        v: 1,
        type,
        id: randomUUID(),
        ts: Date.now(),
        payload,
        ...(replyTo ? { replyTo } : {}),
      }),
    );
    this.stats.framesOut++;
  }

  connect() {
    const started = performance.now();
    return new Promise((resolve) => {
      const ws = new WebSocket(`${this.url}/api/edge/v1/ws`, {
        headers: { authorization: `Bearer ${this.key}`, "user-agent": "atalaya-loadtest/1" },
        handshakeTimeout: 30_000,
      });
      this.ws = ws;
      ws.on("open", () => {
        this.stats.upgrade.push(performance.now() - started);
        this.send("hello", {
          protocolVersion: PROTOCOL_VERSION,
          agentVersion: "loadtest",
          technologies: ["meshcore"],
          serialPorts: [],
          radioSetVersion: 0,
        });
      });
      ws.on("message", (raw) => {
        this.stats.framesIn++;
        const msg = JSON.parse(raw.toString());
        if (msg.type === "welcome") {
          this.stats.welcome.push(performance.now() - started);
          this.stats.connected++;
          resolve(true);
        } else if (msg.type === "ping") this.send("pong", {});
        else if (msg.type === "radio.sync")
          this.send("radio.sync.ack", {
            version: msg.payload.version,
            radios: msg.payload.radios.map((r) => ({ radioId: r.radioId, state: "connected" })),
          });
        else if (msg.type === "cmd.request") this.onCommand(msg.payload);
      });
      ws.on("unexpected-response", (_req, res) => {
        this.stats.errors.push(`handshake ${res.statusCode}`);
        ws.terminate();
        resolve(false);
      });
      ws.on("error", (err) => {
        this.stats.errors.push(`ws ${err.message}`);
        resolve(false);
      });
      ws.on("close", (code) => {
        if (!this.closing) this.stats.errors.push(`closed ${code}`);
        resolve(false);
      });
    });
  }

  onCommand(cmd) {
    this.stats.commands++;
    this.send("cmd.ack", { commandId: cmd.commandId, queuePosition: 0 });
    // The radio serves one command at a time, each operation taking about --op-ms.
    this.queue = this.queue.then(async () => {
      const results = [];
      for (const [index, op] of cmd.operations.entries()) {
        const took = Math.round(this.opMs * (0.5 + Math.random()));
        await sleep(took);
        results.push({ index, ok: true, durationMs: took, data: fakeData(op) });
      }
      this.send("cmd.result", { commandId: cmd.commandId, status: "succeeded", results });
      this.stats.results++;
    });
  }

  close() {
    this.closing = true;
    this.ws?.close(1000);
  }
}

function fakeData(op) {
  if (op.kind === "login") return { role: "admin" };
  if (op.kind === "status")
    return {
      batteryMv: 3900 + Math.round(Math.random() * 300),
      noiseFloor: -112 + Math.round(Math.random() * 6),
      lastRssi: -90 - Math.round(Math.random() * 20),
      lastSnr: 5 + Math.random() * 5,
      uptimeS: 86_400,
      packetsRecv: 1200,
      packetsSent: 800,
    };
  if (op.kind === "telemetry") return { lpp: [] };
  return "ok";
}

/** CPU and memory of the stack's containers, sampled every few seconds. */
function sampleContainers(names) {
  const exec = promisify(execFile);
  const peak = {};
  let stop = false;
  const loop = (async () => {
    while (!stop) {
      try {
        const { stdout } = await exec("docker", [
          "stats",
          "--no-stream",
          "--format",
          "{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}",
          ...names,
        ]);
        for (const line of stdout.trim().split("\n")) {
          const [name, cpu, mem] = line.split("\t");
          const cpuPct = parseFloat(cpu);
          const memMiB = parseMem(mem.split("/")[0].trim());
          const p = (peak[name] ??= { cpuPct: 0, memMiB: 0, samples: [] });
          p.cpuPct = Math.max(p.cpuPct, cpuPct);
          p.memMiB = Math.max(p.memMiB, memMiB);
          p.samples.push(cpuPct);
        }
      } catch {
        // docker unavailable: no resource figures
        return;
      }
      await sleep(2000);
    }
  })();
  return async () => {
    stop = true;
    await loop;
    return Object.fromEntries(
      Object.entries(peak).map(([k, v]) => [
        k,
        {
          peakCpuPct: v.cpuPct,
          meanCpuPct: +(v.samples.reduce((a, b) => a + b, 0) / v.samples.length).toFixed(1),
          peakMemMiB: Math.round(v.memMiB),
        },
      ]),
    );
  };
}

function parseMem(s) {
  const m = /([\d.]+)\s*([KMG]i?B)/.exec(s);
  if (!m) return 0;
  const n = parseFloat(m[1]);
  return m[2].startsWith("G") ? n * 1024 : m[2].startsWith("K") ? n / 1024 : n;
}

/** How long the web UI takes to answer while the stack is busy. */
function probeHttp(base) {
  const times = [];
  let stop = false;
  const loop = (async () => {
    while (!stop) {
      const t = performance.now();
      try {
        const res = await fetch(`${base}/api/health`);
        await res.text();
        times.push(performance.now() - t);
      } catch {
        times.push(Infinity);
      }
      await sleep(500);
    }
  })();
  return async () => {
    stop = true;
    await loop;
    return summary(times);
  };
}

async function run() {
  const keys = JSON.parse(readFileSync(args.keys, "utf8"));
  const servers = args.servers.split(",");
  const opMs = Number(args["op-ms"]);
  const stats = {
    upgrade: [],
    welcome: [],
    connected: 0,
    errors: [],
    commands: 0,
    results: 0,
    framesIn: 0,
    framesOut: 0,
  };
  const db = new pg.Client({ connectionString: DATABASE_URL });
  await db.connect();
  const startedAt = new Date();
  const stopContainers = sampleContainers(args.containers.split(","));
  const stopProbe = probeHttp(servers[0].replace(/^ws/, "http"));

  // Connect in waves of 50, like edges coming back after a server restart.
  const edges = keys.map((k, i) => new FakeEdge(servers[i % servers.length], k, stats, opMs));
  const t0 = performance.now();
  for (let i = 0; i < edges.length; i += 50)
    await Promise.all(edges.slice(i, i + 50).map((e) => e.connect()));
  const connectS = (performance.now() - t0) / 1000;
  console.log(`connected ${stats.connected}/${edges.length} edges in ${connectS.toFixed(1)} s`);

  await sleep(Number(args.settle) * 1000);
  const linked = (
    await db.query(
      `SELECT count(*)::int AS n FROM radios WHERE owner_id = $1 AND link_status = 'connected'`,
      [OWNER],
    )
  ).rows[0].n;
  const online = (
    await db.query(`SELECT count(*)::int AS n FROM edges WHERE owner_id = $1 AND status = 'online'`, [OWNER])
  ).rows[0].n;
  console.log(`after ${args.settle} s: ${online} edges online, ${linked} radios linked`);

  let burst;
  if (args.burst) {
    const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: null });
    const queue = new Queue("telemetry", { connection: redis });
    const reps = (await db.query(`SELECT id FROM repeaters WHERE owner_id = $1`, [OWNER])).rows;
    const runId = Date.now();
    const tb = performance.now();
    await queue.addBulk(
      reps.map((r) => ({
        name: "collect",
        data: { repeaterId: r.id },
        opts: { jobId: `loadtest-${runId}-${r.id}`, removeOnComplete: true, removeOnFail: 100 },
      })),
    );
    console.log(`queued telemetry for ${reps.length} repeaters`);
    // Wait until every collection has finished, or --hold runs out.
    const deadline = Date.now() + Number(args.hold) * 1000;
    let done = 0;
    while (Date.now() < deadline) {
      await sleep(2000);
      done = (
        await db.query(
          `SELECT count(*)::int AS n FROM telemetry_samples s JOIN repeaters r ON r.id = s.repeater_id
           WHERE r.owner_id = $1 AND s.collected_at >= $2`,
          [OWNER, startedAt],
        )
      ).rows[0].n;
      process.stdout.write(`\r  samples ${done}/${reps.length}`);
      if (done >= reps.length) break;
    }
    process.stdout.write("\n");
    burst = { repeaters: reps.length, samples: done, seconds: +((performance.now() - tb) / 1000).toFixed(1) };
    await queue.close();
    redis.disconnect();
  } else {
    await sleep(Number(args.hold) * 1000);
  }

  const resources = await stopContainers();
  const http = await stopProbe();
  const cmdRows = (
    await db.query(
      `SELECT c.status, count(*)::int AS n,
              percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM c.completed_at - c.queued_at) * 1000) AS p50,
              percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM c.completed_at - c.queued_at) * 1000) AS p95,
              percentile_cont(0.99) WITHIN GROUP (ORDER BY extract(epoch FROM c.completed_at - c.queued_at) * 1000) AS p99,
              percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM c.sent_at - c.queued_at) * 1000) AS deliver_p50,
              percentile_cont(0.99) WITHIN GROUP (ORDER BY extract(epoch FROM c.sent_at - c.queued_at) * 1000) AS deliver_p99
       FROM commands c JOIN edges e ON e.id = c.edge_id
       WHERE e.owner_id = $1 AND c.queued_at >= $2
       GROUP BY c.status`,
      [OWNER, startedAt],
    )
  ).rows;
  const samples = (
    await db.query(
      `SELECT s.outcome, count(*)::int AS n FROM telemetry_samples s JOIN repeaters r ON r.id = s.repeater_id
       WHERE r.owner_id = $1 AND s.collected_at >= $2 GROUP BY s.outcome`,
      [OWNER, startedAt],
    )
  ).rows;

  for (const e of edges) e.close();
  await sleep(1000);
  await db.end();

  const round = (o) =>
    Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === "number" ? Math.round(v) : v]));
  const report = {
    edges: edges.length,
    servers,
    opMs,
    connect: {
      seconds: +connectS.toFixed(1),
      upgradeMs: round(summary(stats.upgrade)),
      welcomeMs: round(summary(stats.welcome)),
    },
    settled: { edgesOnline: online, radiosLinked: linked },
    burst,
    commands: cmdRows.map(round),
    telemetrySamples: samples,
    fakeEdges: {
      commands: stats.commands,
      results: stats.results,
      framesIn: stats.framesIn,
      framesOut: stats.framesOut,
    },
    errors: [...new Set(stats.errors)].slice(0, 20),
    errorCount: stats.errors.length,
    healthMs: round(http),
    resources,
  };
  console.log(JSON.stringify(report, null, 2));
}

// ---- cleanup -------------------------------------------------------------------------------

async function cleanup() {
  const db = new pg.Client({ connectionString: DATABASE_URL });
  await db.connect();
  const reps = (await db.query(`SELECT id FROM repeaters WHERE owner_id = $1`, [OWNER])).rows;
  const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: null });
  const queue = new Queue("telemetry", { connection: redis });
  for (const r of reps) await queue.removeJobScheduler(`telemetry:${r.id}`);
  await queue.close();
  redis.disconnect();
  await db.query("BEGIN");
  await db.query(
    `DELETE FROM telemetry_samples WHERE repeater_id IN (SELECT id FROM repeaters WHERE owner_id = $1)`,
    [OWNER],
  );
  await db.query(`DELETE FROM commands WHERE edge_id IN (SELECT id FROM edges WHERE owner_id = $1)`, [OWNER]);
  await db.query(`DELETE FROM repeaters WHERE owner_id = $1`, [OWNER]);
  await db.query(`DELETE FROM radios WHERE owner_id = $1`, [OWNER]);
  await db.query(`DELETE FROM edges WHERE owner_id = $1`, [OWNER]);
  await db.query(`DELETE FROM users WHERE id = $1`, [OWNER]);
  await db.query("COMMIT");
  await db.end();
  console.log(`removed the load-test user, its edges, radios and ${reps.length} repeaters`);
}

const commandsByName = { seed, run, cleanup };
const fn = commandsByName[positionals[0]];
if (!fn) {
  console.error("usage: node scripts/loadtest.mjs seed|run|cleanup [options]");
  process.exit(2);
}
await fn();

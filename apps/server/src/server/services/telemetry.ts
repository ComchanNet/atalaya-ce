// Telemetry: one collection per repeater per interval (plan §9.5). When the edge or radio is down, a
// sample with that outcome is written instead, so gaps in the charts are explicit, not guessed.
import { instruments } from "../observability";
import { commands, radios, repeaters, telemetrySamples, users, type Database } from "@atalaya/db";
import { and, asc, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { definitions } from "../drivers";
import { edgesOnline } from "../gateway/bus";
import { issueCommand, type Ctx } from "./edges";
import { notifyAudience, TRUSTED, type RepeaterStatus } from "./repeater-core";

/** Room for the steps and their retries after no reply (see STEP_RETRY). */
export const TELEMETRY_TIMEOUT_MS = 150_000;

export type TelemetryOutcome = (typeof telemetrySamples.$inferInsert)["outcome"];
export type CollectResult = "sent" | "edge_offline" | "radio_offline" | "busy" | "skipped";

/** Starts one collection, or records why it could not run. */
export async function collectTelemetry(
  db: Database,
  redis: Ctx["redis"],
  repeaterId: string,
): Promise<CollectResult> {
  const [rep] = await db.select().from(repeaters).where(eq(repeaters.id, repeaterId)).limit(1);
  if (!rep?.telemetryEnabled || !TRUSTED.includes(rep.status as RepeaterStatus)) return "skipped";
  const [radio] = await db.select().from(radios).where(eq(radios.id, rep.radioId)).limit(1);
  if (!radio || radio.status === "disabled") return "skipped";
  const gap = async (outcome: TelemetryOutcome) => {
    await db
      .insert(telemetrySamples)
      .values({ repeaterId: rep.id, collectedAt: new Date(), outcome })
      .onConflictDoNothing();
    instruments.telemetrySamples.add(1, { outcome });
    return outcome as CollectResult;
  };
  if (!(await edgesOnline(redis, [radio.edgeId])).size) return gap("edge_offline");
  if (radio.status !== "active" || radio.linkStatus !== "connected") return gap("radio_offline");
  // A collection still on its way (slow mesh, long queue) is not doubled up.
  if (await telemetryInFlight(db, rep.id)) return "busy";
  const driver = definitions.get(rep.technology);
  await issueCommand({ db, redis, userId: rep.ownerId }, radio, {
    kind: "telemetry",
    operations: driver.planTelemetryCollect(),
    repeaterId: rep.id,
    targetPublicKey: rep.publicKey,
    priority: "telemetry",
    timeoutMs: TELEMETRY_TIMEOUT_MS,
    origin: "scheduler",
  });
  // Everyone with the repeater open sees the collection as on its way.
  await notifyAudience(db, redis, rep.id);
  return "sent";
}

export interface InFlightTelemetry {
  queuedAt: Date;
  origin: string;
  requestedBy: string | null;
  requesterName: string | null;
}

/** The telemetry request on its way to the repeater, scheduled or asked for by anyone, if any. */
export async function telemetryInFlight(db: Database, repeaterId: string): Promise<InFlightTelemetry | null> {
  const [row] = await db
    .select({
      queuedAt: commands.queuedAt,
      origin: commands.origin,
      requestedBy: commands.requestedBy,
      requesterName: users.name,
    })
    .from(commands)
    .leftJoin(users, eq(users.id, commands.requestedBy))
    .where(
      and(
        eq(commands.repeaterId, repeaterId),
        eq(commands.kind, "telemetry"),
        inArray(commands.status, ["queued", "sent", "acked"]),
      ),
    )
    .orderBy(desc(commands.queuedAt))
    .limit(1);
  return row ?? null;
}

type Results = { index: number; ok: boolean; data?: unknown; error?: string; code?: string }[];

/** Turns a finished telemetry command into a sample, and returns its outcome. */
export async function recordTelemetry(
  db: Database,
  commandId: string,
): Promise<{ outcome: TelemetryOutcome; batteryMv: number | null } | undefined> {
  const [cmd] = await db.select().from(commands).where(eq(commands.id, commandId)).limit(1);
  if (!cmd?.repeaterId || cmd.kind !== "telemetry" || ["queued", "sent", "acked"].includes(cmd.status))
    return;
  const [rep] = await db.select().from(repeaters).where(eq(repeaters.id, cmd.repeaterId)).limit(1);
  if (!rep) return;
  const ops = cmd.operations as { kind: string }[];
  const results = ((cmd.result as { results?: Results } | null)?.results ?? []) as Results;
  const statusAt = ops.findIndex((o) => o.kind === "status");
  const status = results.find((r) => r.index === statusAt);
  const failed = results.find((r) => !r.ok);
  const outcome: TelemetryOutcome = status?.ok
    ? "ok"
    : !cmd.sentAt
      ? // It never left the server: that says nothing about the repeater.
        "edge_offline"
      : cmd.status === "timeout" || failed?.code === "timeout"
        ? "timeout"
        : "error";
  const at = cmd.completedAt ?? new Date();
  const t =
    outcome === "ok"
      ? definitions.get(rep.technology).normalizeTelemetry(cmd.operations as never, results as never)
      : undefined;
  const int = (v: number | undefined) => (v === undefined ? null : Math.round(v));
  instruments.telemetrySamples.add(1, { outcome });
  await db
    .insert(telemetrySamples)
    .values({
      repeaterId: rep.id,
      collectedAt: at,
      outcome,
      ...(t
        ? {
            batteryMv: int(t.batteryMv),
            noiseFloor: int(t.noiseFloor),
            lastRssi: int(t.lastRssi),
            lastSnr: t.lastSnr ?? null,
            uptimeS: int(t.uptimeS),
            txAirtimeS: int(t.txAirtimeS),
            rxAirtimeS: int(t.rxAirtimeS),
            packetsRecv: int(t.packetsRecv),
            packetsSent: int(t.packetsSent),
            txQueueLen: int(t.txQueueLen),
            errEvents: int(t.errEvents),
            temperatureC: t.temperatureC ?? null,
            extra: t.extra,
          }
        : { extra: { error: (failed?.error ?? cmd.error ?? "").slice(0, 200) } }),
    })
    .onConflictDoNothing();
  if (outcome === "ok") await db.update(repeaters).set({ lastSeenAt: at }).where(eq(repeaters.id, rep.id));
  return { outcome, batteryMv: t?.batteryMv ?? null };
}

// ---- Health

export type Health = "online" | "stale" | "offline" | "unknown";

/**
 * Online: a good sample within two intervals. Stale: within a day, so some were missed. Offline:
 * nothing good for a day or more. Unknown: never collected.
 */
export function healthOf(lastOkAt: Date | null | undefined, intervalMin: number, now = Date.now()): Health {
  if (!lastOkAt) return "unknown";
  const age = now - lastOkAt.getTime();
  if (age <= 2 * intervalMin * 60_000 + 5 * 60_000) return "online";
  if (age <= 24 * 3_600_000) return "stale";
  return "offline";
}

// Single-cell lithium battery: resting voltage to approximate charge.
const LIPO: [number, number][] = [
  [3.0, 0],
  [3.3, 5],
  [3.5, 10],
  [3.6, 20],
  [3.7, 40],
  [3.8, 60],
  [3.9, 75],
  [4.0, 85],
  [4.1, 95],
  [4.2, 100],
];

/** Estimated charge of a single-cell lithium battery from its voltage. */
export function batteryPercent(mv: number | null | undefined): number | null {
  if (mv === null || mv === undefined || mv <= 0) return null;
  const v = mv / 1000;
  if (v <= LIPO[0]![0]) return 0;
  for (let i = 1; i < LIPO.length; i++) {
    const [v1, p1] = LIPO[i]!;
    const [v0, p0] = LIPO[i - 1]!;
    if (v <= v1) return Math.round(p0 + ((v - v0) / (v1 - v0)) * (p1 - p0));
  }
  return 100;
}

export const LOW_BATTERY_PERCENT = 20;

export interface LatestTelemetry {
  lastOk: typeof telemetrySamples.$inferSelect | null;
  lastAttempt: { collectedAt: Date; outcome: TelemetryOutcome } | null;
}

/** The newest good sample and the newest attempt of each repeater, from the last week. */
export async function latestTelemetry(
  db: Database,
  repeaterIds: string[],
): Promise<Map<string, LatestTelemetry>> {
  const out = new Map<string, LatestTelemetry>(
    repeaterIds.map((id) => [id, { lastOk: null, lastAttempt: null }]),
  );
  if (!repeaterIds.length) return out;
  const since = sql`now() - interval '7 days'`;
  const [ok, any] = await Promise.all([
    db
      .selectDistinctOn([telemetrySamples.repeaterId])
      .from(telemetrySamples)
      .where(
        and(
          inArray(telemetrySamples.repeaterId, repeaterIds),
          eq(telemetrySamples.outcome, "ok"),
          gte(telemetrySamples.collectedAt, since),
        ),
      )
      .orderBy(telemetrySamples.repeaterId, desc(telemetrySamples.collectedAt)),
    db
      .selectDistinctOn([telemetrySamples.repeaterId], {
        repeaterId: telemetrySamples.repeaterId,
        collectedAt: telemetrySamples.collectedAt,
        outcome: telemetrySamples.outcome,
      })
      .from(telemetrySamples)
      .where(and(inArray(telemetrySamples.repeaterId, repeaterIds), gte(telemetrySamples.collectedAt, since)))
      .orderBy(telemetrySamples.repeaterId, desc(telemetrySamples.collectedAt)),
  ]);
  for (const s of ok) out.get(s.repeaterId)!.lastOk = s;
  for (const s of any)
    out.get(s.repeaterId)!.lastAttempt = { collectedAt: s.collectedAt, outcome: s.outcome };
  return out;
}

// ---- Series for charts

export const RANGES = {
  "24h": { label: "24 h", hours: 24 },
  "7d": { label: "7 days", hours: 168 },
  "30d": { label: "30 days", hours: 720 },
  "1y": { label: "1 year", hours: 8760 },
} as const;
export type RangeKey = keyof typeof RANGES;

/** One point of a chart: a sample, or a day's averages for the year view. */
export interface SeriesPoint {
  t: number;
  ok: boolean;
  outcome: TelemetryOutcome | "missing";
  batteryMv: number | null;
  temperatureC: number | null;
  noiseFloor: number | null;
  lastRssi: number | null;
  lastSnr: number | null;
  uptimeS: number | null;
  packetsRecv: number | null;
  packetsSent: number | null;
  recvFlood: number | null;
  recvDirect: number | null;
  recvErrors: number | null;
  sentFlood: number | null;
  sentDirect: number | null;
  floodDups: number | null;
  directDups: number | null;
  errEvents: number | null;
  txAirtimeS: number | null;
  rxAirtimeS: number | null;
  txQueueLen: number | null;
}

const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v)
    ? v
    : v == null
      ? null
      : Number.isFinite(Number(v))
        ? Number(v)
        : null;

export async function telemetrySeries(
  db: Database,
  repeaterId: string,
  range: RangeKey,
  now = new Date(),
): Promise<{ from: number; to: number; stepMs: number; points: SeriesPoint[] }> {
  const to = now.getTime();
  const from = to - RANGES[range].hours * 3_600_000;
  if (range === "1y") {
    const rows = await db.execute(sql`
      SELECT day, samples, ok_samples, battery_mv_avg, temperature_c_avg, noise_floor_avg, last_rssi_avg,
             last_snr_avg, uptime_s_max, packets_recv_max, packets_sent_max, tx_airtime_s_max,
             rx_airtime_s_max, tx_queue_len_max, err_events_max
      FROM telemetry_daily
      WHERE repeater_id = ${repeaterId} AND day >= ${new Date(from).toISOString()}::timestamptz
      ORDER BY day`);
    const points = rows.rows.map((r): SeriesPoint => {
      const ok = Number(r.ok_samples) > 0;
      return {
        t: new Date(String(r.day)).getTime() + 12 * 3_600_000,
        ok,
        outcome: ok ? "ok" : "missing",
        batteryMv: num(r.battery_mv_avg),
        temperatureC: num(r.temperature_c_avg),
        noiseFloor: num(r.noise_floor_avg),
        lastRssi: num(r.last_rssi_avg),
        lastSnr: num(r.last_snr_avg),
        uptimeS: num(r.uptime_s_max),
        packetsRecv: num(r.packets_recv_max),
        packetsSent: num(r.packets_sent_max),
        recvFlood: null,
        recvDirect: null,
        recvErrors: null,
        sentFlood: null,
        sentDirect: null,
        floodDups: null,
        directDups: null,
        errEvents: num(r.err_events_max),
        txAirtimeS: num(r.tx_airtime_s_max),
        rxAirtimeS: num(r.rx_airtime_s_max),
        txQueueLen: num(r.tx_queue_len_max),
      };
    });
    return { from, to, stepMs: 86_400_000, points };
  }
  const rows = await db
    .select()
    .from(telemetrySamples)
    .where(
      and(eq(telemetrySamples.repeaterId, repeaterId), gte(telemetrySamples.collectedAt, new Date(from))),
    )
    .orderBy(asc(telemetrySamples.collectedAt));
  const [rep] = await db
    .select({ interval: repeaters.telemetryIntervalMin })
    .from(repeaters)
    .where(eq(repeaters.id, repeaterId));
  const points = rows.map((s): SeriesPoint => {
    const x = (s.extra ?? {}) as Record<string, unknown>;
    return {
      t: s.collectedAt.getTime(),
      ok: s.outcome === "ok",
      outcome: s.outcome,
      batteryMv: s.batteryMv,
      temperatureC: s.temperatureC,
      noiseFloor: s.noiseFloor,
      lastRssi: s.lastRssi,
      lastSnr: s.lastSnr,
      uptimeS: s.uptimeS,
      packetsRecv: s.packetsRecv,
      packetsSent: s.packetsSent,
      recvFlood: num(x.recvFlood),
      recvDirect: num(x.recvDirect),
      recvErrors: num(x.recvErrors),
      sentFlood: num(x.sentFlood),
      sentDirect: num(x.sentDirect),
      floodDups: num(x.floodDups),
      directDups: num(x.directDups),
      errEvents: s.errEvents,
      txAirtimeS: s.txAirtimeS,
      rxAirtimeS: s.rxAirtimeS,
      txQueueLen: s.txQueueLen,
    };
  });
  return { from, to, stepMs: (rep?.interval ?? 60) * 60_000, points };
}

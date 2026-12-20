// The telemetry schedule (plan §9.5): one BullMQ job scheduler per repeater, `telemetry:<id>`,
// every `telemetry_interval_min`, shifted by a fixed offset hashed from the repeater's id so one
// radio's repeaters are not all asked at once. Schedulers live in Redis, so they survive restarts;
// each iteration has a deterministic job id, so replicas never run one twice. Every worker-role
// replica reconciles the schedulers with the database at start and every few minutes.
//
// When a scheduled collection fails on the mesh (no reply or an error after the edge's own step
// retries), a follow-up job asks again a few minutes later, at most FOLLOW_UPS times; after that
// the repeater waits for its next interval, whose run starts the count again.
import { createHash } from "node:crypto";
import { repeaters, type Database } from "@atalaya/db";
import { Queue, Worker, type ConnectionOptions } from "bullmq";
import { inArray } from "drizzle-orm";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import { TRUSTED } from "../services/repeater-core";
import { collectTelemetry, type CollectResult } from "../services/telemetry";

export const TELEMETRY_QUEUE = "telemetry";
const RECONCILE_EVERY_MS = 5 * 60_000;

/** Follow-ups after a failed scheduled collection, before waiting for the next interval. */
export const FOLLOW_UPS = 2;
/** The wait before each follow-up. */
export const FOLLOW_UP_DELAY_MS = 5 * 60_000;

/** Follow-ups queued since the repeater's last scheduled run. */
const followUpsKey = (repeaterId: string) => `atalaya:telemetry:follow-ups:${repeaterId}`;
/** Marks a failed command as handled, so a repeated finish queues nothing more. */
const followedKey = (commandId: string) => `atalaya:telemetry:followed:${commandId}`;

export interface TelemetryJob {
  repeaterId: string;
}

export const schedulerId = (repeaterId: string) => `telemetry:${repeaterId}`;

/** Where in each interval a repeater is collected: fixed per repeater, spread across the interval. */
export function offsetFor(repeaterId: string, everyMs: number): number {
  const h = createHash("sha256").update(repeaterId).digest();
  return h.readUInt32BE(0) % everyMs;
}

const queues = new WeakMap<Redis, Queue<TelemetryJob>>();

export function telemetryQueue(redis: Redis): Queue<TelemetryJob> {
  let q = queues.get(redis);
  if (!q) {
    q = new Queue<TelemetryJob>(TELEMETRY_QUEUE, { connection: redis as unknown as ConnectionOptions });
    queues.set(redis, q);
  }
  return q;
}

export interface ScheduleOptions {
  /** Overrides every repeater's interval; for tests. */
  everyMs?: number;
}

/**
 * Creates the repeater's scheduler, or changes it if its interval changed. An unchanged one is left
 * alone, so a restart does not reschedule or add a run.
 */
export async function scheduleTelemetry(
  redis: Redis,
  rep: { id: string; telemetryIntervalMin: number },
  opts: ScheduleOptions = {},
): Promise<"added" | "changed" | "kept"> {
  const q = telemetryQueue(redis);
  const every = opts.everyMs ?? rep.telemetryIntervalMin * 60_000;
  const offset = offsetFor(rep.id, every);
  const existing = await q.getJobScheduler(schedulerId(rep.id));
  if (existing && Number(existing.every) === every && Number(existing.offset ?? 0) === offset) return "kept";
  await q.upsertJobScheduler(
    schedulerId(rep.id),
    { every, offset },
    { name: "collect", data: { repeaterId: rep.id }, opts: { removeOnComplete: 100, removeOnFail: 500 } },
  );
  return existing ? "changed" : "added";
}

export async function unscheduleTelemetry(redis: Redis, repeaterId: string): Promise<void> {
  await telemetryQueue(redis).removeJobScheduler(schedulerId(repeaterId));
}

/**
 * Queues another collection after a scheduled one failed on the mesh, unless the follow-ups for
 * this interval are used up. Returns which follow-up it queued (1, 2), or null.
 */
export async function queueTelemetryFollowUp(
  redis: Redis,
  repeaterId: string,
  commandId: string,
  delayMs = FOLLOW_UP_DELAY_MS,
): Promise<number | null> {
  if (!(await redis.set(followedKey(commandId), "1", "PX", 6 * 3_600_000, "NX"))) return null;
  const n = await redis.incr(followUpsKey(repeaterId));
  await redis.pexpire(followUpsKey(repeaterId), 6 * 3_600_000);
  if (n > FOLLOW_UPS) return null;
  await telemetryQueue(redis).add(
    "follow-up",
    { repeaterId },
    { jobId: `follow-up-${commandId}`, delay: delayMs, removeOnComplete: 100, removeOnFail: 500 },
  );
  return n;
}

/** Makes the schedulers match the repeaters that should be collected. */
export async function reconcileTelemetrySchedules(db: Database, redis: Redis, opts: ScheduleOptions = {}) {
  const wanted = await db
    .select({
      id: repeaters.id,
      telemetryIntervalMin: repeaters.telemetryIntervalMin,
      enabled: repeaters.telemetryEnabled,
    })
    .from(repeaters)
    .where(inArray(repeaters.status, [...TRUSTED]));
  const want = new Map(wanted.filter((r) => r.enabled).map((r) => [schedulerId(r.id), r]));
  const counts = { added: 0, changed: 0, kept: 0, removed: 0 };
  for (const r of want.values()) counts[await scheduleTelemetry(redis, r, opts)]++;
  const q = telemetryQueue(redis);
  for (const s of await q.getJobSchedulers(0, -1)) {
    const id = s.key ?? s.id;
    if (id && !want.has(id)) {
      await q.removeJobScheduler(id);
      counts.removed++;
    }
  }
  return counts;
}

/**
 * Runs collections and keeps the schedulers in step with the database. `connection` must be a
 * dedicated client with `maxRetriesPerRequest: null`.
 */
export function startTelemetryWorker(deps: {
  connection: Redis;
  db: Database;
  redis: Redis;
  logger: Logger;
  schedule?: ScheduleOptions;
  /** Replaces the collection; for tests. */
  collect?: (
    repeaterId: string,
    job: { id?: string; name: string; timestamp: number },
  ) => Promise<CollectResult>;
}) {
  const collect = deps.collect ?? ((id: string) => collectTelemetry(deps.db, deps.redis, id));
  const worker = new Worker<TelemetryJob>(
    TELEMETRY_QUEUE,
    async (job) => {
      // A scheduled run starts a new interval, with its own follow-ups.
      if (job.name === "collect") await deps.redis.del(followUpsKey(job.data.repeaterId));
      const result = await collect(job.data.repeaterId, {
        ...(job.id ? { id: job.id } : {}),
        name: job.name,
        timestamp: job.timestamp,
      });
      if (result === "skipped") {
        // Removed, disabled or no longer trusted: reconcile drops the scheduler.
        deps.logger.debug({ repeaterId: job.data.repeaterId }, "telemetry skipped");
      }
      return result;
    },
    { connection: deps.connection as unknown as ConnectionOptions, concurrency: 8 },
  );
  worker.on("failed", (job, err) =>
    deps.logger.warn({ jobId: job?.id, err: err.message }, "telemetry job failed"),
  );
  const reconcile = () =>
    reconcileTelemetrySchedules(deps.db, deps.redis, deps.schedule).then(
      (c) => {
        if (c.added || c.changed || c.removed) deps.logger.info(c, "telemetry schedule reconciled");
      },
      (err: Error) => deps.logger.warn({ err: err.message }, "telemetry reconcile failed"),
    );
  const ready = reconcile();
  const timer = setInterval(() => void reconcile(), RECONCILE_EVERY_MS);
  timer.unref();
  return {
    worker,
    ready,
    async close() {
      clearInterval(timer);
      await worker.close();
    },
  };
}

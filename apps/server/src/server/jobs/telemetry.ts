// The telemetry schedule (plan §9.5): one BullMQ job scheduler per repeater, `telemetry:<id>`,
// every `telemetry_interval_min`, shifted by a fixed offset hashed from the repeater's id so one
// radio's repeaters are not all asked at once. Schedulers live in Redis, so they survive restarts;
// each iteration has a deterministic job id, so replicas never run one twice. Every worker-role
// replica reconciles the schedulers with the database at start and every few minutes.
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
  collect?: (repeaterId: string, job: { id?: string; timestamp: number }) => Promise<CollectResult>;
}) {
  const collect = deps.collect ?? ((id: string) => collectTelemetry(deps.db, deps.redis, id));
  const worker = new Worker<TelemetryJob>(
    TELEMETRY_QUEUE,
    async (job) => {
      const result = await collect(job.data.repeaterId, {
        ...(job.id ? { id: job.id } : {}),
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

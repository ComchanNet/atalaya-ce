// The neighbors schedule: one BullMQ job scheduler per trusted
// repeater, `neighbours:<id>`, once a day at a fixed time hashed from the repeater's id (with a salt
// of its own, so it does not land on the repeater's telemetry read). Its own queue, so the
// telemetry reconcile, which removes every scheduler it does not want, never touches these.
//
// A read that fails or stops part-way is followed up FOLLOW_UPS times, FOLLOW_UP_DELAY_MS apart,
// each resuming from the first row not yet read.
import { createHash } from "node:crypto";
import { repeaters, type Database } from "@atalaya/db";
import { Queue, Worker, type ConnectionOptions } from "bullmq";
import { and, eq, inArray } from "drizzle-orm";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import { TRUSTED } from "../services/repeater-core";
import { collectNeighbours, type CollectNeighboursResult } from "../services/neighbours";

export const NEIGHBOURS_QUEUE = "neighbours";
export const NEIGHBOURS_EVERY_MS = 24 * 3_600_000;
const RECONCILE_EVERY_MS = 5 * 60_000;

/** Follow-ups after a read that failed or stopped part-way, before waiting for the next day. */
export const FOLLOW_UPS = 3;
export const FOLLOW_UP_DELAY_MS = 10 * 60_000;

const followUpsKey = (repeaterId: string) => `atalaya:neighbours:follow-ups:${repeaterId}`;
const followedKey = (commandId: string) => `atalaya:neighbours:followed:${commandId}`;

export interface NeighboursJob {
  repeaterId: string;
  /** Resume from this row. */
  offset?: number;
}

export const schedulerId = (repeaterId: string) => `neighbours:${repeaterId}`;

/** When in the day a repeater is read: fixed per repeater, spread across the day. */
export function offsetFor(repeaterId: string, everyMs = NEIGHBOURS_EVERY_MS): number {
  const h = createHash("sha256").update(`neighbours:${repeaterId}`).digest();
  return h.readUInt32BE(0) % everyMs;
}

const queues = new WeakMap<Redis, Queue<NeighboursJob>>();

export function neighboursQueue(redis: Redis): Queue<NeighboursJob> {
  let q = queues.get(redis);
  if (!q) {
    q = new Queue<NeighboursJob>(NEIGHBOURS_QUEUE, { connection: redis as unknown as ConnectionOptions });
    queues.set(redis, q);
  }
  return q;
}

export interface ScheduleOptions {
  /** Overrides the day; for tests. */
  everyMs?: number;
}

export async function scheduleNeighbours(
  redis: Redis,
  repeaterId: string,
  opts: ScheduleOptions = {},
): Promise<"added" | "changed" | "kept"> {
  const q = neighboursQueue(redis);
  const every = opts.everyMs ?? NEIGHBOURS_EVERY_MS;
  const offset = offsetFor(repeaterId, every);
  const existing = await q.getJobScheduler(schedulerId(repeaterId));
  if (existing && Number(existing.every) === every && Number(existing.offset ?? 0) === offset) return "kept";
  await q.upsertJobScheduler(
    schedulerId(repeaterId),
    { every, offset },
    { name: "collect", data: { repeaterId }, opts: { removeOnComplete: 100, removeOnFail: 500 } },
  );
  return existing ? "changed" : "added";
}

export async function unscheduleNeighbours(redis: Redis, repeaterId: string): Promise<void> {
  await neighboursQueue(redis).removeJobScheduler(schedulerId(repeaterId));
}

/** When the repeater's next scheduled read is due, if it has a schedule. */
export async function nextNeighboursRun(redis: Redis, repeaterId: string): Promise<Date | null> {
  const s = await neighboursQueue(redis).getJobScheduler(schedulerId(repeaterId));
  return s?.next ? new Date(Number(s.next)) : null;
}

/**
 * Queues a resume after a read that failed or stopped part-way, unless this day's follow-ups are
 * used up. Returns which follow-up it queued (1 to FOLLOW_UPS), or null.
 */
export async function queueNeighboursFollowUp(
  redis: Redis,
  repeaterId: string,
  commandId: string,
  offset: number,
  delayMs = FOLLOW_UP_DELAY_MS,
): Promise<number | null> {
  if (!(await redis.set(followedKey(commandId), "1", "PX", 6 * 3_600_000, "NX"))) return null;
  const n = await redis.incr(followUpsKey(repeaterId));
  await redis.pexpire(followUpsKey(repeaterId), 20 * 3_600_000);
  if (n > FOLLOW_UPS) return null;
  await neighboursQueue(redis).add(
    "follow-up",
    { repeaterId, ...(offset ? { offset } : {}) },
    { jobId: `follow-up-${commandId}`, delay: delayMs, removeOnComplete: 100, removeOnFail: 500 },
  );
  return n;
}

/** When the next follow-up for the repeater is due, if one is waiting. */
export async function pendingNeighboursFollowUp(redis: Redis, repeaterId: string): Promise<Date | null> {
  const delayed = await neighboursQueue(redis).getDelayed(0, 200);
  const job = delayed.find((j) => j.name === "follow-up" && j.data.repeaterId === repeaterId);
  return job ? new Date(job.timestamp + (job.opts.delay ?? 0)) : null;
}

/** Makes the schedulers match the repeaters that should be read. */
export async function reconcileNeighbourSchedules(db: Database, redis: Redis, opts: ScheduleOptions = {}) {
  const wanted = await db
    .select({ id: repeaters.id })
    .from(repeaters)
    .where(and(inArray(repeaters.status, [...TRUSTED]), eq(repeaters.neighboursEnabled, true)));
  const want = new Set(wanted.map((r) => schedulerId(r.id)));
  const counts = { added: 0, changed: 0, kept: 0, removed: 0 };
  for (const r of wanted) counts[await scheduleNeighbours(redis, r.id, opts)]++;
  const q = neighboursQueue(redis);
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
 * Runs reads and keeps the schedulers in step with the database. `connection` must be a dedicated
 * client with `maxRetriesPerRequest: null`.
 */
export function startNeighboursWorker(deps: {
  connection: Redis;
  db: Database;
  redis: Redis;
  logger: Logger;
  schedule?: ScheduleOptions;
  /** Replaces the read; for tests. */
  collect?: (job: NeighboursJob, meta: { name: string }) => Promise<CollectNeighboursResult>;
}) {
  const collect =
    deps.collect ??
    ((job: NeighboursJob) =>
      collectNeighbours(deps.db, deps.redis, job.repeaterId, job.offset ? { offset: job.offset } : {}));
  const worker = new Worker<NeighboursJob>(
    NEIGHBOURS_QUEUE,
    async (job) => {
      // A scheduled read starts a new day, with its own follow-ups.
      if (job.name === "collect") await deps.redis.del(followUpsKey(job.data.repeaterId));
      const result = await collect(job.data, { name: job.name });
      if (result === "skipped") deps.logger.debug({ repeaterId: job.data.repeaterId }, "neighbors skipped");
      return result;
    },
    { connection: deps.connection as unknown as ConnectionOptions, concurrency: 4 },
  );
  worker.on("failed", (job, err) =>
    deps.logger.warn({ jobId: job?.id, err: err.message }, "neighbors job failed"),
  );
  const reconcile = () =>
    reconcileNeighbourSchedules(deps.db, deps.redis, deps.schedule).then(
      (c) => {
        if (c.added || c.changed || c.removed) deps.logger.info(c, "neighbors schedule reconciled");
      },
      (err: Error) => deps.logger.warn({ err: err.message }, "neighbors reconcile failed"),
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

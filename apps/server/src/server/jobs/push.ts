// Push notifications, through a BullMQ queue with retries (docs/notifications-plan.md §4.4). Each
// job sends one notification to every active device of one user. A device whose token is dead is
// forgotten at once; one that keeps failing is disabled after five notifications in a row.
import { notifications, pushDevices, type Database } from "@atalaya/db";
import type { PushMessage, PushResult, PushSender } from "@atalaya/push";
import { Queue, Worker, type ConnectionOptions } from "bullmq";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import { instruments, withSpan } from "../observability";

export const PUSH_QUEUE = "push";
const ATTEMPTS = 5;
/** Failed notifications in a row before a device is disabled. */
export const MAX_FAILURES = 5;

export interface PushJob {
  userId: string;
  /** The notification it belongs to; unset for a test. */
  notificationId?: string;
  /** A summary of notifications held back by quiet hours or the limit: every one it covers. */
  notificationIds?: string[];
  message: PushMessage;
  /** Devices already reached by an earlier attempt, so a retry does not send twice. */
  done?: string[];
}

const queues = new WeakMap<Redis, Queue<PushJob>>();

function queueFor(redis: Redis): Queue<PushJob> {
  let q = queues.get(redis);
  if (!q) {
    q = new Queue<PushJob>(PUSH_QUEUE, { connection: redis as unknown as ConnectionOptions });
    queues.set(redis, q);
  }
  return q;
}

/** Queues a push. A `jobId` makes it idempotent while the first job is kept. */
export async function enqueuePush(redis: Redis, job: PushJob, jobId?: string): Promise<void> {
  await queueFor(redis).add("push", job, {
    ...(jobId ? { jobId } : {}),
    attempts: ATTEMPTS,
    backoff: { type: "exponential", delay: 20_000 },
    removeOnComplete: 1000,
    removeOnFail: 5000,
  });
}

/** The waiting and delayed push jobs, for tests and diagnostics. */
export async function pendingPush(redis: Redis): Promise<PushJob[]> {
  return (await queueFor(redis).getJobs(["waiting", "delayed", "prioritized"])).map((j) => j.data);
}

type PushStatus = "sent" | "logged" | "failed" | "skipped";

async function mark(db: Database, job: PushJob, status: PushStatus) {
  const ids = [...(job.notificationId ? [job.notificationId] : []), ...(job.notificationIds ?? [])];
  if (ids.length)
    await db.update(notifications).set({ pushStatus: status }).where(inArray(notifications.id, ids));
  instruments.notificationsDelivered.add(ids.length || 1, { channel: "push", status });
}

/**
 * Sends one push job. `final` is the last attempt: only then do failures count against a device,
 * so a short outage at Firebase does not disable everyone's devices. Throws to be retried while
 * devices are left to reach.
 */
export async function sendPush(
  deps: { db: Database; sender: PushSender },
  job: PushJob,
  final: boolean,
): Promise<{ done: string[]; status?: PushStatus; error?: string }> {
  const { db } = deps;
  const devices = await db
    .select()
    .from(pushDevices)
    .where(and(eq(pushDevices.userId, job.userId), isNull(pushDevices.disabledAt)));
  const done = [...(job.done ?? [])];
  const todo = devices.filter((d) => !done.includes(d.id));
  if (!devices.length) {
    await mark(db, job, "skipped");
    return { done, status: "skipped" };
  }
  let results: PushResult[] = [];
  try {
    if (todo.length)
      results = await deps.sender.send(
        todo.map((d) => d.token),
        job.message,
      );
  } catch (e) {
    // The whole request failed (credentials, network): a server problem, not the devices'. Retry,
    // and after the last attempt give up without counting it against them.
    if (!final) throw e;
    const status = done.length ? "sent" : "failed";
    await mark(db, job, status);
    return { done, status, error: e instanceof Error ? e.message : String(e) };
  }
  const now = new Date();
  let failed = 0;
  for (const r of results) {
    const device = todo.find((d) => d.token === r.token);
    if (!device) continue;
    if (r.ok) {
      done.push(device.id);
      await db
        .update(pushDevices)
        .set({ lastSentAt: now, failures: 0, lastError: null })
        .where(eq(pushDevices.id, device.id));
    } else if (r.dead) {
      await db.delete(pushDevices).where(eq(pushDevices.id, device.id));
      instruments.pushTokensPruned.add(1);
    } else {
      failed++;
      if (final) {
        const failures = device.failures + 1;
        await db
          .update(pushDevices)
          .set({
            failures,
            lastError: (r.error ?? "").slice(0, 200),
            ...(failures >= MAX_FAILURES ? { disabledAt: now } : {}),
          })
          .where(eq(pushDevices.id, device.id));
      }
    }
  }
  if (failed && !final) return { done };
  const status: PushStatus = done.length
    ? deps.sender.kind === "log"
      ? "logged"
      : "sent"
    : results.some((r) => r.dead) && !failed
      ? "skipped"
      : "failed";
  await mark(db, job, status);
  return { done, status };
}

export function startPushWorker(deps: {
  connection: Redis;
  db: Database;
  sender: PushSender;
  logger: Logger;
}) {
  const worker = new Worker<PushJob>(
    PUSH_QUEUE,
    async (job) => {
      const final = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
      const { done, status, error } = await withSpan(
        "notification.push",
        { "atalaya.attempt": job.attemptsMade + 1, "atalaya.summary": !!job.data.notificationIds },
        () => sendPush(deps, job.data, final),
      );
      if (error) deps.logger.error({ jobId: job.id, err: error }, "push could not be sent");
      if (!status) {
        await job.updateData({ ...job.data, done });
        throw new Error("some devices could not be reached; trying again");
      }
    },
    { connection: deps.connection as unknown as ConnectionOptions, concurrency: 8 },
  );
  worker.on("failed", (job, err) =>
    deps.logger.warn({ jobId: job?.id, attempts: job?.attemptsMade, err: err.message }, "push job failed"),
  );
  return worker;
}

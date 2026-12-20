// The notifications queue: notifications to send, and checks that run later (an edge still offline
// after the grace period, the sweep for repeaters gone quiet). Service code only adds jobs here, so
// it never slows or fails the action that caused them.
import { Queue, type ConnectionOptions } from "bullmq";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import { instruments } from "../observability";
import type { EventDetails, NotificationEvent, ResourceRef } from "./catalogue";

export const NOTIFICATIONS_QUEUE = "notifications";

/** How long an edge or radio must stay disconnected before its owner hears about it. */
export const GRACE_MS = 5 * 60_000;

export type NotificationJob = {
  [E in NotificationEvent]: {
    event: E;
    details: EventDetails[E];
    resource?: ResourceRef;
    /** Who it is for. Unset: the event's audience. The worker still checks access and preferences. */
    userIds?: string[];
    /** Who caused it: never told about their own action. */
    actorId?: string;
    /**
     * Set on the "back to normal" message of a paired event: the dedup key of the notification that
     * announced the condition. It goes to the people who got that one.
     */
    recovers?: string;
    /** Names one occurrence: a repeated emit, or a retried job, notifies each user once. */
    dedupKey: string;
    /** The queue's job id, when several jobs share one dedup key (each told at their own time). */
    jobKey?: string;
  };
}[NotificationEvent];

/** Jobs that check something later, by name. */
export type CheckJob =
  | { name: "check-edge"; edgeId: string; since: number }
  | { name: "check-radio"; radioId: string; since: number };

/** Jobs that send what quiet hours or a limit held back: one push summary, one email digest. */
export type ReleaseJob = { name: "release-push" | "email-digest"; userId: string };

export const SWEEP_JOB = "unreachable-sweep";
export const RETENTION_JOB = "notification-retention";
export const CHECK_JOBS = new Set([
  "check-edge",
  "check-radio",
  "release-push",
  "email-digest",
  SWEEP_JOB,
  RETENTION_JOB,
]);

const queues = new WeakMap<Redis, Queue>();

export function notificationsQueue(redis: Redis): Queue {
  let q = queues.get(redis);
  if (!q) {
    q = new Queue(NOTIFICATIONS_QUEUE, { connection: redis as unknown as ConnectionOptions });
    queues.set(redis, q);
  }
  return q;
}

/** BullMQ job ids cannot hold a colon. */
const jobIdOf = (key: string) => key.replaceAll(":", "_");

/** Queues a notification. Logs and swallows errors: callers never fail on it. */
export async function emit(redis: Redis, job: NotificationJob, logger?: Logger): Promise<void> {
  try {
    instruments.notificationsEmitted.add(1, { event: job.event });
    await notificationsQueue(redis).add(job.event, job, {
      jobId: jobIdOf(job.jobKey ?? job.dedupKey),
      attempts: 5,
      backoff: { type: "exponential", delay: 10_000 },
      removeOnComplete: 1000,
      removeOnFail: 5000,
    });
  } catch (err) {
    logger?.error({ event: job.event, err: (err as Error).message }, "could not queue a notification");
  }
}

/** Runs a check after `delayMs`. One check per thing and `since`: a repeat is ignored. */
export async function scheduleCheck(
  redis: Redis,
  check: CheckJob,
  delayMs: number,
  logger?: Logger,
): Promise<void> {
  const id = check.name === "check-edge" ? check.edgeId : check.radioId;
  try {
    await notificationsQueue(redis).add(check.name, check, {
      jobId: `${check.name}-${id}-${check.since}`,
      delay: delayMs,
      attempts: 3,
      backoff: { type: "exponential", delay: 10_000 },
      removeOnComplete: true,
      removeOnFail: 1000,
    });
  } catch (err) {
    logger?.error({ check: check.name, err: (err as Error).message }, "could not queue a check");
  }
}

/** Sends a user's held notifications at `at`. One job per user and time: a repeat is ignored. */
export async function scheduleRelease(redis: Redis, release: ReleaseJob, at: Date, now = new Date()) {
  await notificationsQueue(redis).add(release.name, release, {
    jobId: `${release.name}-${release.userId}-${at.getTime()}`,
    delay: Math.max(0, at.getTime() - now.getTime()),
    attempts: 5,
    backoff: { type: "exponential", delay: 10_000 },
    removeOnComplete: true,
    removeOnFail: 1000,
  });
}

/** The waiting and delayed release jobs, for tests. */
export async function pendingReleases(redis: Redis): Promise<(ReleaseJob & { delay: number })[]> {
  const jobs = await notificationsQueue(redis).getJobs(["waiting", "delayed", "prioritized"]);
  return jobs
    .filter((j) => j.name === "release-push" || j.name === "email-digest")
    .map((j) => ({
      ...(j.data as ReleaseJob),
      name: j.name as ReleaseJob["name"],
      delay: j.opts.delay ?? 0,
    }));
}

/** The waiting and delayed notifications (not checks), for tests and diagnostics. */
export async function pendingNotifications(redis: Redis): Promise<NotificationJob[]> {
  const jobs = await notificationsQueue(redis).getJobs(["waiting", "delayed", "prioritized"]);
  return jobs.filter((j) => !CHECK_JOBS.has(j.name)).map((j) => j.data as NotificationJob);
}

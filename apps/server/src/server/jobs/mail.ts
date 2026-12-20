// Email that may be sent later, through a BullMQ queue with retries: notifications (and share
// notices queued before notifications replaced them). The web code enqueues; the worker role sends
// and records each delivery (plan §8). Account emails stay synchronous because their links are
// shown or used at once.
import { shareNoticeEmail, type OutgoingEmail, type SendOutcome } from "@atalaya/mailer";
import { Queue, Worker, type ConnectionOptions } from "bullmq";
import type { Redis } from "ioredis";
import type { Logger } from "pino";

export const MAIL_QUEUE = "mail";

export interface ShareNoticeJob {
  kind: "share_notice";
  input: Parameters<typeof shareNoticeEmail>[0];
}

/** A notification's email, or a digest of several, rendered by the notification worker. */
export interface NotificationMailJob {
  kind: "notification";
  notificationId?: string;
  /** A digest: every notification it holds. */
  notificationIds?: string[];
  email: OutgoingEmail;
}

const idsOf = (j: NotificationMailJob) => [
  ...(j.notificationId ? [j.notificationId] : []),
  ...(j.notificationIds ?? []),
];

export type MailJob = ShareNoticeJob | NotificationMailJob;

const ATTEMPTS = 5;

const queues = new WeakMap<Redis, Queue<MailJob>>();

function queueFor(redis: Redis): Queue<MailJob> {
  let q = queues.get(redis);
  if (!q) {
    q = new Queue<MailJob>(MAIL_QUEUE, { connection: redis as unknown as ConnectionOptions });
    queues.set(redis, q);
  }
  return q;
}

/**
 * Enqueues an email: five attempts over about a quarter of an hour, then it is recorded as failed.
 * A `jobId` makes it idempotent: a second add with the same id is ignored while the first is kept.
 */
export async function enqueueMail(redis: Redis, job: MailJob, jobId?: string): Promise<void> {
  await queueFor(redis).add(job.kind, job, {
    ...(jobId ? { jobId } : {}),
    attempts: ATTEMPTS,
    backoff: { type: "exponential", delay: 30_000 },
    removeOnComplete: 1000,
    removeOnFail: 5000,
  });
}

/** The waiting and delayed mail jobs, for tests and diagnostics. */
export async function pendingMail(redis: Redis): Promise<MailJob[]> {
  const jobs = await queueFor(redis).getJobs(["waiting", "delayed", "prioritized"]);
  return jobs.map((j) => j.data);
}

/**
 * Sends queued mail. `deliver` sends one email and records it (see mail.ts); a failure is retried by
 * BullMQ. `connection` must be a dedicated client with `maxRetriesPerRequest: null`.
 */
export function startMailWorker(deps: {
  connection: Redis;
  logger: Logger;
  deliver: (
    kind: "share_notice" | "notification",
    email: OutgoingEmail,
  ) => Promise<SendOutcome["status"] | void>;
  /** Records how a notification's email went. */
  markNotification?: (notificationId: string, status: SendOutcome["status"] | "failed") => Promise<void>;
}) {
  const worker = new Worker<MailJob>(
    MAIL_QUEUE,
    async (job) => {
      if (job.data.kind === "share_notice")
        await deps.deliver("share_notice", shareNoticeEmail(job.data.input));
      else {
        const status = await deps.deliver("notification", job.data.email);
        for (const id of idsOf(job.data)) await deps.markNotification?.(id, status ?? "sent");
      }
    },
    { connection: deps.connection as unknown as ConnectionOptions, concurrency: 4 },
  );
  worker.on("failed", (job, err) => {
    deps.logger.warn({ jobId: job?.id, attempts: job?.attemptsMade, err: err.message }, "mail job failed");
    if (job?.data.kind === "notification" && job.attemptsMade >= (job.opts.attempts ?? 1))
      for (const id of idsOf(job.data)) void deps.markNotification?.(id, "failed").catch(() => undefined);
  });
  return worker;
}

// Email that may be sent later, through a BullMQ queue with retries: notifications (and share
// notices queued before notifications replaced them). The web code enqueues; the worker role sends
// and records each delivery (plan §8). Account emails stay synchronous because their links are
// shown or used at once.
import { MailError, shareNoticeEmail, type OutgoingEmail, type SendOutcome } from "@atalaya/mailer";
import { Queue, UnrecoverableError, Worker, type ConnectionOptions } from "bullmq";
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
 * BullMQ, unless the provider said the email can never be sent. `connection` must be a dedicated client with `maxRetriesPerRequest: null`.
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
  // Never fails the job: that would send the email again.
  const mark = async (job: NotificationMailJob, status: SendOutcome["status"] | "failed") => {
    for (const id of idsOf(job))
      await deps
        .markNotification?.(id, status)
        .catch((err: Error) =>
          deps.logger.warn(
            { notificationId: id, err: err.message },
            "could not record a notification's email",
          ),
        );
  };
  const worker = new Worker<MailJob>(
    MAIL_QUEUE,
    async (job) => {
      const { data } = job;
      const email = data.kind === "share_notice" ? shareNoticeEmail(data.input) : data.email;
      const status = await deps.deliver(data.kind, email).catch((err: unknown) => {
        if (err instanceof MailError && err.permanent) throw new UnrecoverableError(err.message);
        throw err;
      });
      if (data.kind === "notification") await mark(data, status ?? "sent");
    },
    { connection: deps.connection as unknown as ConnectionOptions, concurrency: 4 },
  );
  worker.on("failed", (job, err) => {
    deps.logger.warn({ jobId: job?.id, attempts: job?.attemptsMade, err: err.message }, "mail job failed");
    const last = err instanceof UnrecoverableError || (job && job.attemptsMade >= (job.opts.attempts ?? 1));
    if (last && job?.data.kind === "notification") void mark(job.data, "failed");
  });
  return worker;
}

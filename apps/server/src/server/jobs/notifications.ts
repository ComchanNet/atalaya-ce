// The notifications worker (docs/notifications-plan.md §4). It runs the queue's checks (an edge or
// radio still down after the grace period, the sweep for repeaters gone quiet) and sends
// notifications: for each, it finds who it is for, checks each person's access and preferences at
// send time, writes one `notifications` row per person, and queues the email and the push on their
// own queues.
import { edges, notifications, radios, repeaters, users, type Database } from "@atalaya/db";
import { notificationDigestEmail, notificationEmail } from "@atalaya/mailer";
import { can } from "@atalaya/auth-policy";
import { Worker, type ConnectionOptions } from "bullmq";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import { repeaterAudience, repeaterRole, requireProperty } from "../dal";
import { checkEdge, checkRadio, sweepUnreachable } from "../notifications/alerts";
import { CATALOGUE, capabilityFor, renderEvent } from "../notifications/catalogue";
import { EMAIL_LIMIT, mutedAmong, quietHoursOf, quietState, takeSlot } from "../notifications/noise";
import { preferencesFor } from "../notifications/preferences";
import {
  NOTIFICATIONS_QUEUE,
  notificationsQueue,
  RETENTION_JOB,
  scheduleRelease,
  SWEEP_JOB,
  type CheckJob,
  type NotificationJob,
  type ReleaseJob,
} from "../notifications/queue";
import { instruments, withSpan } from "../observability";
import { unsubscribeToken, unsubscribeUrl, type UnsubscribeKey } from "../notifications/unsubscribe";
import { KEEP_DAYS, pruneRecords, type KeepDays } from "../services/retention";
import { enqueueMail } from "./mail";
import { enqueuePush } from "./push";

export { emit, pendingNotifications, type NotificationJob } from "../notifications/queue";

/** How often the sweep looks for repeaters that stopped answering. */
export const SWEEP_EVERY_MS = 15 * 60_000;

export interface NotifyDeps {
  db: Database;
  redis: Redis;
  logger: Logger;
  /** The server's public URL, for links in emails. */
  publicUrl: string;
  unsubscribeKey: UnsubscribeKey;
  /** Whether push is configured; without it only email is sent. */
  pushEnabled?: boolean;
  /** How long records are kept; see services/retention.ts. */
  keep?: KeepDays;
}

/** Who the job is for, before access and preferences are checked. */
async function candidates(db: Database, job: NotificationJob): Promise<string[]> {
  // "Back to normal" goes to the people who heard the condition start.
  if (job.recovers) {
    const told = await db
      .select({ userId: notifications.userId })
      .from(notifications)
      .where(eq(notifications.dedupKey, job.recovers));
    return told.map((t) => t.userId);
  }
  if (job.userIds) return job.userIds;
  const r = job.resource;
  switch (CATALOGUE[job.event].audience) {
    case "repeater":
      return r?.type === "repeater" ? repeaterAudience(db, r.id) : [];
    case "owner": {
      if (r?.type === "edge")
        return (await db.select({ id: edges.ownerId }).from(edges).where(eq(edges.id, r.id))).map(
          (e) => e.id,
        );
      if (r?.type === "radio")
        return (await db.select({ id: radios.ownerId }).from(radios).where(eq(radios.id, r.id))).map(
          (e) => e.id,
        );
      return [];
    }
    case "site_admins":
      return (await db.select({ id: users.id }).from(users).where(eq(users.role, "site_admin"))).map(
        (u) => u.id,
      );
    case "given":
      return [];
  }
}

/** Whether the user may still see what the notification is about. */
async function allowed(db: Database, userId: string, job: NotificationJob): Promise<boolean> {
  const r = job.resource;
  if (!r) return true;
  if (r.type === "edge") {
    const [e] = await db.select({ ownerId: edges.ownerId }).from(edges).where(eq(edges.id, r.id));
    return e?.ownerId === userId;
  }
  if (r.type === "radio") {
    const [x] = await db.select({ ownerId: radios.ownerId }).from(radios).where(eq(radios.id, r.id));
    return x?.ownerId === userId;
  }
  const needs = CATALOGUE[job.event].needs;
  if (!needs) return true;
  const capability = capabilityFor(needs, r);
  if (r.type === "repeater") {
    const [rep] = await db.select().from(repeaters).where(eq(repeaters.id, r.id)).limit(1);
    return !!rep && can(await repeaterRole(db, userId, rep), capability);
  }
  return requireProperty({ db, userId }, r.id, capability).then(
    () => true,
    () => false,
  );
}

/**
 * Sends one notification job: one row per user who wants it, and their email. Returns how many
 * users got a new one.
 */
export async function fanOut(deps: NotifyDeps, job: NotificationJob, now = new Date()): Promise<number> {
  const { db } = deps;
  const def = CATALOGUE[job.event];
  const ids = [...new Set(await candidates(db, job))].filter((id) => id !== job.actorId);
  if (!ids.length) return 0;
  const people = await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      role: users.role,
      banned: users.banned,
      timeZone: users.timeZone,
    })
    .from(users)
    .where(inArray(users.id, ids));
  const prefs = await preferencesFor(
    db,
    people.map((p) => p.id),
    job.event,
  );
  const [muted, quiet] = await Promise.all([mutedAmong(db, ids, job.resource), quietHoursOf(db, ids)]);
  const base = deps.publicUrl.replace(/\/$/, "");
  let sent = 0;
  for (const person of people) {
    if (person.banned || muted.has(person.id)) continue;
    if (def.siteAdminOnly && person.role !== "site_admin") continue;
    const wants = prefs.get(person.id)!;
    const push = wants.push && !!deps.pushEnabled;
    if (!wants.email && !push) continue;
    if (!(await allowed(db, person.id, job))) continue;

    const rendered = renderEvent(job.event, job.details as never, {
      resource: job.resource,
      phase: job.recovers ? "cleared" : "raised",
      timeZone: person.timeZone ?? "UTC",
      now,
    });
    const inserted = await db
      .insert(notifications)
      .values({
        userId: person.id,
        event: job.event,
        resourceType: job.resource?.type ?? null,
        resourceId: job.resource?.id ?? null,
        title: rendered.title,
        body: rendered.body,
        link: rendered.link,
        dedupKey: job.dedupKey,
        emailStatus: wants.email ? "queued" : "none",
        pushStatus: push ? "queued" : "none",
      })
      .onConflictDoNothing()
      .returning({ id: notifications.id });
    if (inserted.length) {
      sent++;
      // Held back, once per notification: push in quiet hours or past the limit is summarized when
      // they end; email past the hourly limit goes in a digest at the end of the hour.
      const hold: { emailStatus?: "held"; pushStatus?: "held" } = {};
      if (push) {
        const q = quietState(quiet.get(person.id) ?? null, now);
        const at = q.quiet
          ? q.endsAt
          : await takeSlot(deps.redis, "push", person.id, now).then((t) => (t.ok ? null : t.windowEnds));
        if (at) {
          hold.pushStatus = "held";
          await scheduleRelease(deps.redis, { name: "release-push", userId: person.id }, at, now);
        }
      }
      if (wants.email) {
        const t = await takeSlot(deps.redis, "email", person.id, now);
        if (!t.ok) {
          hold.emailStatus = "held";
          await scheduleRelease(deps.redis, { name: "email-digest", userId: person.id }, t.windowEnds, now);
        }
      }
      if (hold.emailStatus || hold.pushStatus) {
        await db.update(notifications).set(hold).where(eq(notifications.id, inserted[0]!.id));
        if (hold.emailStatus) instruments.notificationsDelivered.add(1, { channel: "email", status: "held" });
        if (hold.pushStatus) instruments.notificationsDelivered.add(1, { channel: "push", status: "held" });
      }
    }
    const [row] = await db
      .select({
        id: notifications.id,
        emailStatus: notifications.emailStatus,
        pushStatus: notifications.pushStatus,
      })
      .from(notifications)
      .where(and(eq(notifications.userId, person.id), eq(notifications.dedupKey, job.dedupKey)));
    if (!row) continue;
    // A channel still "queued" was not handed on by an earlier run of this job (or was, and the
    // job's id keeps it to one): hand it on now.
    if (row.pushStatus === "queued")
      await enqueuePush(
        deps.redis,
        {
          userId: person.id,
          notificationId: row.id,
          message: {
            title: rendered.title,
            body: rendered.body,
            link: rendered.link ?? "/",
            // The start and end of one condition replace each other on a device.
            tag: `${job.event}:${job.resource?.type ?? ""}:${job.resource?.id ?? ""}`,
            urgency: def.paired && !job.recovers ? "high" : "normal",
          },
        },
        `push-${row.id}`,
      );
    if (row.emailStatus !== "queued") continue;

    const email = notificationEmail({
      to: person.email,
      name: person.name,
      subject: rendered.email.subject,
      title: rendered.title,
      paragraphs: [rendered.body, ...rendered.email.more],
      action: { label: rendered.email.action, url: `${base}${rendered.link ?? "/"}` },
      reason: def.label,
      settingsUrl: `${base}/settings/notifications`,
      unsubscribeUrl: unsubscribeUrl(base, unsubscribeToken(deps.unsubscribeKey, person.id, job.event)),
      tag: job.event,
    });
    await enqueueMail(
      deps.redis,
      { kind: "notification", notificationId: row.id, email },
      `notification-${row.id}`,
    );
  }
  return sent;
}

const tagOf = (n: { event: string; resourceType: string | null; resourceId: string | null }) =>
  `${n.event}:${n.resourceType ?? ""}:${n.resourceId ?? ""}`;

/**
 * Sends the push notifications quiet hours or the limit held back: the one notification itself,
 * or one summary of them all. Still in quiet hours (they were changed), it waits for their end.
 */
export async function releasePush(deps: NotifyDeps, userId: string, now = new Date()): Promise<number> {
  const { db } = deps;
  const q = quietState((await quietHoursOf(db, [userId])).get(userId) ?? null, now);
  if (q.quiet) {
    await scheduleRelease(deps.redis, { name: "release-push", userId }, q.endsAt, now);
    return 0;
  }
  const held = await db
    .update(notifications)
    .set({ pushStatus: "queued" })
    .where(and(eq(notifications.userId, userId), eq(notifications.pushStatus, "held")))
    .returning();
  if (!held.length) return 0;
  held.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  if (held.length === 1) {
    const n = held[0]!;
    await enqueuePush(
      deps.redis,
      {
        userId,
        notificationId: n.id,
        message: { title: n.title, body: n.body, link: n.link ?? "/", tag: tagOf(n), urgency: "normal" },
      },
      `push-${n.id}`,
    );
    return 1;
  }
  const titles = held.slice(-3).map((n) => n.title);
  const more = held.length - titles.length;
  await enqueuePush(
    deps.redis,
    {
      userId,
      notificationIds: held.map((n) => n.id),
      message: {
        title: `${held.length} notifications from Atalaya`,
        body: `${titles.join("; ")}${more ? `; and ${more} more` : ""}`,
        link: "/",
        tag: "summary",
        urgency: "normal",
      },
    },
    `push-summary-${userId}-${now.getTime()}`,
  );
  return held.length;
}

/** Sends one digest of the notification emails the hourly limit held back. */
export async function sendDigest(deps: NotifyDeps, userId: string, now = new Date()): Promise<number> {
  const { db } = deps;
  const held = await db
    .update(notifications)
    .set({ emailStatus: "queued" })
    .where(and(eq(notifications.userId, userId), eq(notifications.emailStatus, "held")))
    .returning();
  if (!held.length) return 0;
  const [person] = await db
    .select({ name: users.name, email: users.email, banned: users.banned })
    .from(users)
    .where(eq(users.id, userId));
  const ids = held.map((n) => n.id);
  if (!person || person.banned) {
    await db.update(notifications).set({ emailStatus: "skipped" }).where(inArray(notifications.id, ids));
    return 0;
  }
  held.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const base = deps.publicUrl.replace(/\/$/, "");
  const email = notificationDigestEmail({
    to: person.email,
    name: person.name,
    items: held.map((n) => ({ title: n.title, body: n.body, url: `${base}${n.link ?? "/"}` })),
    limit: EMAIL_LIMIT,
    settingsUrl: `${base}/settings/notifications`,
    homeUrl: `${base}/`,
  });
  await enqueueMail(
    deps.redis,
    { kind: "notification", notificationIds: ids, email },
    `digest-${userId}-${now.getTime()}`,
  );
  return held.length;
}

/** How long a push device may go unseen. */
export const KEEP_UNSEEN_DEVICES_DAYS = 60;

/**
 * Nightly clean-up: old notifications and the alert states they belonged to, devices not seen for
 * two months, and mutes of repeaters and edges that are gone.
 */
export async function pruneNotifications(db: Database, now = new Date(), keepDays = KEEP_DAYS.notifications) {
  const day = 86_400_000;
  const before = new Date(now.getTime() - keepDays * day).toISOString();
  const unseen = new Date(now.getTime() - KEEP_UNSEEN_DEVICES_DAYS * day).toISOString();
  const n = await db.execute(
    sql`DELETE FROM notifications WHERE created_at < ${before}::timestamptz AND email_status <> 'held' AND push_status <> 'held'`,
  );
  const a = await db.execute(
    sql`DELETE FROM alert_states WHERE NOT active AND cleared_at < ${before}::timestamptz`,
  );
  const d = await db.execute(sql`DELETE FROM push_devices WHERE last_seen_at < ${unseen}::timestamptz`);
  const m = await db.execute(sql`
    DELETE FROM notification_mutes m
    WHERE (m.resource_type = 'repeater' AND NOT EXISTS (SELECT 1 FROM repeaters r WHERE r.id::text = m.resource_id))
       OR (m.resource_type = 'edge' AND NOT EXISTS (SELECT 1 FROM edges e WHERE e.id::text = m.resource_id))`);
  return {
    notifications: n.rowCount ?? 0,
    alertStates: a.rowCount ?? 0,
    devices: d.rowCount ?? 0,
    mutes: m.rowCount ?? 0,
  };
}

/** Records how a notification's email went. */
export async function markEmail(
  db: Database,
  notificationId: string,
  status: "sent" | "logged" | "failed",
): Promise<void> {
  await db.update(notifications).set({ emailStatus: status }).where(eq(notifications.id, notificationId));
  instruments.notificationsDelivered.add(1, { channel: "email", status });
}

/**
 * Runs notification jobs and checks, and keeps the sweep's schedule. `connection` must be a
 * dedicated client with `maxRetriesPerRequest: null`.
 */
export function startNotificationWorker(deps: NotifyDeps & { connection: Redis }) {
  const worker = new Worker(
    NOTIFICATIONS_QUEUE,
    async (job) => {
      if (job.name === SWEEP_JOB) {
        const started = Date.now();
        const told = await sweepUnreachable(deps);
        instruments.sweepDuration.record(Date.now() - started);
        if (told) deps.logger.info({ told }, "repeaters not answering: users told");
        return;
      }
      if (job.name === "release-push") return void (await releasePush(deps, (job.data as ReleaseJob).userId));
      if (job.name === "email-digest") return void (await sendDigest(deps, (job.data as ReleaseJob).userId));
      if (job.name === RETENTION_JOB) {
        const keep = deps.keep ?? KEEP_DAYS;
        const removed = {
          ...(await pruneNotifications(deps.db, new Date(), keep.notifications)),
          ...(await pruneRecords(deps.db, keep)),
        };
        deps.logger.info({ removed }, "old records removed");
        return;
      }
      if (job.name === "check-edge") {
        const c = job.data as Extract<CheckJob, { name: "check-edge" }>;
        return checkEdge(deps, c.edgeId, c.since);
      }
      if (job.name === "check-radio") {
        const c = job.data as Extract<CheckJob, { name: "check-radio" }>;
        return checkRadio(deps, c.radioId, c.since);
      }
      const data = job.data as NotificationJob;
      const n = await withSpan("notification.fanout", { "atalaya.event": data.event }, () =>
        fanOut(deps, data),
      );
      deps.logger.debug({ event: data.event, recipients: n }, "notification sent");
    },
    { connection: deps.connection as unknown as ConnectionOptions, concurrency: 4 },
  );
  worker.on("failed", (job, err) =>
    deps.logger.warn(
      { jobId: job?.id, name: job?.name, attempts: job?.attemptsMade, err: err.message },
      "notification job failed",
    ),
  );
  // Idempotent: every replica sets the same schedule, and BullMQ runs each tick once.
  void notificationsQueue(deps.redis)
    .upsertJobScheduler(SWEEP_JOB, { every: SWEEP_EVERY_MS }, { name: SWEEP_JOB, data: {} })
    .catch((err: Error) => deps.logger.error({ err: err.message }, "could not schedule the sweep"));
  void notificationsQueue(deps.redis)
    .upsertJobScheduler(RETENTION_JOB, { pattern: "30 3 * * *" }, { name: RETENTION_JOB, data: {} })
    .catch((err: Error) => deps.logger.error({ err: err.message }, "could not schedule the clean-up"));
  return worker;
}

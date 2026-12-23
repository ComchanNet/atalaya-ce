// Noise control (docs/notifications-plan.md §7): mutes, quiet hours and per-user limits. Mutes
// drop a notification for that user on every channel. Quiet hours and the limits only hold it
// back: push is summarized when they end, and email beyond the hourly limit goes in one digest.
import {
  appendAuditEvent,
  notificationMutes,
  notificationSettings,
  radios,
  type Database,
} from "@atalaya/db";
import { and, eq, inArray } from "drizzle-orm";
import type { Redis } from "ioredis";
import type { ResourceRef } from "./catalogue";

/** Push: at most this many per user in a window; the rest are held for one summary. */
export const PUSH_LIMIT = 20;
export const PUSH_WINDOW_MS = 10 * 60_000;
/** Email: at most this many per user an hour; the rest go in a digest at the end of the hour. */
export const EMAIL_LIMIT = 30;
export const EMAIL_WINDOW_MS = 3_600_000;

const DAY_MINUTES = 1440;

// ── Quiet hours ──────────────────────────────────────────────────────────────

export interface QuietHours {
  /** Minutes after midnight on `zone`'s clock. */
  start: number;
  end: number;
  zone: string;
}

const clocks = new Map<string, Intl.DateTimeFormat>();

/** Minutes after midnight on a zone's clock. */
export function minutesOfDay(date: Date, zone: string): number {
  let fmt = clocks.get(zone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      hour: "2-digit",
      minute: "2-digit",
    });
    clocks.set(zone, fmt);
  }
  const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
  return (Number(parts.hour) % 24) * 60 + Number(parts.minute);
}

/** Whether a minute of the day falls in quiet hours, which may run past midnight. */
function inWindow(m: number, start: number, end: number): boolean {
  if (start === end) return false;
  return start < end ? m >= start && m < end : m >= start || m < end;
}

/**
 * Whether `now` is in quiet hours and, if so, when they end. The end is found on the zone's own
 * clock, so a night when the clocks change still ends at the time the user chose.
 */
export function quietState(
  q: QuietHours | null,
  now: Date,
): { quiet: false } | { quiet: true; endsAt: Date } {
  if (!q || !inWindow(minutesOfDay(now, q.zone), q.start, q.end)) return { quiet: false };
  const ahead = (q.end - minutesOfDay(now, q.zone) + DAY_MINUTES) % DAY_MINUTES || DAY_MINUTES;
  let at = new Date(Math.floor(now.getTime() / 60_000) * 60_000 + ahead * 60_000);
  // Correct for a clock change in between: move to where the zone's clock reads `end`.
  let drift = q.end - minutesOfDay(at, q.zone);
  if (drift > DAY_MINUTES / 2) drift -= DAY_MINUTES;
  if (drift < -DAY_MINUTES / 2) drift += DAY_MINUTES;
  at = new Date(at.getTime() + drift * 60_000);
  // No such time on a night the clocks skip it: the first moment after the gap that is not quiet.
  while (inWindow(minutesOfDay(at, q.zone), q.start, q.end)) at = new Date(at.getTime() + 60_000);
  return { quiet: true, endsAt: at <= now ? new Date(now.getTime() + 60_000) : at };
}

/** Each user's quiet hours, for those who set them. */
export async function quietHoursOf(db: Database, userIds: string[]): Promise<Map<string, QuietHours>> {
  if (!userIds.length) return new Map();
  const rows = await db
    .select()
    .from(notificationSettings)
    .where(inArray(notificationSettings.userId, userIds));
  const out = new Map<string, QuietHours>();
  for (const r of rows)
    if (r.quietStart !== null && r.quietEnd !== null && r.quietZone)
      out.set(r.userId, { start: r.quietStart, end: r.quietEnd, zone: r.quietZone });
  return out;
}

// ── Mutes ────────────────────────────────────────────────────────────────────

export type MuteTarget = { type: "repeater" | "edge"; id: string };

/** What a muted user would have muted to silence this resource: a radio is muted with its edge. */
async function muteTargetOf(db: Database, r: ResourceRef | undefined): Promise<MuteTarget | null> {
  if (!r) return null;
  if (r.type === "repeater" || r.type === "edge") return { type: r.type, id: r.id };
  if (r.type === "radio") {
    const [x] = await db.select({ edgeId: radios.edgeId }).from(radios).where(eq(radios.id, r.id));
    return x ? { type: "edge", id: x.edgeId } : null;
  }
  return null;
}

/** The users among `userIds` who muted what this notification is about. */
export async function mutedAmong(
  db: Database,
  userIds: string[],
  r: ResourceRef | undefined,
): Promise<Set<string>> {
  const target = await muteTargetOf(db, r);
  if (!target || !userIds.length) return new Set();
  const rows = await db
    .select({ userId: notificationMutes.userId })
    .from(notificationMutes)
    .where(
      and(
        inArray(notificationMutes.userId, userIds),
        eq(notificationMutes.resourceType, target.type),
        eq(notificationMutes.resourceId, target.id),
      ),
    );
  return new Set(rows.map((r) => r.userId));
}

type Request = { ip: string | null; userAgent: string | null };

/** Mutes or unmutes one repeater or edge for a user. Audited. */
export async function setMute(
  db: Database,
  userId: string,
  target: MuteTarget,
  muted: boolean,
  request: Request,
) {
  const changed = muted
    ? await db
        .insert(notificationMutes)
        .values({ userId, resourceType: target.type, resourceId: target.id })
        .onConflictDoNothing()
        .returning({ userId: notificationMutes.userId })
    : await db
        .delete(notificationMutes)
        .where(
          and(
            eq(notificationMutes.userId, userId),
            eq(notificationMutes.resourceType, target.type),
            eq(notificationMutes.resourceId, target.id),
          ),
        )
        .returning({ userId: notificationMutes.userId });
  if (!changed.length) return;
  await appendAuditEvent(db, {
    actorKind: "user",
    actorUserId: userId,
    action: muted ? "notification.muted" : "notification.unmuted",
    resourceType: target.type,
    resourceId: target.id,
    ...request,
  });
}

export async function isMuted(db: Database, userId: string, target: MuteTarget): Promise<boolean> {
  const rows = await db
    .select({ userId: notificationMutes.userId })
    .from(notificationMutes)
    .where(
      and(
        eq(notificationMutes.userId, userId),
        eq(notificationMutes.resourceType, target.type),
        eq(notificationMutes.resourceId, target.id),
      ),
    );
  return rows.length > 0;
}

export async function mutesOf(db: Database, userId: string) {
  return db.select().from(notificationMutes).where(eq(notificationMutes.userId, userId));
}

// ── Limits ───────────────────────────────────────────────────────────────────

/**
 * Counts one notification on a channel in the user's current window. Returns whether it is within
 * the limit and when the window ends (when held notifications are released).
 */
export async function takeSlot(
  redis: Redis,
  channel: "push" | "email",
  userId: string,
  now: Date,
): Promise<{ ok: boolean; windowEnds: Date }> {
  const [limit, windowMs] =
    channel === "push" ? [PUSH_LIMIT, PUSH_WINDOW_MS] : [EMAIL_LIMIT, EMAIL_WINDOW_MS];
  const bucket = Math.floor(now.getTime() / windowMs);
  const key = `atalaya:notify:${channel}:${userId}:${bucket}`;
  const [[, n]] = (await redis
    .multi()
    .incr(key)
    .pexpire(key, windowMs * 2)
    .exec()) as [[Error | null, number]];
  return { ok: n <= limit, windowEnds: new Date((bucket + 1) * windowMs) };
}

/** Sets or clears a user's quiet hours. Audited. */
export async function setQuietHours(db: Database, userId: string, q: QuietHours | null, request: Request) {
  const values = { quietStart: q?.start ?? null, quietEnd: q?.end ?? null, quietZone: q?.zone ?? null };
  await db
    .insert(notificationSettings)
    .values({ userId, ...values })
    .onConflictDoUpdate({ target: notificationSettings.userId, set: { ...values, updatedAt: new Date() } });
  await appendAuditEvent(db, {
    actorKind: "user",
    actorUserId: userId,
    action: "notification.quiet_hours_changed",
    resourceType: "user",
    resourceId: userId,
    details: q ? { start: q.start, end: q.end, zone: q.zone } : { off: true },
    ...request,
  });
}

/** Valid quiet hour times: every half hour. */
export const isQuietMinute = (m: unknown): m is number =>
  typeof m === "number" && Number.isInteger(m) && m >= 0 && m < DAY_MINUTES && m % 30 === 0;

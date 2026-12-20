// Which channels each user wants for each event. A missing row means the event's defaults.
import { notificationPreferences, type Database } from "@atalaya/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  CATALOGUE,
  DEFAULT_UNREACHABLE_HOURS,
  type Channel,
  type Channels,
  type NotificationEvent,
} from "./catalogue";

/** The channels each of `userIds` wants for `event`. */
export async function preferencesFor(
  db: Database,
  userIds: string[],
  event: NotificationEvent,
): Promise<Map<string, Channels>> {
  const out = new Map(userIds.map((id) => [id, { ...CATALOGUE[event].defaults }]));
  if (!userIds.length) return out;
  const rows = await db
    .select()
    .from(notificationPreferences)
    .where(and(inArray(notificationPreferences.userId, userIds), eq(notificationPreferences.event, event)));
  for (const r of rows) out.set(r.userId, { email: r.email, push: r.push });
  return out;
}

/** Every event's channels for one user, for the settings page. */
export async function userPreferences(
  db: Database,
  userId: string,
  events: NotificationEvent[],
): Promise<Record<string, Channels>> {
  const rows = await db
    .select()
    .from(notificationPreferences)
    .where(eq(notificationPreferences.userId, userId));
  const saved = new Map(rows.map((r) => [r.event, { email: r.email, push: r.push }]));
  return Object.fromEntries(events.map((e) => [e, saved.get(e) ?? { ...CATALOGUE[e].defaults }]));
}

/** Turns one channel of one event on or off. Returns the channels as they now are. */
export async function setPreference(
  db: Database,
  userId: string,
  event: NotificationEvent,
  channel: Channel,
  on: boolean,
): Promise<Channels> {
  const current = (await preferencesFor(db, [userId], event)).get(userId)!;
  const next = { ...current, [channel]: on };
  await db
    .insert(notificationPreferences)
    .values({ userId, event, ...next })
    .onConflictDoUpdate({
      target: [notificationPreferences.userId, notificationPreferences.event],
      set: { [channel]: on, updatedAt: sql`now()` },
    });
  return next;
}

/** Hours a repeater may stay quiet before the user hears about it. */
export async function unreachableHours(db: Database, userId: string): Promise<number> {
  const [row] = await db
    .select({ hours: notificationPreferences.thresholdHours })
    .from(notificationPreferences)
    .where(
      and(
        eq(notificationPreferences.userId, userId),
        eq(notificationPreferences.event, "repeater.unreachable"),
      ),
    );
  return row?.hours ?? DEFAULT_UNREACHABLE_HOURS;
}

/** Sets that threshold, keeping the event's channels as they are. */
export async function setUnreachableHours(db: Database, userId: string, hours: number): Promise<void> {
  const event = "repeater.unreachable";
  const current = (await preferencesFor(db, [userId], event)).get(userId)!;
  await db
    .insert(notificationPreferences)
    .values({ userId, event, ...current, thresholdHours: hours })
    .onConflictDoUpdate({
      target: [notificationPreferences.userId, notificationPreferences.event],
      set: { thresholdHours: hours, updatedAt: sql`now()` },
    });
}

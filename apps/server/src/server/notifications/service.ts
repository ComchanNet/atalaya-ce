// Changing notification preferences, from the settings page or an email's unsubscribe link. Each
// change is audited.
import "server-only";
import { appendAuditEvent, type Database } from "@atalaya/db";
import { env } from "@/env";
import { CATALOGUE, type Channel, type NotificationEvent } from "./catalogue";
import { forgetUnreachable } from "./alerts";
import { setPreference, setUnreachableHours } from "./preferences";
import { readUnsubscribeToken, unsubscribeKeyFrom } from "./unsubscribe";

export const unsubscribeKey = () => unsubscribeKeyFrom(env().BETTER_AUTH_SECRET);

type Request = { ip: string | null; userAgent: string | null };

/** The address and browser a request came from, for audit entries. */
export function requestOf(h: Headers): Request {
  const ip = h.get("x-forwarded-for")?.split(",")[0]?.trim() || h.get("x-real-ip") || null;
  return { ip: ip && /^[0-9a-fA-F:.]+$/.test(ip) ? ip : null, userAgent: h.get("user-agent") };
}

export async function changePreference(
  db: Database,
  userId: string,
  event: NotificationEvent,
  channel: Channel,
  on: boolean,
  request: Request,
) {
  const channels = await setPreference(db, userId, event, channel, on);
  // With the alert off, an open one is forgotten: no "answering again" follows.
  if (event === "repeater.unreachable" && !channels.email && !channels.push)
    await forgetUnreachable(db, userId);
  await appendAuditEvent(db, {
    actorKind: "user",
    actorUserId: userId,
    action: "notification.preference_changed",
    resourceType: "user",
    resourceId: userId,
    details: { event, channel, on },
    ...request,
  });
  return channels;
}

/** What an unsubscribe token would turn off, or null if it is not valid. */
export function describeUnsubscribe(
  token: string,
): { userId: string; event: NotificationEvent; label: string } | null {
  const read = readUnsubscribeToken(unsubscribeKey(), token);
  return read ? { ...read, label: CATALOGUE[read.event].label } : null;
}

/** Turns off the email a token names. False when the token is not valid. */
export async function unsubscribe(db: Database, token: string, request: Request, via: "link" | "one-click") {
  const read = readUnsubscribeToken(unsubscribeKey(), token);
  if (!read) return false;
  await setPreference(db, read.userId, read.event, "email", false);
  await appendAuditEvent(db, {
    actorKind: "user",
    actorUserId: read.userId,
    action: "notification.unsubscribed",
    resourceType: "user",
    resourceId: read.userId,
    details: { event: read.event, via },
    ...request,
  });
  return true;
}

export async function changeUnreachableHours(db: Database, userId: string, hours: number, request: Request) {
  await setUnreachableHours(db, userId, hours);
  await appendAuditEvent(db, {
    actorKind: "user",
    actorUserId: userId,
    action: "notification.preference_changed",
    resourceType: "user",
    resourceId: userId,
    details: { event: "repeater.unreachable", unreachableHours: hours },
    ...request,
  });
}

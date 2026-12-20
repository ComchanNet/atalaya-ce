// One-click unsubscribe links in notification emails. A token names one user and one event, signed
// with a key derived from the server's auth secret. It can do one thing only: turn that event's
// email off, so it does not expire (docs/notifications-plan.md §4.3).
import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { isNotificationEvent, type NotificationEvent } from "./catalogue";

export type UnsubscribeKey = Buffer & { readonly __unsubscribeKey: unique symbol };

export function unsubscribeKeyFrom(secret: string): UnsubscribeKey {
  return Buffer.from(
    hkdfSync("sha256", secret, "atalaya", "notification-unsubscribe/v1", 32),
  ) as UnsubscribeKey;
}

const mac = (key: UnsubscribeKey, payload: string) =>
  createHmac("sha256", key).update(payload).digest().subarray(0, 16);

export function unsubscribeToken(key: UnsubscribeKey, userId: string, event: NotificationEvent): string {
  const payload = `${userId}\n${event}`;
  return `${Buffer.from(payload).toString("base64url")}.${mac(key, payload).toString("base64url")}`;
}

/** The user and event a token names, or null if it was not made by this server. */
export function readUnsubscribeToken(
  key: UnsubscribeKey,
  token: string,
): { userId: string; event: NotificationEvent } | null {
  const [body, sig, ...rest] = token.split(".");
  if (!body || !sig || rest.length) return null;
  const payload = Buffer.from(body, "base64url").toString("utf8");
  const given = Buffer.from(sig, "base64url");
  const expected = mac(key, payload);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const [userId, event] = payload.split("\n");
  if (!userId || !event || !isNotificationEvent(event)) return null;
  return { userId, event };
}

export function unsubscribeUrl(publicUrl: string, token: string): string {
  return `${publicUrl.replace(/\/$/, "")}/api/notifications/unsubscribe?token=${encodeURIComponent(token)}`;
}

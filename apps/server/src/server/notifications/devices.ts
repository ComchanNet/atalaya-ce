// The browsers and Home Screen apps a user gets push notifications on. Adding and removing one is
// audited by its id and label; the token itself never leaves this table.
import { appendAuditEvent, pushDevices, type Database } from "@atalaya/db";
import { and, desc, eq, sql } from "drizzle-orm";

type Request = { ip: string | null; userAgent: string | null };

/** FCM tokens are long base64url-ish strings; anything else is refused. */
export const isPushToken = (t: string) => /^[A-Za-z0-9_:\-]{20,4096}$/.test(t);

/** A short name for a device from its user agent, such as "Chrome on Android". */
export function deviceLabel(userAgent: string | null): string {
  const ua = userAgent ?? "";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "Browser";
  const os = /iPhone|iPad/.test(ua)
    ? "iOS"
    : /Android/.test(ua)
      ? "Android"
      : /Mac OS X/.test(ua)
        ? "macOS"
        : /Windows/.test(ua)
          ? "Windows"
          : /Linux/.test(ua)
            ? "Linux"
            : "another system";
  return `${browser} on ${os}`;
}

export async function listDevices(db: Database, userId: string) {
  return db
    .select({
      id: pushDevices.id,
      label: pushDevices.label,
      createdAt: pushDevices.createdAt,
      lastSeenAt: pushDevices.lastSeenAt,
      lastSentAt: pushDevices.lastSentAt,
      disabledAt: pushDevices.disabledAt,
      lastError: pushDevices.lastError,
    })
    .from(pushDevices)
    .where(eq(pushDevices.userId, userId))
    .orderBy(desc(pushDevices.lastSeenAt));
}

/**
 * Adds this browser to the user's devices, or refreshes it. A token another user registered on
 * the same browser (a shared computer) moves to this user.
 */
export async function registerDevice(
  db: Database,
  userId: string,
  token: string,
  request: Request,
): Promise<{ id: string; added: boolean }> {
  const label = deviceLabel(request.userAgent);
  const [existing] = await db
    .select({ id: pushDevices.id, userId: pushDevices.userId })
    .from(pushDevices)
    .where(eq(pushDevices.token, token));
  const [row] = await db
    .insert(pushDevices)
    .values({ userId, token, label, userAgent: request.userAgent })
    .onConflictDoUpdate({
      target: pushDevices.token,
      set: {
        userId,
        label,
        userAgent: request.userAgent,
        lastSeenAt: sql`now()`,
        failures: 0,
        lastError: null,
        disabledAt: null,
      },
    })
    .returning({ id: pushDevices.id });
  const added = existing?.userId !== userId;
  if (added)
    await appendAuditEvent(db, {
      actorKind: "user",
      actorUserId: userId,
      action: "push_device.added",
      resourceType: "user",
      resourceId: userId,
      details: { deviceId: row!.id, label },
      ...request,
    });
  return { id: row!.id, added };
}

/** The browser's token changed: keep the device, with its new token. */
export async function replaceToken(db: Database, userId: string, oldToken: string, newToken: string) {
  await db.delete(pushDevices).where(and(eq(pushDevices.token, newToken), eq(pushDevices.userId, userId)));
  await db
    .update(pushDevices)
    .set({ token: newToken, lastSeenAt: sql`now()` })
    .where(and(eq(pushDevices.token, oldToken), eq(pushDevices.userId, userId)));
}

async function removed(
  db: Database,
  userId: string,
  rows: { id: string; label: string }[],
  request: Request,
) {
  for (const r of rows)
    await appendAuditEvent(db, {
      actorKind: "user",
      actorUserId: userId,
      action: "push_device.removed",
      resourceType: "user",
      resourceId: userId,
      details: { deviceId: r.id, label: r.label },
      ...request,
    });
}

export async function removeDevice(db: Database, userId: string, id: string, request: Request) {
  const rows = await db
    .delete(pushDevices)
    .where(and(eq(pushDevices.id, id), eq(pushDevices.userId, userId)))
    .returning({ id: pushDevices.id, label: pushDevices.label });
  await removed(db, userId, rows, request);
  return rows.length > 0;
}

/**
 * Removes a browser by its token, as signing out does. Holding the token shows it is that
 * browser, so it is removed whoever it belongs to (another user who never signed out of it).
 */
export async function removeDeviceByToken(db: Database, actorId: string, token: string, request: Request) {
  const rows = await db
    .delete(pushDevices)
    .where(eq(pushDevices.token, token))
    .returning({ id: pushDevices.id, label: pushDevices.label, userId: pushDevices.userId });
  for (const r of rows)
    await appendAuditEvent(db, {
      actorKind: "user",
      actorUserId: actorId,
      action: "push_device.removed",
      resourceType: "user",
      resourceId: r.userId,
      details: { deviceId: r.id, label: r.label, signedOut: true },
      ...request,
    });
}

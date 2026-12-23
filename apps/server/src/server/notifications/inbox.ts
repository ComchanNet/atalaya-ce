// The bell: what the person was recently notified of by email or push, while they may still see what
// it is about.
import {
  edges,
  notifications,
  notificationSettings,
  radios,
  repeaters,
  users,
  type Database,
} from "@atalaya/db";
import { can } from "@atalaya/auth-policy";

import { desc, eq } from "drizzle-orm";
import { repeaterRole, requireProperty } from "../dal";
import { CATALOGUE, capabilityFor, type NotificationEvent, type ResourceRef } from "./catalogue";

/** Whether the user may still see what a notification is about. */
export async function maySee(
  db: Database,
  userId: string,
  n: { event: NotificationEvent; resource?: ResourceRef | undefined },
): Promise<boolean> {
  const r = n.resource;
  if (!r) return true;
  if (r.type === "edge") {
    const [e] = await db.select({ ownerId: edges.ownerId }).from(edges).where(eq(edges.id, r.id));
    return e?.ownerId === userId;
  }
  if (r.type === "radio") {
    const [x] = await db.select({ ownerId: radios.ownerId }).from(radios).where(eq(radios.id, r.id));
    return x?.ownerId === userId;
  }
  const needs = CATALOGUE[n.event].needs;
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

export interface InboxItem {
  id: string;
  title: string;
  body: string;
  link: string | null;
  /** ISO time. */
  at: string;
  unread: boolean;
}

export interface Inbox {
  unread: number;
  items: InboxItem[];
}

/** The newest looked at; of them, those the person may see are shown. */
const LOOK_AT = 30;

export async function inbox(db: Database, userId: string): Promise<Inbox> {
  const [rows, [me]] = await Promise.all([
    db
      .select()
      .from(notifications)
      .where(eq(notifications.userId, userId))
      .orderBy(desc(notifications.createdAt))
      .limit(LOOK_AT),
    db
      .select({ role: users.role, seenAt: notificationSettings.seenAt })
      .from(users)
      .leftJoin(notificationSettings, eq(notificationSettings.userId, users.id))
      .where(eq(users.id, userId)),
  ]);
  const asked = new Map<string, Promise<boolean>>();
  const visible = await Promise.all(
    rows.map((n) => {
      const event = n.event as NotificationEvent;
      // An event this version no longer has, or one for site admins only.
      const def = event in CATALOGUE ? CATALOGUE[event] : undefined;
      if (!def || (def.siteAdminOnly && me?.role !== "site_admin")) return false;
      const resource =
        n.resourceType && n.resourceId
          ? ({ type: n.resourceType, id: n.resourceId } as ResourceRef)
          : undefined;
      const key = `${event}:${resource?.type}:${resource?.id}`;
      if (!asked.has(key)) asked.set(key, maySee(db, userId, { event, resource }));
      return asked.get(key)!;
    }),
  );
  const items = rows
    .filter((_, i) => visible[i])
    .map((n) => ({
      id: n.id,
      title: n.title,
      body: n.body,
      link: n.link,
      at: n.createdAt.toISOString(),
      unread: !me?.seenAt || n.createdAt > me.seenAt,
    }));
  return { unread: items.filter((i) => i.unread).length, items };
}

/** Everything up to `at`, the newest the person was shown, counts as read. */
export async function markSeen(db: Database, userId: string, at: Date) {
  await db
    .insert(notificationSettings)
    .values({ userId, seenAt: at })
    .onConflictDoUpdate({ target: notificationSettings.userId, set: { seenAt: at } });
}

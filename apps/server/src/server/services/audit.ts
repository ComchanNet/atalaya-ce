import { appendAuditEvent, auditEvents, users, type AuditEventInput, type Database } from "@atalaya/db";
import { and, desc, eq, inArray, like, lt, or, type SQL } from "drizzle-orm";
import type { Ctx } from "./edges";

/** Records an action by the context's user, with the request's IP and user agent when known. */
export function audit(
  ctx: Ctx,
  event: Omit<AuditEventInput, "actorKind" | "actorUserId" | "ip" | "userAgent">,
): Promise<void> {
  return appendAuditEvent(ctx.db, {
    ...event,
    actorKind: "user",
    actorUserId: ctx.userId,
    ip: ctx.request?.ip ?? null,
    userAgent: ctx.request?.userAgent ?? null,
  }).then(() => undefined);
}

export const ACTIVITY_KINDS = {
  all: { label: "All", prefixes: [] },
  cli: { label: "CLI", prefixes: ["cli."] },
  settings: { label: "Settings", prefixes: ["config."] },
  sharing: { label: "Sharing", prefixes: ["grant."] },
  repeater: { label: "Repeater", prefixes: ["repeater."] },
} as const satisfies Record<string, { label: string; prefixes: string[] }>;
export type ActivityKind = keyof typeof ACTIVITY_KINDS;

export interface ActivityEvent {
  id: number;
  occurredAt: Date;
  actorKind: string;
  actorUserId: string | null;
  action: string;
  commandId: string | null;
  details: Record<string, unknown>;
  ip: string | null;
}

/**
 * Audit events on a repeater, newest first. With `full` (Owner and Admin) everything; otherwise
 * (Editor) the user's own actions and the settings history.
 */
export async function repeaterActivity(
  db: Database,
  opts: {
    repeaterId: string;
    userId: string;
    full: boolean;
    kind?: ActivityKind;
    before?: number;
    limit?: number;
  },
): Promise<{ events: ActivityEvent[]; names: Map<string, string>; more: boolean }> {
  const limit = opts.limit ?? 50;
  const prefixes: readonly string[] = ACTIVITY_KINDS[opts.kind ?? "all"].prefixes;
  const where: SQL[] = [
    eq(auditEvents.resourceType, "repeater"),
    eq(auditEvents.resourceId, opts.repeaterId),
  ];
  if (!opts.full)
    where.push(or(eq(auditEvents.actorUserId, opts.userId), like(auditEvents.action, "config.%"))!);
  if (prefixes.length) where.push(or(...prefixes.map((p) => like(auditEvents.action, `${p}%`)))!);
  if (opts.before) where.push(lt(auditEvents.id, opts.before));
  const rows = await db
    .select({
      id: auditEvents.id,
      occurredAt: auditEvents.occurredAt,
      actorKind: auditEvents.actorKind,
      actorUserId: auditEvents.actorUserId,
      action: auditEvents.action,
      commandId: auditEvents.commandId,
      details: auditEvents.details,
      ip: auditEvents.ip,
    })
    .from(auditEvents)
    .where(and(...where))
    .orderBy(desc(auditEvents.id))
    .limit(limit + 1);
  // Where others connect from is only for those who see everything.
  const events = rows
    .slice(0, limit)
    .map((e) => (opts.full || e.actorUserId === opts.userId ? e : { ...e, ip: null }));
  const ids = new Set<string>();
  for (const e of events) {
    if (e.actorUserId) ids.add(e.actorUserId);
    for (const k of ["userId", "requestedBy"]) {
      const v = e.details?.[k];
      if (typeof v === "string") ids.add(v);
    }
  }
  const people = ids.size
    ? await db
        .select({ id: users.id, name: users.name, username: users.username })
        .from(users)
        .where(inArray(users.id, [...ids]))
    : [];
  return {
    events,
    names: new Map(people.map((p) => [p.id, p.name || p.username || "Someone"])),
    more: rows.length > limit,
  };
}

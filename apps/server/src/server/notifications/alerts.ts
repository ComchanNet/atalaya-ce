// Conditions announced once when they start and once when they end (docs/notifications-plan.md
// §4.1, §6). `raise` and `clear` keep the state in `alert_states`, so each is announced once
// however often it is reported. Edges and radios get a grace period before they count as down.
// Repeaters that stop answering are found by a sweep, against each user's own threshold, and their
// state is kept per user in `user_alert_states`.
import { alertStates, edges, radios, repeaters, userAlertStates, type Database } from "@atalaya/db";
import { and, eq, sql } from "drizzle-orm";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import { TRUSTED } from "../services/repeater-core";
import {
  DEFAULT_UNREACHABLE_HOURS,
  UNREACHABLE_HOUR_CHOICES,
  type EventDetails,
  type NotificationEvent,
  type ResourceRef,
} from "./catalogue";
import { emit, GRACE_MS, scheduleCheck } from "./queue";

/** Conditions kept per resource. (`repeater.unreachable` is kept per user, below.) */
type Paired = "repeater.battery_low" | "edge.offline" | "radio.disconnected";

interface Deps {
  db: Database;
  redis: Redis;
  logger?: Logger;
}

/** One occurrence of a condition, as the dedup key of the notification that announced it. */
export const alertKey = (event: NotificationEvent, resource: ResourceRef, startedAt: Date) =>
  `${event}:${resource.type}:${resource.id}:${startedAt.getTime()}`;

/** Starts a condition. Announced only if it was not already active. */
export async function raise<E extends Paired>(
  { db, redis, logger }: Deps,
  input: { event: E; resource: ResourceRef; details: EventDetails[E]; startedAt?: Date },
): Promise<boolean> {
  const at = input.startedAt ?? new Date();
  const [row] = await db
    .insert(alertStates)
    .values({
      resourceType: input.resource.type,
      resourceId: input.resource.id,
      condition: input.event,
      active: true,
      startedAt: at,
    })
    .onConflictDoUpdate({
      target: [alertStates.resourceType, alertStates.resourceId, alertStates.condition],
      set: { active: true, startedAt: at, clearedAt: null },
      setWhere: eq(alertStates.active, false),
    })
    .returning({ startedAt: alertStates.startedAt });
  if (!row) return false;
  await emit(
    redis,
    {
      event: input.event,
      details: input.details,
      resource: input.resource,
      dedupKey: alertKey(input.event, input.resource, row.startedAt),
    } as never,
    logger,
  );
  return true;
}

/** Ends a condition, and tells whoever heard it started. Nothing happens if it was not active. */
export async function clear<E extends Paired>(
  { db, redis, logger }: Deps,
  input: { event: E; resource: ResourceRef; details: (startedAt: Date) => EventDetails[E] },
): Promise<boolean> {
  const [row] = await db
    .update(alertStates)
    .set({ active: false, clearedAt: new Date() })
    .where(
      and(
        eq(alertStates.resourceType, input.resource.type),
        eq(alertStates.resourceId, input.resource.id),
        eq(alertStates.condition, input.event),
        eq(alertStates.active, true),
      ),
    )
    .returning({ startedAt: alertStates.startedAt });
  if (!row) return false;
  const key = alertKey(input.event, input.resource, row.startedAt);
  await emit(
    redis,
    {
      event: input.event,
      details: input.details(row.startedAt),
      resource: input.resource,
      recovers: key,
      dedupKey: `${key}:cleared`,
    } as never,
    logger,
  );
  return true;
}

// ---- Edges ---------------------------------------------------------------------------------------

/** The edge just disconnected: check again once the grace period is over. */
export async function edgeDisconnected(deps: Deps, edgeId: string, at = new Date()) {
  await scheduleCheck(deps.redis, { name: "check-edge", edgeId, since: at.getTime() }, GRACE_MS, deps.logger);
}

/** The edge connected: if its owner heard it was offline, they hear it is back. */
export async function edgeConnected(deps: Deps, edgeId: string) {
  const [e] = await deps.db.select({ name: edges.name }).from(edges).where(eq(edges.id, edgeId));
  if (!e) return;
  await clear(deps, {
    event: "edge.offline",
    resource: { type: "edge", id: edgeId },
    details: (s) => ({ edgeName: e.name, since: s.toISOString() }),
  });
}

/** After the grace period: announce the edge if it has stayed offline since `since`. */
export async function checkEdge(deps: Deps, edgeId: string, since: number) {
  const [e] = await deps.db.select().from(edges).where(eq(edges.id, edgeId));
  if (!e || e.revokedAt || e.status !== "offline") return;
  // It came back and went again: the later disconnect has its own check.
  if (e.lastSeenAt && e.lastSeenAt.getTime() > since + 1000) return;
  await raise(deps, {
    event: "edge.offline",
    resource: { type: "edge", id: edgeId },
    details: { edgeName: e.name, since: new Date(since).toISOString() },
    startedAt: new Date(since),
  });
}

// ---- Radios --------------------------------------------------------------------------------------

const radioCheckLock = (radioId: string) => `atalaya:notifications:radio-check:${radioId}`;

/** A radio's link changed on an online edge. */
export async function radioLinkChanged(deps: Deps, radioId: string, connected: boolean, at = new Date()) {
  if (connected) {
    const [r] = await deps.db
      .select({ name: radios.name, edgeId: radios.edgeId, edgeName: edges.name })
      .from(radios)
      .innerJoin(edges, eq(edges.id, radios.edgeId))
      .where(eq(radios.id, radioId));
    if (!r) return;
    await clear(deps, {
      event: "radio.disconnected",
      resource: { type: "radio", id: radioId },
      details: (s) => ({ radioName: r.name, edgeName: r.edgeName, edgeId: r.edgeId, since: s.toISOString() }),
    });
    return;
  }
  // A radio that keeps retrying reports a new state every few seconds: one check per grace period.
  const first = await deps.redis.set(radioCheckLock(radioId), "1", "PX", GRACE_MS + 60_000, "NX");
  if (first)
    await scheduleCheck(
      deps.redis,
      { name: "check-radio", radioId, since: at.getTime() },
      GRACE_MS,
      deps.logger,
    );
}

/** After the grace period: announce the radio if it has stayed down, on an online edge, since `since`. */
export async function checkRadio(deps: Deps, radioId: string, since: number, now = new Date()) {
  const [r] = await deps.db
    .select({
      name: radios.name,
      status: radios.status,
      linkStatus: radios.linkStatus,
      linkChangedAt: radios.linkChangedAt,
      lastConnectedAt: radios.lastConnectedAt,
      edgeId: radios.edgeId,
      edgeName: edges.name,
      edgeStatus: edges.status,
    })
    .from(radios)
    .innerJoin(edges, eq(edges.id, radios.edgeId))
    .where(eq(radios.id, radioId));
  // An offline edge is announced as the edge; a radio that is back, or not in use, is fine.
  if (!r || r.status !== "active" || r.edgeStatus !== "online" || r.linkStatus === "connected") return;
  let start = since;
  if (r.lastConnectedAt && r.lastConnectedAt.getTime() > since) {
    // It reconnected in between and dropped again: count from the drop.
    start = (r.linkChangedAt ?? now).getTime();
    if (start + GRACE_MS > now.getTime()) {
      await scheduleCheck(
        deps.redis,
        { name: "check-radio", radioId, since: start },
        start + GRACE_MS - now.getTime(),
        deps.logger,
      );
      return;
    }
  }
  await raise(deps, {
    event: "radio.disconnected",
    resource: { type: "radio", id: radioId },
    details: {
      radioName: r.name,
      edgeName: r.edgeName,
      edgeId: r.edgeId,
      since: new Date(start).toISOString(),
    },
    startedAt: new Date(start),
  });
}

// ---- Repeaters -----------------------------------------------------------------------------------

/** Battery thresholds: raised at or below LOW, cleared at or above RECOVERED. */
export const BATTERY_RECOVERED_PERCENT = 25;

export async function batteryReading(
  deps: Deps,
  rep: { id: string; name: string },
  percent: number,
  low: number,
) {
  const resource: ResourceRef = { type: "repeater", id: rep.id };
  if (percent <= low)
    await raise(deps, {
      event: "repeater.battery_low",
      resource,
      details: { repeaterName: rep.name, percent },
    });
  else if (percent >= BATTERY_RECOVERED_PERCENT)
    await clear(deps, {
      event: "repeater.battery_low",
      resource,
      details: () => ({ repeaterName: rep.name, percent }),
    });
}

/** The repeater turned out to have no battery: its alert ends without a word, as it was never true. */
export async function batteryGone(db: Database, repeaterId: string) {
  await db
    .update(alertStates)
    .set({ active: false, clearedAt: new Date() })
    .where(
      and(
        eq(alertStates.resourceType, "repeater"),
        eq(alertStates.resourceId, repeaterId),
        eq(alertStates.condition, "repeater.battery_low"),
        eq(alertStates.active, true),
      ),
    );
}

const UNREACHABLE = "repeater.unreachable" satisfies NotificationEvent;

/**
 * The repeater answered a request. Records it, and tells everyone who heard it had stopped
 * answering that it is back.
 */
export async function repeaterReplied(deps: Deps, repeaterId: string, at = new Date()) {
  const { db } = deps;
  await db
    .update(repeaters)
    .set({ lastReplyAt: sql`greatest(${repeaters.lastReplyAt}, ${at.toISOString()}::timestamptz)` })
    .where(eq(repeaters.id, repeaterId));
  const cleared = await db
    .delete(userAlertStates)
    .where(
      and(
        eq(userAlertStates.resourceType, "repeater"),
        eq(userAlertStates.resourceId, repeaterId),
        eq(userAlertStates.condition, UNREACHABLE),
      ),
    )
    .returning({ startedAt: userAlertStates.startedAt });
  if (!cleared.length) return;
  const [rep] = await db.select({ name: repeaters.name }).from(repeaters).where(eq(repeaters.id, repeaterId));
  const resource: ResourceRef = { type: "repeater", id: repeaterId };
  for (const startedAt of new Set(cleared.map((c) => c.startedAt.getTime()))) {
    const key = alertKey(UNREACHABLE, resource, new Date(startedAt));
    await emit(
      deps.redis,
      {
        event: UNREACHABLE,
        details: { repeaterName: rep?.name ?? "A repeater", since: new Date(startedAt).toISOString() },
        resource,
        recovers: key,
        dedupKey: `${key}:cleared`,
      },
      deps.logger,
    );
  }
}

/** Forgets a user's open "stops answering" alerts, so no "answering again" follows. */
export async function forgetUnreachable(db: Database, userId: string) {
  await db
    .delete(userAlertStates)
    .where(and(eq(userAlertStates.userId, userId), eq(userAlertStates.condition, UNREACHABLE)));
}

interface QuietRow extends Record<string, unknown> {
  repeater_id: string;
  user_id: string;
  since: Date | string;
  name: string;
}

/**
 * Finds repeaters that have not answered for longer than each interested user allows, and tells
 * each user once. A repeater counts only while something keeps asking it (telemetry on), a request
 * since its last answer reached its radio and got none, and its radio and edge are online now: an
 * offline edge or radio is announced as itself. Returns how many users were told.
 */
export async function sweepUnreachable(deps: Deps, now = new Date()): Promise<number> {
  const { db } = deps;
  const shortest = new Date(now.getTime() - Math.min(...UNREACHABLE_HOUR_CHOICES) * 3_600_000);
  const trusted = sql.join(
    TRUSTED.map((s) => sql`${s}`),
    sql`, `,
  );
  const found = await db.execute<QuietRow>(sql`
    WITH quiet AS (
      SELECT r.id, r.owner_id, r.property_id, r.name, coalesce(r.last_reply_at, r.created_at) AS since
      FROM repeaters r
      JOIN radios ra ON ra.id = r.radio_id
      JOIN edges e ON e.id = ra.edge_id
      WHERE coalesce(r.last_reply_at, r.created_at) < ${shortest.toISOString()}::timestamptz
        AND r.telemetry_enabled
        AND r.status::text IN (${trusted})
        AND e.status = 'online' AND e.revoked_at IS NULL
        AND ra.status = 'active' AND ra.link_status = 'connected'
        AND EXISTS (
          SELECT 1 FROM telemetry_samples t
          WHERE t.repeater_id = r.id
            AND t.collected_at > coalesce(r.last_reply_at, r.created_at)
            AND t.outcome IN ('timeout', 'error'))
    ), audience AS (
      SELECT q.id, q.owner_id AS user_id, q.since, q.name FROM quiet q
      UNION
      SELECT q.id, g.user_id, q.since, q.name
      FROM quiet q
      JOIN grants g ON (g.resource_type = 'repeater' AND g.resource_id = q.id)
                    OR (g.resource_type = 'property' AND g.resource_id = q.property_id)
    )
    SELECT a.id AS repeater_id, a.user_id, a.since, a.name
    FROM audience a
    JOIN users u ON u.id = a.user_id AND NOT coalesce(u.banned, false)
    JOIN notification_preferences p
      ON p.user_id = a.user_id AND p.event = ${UNREACHABLE} AND (p.email OR p.push)
    WHERE a.since < ${now.toISOString()}::timestamptz
                    - make_interval(hours => coalesce(p.threshold_hours, ${DEFAULT_UNREACHABLE_HOURS}))
      AND NOT EXISTS (
        SELECT 1 FROM user_alert_states s
        WHERE s.user_id = a.user_id AND s.resource_type = 'repeater'
          AND s.resource_id = a.id::text AND s.condition = ${UNREACHABLE})
      AND NOT EXISTS (
        SELECT 1 FROM notification_mutes m
        WHERE m.user_id = a.user_id AND m.resource_type = 'repeater' AND m.resource_id = a.id::text)`);

  // Claim each (user, repeater) before telling them, so two sweeps at once tell them once.
  const groups = new Map<string, { repeaterId: string; name: string; since: Date; userIds: string[] }>();
  for (const row of found.rows) {
    const since = new Date(row.since);
    const claimed = await db
      .insert(userAlertStates)
      .values({
        userId: row.user_id,
        resourceType: "repeater",
        resourceId: row.repeater_id,
        condition: UNREACHABLE,
        startedAt: since,
      })
      .onConflictDoNothing()
      .returning({ userId: userAlertStates.userId });
    if (!claimed.length) continue;
    const key = `${row.repeater_id}:${since.getTime()}`;
    const g = groups.get(key) ?? { repeaterId: row.repeater_id, name: row.name, since, userIds: [] };
    g.userIds.push(row.user_id);
    groups.set(key, g);
  }
  let told = 0;
  for (const g of groups.values()) {
    const resource: ResourceRef = { type: "repeater", id: g.repeaterId };
    await emit(
      deps.redis,
      {
        event: UNREACHABLE,
        details: { repeaterName: g.name, since: g.since.toISOString() },
        resource,
        userIds: g.userIds,
        // Shared by everyone told about this silence, whenever their threshold passed, so the
        // "answering again" message finds them all.
        dedupKey: alertKey(UNREACHABLE, resource, g.since),
        jobKey: `${alertKey(UNREACHABLE, resource, g.since)}:${now.getTime()}`,
      },
      deps.logger,
    );
    told += g.userIds.length;
  }
  return told;
}

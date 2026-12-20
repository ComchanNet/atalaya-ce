// Routes: how a repeater's radio reaches it. MeshCore radios keep one path per contact, learned from
// the reply to a flood, and never give it up on their own: when the mesh changes, messages keep
// following a path that no longer arrives. The edge reports the route each command started on and
// the one the radio holds after it. Here every route's outcomes are kept, and after a few commands
// in a row get no reply, the next command carries another route: the known path with the best
// success rate not yet tried, and flood once none is left.
import {
  commands,
  discoveredNodes,
  repeaterRoutes,
  repeaters,
  type Database,
  type StoredRoute,
} from "@atalaya/db";
import type { OperationResult, Payload, Route } from "@atalaya/protocol";
import { and, asc, eq, sql } from "drizzle-orm";
import { ConflictError, NotFoundError, requireRepeater } from "../dal";
import { audit } from "./audit";
import type { Ctx } from "./edges";
import { commandRepeater, notifyAudience } from "./repeater-core";

/** Commands in a row without a reply before the next one tries another route. */
export const FAILURES_BEFORE_SWITCH = 2;

/** Failure codes that mean the repeater answered: the route got there and back. */
const ANSWERED = new Set(["auth", "untrusted", "unsupported"]);

export function routeKey(r: StoredRoute): string {
  return r.kind === "flood" ? "flood" : `${r.hashSize}:${r.path}`;
}

/** Whether a finished command reached the repeater, lost its way, or says nothing about routes. */
export function routeOutcome(
  status: Payload<"cmd.result">["status"],
  results: readonly OperationResult[],
): "reached" | "lost" | null {
  if (results.some((r) => r.ok || (r.code && ANSWERED.has(r.code)))) return "reached";
  if (status === "timeout" || results.some((r) => !r.ok && r.code === "timeout")) return "lost";
  return null;
}

export interface RouteStats {
  routeKey: string;
  route: StoredRoute;
  successes: number;
  failures: number;
  lastSuccessAt: Date | null;
}

/** A path's chance of getting through, from its record: (successes + 1) / (attempts + 2). */
export function score(r: Pick<RouteStats, "successes" | "failures">): number {
  return (r.successes + 1) / (r.successes + r.failures + 2);
}

/**
 * The known path to try next: not one in `exclude`, and one that has worked before or was never
 * tried. The best score first, then the one that worked last. Undefined: none left, flood.
 */
export function pickRoute(
  rows: readonly RouteStats[],
  exclude: ReadonlySet<string>,
): StoredRoute | undefined {
  return rows
    .filter(
      (r) => r.route.kind === "direct" && !exclude.has(r.routeKey) && (r.successes > 0 || r.failures === 0),
    )
    .sort(
      (a, b) => score(b) - score(a) || (b.lastSuccessAt?.getTime() ?? 0) - (a.lastSuccessAt?.getTime() ?? 0),
    )[0]?.route;
}

/** A route with no hops is the same at any hash size: kept at size 1, so it is recorded once. */
export function normalRoute(r: StoredRoute): StoredRoute {
  return r.kind === "direct" && r.path === "" && r.hashSize !== 1 ? { ...r, hashSize: 1 } : r;
}

const sameRoute = (a: StoredRoute | null | undefined, b: StoredRoute | null | undefined) =>
  !!a && !!b && routeKey(a) === routeKey(b);

/**
 * Records what a finished command says about its route, and after FAILURES_BEFORE_SWITCH commands
 * in a row without a reply, chooses the route the next command sets. Runs as the result arrives.
 */
export async function recordCommandRoute(db: Database, redis: Ctx["redis"], r: Payload<"cmd.result">) {
  if (!r.route) return;
  const report = {
    ...r.route,
    ...(r.route.used ? { used: normalRoute(r.route.used) } : {}),
    ...(r.route.now ? { now: normalRoute(r.route.now) } : {}),
  };
  const [cmd] = await db
    .select({
      repeaterId: commands.repeaterId,
      radioId: commands.radioId,
      targetPublicKey: commands.targetPublicKey,
    })
    .from(commands)
    .where(eq(commands.id, r.commandId))
    .limit(1);
  if (!cmd?.targetPublicKey || !cmd.radioId) return;
  // A status check from the edge page addresses the node by key alone.
  const [rep] = await db
    .select({ id: repeaters.id })
    .from(repeaters)
    .where(
      cmd.repeaterId
        ? eq(repeaters.id, cmd.repeaterId)
        : and(eq(repeaters.radioId, cmd.radioId), eq(repeaters.publicKey, cmd.targetPublicKey)),
    )
    .limit(1);
  if (!rep) return;
  const outcome = routeOutcome(r.status, r.results);
  const durationMs = r.results.reduce((n, x) => n + x.durationMs, 0);
  const now = new Date();

  await db.transaction(async (tx) => {
    const [state] = await tx
      .select({
        routeNext: repeaters.routeNext,
        routeFailStreak: repeaters.routeFailStreak,
        routeTried: repeaters.routeTried,
      })
      .from(repeaters)
      .where(eq(repeaters.id, rep.id))
      .for("update");
    if (!state) return;

    const used = report.used;
    if (used && outcome) {
      const reached = outcome === "reached";
      await tx
        .insert(repeaterRoutes)
        .values({
          repeaterId: rep.id,
          routeKey: routeKey(used),
          route: used,
          source: used.kind === "flood" ? "flood" : "learned",
          successes: reached ? 1 : 0,
          failures: reached ? 0 : 1,
          replyMsTotal: reached ? durationMs : 0,
          ...(reached ? { lastSuccessAt: now } : { lastFailureAt: now }),
        })
        .onConflictDoUpdate({
          target: [repeaterRoutes.repeaterId, repeaterRoutes.routeKey],
          set: reached
            ? {
                successes: sql`${repeaterRoutes.successes} + 1`,
                replyMsTotal: sql`${repeaterRoutes.replyMsTotal} + ${durationMs}`,
                lastSuccessAt: now,
              }
            : { failures: sql`${repeaterRoutes.failures} + 1`, lastFailureAt: now },
        });
    }
    // A path the radio learned from a flooded reply.
    if (report.now?.kind === "direct")
      await tx
        .insert(repeaterRoutes)
        .values({ repeaterId: rep.id, routeKey: routeKey(report.now), route: report.now, source: "learned" })
        .onConflictDoNothing();

    // The route the server asked for is spent once the edge set it, or could not.
    let next = state.routeNext;
    /** Set when this result chooses the next route. */
    let reason: string | undefined;
    if (next && (sameRoute(next, used) || report.error)) next = null;
    let streak = state.routeFailStreak;
    let tried = state.routeTried;
    if (outcome === "reached") {
      streak = 0;
      tried = [];
    } else if (outcome === "lost") {
      streak += 1;
      if (used && !tried.includes(routeKey(used))) tried = [...tried, routeKey(used)];
      if (streak >= FAILURES_BEFORE_SWITCH && !next) {
        const rows = await tx
          .select({
            routeKey: repeaterRoutes.routeKey,
            route: repeaterRoutes.route,
            successes: repeaterRoutes.successes,
            failures: repeaterRoutes.failures,
            lastSuccessAt: repeaterRoutes.lastSuccessAt,
          })
          .from(repeaterRoutes)
          .where(eq(repeaterRoutes.repeaterId, rep.id));
        const pick = pickRoute(rows, new Set(tried));
        streak = 0;
        if (pick) {
          next = pick;
          reason = "failures";
        } else {
          // No path left: flood, and start over with every path after that.
          tried = [];
          if (used?.kind !== "flood") {
            next = { kind: "flood" };
            reason = "failures";
          }
        }
      }
    }
    await tx
      .update(repeaters)
      .set({
        // Without a reading after the command (a radio still busy sending), the one before it.
        ...(report.now || used ? { route: report.now ?? used, routeReportedAt: now } : {}),
        routeNext: next,
        ...(next === null ? { routeNextReason: null } : reason ? { routeNextReason: reason } : {}),
        routeFailStreak: streak,
        routeTried: tried,
      })
      .where(eq(repeaters.id, rep.id));
  });
  await notifyAudience(db, redis, rep.id);
}

/** The route the next command to this repeater should set, if one is waiting. */
export async function pendingRoute(db: Database, repeaterId: string): Promise<Route | undefined> {
  const [rep] = await db
    .select({ routeNext: repeaters.routeNext })
    .from(repeaters)
    .where(eq(repeaters.id, repeaterId))
    .limit(1);
  return (rep?.routeNext as Route | null) ?? undefined;
}

// ---- the Paths tab -------------------------------------------------------------------------

export interface RouteRow extends RouteStats {
  id: string;
  source: string;
  replyMsTotal: number;
  lastFailureAt: Date | null;
  createdAt: Date;
}

/** Every known route for the repeater, and the names of hops its radio knows. */
export async function routesOf(db: Database, rep: { id: string; radioId: string }) {
  const rows: RouteRow[] = await db
    .select({
      id: repeaterRoutes.id,
      routeKey: repeaterRoutes.routeKey,
      route: repeaterRoutes.route,
      source: repeaterRoutes.source,
      successes: repeaterRoutes.successes,
      failures: repeaterRoutes.failures,
      replyMsTotal: repeaterRoutes.replyMsTotal,
      lastSuccessAt: repeaterRoutes.lastSuccessAt,
      lastFailureAt: repeaterRoutes.lastFailureAt,
      createdAt: repeaterRoutes.createdAt,
    })
    .from(repeaterRoutes)
    .where(eq(repeaterRoutes.repeaterId, rep.id))
    .orderBy(asc(repeaterRoutes.createdAt));
  const hops = new Set(
    rows.flatMap((r) => (r.route.kind === "direct" ? splitHops(r.route.path, r.route.hashSize) : [])),
  );
  const names = new Map<string, string>();
  if (hops.size) {
    const nodes = await db
      .select({ publicKey: discoveredNodes.publicKey, name: discoveredNodes.name })
      .from(discoveredNodes)
      .where(eq(discoveredNodes.radioId, rep.radioId));
    for (const h of hops) {
      const matches = nodes.filter((n) => n.publicKey.startsWith(h));
      // Hop hashes are short: name a hop only when one known node fits.
      if (matches.length === 1) names.set(h, matches[0]!.name);
    }
  }
  return { rows, names };
}

export function splitHops(path: string, hashSize: number): string[] {
  const width = hashSize * 2;
  return Array.from({ length: path.length / width }, (_, i) => path.slice(i * width, (i + 1) * width));
}

/**
 * Reads a path typed as hop hashes, e.g. "a1 7f" or "a1b2,c3d4". Every hop the same size, 1 to 3
 * bytes. An empty path is a neighbour heard directly.
 */
export function parsePath(text: string): StoredRoute {
  const hops = text
    .toLowerCase()
    .split(/[\s,>→-]+/)
    .filter(Boolean);
  if (hops.some((h) => !/^(?:[0-9a-f]{2}){1,3}$/.test(h)))
    throw new ConflictError("Enter each hop as 2, 4 or 6 hex digits, e.g. a1 7f.");
  const sizes = new Set(hops.map((h) => h.length / 2));
  if (sizes.size > 1) throw new ConflictError("Every hop needs the same number of digits.");
  if (hops.length > 63) throw new ConflictError("A path has at most 63 hops.");
  const hashSize = [...sizes][0] ?? 1;
  if (hops.length * hashSize > 64) throw new ConflictError("That path is longer than a radio can store.");
  return { kind: "direct", path: hops.join(""), hashSize };
}

async function setNext(ctx: Ctx, repeaterId: string, next: StoredRoute | null) {
  await ctx.db
    .update(repeaters)
    .set({
      routeNext: next,
      routeNextReason: next ? "user" : null,
      routeFailStreak: 0,
      routeTried: [],
    })
    .where(eq(repeaters.id, repeaterId));
  await notifyAudience(ctx.db, ctx.redis, repeaterId);
}

async function routeRow(ctx: Ctx, repeaterId: string, routeId: string) {
  const [row] = await ctx.db
    .select()
    .from(repeaterRoutes)
    .where(and(eq(repeaterRoutes.id, routeId), eq(repeaterRoutes.repeaterId, repeaterId)))
    .limit(1);
  if (!row) throw new NotFoundError("That path is no longer known.");
  return row;
}

/** The next command sets this route on the radio. */
export async function useRoute(ctx: Ctx, repeaterId: string, routeId: string) {
  await requireRepeater(ctx, repeaterId, "config:write");
  const row = await routeRow(ctx, repeaterId, routeId);
  await setNext(ctx, repeaterId, row.route);
  await audit(ctx, {
    action: "repeater.route_chosen",
    resourceType: "repeater",
    resourceId: repeaterId,
    details: { route: row.routeKey },
  });
}

/** The next command floods, so the reply teaches the radio a fresh path. */
export async function floodNext(ctx: Ctx, repeaterId: string) {
  await requireRepeater(ctx, repeaterId, "config:write");
  await setNext(ctx, repeaterId, { kind: "flood" });
  await audit(ctx, {
    action: "repeater.route_chosen",
    resourceType: "repeater",
    resourceId: repeaterId,
    details: { route: "flood" },
  });
}

/** Drops a route waiting for the next command: the radio keeps the one it has. */
export async function keepRoute(ctx: Ctx, repeaterId: string) {
  await requireRepeater(ctx, repeaterId, "config:write");
  await setNext(ctx, repeaterId, null);
}

export async function addRoute(ctx: Ctx, repeaterId: string, text: string) {
  await requireRepeater(ctx, repeaterId, "config:write");
  const route = parsePath(text);
  const added = await ctx.db
    .insert(repeaterRoutes)
    .values({ repeaterId, routeKey: routeKey(route), route, source: "added" })
    .onConflictDoNothing()
    .returning({ id: repeaterRoutes.id });
  if (!added.length) throw new ConflictError("That path is already known.");
  await audit(ctx, {
    action: "repeater.route_added",
    resourceType: "repeater",
    resourceId: repeaterId,
    details: { route: routeKey(route) },
  });
  await notifyAudience(ctx.db, ctx.redis, repeaterId);
}

/** Forgets a path and its record. Flood stays: it is always there to fall back on. */
export async function forgetRoute(ctx: Ctx, repeaterId: string, routeId: string) {
  await requireRepeater(ctx, repeaterId, "config:write");
  const row = await routeRow(ctx, repeaterId, routeId);
  if (row.route.kind === "flood") throw new ConflictError("Flood is always available.");
  await ctx.db.transaction(async (tx) => {
    await tx.delete(repeaterRoutes).where(eq(repeaterRoutes.id, row.id));
    await tx
      .update(repeaters)
      .set({ routeNext: null, routeNextReason: null })
      .where(
        and(eq(repeaters.id, repeaterId), sql`${repeaters.routeNext} = ${JSON.stringify(row.route)}::jsonb`),
      );
  });
  await audit(ctx, {
    action: "repeater.route_forgotten",
    resourceType: "repeater",
    resourceId: repeaterId,
    details: { route: row.routeKey },
  });
  await notifyAudience(ctx.db, ctx.redis, repeaterId);
}

/** A status check now, to try the current route (or the one waiting) without waiting for telemetry. */
export async function testRoute(ctx: Ctx, repeaterId: string) {
  const { repeater: rep } = await requireRepeater(ctx, repeaterId, "config:write");
  return commandRepeater(ctx, rep, {
    kind: "telemetry",
    // Logins never carry a password: an enrolled radio gets its saved rights.
    operations: [{ kind: "login", role: "guest" }, { kind: "status" }],
    priority: "interactive",
    timeoutMs: 150_000,
  });
}

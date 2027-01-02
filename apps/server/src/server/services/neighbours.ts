// Neighbors: once a day each trusted repeater's neighbor table is read
// in pages and kept as a snapshot. A read that stops part-way is resumed from the missing page by a
// follow-up, into the same snapshot. Neighbors are matched to known nodes when the page is shown,
// so a node heard later still places an older snapshot's neighbor.
import { can } from "@atalaya/auth-policy";
import {
  commands,
  configSnapshots,
  discoveredNodes,
  edges,
  neighbourSnapshots,
  radios,
  repeaters,
  type Database,
  type StoredNeighbour,
} from "@atalaya/db";
import { NEIGHBOURS_PROTOCOL_VERSION } from "@atalaya/protocol";
import { and, desc, eq, gte, inArray, ne, or, sql } from "drizzle-orm";
import { ConflictError, repeaterRole, requireRepeater } from "../dal";
import { definitions } from "../drivers";
import { edgesOnline } from "../gateway/bus";
import { clearCooldown, startCooldown } from "./cooldown";
import { issueCommand, type Ctx } from "./edges";
import { commandRepeater, notifyAudience, planContext, TRUSTED, type RepeaterStatus } from "./repeater-core";

/**
 * Room for a walk: on a real link a page took 5 to 20 s, and each is asked up to four times after
 * no reply, with a fresh login before each try again. A walk that runs out of time returns the
 * pages it read, and a follow-up resumes from there.
 */
export const NEIGHBOURS_TIMEOUT_MS = 300_000;

export type NeighboursOutcome = (typeof neighbourSnapshots.$inferSelect)["outcome"];
export type CollectNeighboursResult = "sent" | "edge_offline" | "radio_offline" | "busy" | "skipped";

/** The neighbors step of a command, to plan it and to tell a resume from a fresh read. */
const offsetOf = (operations: unknown) =>
  (operations as { kind: string; offset?: number }[]).find((o) => o.kind === "neighbours")?.offset ?? 0;

/** Whether the edge holding `radio` runs the paged read. Older edges get the CLI's one reply. */
async function paged(db: Database, edgeId: string) {
  const [edge] = await db
    .select({ v: edges.protocolVersion })
    .from(edges)
    .where(eq(edges.id, edgeId))
    .limit(1);
  return (edge?.v ?? 0) >= NEIGHBOURS_PROTOCOL_VERSION;
}

/** Starts one scheduled read (or a resume from `offset`), or records why it could not run. */
export async function collectNeighbours(
  db: Database,
  redis: Ctx["redis"],
  repeaterId: string,
  opts: { offset?: number } = {},
): Promise<CollectNeighboursResult> {
  const [rep] = await db.select().from(repeaters).where(eq(repeaters.id, repeaterId)).limit(1);
  if (!rep?.neighboursEnabled || !TRUSTED.includes(rep.status as RepeaterStatus)) return "skipped";
  const [radio] = await db.select().from(radios).where(eq(radios.id, rep.radioId)).limit(1);
  if (!radio || radio.status === "disabled") return "skipped";
  const gap = async (outcome: "edge_offline" | "radio_offline") => {
    // A resume that cannot run leaves its snapshot as it is.
    if (!opts.offset)
      await db
        .insert(neighbourSnapshots)
        .values({ repeaterId: rep.id, collectedAt: new Date(), outcome, neighbours: [] })
        .onConflictDoNothing();
    return outcome;
  };
  if (!(await edgesOnline(redis, [radio.edgeId])).size) return gap("edge_offline");
  if (radio.status !== "active" || radio.linkStatus !== "connected") return gap("radio_offline");
  if (await neighboursInFlight(db, rep.id)) return "busy";
  await issueCommand({ db, redis, userId: rep.ownerId }, radio, {
    kind: "neighbours",
    operations: definitions.get(rep.technology).planNeighboursCollect({
      ...planContext(rep),
      ...(opts.offset ? { offset: opts.offset } : {}),
      paged: await paged(db, radio.edgeId),
    }),
    repeaterId: rep.id,
    targetPublicKey: rep.publicKey,
    priority: "telemetry",
    timeoutMs: NEIGHBOURS_TIMEOUT_MS,
    origin: "scheduler",
  });
  await notifyAudience(db, redis, rep.id);
  return "sent";
}

/** A neighbors read now, outside the schedule. */
export async function requestNeighbours(ctx: Ctx, repeaterId: string) {
  const { repeater: rep } = await requireRepeater(ctx, repeaterId, "telemetry:request");
  if (!TRUSTED.includes(rep.status as RepeaterStatus)) throw new ConflictError("Enroll the radio first.");
  if (await neighboursInFlight(ctx.db, rep.id))
    throw new ConflictError("A neighbors read is already on its way.");
  const [radio] = await ctx.db.select().from(radios).where(eq(radios.id, rep.radioId)).limit(1);
  await startCooldown(ctx.redis, "neighbours", rep.id);
  try {
    const sent = await commandRepeater(ctx, rep, {
      kind: "neighbours",
      operations: definitions.get(rep.technology).planNeighboursCollect({
        ...planContext(rep),
        paged: radio ? await paged(ctx.db, radio.edgeId) : false,
      }),
      priority: "interactive",
      timeoutMs: NEIGHBOURS_TIMEOUT_MS,
    });
    await notifyAudience(ctx.db, ctx.redis, rep.id, [ctx.userId]);
    return sent;
  } catch (error) {
    await clearCooldown(ctx.redis, "neighbours", rep.id);
    throw error;
  }
}

export interface InFlightNeighbours {
  queuedAt: Date;
  origin: string;
  requestedBy: string | null;
}

/** The neighbors read on its way to the repeater, if any. */
export async function neighboursInFlight(
  db: Database,
  repeaterId: string,
): Promise<InFlightNeighbours | null> {
  const [row] = await db
    .select({ queuedAt: commands.queuedAt, origin: commands.origin, requestedBy: commands.requestedBy })
    .from(commands)
    .where(
      and(
        eq(commands.repeaterId, repeaterId),
        eq(commands.kind, "neighbours"),
        inArray(commands.status, ["queued", "sent", "acked"]),
      ),
    )
    .orderBy(desc(commands.queuedAt))
    .limit(1);
  return row ?? null;
}

type Results = { index: number; ok: boolean; data?: unknown; error?: string; code?: string }[];

/** Rows newest-heard first, one per prefix: a later sighting of the same node wins. */
export function mergeNeighbours(a: StoredNeighbour[], b: StoredNeighbour[]): StoredNeighbour[] {
  const by = new Map<string, StoredNeighbour>();
  for (const n of [...a, ...b]) {
    const had = by.get(n.prefix);
    if (!had || Date.parse(n.heardAt) > Date.parse(had.heardAt)) by.set(n.prefix, n);
  }
  return [...by.values()].sort((x, y) => Date.parse(y.heardAt) - Date.parse(x.heardAt));
}

export interface RecordedNeighbours {
  outcome: NeighboursOutcome;
  complete: boolean;
  /** Where a follow-up should start reading. */
  nextOffset: number;
}

/**
 * Turns a finished neighbors command into a snapshot, or into more of the one it resumed. Returns
 * whether the table is complete and, if not, where to resume.
 */
export async function recordNeighbours(
  db: Database,
  commandId: string,
): Promise<RecordedNeighbours | undefined> {
  const [cmd] = await db.select().from(commands).where(eq(commands.id, commandId)).limit(1);
  if (!cmd?.repeaterId || cmd.kind !== "neighbours" || ["queued", "sent", "acked"].includes(cmd.status))
    return;
  const [rep] = await db.select().from(repeaters).where(eq(repeaters.id, cmd.repeaterId)).limit(1);
  if (!rep) return;
  const results = ((cmd.result as { results?: Results } | null)?.results ?? []) as Results;
  const at = cmd.completedAt ?? new Date();
  const start = offsetOf(cmd.operations);
  const read = definitions.get(rep.technology).normalizeNeighbours(cmd.operations as never, results as never);
  // A resume adds to the newest unfinished snapshot of the last day.
  const unfinished = start
    ? (
        await db
          .select()
          .from(neighbourSnapshots)
          .where(
            and(
              eq(neighbourSnapshots.repeaterId, rep.id),
              eq(neighbourSnapshots.outcome, "ok"),
              eq(neighbourSnapshots.complete, false),
              gte(neighbourSnapshots.collectedAt, new Date(at.getTime() - 86_400_000)),
            ),
          )
          .orderBy(desc(neighbourSnapshots.collectedAt))
          .limit(1)
      )[0]
    : undefined;

  if (!read) {
    const failed = results.find((r) => !r.ok);
    const outcome: NeighboursOutcome =
      cmd.status === "timeout" || failed?.code === "timeout" ? "timeout" : "error";
    const error = (failed?.error ?? cmd.error ?? "").slice(0, 200) || null;
    // A resume that read nothing leaves its snapshot as it is, to be resumed from the same row.
    if (unfinished) {
      await db
        .update(neighbourSnapshots)
        .set({ commandId: cmd.id, error })
        .where(
          and(
            eq(neighbourSnapshots.repeaterId, rep.id),
            eq(neighbourSnapshots.collectedAt, unfinished.collectedAt),
          ),
        );
      return { outcome, complete: false, nextOffset: start };
    }
    await db
      .insert(neighbourSnapshots)
      .values({ repeaterId: rep.id, collectedAt: at, outcome, neighbours: [], commandId: cmd.id, error })
      .onConflictDoNothing();
    return { outcome, complete: false, nextOffset: 0 };
  }

  const rows: StoredNeighbour[] = read.rows.map((r) => ({
    prefix: r.prefix,
    heardAt: new Date(at.getTime() - r.heardSecsAgo * 1000).toISOString(),
    snr: r.snr,
  }));
  const nextOffset = read.offset + read.rows.length;
  const error = read.stoppedError ?? null;
  if (unfinished) {
    const neighbours = mergeNeighbours(unfinished.neighbours, rows);
    await db
      .update(neighbourSnapshots)
      .set({ neighbours, complete: read.complete, total: read.total, commandId: cmd.id, error })
      .where(
        and(
          eq(neighbourSnapshots.repeaterId, rep.id),
          eq(neighbourSnapshots.collectedAt, unfinished.collectedAt),
        ),
      );
    return { outcome: "ok", complete: read.complete, nextOffset };
  }
  await db
    .insert(neighbourSnapshots)
    .values({
      repeaterId: rep.id,
      collectedAt: at,
      outcome: "ok",
      neighbours: mergeNeighbours([], rows),
      // A resume whose snapshot is gone cannot tell what the start of the table held.
      complete: read.complete && start === 0,
      total: read.total,
      source: read.source,
      commandId: cmd.id,
      error,
    })
    .onConflictDoNothing();
  return { outcome: "ok", complete: read.complete && start === 0, nextOffset: start ? 0 : nextOffset };
}

// ---- reading for the page -----------------------------------------------------------------

export interface PlacedNeighbour {
  prefix: string;
  heardAt: Date;
  snr: number;
  /** Whether exactly one known node has this prefix. */
  known: boolean;
  /** The name of the node it matched, if it has one. */
  name: string | null;
  lat: number | null;
  lon: number | null;
  /** A repeater this user can open. */
  repeaterId: string | null;
  /** More than one known node has this prefix: no name or pin is shown. */
  ambiguous: string[];
  /** Another of the owner's repeaters, whose settings (so its name and place) this user may not read. */
  restricted: boolean;
}

export interface NeighboursView {
  /** When this was read: what "3 h ago" is measured from. */
  asOf: Date;
  /** The newest read that returned a table. */
  snapshot: {
    collectedAt: Date;
    complete: boolean;
    total: number | null;
    source: string | null;
    error: string | null;
    neighbours: PlacedNeighbour[];
  } | null;
  /** The newest attempt, good or not. */
  lastAttempt: { collectedAt: Date; outcome: NeighboursOutcome; error: string | null } | null;
}

/** A location from a contact's details. MeshCore reports 0, 0 when none is set. */
function placeOf(details: Record<string, unknown> | null | undefined) {
  const lat = Number(details?.lat);
  const lon = Number(details?.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || (lat === 0 && lon === 0)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lat, lon };
}

/**
 * The repeater's newest neighbor table, each neighbor matched to a known node: first a repeater
 * this user may read the settings of (its location is one of them), then a contact the repeater's
 * radio has heard, then one the owner's other radios have. A contact's position is what its own
 * advert broadcast.
 */
export async function latestNeighbours(
  db: Database,
  userId: string,
  rep: { id: string; radioId: string; ownerId: string },
): Promise<NeighboursView> {
  const [good] = await db
    .select()
    .from(neighbourSnapshots)
    .where(and(eq(neighbourSnapshots.repeaterId, rep.id), eq(neighbourSnapshots.outcome, "ok")))
    .orderBy(desc(neighbourSnapshots.collectedAt))
    .limit(1);
  const [last] = await db
    .select({
      collectedAt: neighbourSnapshots.collectedAt,
      outcome: neighbourSnapshots.outcome,
      error: neighbourSnapshots.error,
    })
    .from(neighbourSnapshots)
    .where(eq(neighbourSnapshots.repeaterId, rep.id))
    .orderBy(desc(neighbourSnapshots.collectedAt))
    .limit(1);
  const asOf = new Date();
  if (!good) return { asOf, snapshot: null, lastAttempt: last ?? null };

  const prefixes = [...new Set(good.neighbours.map((n) => n.prefix))];
  type Match = {
    key: string;
    name: string;
    at: { lat: number; lon: number } | null;
    repeaterId?: string;
    restricted?: boolean;
    rank: number;
  };
  const matches = new Map<string, Match[]>();
  const add = (prefix: string, m: Match) => {
    const list = matches.get(prefix) ?? [];
    // One node, several sources: keep the best-ranked.
    const same = list.findIndex((x) => x.key === m.key);
    if (same >= 0) {
      if (list[same]!.rank > m.rank) list[same] = m;
    } else list.push(m);
    matches.set(prefix, list);
  };
  const prefixOf = (key: string) => prefixes.find((p) => key.startsWith(p));

  if (prefixes.length) {
    const keyMatch = (col: typeof repeaters.publicKey | typeof discoveredNodes.publicKey) =>
      or(...prefixes.map((p) => sql`${col} LIKE ${`${p}%`}`))!;
    // 1. Repeaters Atalaya manages, whose location this user may read.
    const managed = await db
      .select({ repeater: repeaters, config: configSnapshots.config })
      .from(repeaters)
      .leftJoin(configSnapshots, eq(configSnapshots.id, repeaters.currentSnapshotId))
      .where(and(ne(repeaters.id, rep.id), keyMatch(repeaters.publicKey)));
    for (const r of managed) {
      const prefix = prefixOf(r.repeater.publicKey);
      if (!prefix) continue;
      const role = await repeaterRole(db, userId, r.repeater);
      if (!role || !can(role, "config:read")) {
        // Not theirs to place: its contact's advert must not place it either.
        add(prefix, { key: r.repeater.publicKey, name: "", at: null, restricted: true, rank: 0 });
        continue;
      }
      const values = (r.config as { values?: Record<string, unknown> } | null)?.values;
      add(prefix, {
        key: r.repeater.publicKey,
        name: r.repeater.name,
        at: placeOf(values),
        repeaterId: r.repeater.id,
        rank: 0,
      });
    }
    // 2 and 3. Contacts the owner's radios have heard, this repeater's radio first.
    const ownRadios = await db.select({ id: radios.id }).from(radios).where(eq(radios.ownerId, rep.ownerId));
    const heard = await db
      .select()
      .from(discoveredNodes)
      .where(
        and(
          inArray(
            discoveredNodes.radioId,
            ownRadios.map((r) => r.id),
          ),
          keyMatch(discoveredNodes.publicKey),
        ),
      );
    for (const n of heard) {
      const prefix = prefixOf(n.publicKey);
      if (!prefix) continue;
      add(prefix, {
        key: n.publicKey,
        // A contact the radio never got a name for is named by its key.
        name: n.name && !n.publicKey.startsWith(n.name.toLowerCase()) ? n.name : "",
        at: placeOf(n.details),
        rank: n.radioId === rep.radioId ? 1 : 2,
      });
    }
  }

  const neighbours = good.neighbours.map((n): PlacedNeighbour => {
    const found = matches.get(n.prefix) ?? [];
    const one = found.length === 1 ? found[0]! : undefined;
    return {
      prefix: n.prefix,
      heardAt: new Date(n.heardAt),
      snr: n.snr,
      known: !!one,
      name: one?.name || null,
      lat: one?.at?.lat ?? null,
      lon: one?.at?.lon ?? null,
      repeaterId: one?.repeaterId ?? null,
      ambiguous:
        found.length > 1
          ? found.map((f) => (f.restricted ? "a repeater" : f.name || f.key.slice(0, 12)))
          : [],
      restricted: !!one?.restricted,
    };
  });
  return {
    asOf,
    snapshot: {
      collectedAt: good.collectedAt,
      complete: good.complete,
      total: good.total,
      source: good.source,
      error: good.error,
      neighbours,
    },
    lastAttempt: last ?? null,
  };
}

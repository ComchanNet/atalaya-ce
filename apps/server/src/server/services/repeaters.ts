// Repeaters: adding one (enrol the radio, then read its settings), re-reading, simple actions, and
// the queries the pages use. Only the owner of the radio may manage its repeaters until sharing
// arrives with properties. Admin passwords pass through once and are never stored.
import {
  commands,
  configSnapshots,
  discoveredNodes,
  edges,
  radios,
  repeaters,
  type Database,
} from "@atalaya/db";
import type { ConfigReadResult, ConfigValues, FieldReadState } from "@atalaya/driver-core";
import { ENROL_PROTOCOL_VERSION } from "@atalaya/protocol";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { definitions } from "../drivers";
import { edgesOnline, publishUserEvent } from "../gateway/bus";
import { ConflictError, NotFoundError, requestCommand, type Ctx } from "./edges";

export type RepeaterStatus =
  "pending" | "untrusted" | "unsupported" | "reading" | "ready" | "partial" | "read_failed";

/** What a config snapshot holds: values, how each field read, and the firmware that answered. */
export interface SnapshotConfig {
  values: ConfigValues;
  fields: Record<string, FieldReadState>;
  firmware?: string;
  complete: boolean;
}

export const ENROL_TIMEOUT_MS = 120_000;
export const READ_TIMEOUT_MS = 300_000;

/** Statuses in which the radio is trusted and the repeater can be read or commanded. */
const TRUSTED: RepeaterStatus[] = ["reading", "ready", "partial", "read_failed"];

async function ownedRepeater({ db, userId }: Ctx, repeaterId: string) {
  const [rep] = await db
    .select()
    .from(repeaters)
    .where(and(eq(repeaters.id, repeaterId), eq(repeaters.ownerId, userId)))
    .limit(1);
  if (!rep) throw new NotFoundError("Repeater not found");
  return rep;
}

const notify = (ctx: Ctx, id: string) => publishUserEvent(ctx.redis, ctx.userId, { kind: "repeater", id });

/** The radio must be active, its edge online and new enough to enrol. */
async function readyRadio(ctx: Ctx, radioId: string) {
  const [row] = await ctx.db
    .select({ radio: radios, edge: edges })
    .from(radios)
    .innerJoin(edges, eq(edges.id, radios.edgeId))
    .where(and(eq(radios.id, radioId), eq(radios.ownerId, ctx.userId)))
    .limit(1);
  if (!row) throw new NotFoundError("Radio not found");
  if (row.radio.status !== "active")
    throw new ConflictError("Confirm the radio before adding repeaters to it.");
  const online = await edgesOnline(ctx.redis, [row.edge.id]);
  if (!online.has(row.edge.id))
    throw new ConflictError(
      `${row.edge.name} is offline. The password can only be sent while the edge is connected.`,
    );
  if ((row.edge.protocolVersion ?? 0) < ENROL_PROTOCOL_VERSION)
    throw new ConflictError(`${row.edge.name} runs an older edge release. Update it to add repeaters.`);
  return row;
}

async function startEnrol(
  ctx: Ctx,
  rep: { id: string; radioId: string; publicKey: string; technology: "meshcore" },
  password: string,
) {
  const driver = definitions.get(rep.technology);
  const { delivered } = await requestCommand(ctx, {
    radioId: rep.radioId,
    kind: "enrol",
    operations: driver.planEnrol(),
    targetPublicKey: rep.publicKey,
    repeaterId: rep.id,
    priority: "interactive",
    timeoutMs: ENROL_TIMEOUT_MS,
    secret: password,
  });
  if (!delivered) {
    await ctx.db
      .update(repeaters)
      .set({
        status: "untrusted",
        statusDetail: "The edge went offline before the password reached it. Enter it again.",
      })
      .where(eq(repeaters.id, rep.id));
  }
  await notify(ctx, rep.id);
  return { delivered };
}

export interface AddRepeaterInput {
  radioId: string;
  publicKey: string;
  password: string;
  name?: string;
}

/** Creates the repeater and starts enrolment; the settings read follows when it succeeds. */
export async function addRepeater(ctx: Ctx, input: AddRepeaterInput) {
  const { radio } = await readyRadio(ctx, input.radioId);
  const publicKey = input.publicKey.toLowerCase();
  if (publicKey === radio.selfPublicKey) throw new ConflictError("That is the radio's own key.");
  const [existing] = await ctx.db
    .select({ id: repeaters.id, name: repeaters.name })
    .from(repeaters)
    .where(
      and(
        eq(repeaters.ownerId, ctx.userId),
        eq(repeaters.technology, radio.technology),
        eq(repeaters.publicKey, publicKey),
      ),
    )
    .limit(1);
  if (existing) throw new ConflictError(`This repeater is already added as "${existing.name}".`);
  const [heard] = await ctx.db
    .select({ name: discoveredNodes.name, lastAdvertAt: discoveredNodes.lastAdvertAt })
    .from(discoveredNodes)
    .where(and(eq(discoveredNodes.radioId, radio.id), eq(discoveredNodes.publicKey, publicKey)))
    .limit(1);
  const [rep] = await ctx.db
    .insert(repeaters)
    .values({
      ownerId: ctx.userId,
      radioId: radio.id,
      technology: radio.technology,
      publicKey,
      name: input.name?.trim() || heard?.name || `Repeater ${publicKey.slice(0, 8)}`,
      status: "pending" satisfies RepeaterStatus,
      lastSeenAt: heard?.lastAdvertAt ?? null,
    })
    .returning();
  const { delivered } = await startEnrol(ctx, rep!, input.password);
  return { repeater: rep!, delivered };
}

/** Sends the admin password again, e.g. after a factory reset made the repeater forget the radio. */
export async function enrolAgain(ctx: Ctx, repeaterId: string, password: string) {
  const rep = await ownedRepeater(ctx, repeaterId);
  if (rep.status === "pending") throw new ConflictError("Enrolment is already running.");
  await readyRadio(ctx, rep.radioId);
  await ctx.db
    .update(repeaters)
    .set({ status: "pending", statusDetail: null })
    .where(eq(repeaters.id, rep.id));
  return startEnrol(ctx, rep, password);
}

/** Reads every setting, or only those the last read missed. */
export async function readConfig(ctx: Ctx, repeaterId: string, opts: { onlyMissing?: boolean } = {}) {
  const rep = await ownedRepeater(ctx, repeaterId);
  if (!TRUSTED.includes(rep.status as RepeaterStatus))
    throw new ConflictError("Enrol the radio with this repeater before reading its settings.");
  if (rep.status === "reading") throw new ConflictError("A read is already running.");
  let fields: string[] | undefined;
  if (opts.onlyMissing && rep.currentSnapshotId) {
    const [snap] = await ctx.db
      .select({ config: configSnapshots.config })
      .from(configSnapshots)
      .where(eq(configSnapshots.id, rep.currentSnapshotId));
    const states = (snap?.config as SnapshotConfig | undefined)?.fields ?? {};
    fields = Object.entries(states)
      .filter(([, s]) => s.status !== "ok" && s.status !== "unsupported")
      .map(([k]) => k);
    if (fields.length === 0)
      throw new ConflictError("Every setting was read. Use Re-read to read them all again.");
  }
  const driver = definitions.get(rep.technology);
  // Marked before sending, so a fast result is never overwritten.
  await ctx.db
    .update(repeaters)
    .set({ status: "reading", statusDetail: null })
    .where(eq(repeaters.id, rep.id));
  let result;
  try {
    result = await requestCommand(ctx, {
      radioId: rep.radioId,
      kind: "config.read",
      operations: driver.planConfigRead({
        firmware: rep.firmwareVersion ?? undefined,
        ...(fields ? { fields } : {}),
      }),
      targetPublicKey: rep.publicKey,
      repeaterId: rep.id,
      priority: "read",
      timeoutMs: READ_TIMEOUT_MS,
    });
  } catch (error) {
    await ctx.db
      .update(repeaters)
      .set({ status: rep.status, statusDetail: rep.statusDetail })
      .where(eq(repeaters.id, rep.id));
    throw error;
  }
  await notify(ctx, rep.id);
  return result;
}

/** Asks the repeater to advertise itself now. */
export async function sendAdvert(ctx: Ctx, repeaterId: string) {
  const rep = await ownedRepeater(ctx, repeaterId);
  if (!TRUSTED.includes(rep.status as RepeaterStatus)) throw new ConflictError("Enrol the radio first.");
  return requestCommand(ctx, {
    radioId: rep.radioId,
    kind: "cli",
    operations: [
      { kind: "login", role: "admin" },
      { kind: "cli", command: "advert", expect: "ok" },
    ],
    targetPublicKey: rep.publicKey,
    repeaterId: rep.id,
    priority: "interactive",
    timeoutMs: 90_000,
  });
}

export async function rebootRepeater(ctx: Ctx, repeaterId: string) {
  const rep = await ownedRepeater(ctx, repeaterId);
  if (!TRUSTED.includes(rep.status as RepeaterStatus)) throw new ConflictError("Enrol the radio first.");
  return requestCommand(ctx, {
    radioId: rep.radioId,
    kind: "reboot",
    operations: [{ kind: "reboot" }],
    targetPublicKey: rep.publicKey,
    repeaterId: rep.id,
    priority: "interactive",
    timeoutMs: 90_000,
  });
}

/** Stops managing a repeater. The repeater itself keeps its settings and access list. */
export async function removeRepeater(ctx: Ctx, repeaterId: string) {
  const rep = await ownedRepeater(ctx, repeaterId);
  await ctx.db.update(repeaters).set({ currentSnapshotId: null }).where(eq(repeaters.id, rep.id));
  await ctx.db.delete(repeaters).where(eq(repeaters.id, rep.id));
  await notify(ctx, rep.id);
}

/** Refreshes the radio's contact list (repeaters it has heard). */
export async function discoverOnRadio(ctx: Ctx, radioId: string) {
  return requestCommand(ctx, {
    radioId,
    kind: "discover",
    operations: [{ kind: "discover" }],
    priority: "interactive",
    timeoutMs: 60_000,
  });
}

// ---- results (called by the gateway when a command finishes) ---------------------------------

type Results = { index: number; ok: boolean; data?: unknown; error?: string; code?: string }[];

/** Moves a repeater along when one of its commands finishes: enrolment → read → snapshot. */
export async function onRepeaterCommandFinished(db: Database, redis: Ctx["redis"], commandId: string) {
  const [cmd] = await db.select().from(commands).where(eq(commands.id, commandId)).limit(1);
  if (!cmd?.repeaterId || ["queued", "sent", "acked"].includes(cmd.status)) return;
  const [rep] = await db.select().from(repeaters).where(eq(repeaters.id, cmd.repeaterId)).limit(1);
  if (!rep) return;
  const ctx: Ctx = { db, redis, userId: rep.ownerId };
  const driver = definitions.get(rep.technology);
  const results = ((cmd.result as { results?: Results } | null)?.results ?? []) as Results;
  const failure = results.find((r) => !r.ok);
  const now = new Date();
  const set = (values: Partial<typeof repeaters.$inferInsert>) =>
    db.update(repeaters).set(values).where(eq(repeaters.id, rep.id));

  if (cmd.kind === "enrol") {
    if (cmd.status === "succeeded") {
      const data = (results[0]?.data ?? {}) as { firmware?: string; warning?: string };
      const firmware = data.firmware ?? rep.firmwareVersion;
      await set({
        status: "reading",
        statusDetail: data.warning ?? null,
        firmwareVersion: firmware,
        trustStatus: { trusted: true, at: now.toISOString(), radioId: rep.radioId },
        lastSeenAt: now,
      });
      await requestCommand(ctx, {
        radioId: rep.radioId,
        kind: "config.read",
        operations: driver.planConfigRead({ firmware }),
        targetPublicKey: rep.publicKey,
        repeaterId: rep.id,
        priority: "read",
        timeoutMs: READ_TIMEOUT_MS,
        origin: "system",
      }).catch(async (err: Error) => set({ status: "read_failed", statusDetail: err.message }));
    } else {
      const reason = failure?.error ?? cmd.error ?? "Enrolment did not finish.";
      await set({
        status: failure?.code === "unsupported" ? "unsupported" : "untrusted",
        statusDetail: reason,
        trustStatus: { trusted: false, at: now.toISOString(), reason },
      });
    }
  } else if (cmd.kind === "config.read") {
    const loginFailed = results.length === 0 || (results[0] && !results[0].ok);
    if (loginFailed) {
      await set({
        status: results[0]?.code === "untrusted" ? "untrusted" : "read_failed",
        statusDetail: results[0]?.error ?? cmd.error ?? "The read did not finish.",
      });
    } else {
      const read = driver.parseConfigRead(cmd.operations as never, results as never, {
        firmware: rep.firmwareVersion,
      });
      const merged = await mergeWithCurrent(db, rep.currentSnapshotId, read);
      const [snap] = await db
        .insert(configSnapshots)
        .values({
          repeaterId: rep.id,
          technology: rep.technology,
          config: merged as never,
          source: "read",
          commandId: cmd.id,
        })
        .returning({ id: configSnapshots.id });
      const name =
        typeof merged.values.name === "string" && merged.values.name ? merged.values.name : rep.name;
      await set({
        currentSnapshotId: snap!.id,
        firmwareVersion: merged.firmware ?? rep.firmwareVersion,
        name,
        status: merged.complete ? "ready" : "partial",
        statusDetail:
          cmd.status === "succeeded" ? null : (cmd.error ?? "The repeater stopped answering part-way."),
        lastSeenAt: now,
      });
    }
  } else if (results.some((r) => r.code === "untrusted")) {
    await set({
      status: "untrusted",
      statusDetail:
        results.find((r) => r.code === "untrusted")?.error ?? "The repeater no longer trusts this radio.",
    });
  } else if (cmd.status === "succeeded") {
    await set({ lastSeenAt: now });
  }
  await publishUserEvent(redis, rep.ownerId, { kind: "repeater", id: rep.id });
}

/** Fields this read did not address keep the values of the current snapshot. */
async function mergeWithCurrent(
  db: Database,
  snapshotId: string | null,
  read: ConfigReadResult,
): Promise<SnapshotConfig> {
  if (!snapshotId) return read;
  const [prev] = await db
    .select({ config: configSnapshots.config })
    .from(configSnapshots)
    .where(eq(configSnapshots.id, snapshotId));
  const old = prev?.config as SnapshotConfig | undefined;
  if (!old) return read;
  const fields = { ...old.fields, ...read.fields };
  const values = { ...old.values, ...read.values };
  const complete = Object.values(fields).every((f) => f.status === "ok" || f.status === "unsupported");
  return { values, fields, firmware: read.firmware ?? old.firmware, complete } as SnapshotConfig;
}

/** Trust news from the edge (credential.status). */
export async function onTrustReport(
  db: Database,
  redis: Ctx["redis"],
  edgeId: string,
  report: { radioId: string; publicKey: string; trusted: boolean; firmware?: string; reason?: string },
) {
  const rows = await db
    .select({ id: repeaters.id, ownerId: repeaters.ownerId, status: repeaters.status })
    .from(repeaters)
    .innerJoin(radios, eq(radios.id, repeaters.radioId))
    .where(
      and(
        eq(repeaters.radioId, report.radioId),
        eq(repeaters.publicKey, report.publicKey),
        eq(radios.edgeId, edgeId),
      ),
    );
  for (const r of rows) {
    const at = new Date().toISOString();
    await db
      .update(repeaters)
      .set(
        report.trusted
          ? {
              trustStatus: { trusted: true, at, radioId: report.radioId },
              ...(report.firmware ? { firmwareVersion: report.firmware } : {}),
            }
          : {
              trustStatus: { trusted: false, at, reason: report.reason ?? null },
              // During enrolment the enrol result decides; otherwise the owner must enrol again.
              ...(r.status === "pending"
                ? {}
                : {
                    status: "untrusted",
                    statusDetail: report.reason ?? "The repeater no longer trusts this radio.",
                  }),
            },
      )
      .where(eq(repeaters.id, r.id));
    await publishUserEvent(redis, r.ownerId, { kind: "repeater", id: r.id });
  }
}

// ---- queries for pages ------------------------------------------------------------------------

export async function listRepeaters(db: Database, userId: string) {
  return db
    .select({
      id: repeaters.id,
      name: repeaters.name,
      publicKey: repeaters.publicKey,
      status: repeaters.status,
      firmwareVersion: repeaters.firmwareVersion,
      lastSeenAt: repeaters.lastSeenAt,
      radioId: radios.id,
      radioName: radios.name,
      edgeId: edges.id,
      edgeName: edges.name,
    })
    .from(repeaters)
    .innerJoin(radios, eq(radios.id, repeaters.radioId))
    .innerJoin(edges, eq(edges.id, radios.edgeId))
    .where(eq(repeaters.ownerId, userId))
    .orderBy(asc(repeaters.name));
}

export async function repeaterDetail(db: Database, userId: string, repeaterId: string) {
  const [row] = await db
    .select({ repeater: repeaters, radio: radios, edge: edges })
    .from(repeaters)
    .innerJoin(radios, eq(radios.id, repeaters.radioId))
    .innerJoin(edges, eq(edges.id, radios.edgeId))
    .where(and(eq(repeaters.id, repeaterId), eq(repeaters.ownerId, userId)))
    .limit(1);
  if (!row) return null;
  const [snapshot] = row.repeater.currentSnapshotId
    ? await db.select().from(configSnapshots).where(eq(configSnapshots.id, row.repeater.currentSnapshotId))
    : [];
  const history = await db
    .select()
    .from(commands)
    .where(eq(commands.repeaterId, repeaterId))
    .orderBy(desc(commands.queuedAt))
    .limit(25);
  return { ...row, snapshot: snapshot ?? null, history };
}

/** Active radios and the repeaters each has heard, for the Add a repeater dialog. */
export async function addOptions(db: Database, userId: string) {
  const active = await db
    .select({
      id: radios.id,
      name: radios.name,
      transport: radios.transport,
      linkStatus: radios.linkStatus,
      edgeId: edges.id,
      edgeName: edges.name,
    })
    .from(radios)
    .innerJoin(edges, eq(edges.id, radios.edgeId))
    .where(and(eq(radios.ownerId, userId), eq(radios.status, "active")))
    .orderBy(asc(radios.name));
  const ids = active.map((r) => r.id);
  const heard = ids.length
    ? await db
        .select()
        .from(discoveredNodes)
        .where(and(inArray(discoveredNodes.radioId, ids), eq(discoveredNodes.nodeType, "repeater")))
        .orderBy(asc(discoveredNodes.name))
    : [];
  const managed = new Set(
    (await db.select({ k: repeaters.publicKey }).from(repeaters).where(eq(repeaters.ownerId, userId))).map(
      (r) => r.k,
    ),
  );
  return active.map((r) => ({
    ...r,
    contacts: heard
      .filter((n) => n.radioId === r.id)
      .map((n) => ({
        publicKey: n.publicKey,
        name: n.name,
        lastAdvertAt: n.lastAdvertAt,
        managed: managed.has(n.publicKey),
      })),
  }));
}

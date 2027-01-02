// Repeaters: adding one (enroll the radio, then read its settings), re-reading, simple actions, and
// the queries the pages use. Each action names the capability it needs and the data access layer
// checks the actor's role; commands always run on the owner's radio. Admin passwords pass through
// once and are never stored.
import { can, type Role } from "@atalaya/auth-policy";
import {
  commands,
  configSnapshots,
  discoveredNodes,
  edges,
  properties,
  radios,
  repeaters,
  users,
  type Database,
} from "@atalaya/db";
import { ENROL_PROTOCOL_VERSION } from "@atalaya/protocol";
import { and, asc, desc, eq, inArray, ne, or, type SQL } from "drizzle-orm";
import { ConflictError, NotFoundError, repeaterAudience, repeaterRole, requireRepeater } from "../dal";
import { definitions } from "../drivers";
import { edgesOnline, publishUserEvent } from "../gateway/bus";
import { audit } from "./audit";
import { queueTelemetryFollowUp, scheduleTelemetry, unscheduleTelemetry } from "../jobs/telemetry";
import { queueNeighboursFollowUp, scheduleNeighbours, unscheduleNeighbours } from "../jobs/neighbours";
import { recordNeighbours } from "./neighbours";
import { assertNotApplying, onApplyFinished } from "./config";
import { onCliFinished } from "./cli";
import { clearCooldown, startCooldown } from "./cooldown";
import { latestTelemetry, recordTelemetry, TELEMETRY_TIMEOUT_MS, telemetryInFlight } from "./telemetry";
import { pointOf } from "@/lib/map-point";
import { batteryPercent, LOW_BATTERY_PERCENT, type BatteryType } from "@/lib/battery";
import { batteryGone, batteryReading, repeaterReplied } from "../notifications/alerts";
import { requestCommand, type Ctx } from "./edges";
import {
  commandRepeater,
  isLate,
  isSuperseded,
  mergeWithCurrent,
  notifyAudience,
  planContext,
  saveSnapshot,
  TRUSTED,
  valuesOf,
  type RepeaterStatus,
  type SnapshotConfig,
} from "./repeater-core";
import { dropGrants } from "./sharing";

export type { RepeaterStatus, SnapshotConfig } from "./repeater-core";

/** Room for each of the four enroll steps to be retried once on a busy link (each try ~20 s). */
/**
 * A wrong password gets no reply, like a lost one, so it is tried again too (see STEP_RETRY): room
 * for all four tries.
 */
export const ENROL_TIMEOUT_MS = 300_000;
export const READ_TIMEOUT_MS = 300_000;

const notify = (ctx: Ctx, id: string) => notifyAudience(ctx.db, ctx.redis, id, [ctx.userId]);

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
  /** One of the owner's properties. */
  propertyId?: string | null;
}

/** Creates the repeater and starts enrollment; the settings read follows when it succeeds. */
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
  if (input.propertyId) {
    const [prop] = await ctx.db
      .select({ id: properties.id })
      .from(properties)
      .where(and(eq(properties.id, input.propertyId), eq(properties.ownerId, ctx.userId)));
    if (!prop) throw new NotFoundError("Property not found");
  }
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
      propertyId: input.propertyId ?? null,
    })
    .returning();
  const { delivered } = await startEnrol(ctx, rep!, input.password);
  return { repeater: rep!, delivered };
}

/** Sends the admin password again, e.g. after a factory reset made the repeater forget the radio. */
export async function enrolAgain(ctx: Ctx, repeaterId: string, password: string) {
  const { repeater: rep } = await requireRepeater(ctx, repeaterId, "repeater:enrol");
  await assertNotApplying(ctx.redis, repeaterId);
  if (rep.status === "pending") throw new ConflictError("Enrollment is already running.");
  await readyRadio(ctx, rep.radioId);
  await ctx.db
    .update(repeaters)
    .set({ status: "pending", statusDetail: null })
    .where(eq(repeaters.id, rep.id));
  return startEnrol(ctx, rep, password);
}

/** Reads every setting, or only those the last read missed. */
export async function readConfig(ctx: Ctx, repeaterId: string, opts: { onlyMissing?: boolean } = {}) {
  const { repeater: rep } = await requireRepeater(ctx, repeaterId, "config:read");
  await assertNotApplying(ctx.redis, repeaterId);
  if (!TRUSTED.includes(rep.status as RepeaterStatus))
    throw new ConflictError("Enroll the radio with this repeater before reading its settings.");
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
  await startCooldown(ctx.redis, "config.read", rep.id);
  const driver = definitions.get(rep.technology);
  // Marked before sending, so a fast result is never overwritten.
  await ctx.db
    .update(repeaters)
    .set({ status: "reading", statusDetail: null })
    .where(eq(repeaters.id, rep.id));
  let result;
  try {
    result = await commandRepeater(ctx, rep, {
      kind: "config.read",
      operations: driver.planConfigRead({ ...planContext(rep), ...(fields ? { fields } : {}) }),
      priority: "read",
      timeoutMs: READ_TIMEOUT_MS,
    });
  } catch (error) {
    await ctx.db
      .update(repeaters)
      .set({ status: rep.status, statusDetail: rep.statusDetail })
      .where(eq(repeaters.id, rep.id));
    await clearCooldown(ctx.redis, "config.read", rep.id);
    throw error;
  }
  await notify(ctx, rep.id);
  return result;
}

/** A telemetry reading now, outside the schedule. Recorded like a scheduled one. */
export async function requestTelemetry(ctx: Ctx, repeaterId: string) {
  const { repeater: rep } = await requireRepeater(ctx, repeaterId, "telemetry:request");
  if (!TRUSTED.includes(rep.status as RepeaterStatus)) throw new ConflictError("Enroll the radio first.");
  if (await telemetryInFlight(ctx.db, rep.id))
    throw new ConflictError("A telemetry reading is already on its way.");
  await startCooldown(ctx.redis, "telemetry", rep.id);
  try {
    const sent = await commandRepeater(ctx, rep, {
      kind: "telemetry",
      operations: definitions.get(rep.technology).planTelemetryCollect(),
      priority: "interactive",
      timeoutMs: TELEMETRY_TIMEOUT_MS,
    });
    // Everyone with the repeater open, owner and shared alike, sees it as on its way.
    await notify(ctx, rep.id);
    return sent;
  } catch (error) {
    await clearCooldown(ctx.redis, "telemetry", rep.id);
    throw error;
  }
}

/** Asks the repeater to advertise itself now. */
export async function sendAdvert(ctx: Ctx, repeaterId: string) {
  const { repeater: rep } = await requireRepeater(ctx, repeaterId, "repeater:advert");
  if (!TRUSTED.includes(rep.status as RepeaterStatus)) throw new ConflictError("Enroll the radio first.");
  return commandRepeater(ctx, rep, {
    kind: "cli",
    operations: [
      { kind: "login", role: "admin" },
      { kind: "cli", command: "advert", expect: "ok" },
    ],
    priority: "interactive",
    timeoutMs: 150_000,
  });
}

export async function rebootRepeater(ctx: Ctx, repeaterId: string) {
  const { repeater: rep } = await requireRepeater(ctx, repeaterId, "repeater:reboot");
  await assertNotApplying(ctx.redis, repeaterId);
  if (!TRUSTED.includes(rep.status as RepeaterStatus)) throw new ConflictError("Enroll the radio first.");
  return commandRepeater(ctx, rep, {
    kind: "reboot",
    operations: [{ kind: "reboot" }],
    priority: "interactive",
    timeoutMs: 90_000,
  });
}

/** Sets what the repeater runs on, and checks its last reading against the new type's alert. */
export async function setBattery(ctx: Ctx, repeaterId: string, battery: BatteryType) {
  const { repeater: rep } = await requireRepeater(ctx, repeaterId, "config:write");
  if (rep.battery === battery) return;
  await ctx.db.update(repeaters).set({ battery }).where(eq(repeaters.id, rep.id));
  await audit(ctx, {
    action: "repeater.battery_changed",
    resourceType: "repeater",
    resourceId: rep.id,
    details: { battery, previousBattery: rep.battery },
  });
  const sample = (await latestTelemetry(ctx.db, [rep.id])).get(rep.id)?.lastOk;
  const percent = batteryPercent(sample?.batteryMv, battery);
  if (percent !== null) await batteryReading(ctx, rep, percent, LOW_BATTERY_PERCENT);
  else if (battery === "none") await batteryGone(ctx.db, rep.id);
  await notifyAudience(ctx.db, ctx.redis, rep.id);
}

/** Stops managing a repeater. The repeater itself keeps its settings and access list. */
export async function removeRepeater(ctx: Ctx, repeaterId: string) {
  const { repeater: rep } = await requireRepeater(ctx, repeaterId, "repeater:delete");
  const audience = await repeaterAudience(ctx.db, rep.id);
  await ctx.db.transaction(async (tx) => {
    const t = { ...ctx, db: tx as unknown as Database };
    await tx.update(repeaters).set({ currentSnapshotId: null }).where(eq(repeaters.id, rep.id));
    await dropGrants(t, { type: "repeater", id: rep.id });
    await tx.delete(repeaters).where(eq(repeaters.id, rep.id));
  });
  await audit(ctx, {
    action: "repeater.removed",
    resourceType: "repeater",
    resourceId: rep.id,
    details: { name: rep.name, publicKey: rep.publicKey },
  });
  await unscheduleTelemetry(ctx.redis, rep.id);
  await unscheduleNeighbours(ctx.redis, rep.id);
  await Promise.all(audience.map((u) => publishUserEvent(ctx.redis, u, { kind: "repeater", id: rep.id })));
}

/** Refreshes the radio's contact list (repeaters it has heard). */
export async function discoverOnRadio(ctx: Ctx, radioId: string) {
  return requestCommand(ctx, {
    radioId,
    kind: "discover",
    operations: [{ kind: "discover" }],
    priority: "interactive",
    timeoutMs: 120_000,
  });
}

// ---- results (called by the gateway when a command finishes) ---------------------------------

type Results = { index: number; ok: boolean; data?: unknown; error?: string; code?: string }[];

/** Moves a repeater along when one of its commands finishes: enrollment → read → snapshot. */
export async function onRepeaterCommandFinished(db: Database, redis: Ctx["redis"], commandId: string) {
  const [cmd] = await db.select().from(commands).where(eq(commands.id, commandId)).limit(1);
  if (!cmd?.repeaterId || ["queued", "sent", "acked"].includes(cmd.status)) return;
  const [rep] = await db.select().from(repeaters).where(eq(repeaters.id, cmd.repeaterId)).limit(1);
  if (!rep) return;
  // Any step that got a reply means the repeater is answering.
  const replies = ((cmd.result as { results?: Results } | null)?.results ?? []) as Results;
  if (replies.some((r) => r.ok)) await repeaterReplied({ db, redis }, rep.id, cmd.completedAt ?? new Date());
  if (cmd.kind === "config.apply") {
    await onApplyFinished(db, redis, cmd.id);
    await notifyAudience(db, redis, rep.id);
    return;
  }
  if (cmd.kind === "telemetry") {
    const sample = await recordTelemetry(db, cmd.id);
    // A scheduled collection that failed on the mesh is asked again shortly (see FOLLOW_UPS).
    if (cmd.origin === "scheduler" && (sample?.outcome === "timeout" || sample?.outcome === "error"))
      await queueTelemetryFollowUp(redis, rep.id, cmd.id);
    const percent = batteryPercent(sample?.batteryMv, rep.battery);
    if (percent !== null) await batteryReading({ db, redis }, rep, percent, LOW_BATTERY_PERCENT);
  }
  if (cmd.kind === "neighbours") {
    const read = await recordNeighbours(db, cmd.id);
    // A read that failed or stopped part-way is resumed shortly, scheduled or asked for by hand.
    if (read && !read.complete && rep.neighboursEnabled)
      await queueNeighboursFollowUp(redis, rep.id, cmd.id, read.nextOffset);
  }
  if (cmd.kind === "cli") {
    const { reread } = await onCliFinished(db, redis, cmd, rep);
    if (reread.length && TRUSTED.includes(rep.status as RepeaterStatus))
      await db
        .update(repeaters)
        .set({ status: "reading", statusDetail: "Changed from the CLI. Reading the setting again." })
        .where(eq(repeaters.id, rep.id));
  }
  const ctx: Ctx = { db, redis, userId: rep.ownerId };
  const driver = definitions.get(rep.technology);
  const results = ((cmd.result as { results?: Results } | null)?.results ?? []) as Results;
  const failure = results.find((r) => !r.ok);
  const now = new Date();
  const set = (values: Partial<typeof repeaters.$inferInsert>) =>
    db.update(repeaters).set(values).where(eq(repeaters.id, rep.id));

  if (cmd.kind === "enrol") {
    // Another enrollment has decided since, or is running: this late one no longer matters.
    if (isLate(cmd) && rep.status !== "untrusted") return;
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
      await commandRepeater(ctx, rep, {
        kind: "config.read",
        operations: driver.planConfigRead({ ...planContext(rep), firmware }),
        priority: "read",
        timeoutMs: READ_TIMEOUT_MS,
        origin: "system",
      }).catch(async (err: Error) => set({ status: "read_failed", statusDetail: err.message }));
    } else {
      const reason = failure?.error ?? cmd.error ?? "Enrollment did not finish.";
      await set({
        status: failure?.code === "unsupported" ? "unsupported" : "untrusted",
        statusDetail: reason,
        trustStatus: { trusted: false, at: now.toISOString(), reason },
      });
    }
  } else if (cmd.kind === "config.read") {
    if (await isSuperseded(db, cmd, rep.currentSnapshotId)) return;
    const loginFailed = results.length === 0 || (results[0] && !results[0].ok);
    if (loginFailed) {
      await set({
        status: results[0]?.code === "untrusted" ? "untrusted" : "read_failed",
        statusDetail: results[0]?.error ?? cmd.error ?? "The read did not finish.",
      });
    } else {
      const read = driver.parseConfigRead(cmd.operations as never, results as never, {
        ...planContext(rep),
        known: await valuesOf(db, rep.currentSnapshotId),
      });
      const merged = await mergeWithCurrent(db, rep.currentSnapshotId, read);
      const snapshotId = await saveSnapshot(db, rep, cmd, "read", merged);
      const name =
        typeof merged.values.name === "string" && merged.values.name ? merged.values.name : rep.name;
      // Collected from now on; reconcile catches anything this misses.
      if (rep.telemetryEnabled) await scheduleTelemetry(redis, rep).catch(() => undefined);
      if (rep.neighboursEnabled) await scheduleNeighbours(redis, rep.id).catch(() => undefined);
      const known = {
        firmwareVersion: merged.firmware ?? rep.firmwareVersion,
        board: read.board ?? rep.board,
      };
      // Settings only this board has, which the read did not know to ask (the board was new to
      // it, as on the first read after enrolling): read them now.
      const unread = read.board
        ? driver
            .configFields(planContext(known))
            .filter((f) => !f.writeOnly && !merged.fields[f.key])
            .map((f) => f.key)
        : [];
      const followUp = unread.length
        ? await commandRepeater(ctx, rep, {
            kind: "config.read",
            operations: driver.planConfigRead({ ...planContext(known), fields: unread }),
            priority: "read",
            timeoutMs: READ_TIMEOUT_MS,
            origin: "system",
          }).catch(() => undefined)
        : undefined;
      await set({
        currentSnapshotId: snapshotId,
        ...known,
        name,
        status: followUp ? "reading" : merged.complete ? "ready" : "partial",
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
  await notifyAudience(db, redis, rep.id);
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
              // During enrollment the enroll result decides; otherwise the owner must enroll again.
              ...(r.status === "pending"
                ? {}
                : {
                    status: "untrusted",
                    statusDetail: report.reason ?? "The repeater no longer trusts this radio.",
                  }),
            },
      )
      .where(eq(repeaters.id, r.id));
    await notifyAudience(db, redis, r.id);
  }
}

// ---- queries for pages ------------------------------------------------------------------------

/** Which commands a role may see in a repeater's history (plan §8). */
function historyFilter(role: Role, userId: string): SQL | undefined | false {
  if (can(role, "history:read")) return undefined;
  if (can(role, "history:read:limited"))
    return or(eq(commands.requestedBy, userId), inArray(commands.kind, ["config.read", "config.apply"]));
  return false;
}

/** A repeater page's data, trimmed to what the user's role may see; null when they have no access. */
export async function repeaterDetail(db: Database, userId: string, repeaterId: string) {
  const [row] = await db
    .select({
      repeater: repeaters,
      radio: radios,
      edge: edges,
      property: properties,
      owner: { id: users.id, name: users.name },
    })
    .from(repeaters)
    .innerJoin(radios, eq(radios.id, repeaters.radioId))
    .innerJoin(edges, eq(edges.id, radios.edgeId))
    .innerJoin(users, eq(users.id, repeaters.ownerId))
    .leftJoin(properties, eq(properties.id, repeaters.propertyId))
    .where(eq(repeaters.id, repeaterId))
    .limit(1);
  const role = row ? await repeaterRole(db, userId, row.repeater) : null;
  if (!row || !role) return null;
  const [snapshot] =
    can(role, "config:read") && row.repeater.currentSnapshotId
      ? await db.select().from(configSnapshots).where(eq(configSnapshots.id, row.repeater.currentSnapshotId))
      : [];
  const filter = historyFilter(role, userId);
  const history =
    filter === false
      ? []
      : await db
          .select()
          .from(commands)
          .where(
            and(
              eq(commands.repeaterId, repeaterId),
              ne(commands.kind, "telemetry"),
              ...(filter ? [filter] : []),
            ),
          )
          .orderBy(desc(commands.queuedAt))
          .limit(25);
  return { ...row, role, snapshot: snapshot ?? null, history };
}

export interface Located {
  id: string;
  name: string;
  lat: number;
  lon: number;
}

/** A location from a settings read. MeshCore reports 0, 0 when none is set. */
export function locationOf(values: Record<string, unknown> | undefined): { lat: number; lon: number } | null {
  return pointOf(values?.lat, values?.lon);
}

/**
 * The other repeaters in a property with a known location, for the map on a repeater's page:
 * only those whose settings this user may read, since a location is one of them.
 */
export async function neighbourLocations(
  db: Database,
  userId: string,
  rep: { id: string; propertyId: string | null },
): Promise<Located[]> {
  if (!rep.propertyId) return [];
  const rows = await db
    .select({ repeater: repeaters, config: configSnapshots.config })
    .from(repeaters)
    .innerJoin(configSnapshots, eq(configSnapshots.id, repeaters.currentSnapshotId))
    .where(and(eq(repeaters.propertyId, rep.propertyId), ne(repeaters.id, rep.id)));
  const out: Located[] = [];
  for (const r of rows) {
    const at = locationOf((r.config as { values?: Record<string, unknown> }).values);
    if (!at) continue;
    const role = await repeaterRole(db, userId, r.repeater);
    if (role && can(role, "config:read")) out.push({ id: r.repeater.id, name: r.repeater.name, ...at });
  }
  return out;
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

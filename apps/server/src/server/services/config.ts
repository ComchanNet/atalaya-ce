// Changing a repeater's settings (plan §9.3). The edit is diffed against the snapshot the person
// saw, so only changed fields are sent: one `set` each, then one `get` each to verify. If a newer
// read moved one of the same fields, nothing is sent and the change set is kept as a conflict.
// A Redis lock allows one change at a time per repeater; reads and reboots wait for it.
import { randomUUID } from "node:crypto";
import { can } from "@atalaya/auth-policy";
import {
  appendAuditEvent,
  commands,
  configChangeSets,
  configSnapshots,
  radios,
  repeaters,
  users,
  type Database,
} from "@atalaya/db";
import {
  coerceConfig,
  REDACTED,
  sameConfigValue,
  type ChangeOutcome,
  type ConfigChange,
  type ConfigFieldDescriptor,
  type ConfigValue,
  type DangerLevel,
} from "@atalaya/driver-core";
import { and, desc, eq } from "drizzle-orm";
import { ConflictError, ForbiddenError, NotFoundError, requireRepeater } from "../dal";
import { definitions } from "../drivers";
import { edgesOnline } from "../gateway/bus";
import { emit } from "../notifications/queue";
import { audit } from "./audit";
import type { Ctx } from "./edges";
import {
  commandRepeater,
  isLate,
  isSuperseded,
  mergeWithCurrent,
  notifyAudience,
  planContext,
  saveSnapshot,
  type SnapshotConfig,
} from "./repeater-core";

export const APPLY_TIMEOUT_MS = 180_000;
/** Each command over LoRa takes seconds, and some changes (region scopes) send many. */
const PER_OPERATION_MS = 12_000;
const MAX_APPLY_TIMEOUT_MS = 600_000;

/** How long a change of `operations` may take: at least APPLY_TIMEOUT_MS, at most 10 minutes. */
export const applyTimeoutMs = (operations: number) =>
  Math.min(MAX_APPLY_TIMEOUT_MS, Math.max(APPLY_TIMEOUT_MS, operations * PER_OPERATION_MS));
const LOCK_MARGIN_MS = 30_000;

export const applyLockKey = (repeaterId: string) => `atalaya:lock:repeater:${repeaterId}`;

/** One field of a change set, as stored. `to` is redacted for write-only fields. */
export interface ChangeRecord {
  key: string;
  label: string;
  group: string;
  from: ConfigValue | null;
  to: ConfigValue;
  unit?: string;
  danger: DangerLevel;
  needsReboot: boolean;
  writeOnly: boolean;
  outcome?: ChangeOutcome;
  detail?: string;
}

/** A field someone else changed since the person opened the form. */
export interface ConflictRecord {
  key: string;
  label: string;
  /** What the person saw. */
  base: ConfigValue | null;
  /** What the repeater has now. */
  current: ConfigValue | null;
  /** What the person asked for. */
  yours: ConfigValue;
}

export interface ApplyInput {
  /** The snapshot the form was filled from. */
  baseSnapshotId: string;
  /** Raw form values by field key. Missing keys are left alone; blank write-only fields too. */
  values: Record<string, unknown>;
  /** The repeater's name, typed to confirm dangerous changes. */
  confirm?: string;
}

export type ApplyOutcome =
  | { ok: true; changeSetId: string; changes: ChangeRecord[] }
  | { ok: false; fieldErrors: Record<string, string> }
  | { ok: false; conflicts: ConflictRecord[]; changeSetId: string };

/** A change as it is stored and shown. */
export function changeRecord(
  f: ConfigFieldDescriptor,
  to: ConfigValue,
  from: ConfigValue | undefined,
): ChangeRecord {
  return {
    key: f.key,
    label: f.label,
    group: f.group,
    from: f.writeOnly ? null : (from ?? null),
    to: f.writeOnly ? REDACTED : to,
    ...(f.unit ? { unit: f.unit } : {}),
    danger: f.danger,
    needsReboot: !!f.needsReboot,
    writeOnly: !!f.writeOnly,
  };
}

/** How a finished change went as a whole. */
export function changeStatus(done: ChangeRecord[]): "applied" | "partial" | "failed" {
  if (done.every((r) => r.outcome === "applied")) return "applied";
  return done.every((r) => r.outcome === "failed") ? "failed" : "partial";
}

const RELEASE_LOCK = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;

async function releaseLock(redis: Ctx["redis"], repeaterId: string, changeSetId: string) {
  await redis.eval(RELEASE_LOCK, 1, applyLockKey(repeaterId), changeSetId);
}

/** Renews the lock, or takes it back if it ran out, unless another change holds it. */
const HOLD_LOCK = `local v = redis.call("get", KEYS[1])
if v and v ~= ARGV[1] then return 0 end
redis.call("set", KEYS[1], ARGV[1], "PX", ARGV[2])
return 1`;

/**
 * A change sent to the edge again may run from the start (the edge restarted), so its lock has to
 * last another full timeout. Returns false when a newer change holds the repeater.
 */
export async function holdApplyLock(
  redis: Ctx["redis"],
  cmd: { repeaterId: string | null; changeSetId: string | null; timeoutMs: number },
): Promise<boolean> {
  if (!cmd.repeaterId || !cmd.changeSetId) return true;
  const ok = await redis.eval(
    HOLD_LOCK,
    1,
    applyLockKey(cmd.repeaterId),
    cmd.changeSetId,
    String(cmd.timeoutMs + LOCK_MARGIN_MS),
  );
  return ok === 1;
}

/** Refuses while a settings change is running on the repeater. */
export async function assertNotApplying(redis: Ctx["redis"], repeaterId: string) {
  if (await redis.exists(applyLockKey(repeaterId)))
    throw new ConflictError("A settings change is being applied. Wait for it to finish.");
}

async function snapshotOf(db: Database, repeaterId: string, id: string | null) {
  if (!id) return undefined;
  const [snap] = await db
    .select()
    .from(configSnapshots)
    .where(and(eq(configSnapshots.id, id), eq(configSnapshots.repeaterId, repeaterId)))
    .limit(1);
  return snap ? { id: snap.id, config: snap.config as unknown as SnapshotConfig } : undefined;
}

export async function applyConfig(ctx: Ctx, repeaterId: string, input: ApplyInput): Promise<ApplyOutcome> {
  const { repeater: rep, role } = await requireRepeater(ctx, repeaterId, "config:write");
  if (rep.status === "reading") throw new ConflictError("A read is running. Wait for it to finish.");
  if (rep.status !== "ready" && rep.status !== "partial")
    throw new ConflictError("Read the settings before changing them.");
  const current = await snapshotOf(ctx.db, rep.id, rep.currentSnapshotId);
  if (!current) throw new ConflictError("Read the settings before changing them.");
  const base = await snapshotOf(ctx.db, rep.id, input.baseSnapshotId);
  if (!base) throw new ConflictError("The settings you edited are no longer here. Reload and try again.");

  const driver = definitions.get(rep.technology);
  const plan = planContext(rep);
  const fields = driver
    .configFields(plan)
    .filter((f) => current.config.fields[f.key]?.status !== "unsupported");
  const byKey = new Map(fields.map((f) => [f.key, f]));
  const { values: desired, errors } = coerceConfig(fields, input.values);
  if (Object.keys(errors).length) return { ok: false, fieldErrors: errors };

  // What the person changed, relative to what they saw.
  const changes = driver.diffConfig(base.config.values, desired, plan);
  if (changes.length === 0) throw new ConflictError("Nothing changed.");

  const dangerous = changes.filter((c) => byKey.get(c.key)?.danger === "dangerous");
  if (dangerous.length && !can(role, "config:write:dangerous"))
    throw new ForbiddenError(
      `Only an Admin or the owner can change ${dangerous.map((c) => byKey.get(c.key)!.label).join(", ")}.`,
    );
  if (dangerous.length && input.confirm?.trim() !== rep.name)
    return { ok: false, fieldErrors: { confirm: `Type ${rep.name} to confirm.` } };

  const record = (c: ConfigChange, from: ConfigValue | undefined) =>
    changeRecord(byKey.get(c.key)!, c.to, from);

  // Optimistic concurrency: a newer read that moved a field this edit touches is a conflict.
  const now = current.config.values;
  if (current.id !== base.id) {
    const conflicts: ConflictRecord[] = changes
      .filter((c) => !byKey.get(c.key)!.writeOnly)
      .filter((c) => !sameConfigValue(base.config.values[c.key], now[c.key]))
      .map((c) => ({
        key: c.key,
        label: byKey.get(c.key)!.label,
        base: base.config.values[c.key] ?? null,
        current: now[c.key] ?? null,
        yours: c.to,
      }));
    if (conflicts.length) {
      const [set] = await ctx.db
        .insert(configChangeSets)
        .values({
          repeaterId: rep.id,
          requestedBy: ctx.userId,
          baseSnapshotId: base.id,
          changes: changes.map((c) => record(c, c.from)),
          status: "conflict",
          completedAt: new Date(),
        })
        .returning({ id: configChangeSets.id });
      return { ok: false, conflicts, changeSetId: set!.id };
    }
  }
  // Applied against what the repeater has now; a value someone already set is skipped.
  const rebased = changes
    .map((c) => ({ ...c, from: now[c.key] }))
    .filter((c) => byKey.get(c.key)!.writeOnly || !sameConfigValue(c.from, c.to));
  if (rebased.length === 0) throw new ConflictError("The repeater already has these values.");

  const [radio] = await ctx.db
    .select({ edgeId: radios.edgeId })
    .from(radios)
    .where(eq(radios.id, rep.radioId))
    .limit(1);
  if (!radio) throw new NotFoundError("The repeater's radio was removed.");
  if (!(await edgesOnline(ctx.redis, [radio.edgeId])).size)
    throw new ConflictError("The edge is offline. Settings are sent only while it is connected.");

  let operations;
  try {
    operations = driver.planApplyAndVerify(rebased, now, plan);
  } catch (err) {
    throw new ConflictError((err as Error).message);
  }

  const id = randomUUID();
  const timeoutMs = applyTimeoutMs(operations.length);
  const locked = await ctx.redis.set(applyLockKey(rep.id), id, "PX", timeoutMs + LOCK_MARGIN_MS, "NX");
  if (!locked)
    throw new ConflictError(
      "Another settings change is being applied to this repeater. Wait for it to finish.",
    );

  const records = rebased.map((c) => record(c, c.from));
  try {
    await ctx.db.insert(configChangeSets).values({
      id,
      repeaterId: rep.id,
      requestedBy: ctx.userId,
      baseSnapshotId: base.id,
      changes: records,
      status: "applying",
    });
    await audit(ctx, {
      action: "config.change_requested",
      resourceType: "repeater",
      resourceId: rep.id,
      details: { changeSetId: id, changes: records.map(({ key, from, to }) => ({ key, from, to })) },
    });
    const { command } = await commandRepeater(ctx, rep, {
      kind: "config.apply",
      operations,
      priority: "apply",
      timeoutMs,
      changeSetId: id,
    });
    // A command carrying a secret fails at once when the edge dropped off in the meantime.
    if (command.status === "failed") await onApplyFinished(ctx.db, ctx.redis, command.id);
  } catch (err) {
    await ctx.db
      .update(configChangeSets)
      .set({ status: "failed", completedAt: new Date() })
      .where(eq(configChangeSets.id, id));
    await releaseLock(ctx.redis, rep.id, id);
    throw err;
  }
  await notifyAudience(ctx.db, ctx.redis, rep.id, [ctx.userId]);
  return { ok: true, changeSetId: id, changes: records };
}

type Results = { index: number; ok: boolean; data?: unknown; error?: string; code?: string }[];

/** Records per-field outcomes, the verified values and the change set's status. Idempotent. */
export async function onApplyFinished(db: Database, redis: Ctx["redis"], commandId: string) {
  const [cmd] = await db.select().from(commands).where(eq(commands.id, commandId)).limit(1);
  if (!cmd?.changeSetId || !cmd.repeaterId || ["queued", "sent", "acked"].includes(cmd.status)) return;
  const [set] = await db
    .select()
    .from(configChangeSets)
    .where(eq(configChangeSets.id, cmd.changeSetId))
    .limit(1);
  if (!set) return;
  const [rep] = await db.select().from(repeaters).where(eq(repeaters.id, cmd.repeaterId)).limit(1);
  if (!rep) return;
  // Late: the server had given up and recorded a failure, and the edge had not.
  const late = isLate(cmd);
  const open = set.status === "applying" || (late && set.status === "failed");
  // Already recorded, and run again because something after that failed: only finish the rest.
  if (!open) return announce(db, redis, rep, set, set.changes as ChangeRecord[], set.status, late);
  const driver = definitions.get(rep.technology);
  const plan = planContext(rep);
  const records = set.changes as ChangeRecord[];
  const results = ((cmd.result as { results?: Results } | null)?.results ?? []) as Results;
  const login = results[0];
  const now = new Date();

  let outcomes: Record<string, { outcome: ChangeOutcome; detail?: string }>;
  if (!login?.ok) {
    const detail = (login?.error ?? cmd.error ?? "The command did not run.").slice(0, 200);
    outcomes = Object.fromEntries(records.map((r) => [r.key, { outcome: "failed" as const, detail }]));
    if (login?.code === "untrusted")
      await db
        .update(repeaters)
        .set({
          status: "untrusted",
          statusDetail: login.error ?? "The repeater no longer trusts this radio.",
        })
        .where(eq(repeaters.id, rep.id));
  } else {
    const changes: ConfigChange[] = records.map((r) => ({ key: r.key, from: r.from ?? undefined, to: r.to }));
    const applied = driver.interpretApply(changes, cmd.operations as never, results as never, plan);
    outcomes = applied.outcomes;
    if (await isSuperseded(db, cmd, rep.currentSnapshotId)) {
      // Something newer is on record, and which of the two the repeater holds is not known: ask it.
      const read = await commandRepeater({ db, redis, userId: rep.ownerId }, rep, {
        kind: "config.read",
        operations: driver.planConfigRead(plan),
        priority: "read",
        timeoutMs: 300_000,
        origin: "system",
      }).catch(() => undefined);
      if (read && (rep.status === "ready" || rep.status === "partial"))
        await db.update(repeaters).set({ status: "reading" }).where(eq(repeaters.id, rep.id));
    } else if (Object.keys(applied.verified.fields).length) {
      const merged = await mergeWithCurrent(db, rep.currentSnapshotId, applied.verified);
      const snapshotId = await saveSnapshot(db, rep, cmd, "apply", merged);
      const name =
        typeof merged.values.name === "string" && merged.values.name ? merged.values.name : rep.name;
      await db
        .update(repeaters)
        .set({
          currentSnapshotId: snapshotId,
          name,
          lastSeenAt: now,
          ...(rep.status === "ready" || rep.status === "partial"
            ? { status: merged.complete ? "ready" : "partial" }
            : {}),
        })
        .where(eq(repeaters.id, rep.id));
    } else {
      await db.update(repeaters).set({ lastSeenAt: now }).where(eq(repeaters.id, rep.id));
    }
  }

  const done = records.map((r) => ({ ...r, ...(outcomes[r.key] ?? { outcome: "failed" as const }) }));
  const status = changeStatus(done);
  await db.transaction(async (tx) => {
    await tx
      .update(configChangeSets)
      .set({ changes: done, status, completedAt: now })
      .where(eq(configChangeSets.id, set.id));
    await appendAuditEvent(tx, {
      actorKind: "system",
      action: "config.change_finished",
      resourceType: "repeater",
      resourceId: rep.id,
      commandId: cmd.id,
      details: {
        changeSetId: set.id,
        requestedBy: set.requestedBy,
        status,
        ...(late ? { late: true } : {}),
        outcomes: done.map(({ key, from, to, outcome }) => ({ key, from, to, outcome })),
      },
    });
  });
  await announce(db, redis, rep, set, done, status, late);
}

/** Lets the next change start and tells people how this one went. Safe to repeat. */
async function announce(
  db: Database,
  redis: Ctx["redis"],
  rep: typeof repeaters.$inferSelect,
  set: typeof configChangeSets.$inferSelect,
  done: ChangeRecord[],
  status: (typeof configChangeSets.$inferSelect)["status"],
  late: boolean,
) {
  await releaseLock(redis, rep.id, set.id);
  if (status !== "applied" && status !== "partial" && status !== "failed") return;
  // Others who can see the settings hear about the change; the requester hears if it did not take.
  const fields = done.map((r) => r.label);
  const key = late ? `${set.id}:late` : set.id;
  const [by] = set.requestedBy
    ? await db.select({ name: users.name }).from(users).where(eq(users.id, set.requestedBy))
    : [];
  const resource = { type: "repeater" as const, id: rep.id };
  await emit(redis, {
    event: "repeater.config_changed",
    details: { repeaterName: rep.name, changedBy: by?.name ?? "Someone", fields, status },
    resource,
    ...(set.requestedBy ? { actorId: set.requestedBy } : {}),
    dedupKey: `repeater.config_changed:${key}`,
  });
  if (status !== "applied" && set.requestedBy)
    await emit(redis, {
      event: "repeater.apply_failed",
      details: { repeaterName: rep.name, fields, status },
      resource,
      userIds: [set.requestedBy],
      dedupKey: `repeater.apply_failed:${key}`,
    });
}

/** Change sets, newest first, with who asked. */
export async function changeHistory(db: Database, repeaterId: string, limit = 20) {
  const rows = await db
    .select({
      id: configChangeSets.id,
      status: configChangeSets.status,
      changes: configChangeSets.changes,
      createdAt: configChangeSets.createdAt,
      completedAt: configChangeSets.completedAt,
      requestedBy: configChangeSets.requestedBy,
      requesterName: users.name,
    })
    .from(configChangeSets)
    .leftJoin(users, eq(users.id, configChangeSets.requestedBy))
    .where(eq(configChangeSets.repeaterId, repeaterId))
    .orderBy(desc(configChangeSets.createdAt))
    .limit(limit);
  return rows.map((r) => ({ ...r, changes: r.changes as ChangeRecord[] }));
}

/** Snapshots, newest first, with what produced each and for whom. */
export async function snapshotHistory(db: Database, repeaterId: string, limit = 30) {
  return db
    .select({
      id: configSnapshots.id,
      source: configSnapshots.source,
      capturedAt: configSnapshots.capturedAt,
      origin: commands.origin,
      requesterName: users.name,
    })
    .from(configSnapshots)
    .leftJoin(commands, eq(commands.id, configSnapshots.commandId))
    .leftJoin(users, eq(users.id, commands.requestedBy))
    .where(eq(configSnapshots.repeaterId, repeaterId))
    .orderBy(desc(configSnapshots.capturedAt))
    .limit(limit);
}

/** Two snapshots of one repeater, for a field-by-field compare. */
export async function compareSnapshots(ctx: Ctx, repeaterId: string, fromId: string, toId: string) {
  await requireRepeater(ctx, repeaterId, "config:read");
  const [from, to] = await Promise.all([
    snapshotOf(ctx.db, repeaterId, fromId),
    snapshotOf(ctx.db, repeaterId, toId),
  ]);
  if (!from || !to) throw new NotFoundError("Snapshot not found");
  return { from, to };
}

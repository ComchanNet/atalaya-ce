// A radio managed as itself: its settings, its status, a console and a restart. That is a device that
// runs the edge on its own radio, or a radio attached to an edge on a computer whose firmware takes CLI
// commands over that link. The commands name no target, so the radio runs them on itself. Only its
// owner may use these. Only the latest settings, change and status are kept, on the radio.
import { appendAuditEvent, commands, edges, radios, type Database } from "@atalaya/db";
import {
  coerceConfig,
  sameConfigValue,
  type ConfigChange,
  type ConfigValue,
  type PlanContext,
} from "@atalaya/driver-core";
import {
  DEVICE_FEATURES,
  flashResultSchema,
  type EdgeDevice,
  type Operation,
  type RadioInfo,
} from "@atalaya/protocol";
import { and, desc, eq, gt, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { updateNotice, type UpdateCommand, type UpdateNotice } from "@/lib/firmware-update";
import { definitions } from "../drivers";
import { edgesOnline } from "../gateway/bus";
import { limit } from "../rate-limit";
import { audit } from "./audit";
import { auditCliReply, cleanCliLine, cliEntries, readableTouched, type CliResult } from "./cli";
import { radioProblem } from "./device-radio";
import { changeRecord, changeStatus, type ChangeRecord, type ConflictRecord } from "./config";
import {
  bumpRadioSet,
  ConflictError,
  issueCommand,
  notifyRadio,
  ownedRadio,
  type CommandInput,
  type Ctx,
} from "./edges";
import { isLate, mergeConfig, type SnapshotConfig } from "./repeater-core";

type Radio = typeof radios.$inferSelect;
type Command = typeof commands.$inferSelect;
type Results = { index: number; ok: boolean; data?: unknown; error?: string; code?: string }[];

/**
 * Nothing here goes over LoRa: a device answers within seconds. A radio on a computer's edge does too,
 * but its commands wait in line behind those to its repeaters, which can take minutes.
 */
const TIMEOUT_MS = 60_000;
const QUEUED_TIMEOUT_MS = 300_000;
const timeoutOf = (radio: Pick<Radio, "transport">) =>
  radio.transport === "onboard" ? TIMEOUT_MS : QUEUED_TIMEOUT_MS;
/** How much longer than its command a change keeps others out if its result never comes. */
const CHANGE_MARGIN_MS = 30_000;
/** A device that keeps reconnecting is not asked for the same again before this. */
const ASK_AGAIN_MS = 10 * 60_000;

export interface DeviceConfig {
  /** The command that read it. */
  id: string;
  at: string;
  config: SnapshotConfig;
}

export interface DeviceChange {
  /** The command that carries it. */
  id: string;
  status: "applying" | "applied" | "partial" | "failed";
  at: string;
  until?: string;
  requestedBy: string;
  changes: ChangeRecord[];
}

export interface DeviceStatus {
  at: string;
  values: Record<string, unknown>;
}

export const deviceConfigOf = (r: Pick<Radio, "deviceConfig">) => r.deviceConfig as DeviceConfig | null;
export const deviceChangeOf = (r: Pick<Radio, "deviceChange">) => r.deviceChange as DeviceChange | null;
export const deviceStatusOf = (r: Pick<Radio, "deviceStatus">) => r.deviceStatus as DeviceStatus | null;

/** A change is running, and may still finish. */
export const isApplying = (change: DeviceChange | null, now = Date.now()) =>
  change?.status === "applying" && Date.parse(change.until ?? change.at) > now;

/** Whether a radio attached to an edge on a computer takes commands for itself, as the edge last saw. */
export const takesCommands = (radio: Pick<Radio, "transport" | "selfInfo">) =>
  radio.transport !== "onboard" && !!(radio.selfInfo as RadioInfo | null)?.cli;

/**
 * What the driver plans for: this radio itself, with the firmware and board it reports. Null for one
 * that cannot be managed as itself.
 */
export async function radioPlan(
  db: Database,
  radio: Pick<Radio, "edgeId" | "transport" | "selfInfo">,
): Promise<PlanContext | null> {
  if (radio.transport !== "onboard") {
    if (!takesCommands(radio)) return null;
    const { model, firmware } = radio.selfInfo as RadioInfo;
    return { product: "radio", ...(model ? { board: model } : {}), ...(firmware ? { firmware } : {}) };
  }
  const [edge] = await db.select({ device: edges.device }).from(edges).where(eq(edges.id, radio.edgeId));
  const device = edge?.device as EdgeDevice | null | undefined;
  if (!device) return null;
  return {
    product: "radio",
    board: device.board,
    ...(device.radio.firmware ? { firmware: device.radio.firmware } : {}),
  };
}

/** The user's own radio, connected, or an error that says why not. */
async function usable(ctx: Ctx, radioId: string) {
  const radio = await ownedRadio(ctx, radioId);
  const plan = await radioPlan(ctx.db, radio);
  if (!plan)
    throw new ConflictError(
      "This radio cannot be managed from here: its firmware, or its edge, is too old for that.",
    );
  if (radio.status !== "active") throw new ConflictError("The radio is not active.");
  if (!(await edgesOnline(ctx.redis, [radio.edgeId])).size) throw new ConflictError("The device is offline.");
  const [edge] = await ctx.db.select({ device: edges.device }).from(edges).where(eq(edges.id, radio.edgeId));
  const problem = radioProblem(edge?.device, { transport: radio.transport, publicKey: radio.selfPublicKey });
  if (problem) throw new ConflictError(problem);
  // A device is its own link; another radio can be unplugged while its edge is online.
  if (radio.transport !== "onboard" && radio.linkStatus !== "connected")
    throw new ConflictError("The radio is not connected to its edge.");
  return { radio, plan, driver: definitions.get(radio.technology) };
}

function assertNotApplying(radio: Radio) {
  if (isApplying(deviceChangeOf(radio)))
    throw new ConflictError("A settings change is being applied. Wait for it to finish.");
}

const send = (
  ctx: Ctx,
  radio: Radio,
  kind: CommandInput["kind"],
  operations: Operation[],
  over: Partial<CommandInput> = {},
) => issueCommand(ctx, radio, { kind, operations, priority: "read", timeoutMs: timeoutOf(radio), ...over });

// ---- what its owner can do -----------------------------------------------------------------

export async function readDevice(ctx: Ctx, radioId: string) {
  const { radio, plan, driver } = await usable(ctx, radioId);
  assertNotApplying(radio);
  return (await send(ctx, radio, "config.read", driver.planConfigRead(plan))).command;
}

export async function checkDevice(ctx: Ctx, radioId: string) {
  const { radio, plan, driver } = await usable(ctx, radioId);
  return (await send(ctx, radio, "telemetry", driver.planTelemetryCollect(plan), { priority: "interactive" }))
    .command;
}

export async function restartDevice(ctx: Ctx, radioId: string) {
  const { radio } = await usable(ctx, radioId);
  assertNotApplying(radio);
  const { command } = await send(ctx, radio, "reboot", [{ kind: "reboot" }], { priority: "interactive" });
  await audit(ctx, {
    action: "radio.reboot",
    resourceType: "radio",
    resourceId: radio.id,
    commandId: command.id,
  });
  return command;
}

/**
 * Whether the radio fetches newer firmware itself when Atalaya tells it to: a device that lets it, or
 * a radio on Wi-Fi whose edge has asked it.
 */
export const takesUpdates = (radio: Pick<Radio, "transport" | "selfInfo">, device: unknown) =>
  radio.transport === "onboard"
    ? !!(device as EdgeDevice | null | undefined)?.features.includes(DEVICE_FEATURES.update)
    : takesCommands(radio) && !!(radio.selfInfo as RadioInfo).update;

const ofUpdate = sql`${commands.operations} @> '[{"kind":"update"}]'::jsonb`;

async function lastUpdate(db: Database, radioId: string): Promise<UpdateCommand | null> {
  const [r] = await db
    .select()
    .from(commands)
    .where(and(eq(commands.radioId, radioId), isNull(commands.targetPublicKey), ofUpdate))
    .orderBy(desc(commands.queuedAt))
    .limit(1);
  if (!r) return null;
  const op = (r.operations as Operation[]).find((o) => o.kind === "update");
  return {
    from: op?.from ?? null,
    to: op?.to ?? null,
    status: r.status,
    completedAt: r.completedAt,
    error: r.error,
  };
}

/** What to say about the device's firmware: newer firmware, an update under way, or how one went. */
export async function deviceUpdate(
  db: Database,
  radio: Pick<Radio, "id" | "transport" | "selfInfo" | "lastConnectedAt">,
  device: unknown,
): Promise<UpdateNotice | null> {
  const last = await lastUpdate(db, radio.id);
  // One on Wi-Fi that was just updated has not been asked again yet, but its owner wants to know.
  if (radio.transport !== "onboard" && !last && !takesUpdates(radio, device)) return null;
  return updateNotice({
    info: radio.selfInfo as RadioInfo | null,
    here: takesUpdates(radio, device),
    last,
    lastConnectedAt: radio.lastConnectedAt,
  });
}

/** Tells the device to install the newer firmware it found. It answers, then goes away to do it. */
export async function updateDevice(ctx: Ctx, radioId: string) {
  const { radio } = await usable(ctx, radioId);
  assertNotApplying(radio);
  const [edge] = await ctx.db.select({ device: edges.device }).from(edges).where(eq(edges.id, radio.edgeId));
  const info = radio.selfInfo as RadioInfo | null;
  if (!takesUpdates(radio, edge?.device))
    throw new ConflictError("This radio's firmware cannot be updated from here.");
  if (!info?.update?.version) throw new ConflictError("There is no newer firmware for this device.");
  if (info.update.cable) throw new ConflictError("This firmware can only be installed with a cable.");
  if ((await deviceUpdate(ctx.db, radio, edge?.device))?.state === "installing")
    throw new ConflictError("The device is being updated already.");
  const versions = { ...(info.firmware ? { from: info.firmware } : {}), to: info.update.version };
  // A restart as far as the queue is concerned: once, and nothing after it on this connection.
  const { command } = await send(ctx, radio, "reboot", [{ kind: "update", ...versions }], {
    priority: "interactive",
  });
  await audit(ctx, {
    action: "radio.update",
    resourceType: "radio",
    resourceId: radio.id,
    commandId: command.id,
    details: versions,
  });
  await notifyRadio(ctx, radio);
  return command;
}

export async function runDeviceCli(
  ctx: Ctx,
  radioId: string,
  line: string,
  opts: { confirm?: string } = {},
): Promise<CliResult> {
  const { radio, plan, driver } = await usable(ctx, radioId);
  const command = cleanCliLine(line);
  const classification = driver.classifyCli(command, plan);
  const op: Operation = /^reboot$/i.test(command) ? { kind: "reboot" } : { kind: "cli", command };
  const redacted = driver.redact(op);
  const shown = redacted.kind === "cli" ? redacted.command : command;
  if (classification === "dangerous" && opts.confirm?.trim() !== radio.name.trim())
    return { status: "confirm", classification, command: shown, repeaterName: radio.name };
  if (classification !== "read") assertNotApplying(radio);
  await limit(ctx.redis, "cli", ctx.userId);
  const { command: cmd } = await send(ctx, radio, "cli", [op], { priority: "interactive" });
  await audit(ctx, {
    action: "cli.command",
    resourceType: "radio",
    resourceId: radio.id,
    commandId: cmd.id,
    details: {
      command: shown,
      classification,
      ...(classification === "dangerous" ? { confirmed: true } : {}),
    },
  });
  return { status: "sent", commandId: cmd.id, classification, command: shown };
}

/** Recent console lines, oldest first. */
export async function deviceCliLog(ctx: Ctx, radioId: string, max = 40) {
  const radio = await ownedRadio(ctx, radioId);
  const own = and(
    eq(commands.radioId, radio.id),
    isNull(commands.repeaterId),
    isNull(commands.targetPublicKey),
    eq(commands.kind, "cli"),
  )!;
  return cliEntries(ctx.db, own, max);
}

export interface DeviceApplyInput {
  /** The settings the form was filled from, and what it showed for each edited field. */
  baseId: string;
  base: Record<string, ConfigValue | undefined>;
  /** Raw form values of the edited fields. */
  values: Record<string, unknown>;
  /** The radio's name, typed to confirm dangerous changes. */
  confirm?: string;
}

export type DeviceApplyOutcome =
  | { ok: true; changes: ChangeRecord[] }
  | { ok: false; fieldErrors: Record<string, string> }
  | { ok: false; conflicts: ConflictRecord[] };

export async function applyDeviceConfig(
  ctx: Ctx,
  radioId: string,
  input: DeviceApplyInput,
): Promise<DeviceApplyOutcome> {
  const { radio, plan, driver } = await usable(ctx, radioId);
  assertNotApplying(radio);
  const current = deviceConfigOf(radio);
  if (!current) throw new ConflictError("Read the settings before changing them.");
  const now = current.config.values;
  const fields = driver
    .configFields(plan)
    .filter((f) => current.config.fields[f.key]?.status !== "unsupported");
  const byKey = new Map(fields.map((f) => [f.key, f]));
  const { values: desired, errors } = coerceConfig(fields, input.values);
  if (Object.keys(errors).length) return { ok: false, fieldErrors: errors };

  // Read again since the form was opened: what moved under an edit is shown before anything is sent.
  if (input.baseId !== current.id) {
    const conflicts = Object.entries(desired)
      .filter(([key]) => !byKey.get(key)!.writeOnly && !sameConfigValue(input.base[key], now[key]))
      .filter(([key, to]) => !sameConfigValue(now[key], to))
      .map(([key, to]) => ({
        key,
        label: byKey.get(key)!.label,
        base: input.base[key] ?? null,
        current: now[key] ?? null,
        yours: to,
      }));
    if (conflicts.length) return { ok: false, conflicts };
  }
  const changes = driver.diffConfig(now, desired, plan);
  if (!changes.length) throw new ConflictError("Nothing changed.");
  if (
    changes.some((c) => byKey.get(c.key)!.danger === "dangerous") &&
    input.confirm?.trim() !== radio.name.trim()
  )
    return { ok: false, fieldErrors: { confirm: `Type ${radio.name} to confirm.` } };

  let operations: Operation[];
  try {
    operations = driver.planApplyAndVerify(changes, now, plan);
  } catch (err) {
    throw new ConflictError((err as Error).message);
  }

  const id = crypto.randomUUID();
  const at = new Date();
  const change: DeviceChange = {
    id,
    status: "applying",
    at: at.toISOString(),
    until: new Date(at.getTime() + timeoutOf(radio) + CHANGE_MARGIN_MS).toISOString(),
    requestedBy: ctx.userId,
    changes: changes.map((c) => changeRecord(byKey.get(c.key)!, c.to, c.from)),
  };
  // One change at a time: this write is the lock.
  const taken = await ctx.db
    .update(radios)
    .set({ deviceChange: change })
    .where(
      and(
        eq(radios.id, radio.id),
        sql`(${radios.deviceChange} is null or ${radios.deviceChange}->>'status' <> 'applying'
          or (${radios.deviceChange}->>'until')::timestamptz <= now())`,
      ),
    )
    .returning({ id: radios.id });
  if (!taken.length)
    throw new ConflictError("Another settings change is being applied. Wait for it to finish.");
  const fail = () =>
    ctx.db
      .update(radios)
      .set({ deviceChange: { ...change, status: "failed" } })
      .where(and(eq(radios.id, radio.id), sql`${radios.deviceChange}->>'id' = ${id}`));
  try {
    await audit(ctx, {
      action: "config.change_requested",
      resourceType: "radio",
      resourceId: radio.id,
      details: { changeSetId: id, changes: change.changes.map(({ key, from, to }) => ({ key, from, to })) },
    });
    const { command } = await send(ctx, radio, "config.apply", operations, {
      priority: "apply",
      id,
    });
    // A command carrying a secret fails at once when the edge dropped off in the meantime.
    if (command.status === "failed") await onRadioCommandFinished(ctx.db, ctx.redis, command.id);
  } catch (err) {
    await fail();
    throw err;
  }
  await notifyRadio(ctx, radio);
  return { ok: true, changes: change.changes };
}

/** When the device last restarted because Atalaya told it to. */
export async function lastRestart(db: Database, radioId: string): Promise<Date | null> {
  const [r] = await db
    .select({ at: sql<Date | null>`max(${commands.completedAt})`.mapWith(commands.completedAt) })
    .from(commands)
    .where(
      and(
        eq(commands.radioId, radioId),
        isNull(commands.targetPublicKey),
        eq(commands.status, "succeeded"),
        sql`${commands.operations} @> '[{"kind":"reboot"}]'::jsonb`,
      ),
    );
  return r?.at ?? null;
}

/** Why the settings could not be read, if the last try failed. */
export async function lastReadError(db: Database, radioId: string): Promise<string | null> {
  const [r] = await db
    .select({ status: commands.status, error: commands.error })
    .from(commands)
    .where(
      and(
        eq(commands.radioId, radioId),
        isNull(commands.targetPublicKey),
        eq(commands.kind, "config.read"),
        isNotNull(commands.completedAt),
      ),
    )
    .orderBy(desc(commands.queuedAt))
    .limit(1);
  return !r || r.status === "succeeded" ? null : (r.error ?? "The device did not answer.");
}

/** Labels of the changes that wait for a restart, as far as Atalaya can tell. */
export function waitingForRestart(
  change: DeviceChange | null,
  restartedAt: Date | null,
  status: DeviceStatus | null,
): string[] {
  if (!change || change.status === "applying") return [];
  const at = Date.parse(change.at);
  if (restartedAt && restartedAt.getTime() > at) return [];
  // It started after the change, whoever restarted it.
  const uptime = status?.values.uptimeS;
  if (typeof uptime === "number" && Date.parse(status!.at) - uptime * 1000 > at) return [];
  return change.changes.filter((c) => c.needsReboot && c.outcome === "applied").map((c) => c.label);
}

// ---- what follows ----------------------------------------------------------------------------

/**
 * A radio managed as itself is in use: read its settings the first time and after new firmware, and
 * its status unless that is recent.
 */
export async function onDeviceRadioConnected(db: Database, redis: Ctx["redis"], radioId: string) {
  const [radio] = await db.select().from(radios).where(eq(radios.id, radioId)).limit(1);
  if (radio?.status !== "active") return;
  const plan = await radioPlan(db, radio);
  if (!plan) return;
  const since = new Date(Date.now() - ASK_AGAIN_MS);
  const recent = await db
    .select({ kind: commands.kind })
    .from(commands)
    .where(
      and(
        eq(commands.radioId, radio.id),
        isNull(commands.targetPublicKey),
        inArray(commands.kind, ["config.read", "telemetry"]),
        gt(commands.queuedAt, since),
      ),
    );
  const asked = new Set(recent.map((r) => r.kind));
  const driver = definitions.get(radio.technology);
  const ctx: Ctx = { db, redis, userId: radio.ownerId };
  const known = deviceConfigOf(radio)?.config.firmware;
  const same = known !== undefined && !!plan.firmware?.replace(/^v/i, "").startsWith(known);
  if (!same && !asked.has("config.read"))
    await send(ctx, radio, "config.read", driver.planConfigRead(plan), { origin: "system" });
  if (!asked.has("telemetry"))
    await send(ctx, radio, "telemetry", driver.planTelemetryCollect(plan), { origin: "system" });
}

/** Records what a command on the radio itself did. Safe to run again. */
export async function onRadioCommandFinished(db: Database, redis: Ctx["redis"], commandId: string) {
  const [cmd] = await db.select().from(commands).where(eq(commands.id, commandId)).limit(1);
  if (!cmd?.radioId || cmd.repeaterId || cmd.targetPublicKey) return;
  if (["queued", "sent", "acked"].includes(cmd.status)) return;
  const [radio] = await db.select().from(radios).where(eq(radios.id, cmd.radioId)).limit(1);
  if (!radio) return;
  // Without a plan the device is gone; a change it did not finish must still end.
  const plan: PlanContext = (await radioPlan(db, radio)) ?? { product: "radio" };
  const driver = definitions.get(radio.technology);
  const operations = cmd.operations as Operation[];
  const results = ((cmd.result as { results?: Results } | null)?.results ?? []) as Results;
  const ctx: Ctx = { db, redis, userId: radio.ownerId };

  if (cmd.kind === "config.read") {
    const read = driver.parseConfigRead(operations, results as never, plan);
    if (Object.values(read.fields).some((f) => f.status !== "timeout" && f.status !== "not_read"))
      await keepConfig(db, radio.id, cmd, read);
  } else if (cmd.kind === "config.apply") {
    await onChangeFinished(ctx, radio.id, cmd, plan);
  } else if (cmd.kind === "telemetry") {
    const { extra: _, ...values } = driver.normalizeTelemetry(operations, results as never);
    const at = (cmd.completedAt ?? new Date()).toISOString();
    if (Object.keys(values).length)
      await db.update(radios).set({ deviceStatus: { at, values } }).where(eq(radios.id, radio.id));
  } else if (cmd.kind === "cli") {
    const line = await auditCliReply(db, cmd, { resourceType: "radio", resourceId: radio.id });
    const fields = cmd.status === "succeeded" ? readableTouched(driver, line, plan) : [];
    if (fields.includes(PATH_HASH)) await leavePathHash(ctx, radio);
    if (fields.length && radio.status === "active")
      await send(ctx, radio, "config.read", driver.planConfigRead({ ...plan, fields }), { origin: "system" });
  } else if (operations.some((o) => o.kind === "update")) {
    // It starts afresh: why the one before failed no longer counts.
    if (cmd.status === "succeeded")
      await db
        .update(radios)
        .set({ selfInfo: sql`${radios.selfInfo} #- '{update,failed}'` })
        .where(eq(radios.id, radio.id));
  } else if (operations.some((o) => o.kind === "flash")) {
    // Also when the edge could not connect to it there: it is no longer on USB, and may be reached later.
    const { address } = flashResultSchema.safeParse(results.at(-1)?.data).data ?? {};
    if (address) await moveToWifi(ctx, radio, address);
  } else return;
  await notifyRadio(ctx, radio);
}

/** The radio's new firmware talks over Wi-Fi: its edge connects to it there from now on. */
async function moveToWifi(ctx: Ctx, radio: Radio, address: { host: string; port: number }) {
  const transport = { kind: "tcp" as const, ...address };
  await ctx.db
    .update(radios)
    .set({ transport: transport.kind, transportConfig: transport })
    .where(eq(radios.id, radio.id));
  await bumpRadioSet(ctx, radio.edgeId);
}

const PATH_HASH = "path.hash.mode";

/**
 * The path hash size was set on the radio itself: the one kept for it, which its edge would set again
 * each time it connects, no longer counts.
 */
async function leavePathHash(ctx: Ctx, radio: Pick<Radio, "id" | "edgeId">) {
  const left = await ctx.db
    .update(radios)
    .set({ settings: sql`${radios.settings} - 'pathHashSize'` })
    .where(and(eq(radios.id, radio.id), sql`${radios.settings} ? 'pathHashSize'`))
    .returning({ id: radios.id });
  if (left.length) await bumpRadioSet(ctx, radio.edgeId);
}

type Read = Parameters<typeof mergeConfig>[1];

/** Keeps what a command read, unless something newer is on record already. */
async function keepConfig(db: Database, radioId: string, cmd: Command, read: Read) {
  await db.transaction(async (tx) => {
    const [radio] = await tx.select().from(radios).where(eq(radios.id, radioId)).for("update");
    if (!radio) return;
    const known = deviceConfigOf(radio);
    if (
      known &&
      known.id !== cmd.id &&
      isLate(cmd) &&
      cmd.sentAt &&
      Date.parse(known.at) > cmd.sentAt.getTime()
    )
      return;
    const at = (cmd.completedAt ?? new Date()).toISOString();
    await tx
      .update(radios)
      .set({ deviceConfig: { id: cmd.id, at, config: mergeConfig(known?.config, read) } })
      .where(eq(radios.id, radioId));
  });
}

async function onChangeFinished(ctx: Ctx, radioId: string, cmd: Command, plan: PlanContext) {
  const { db } = ctx;
  const [radio] = await db.select().from(radios).where(eq(radios.id, radioId)).limit(1);
  const change = radio && deviceChangeOf(radio);
  if (!change || change.id !== cmd.id) return;
  // Late: the server had given up and recorded a failure, and the device had not.
  const late = isLate(cmd);
  if (change.status !== "applying" && !(late && change.status === "failed")) return;
  const results = ((cmd.result as { results?: Results } | null)?.results ?? []) as Results;
  let done: ChangeRecord[];
  if (results.length) {
    const asked: ConfigChange[] = change.changes.map((c) => ({
      key: c.key,
      from: c.from ?? undefined,
      to: c.to,
    }));
    const { outcomes, verified } = definitions
      .get(radio.technology)
      .interpretApply(asked, cmd.operations as never, results as never, plan);
    if (Object.keys(verified.fields).length) await keepConfig(db, radioId, cmd, verified);
    done = change.changes.map((c) => ({ ...c, ...(outcomes[c.key] ?? { outcome: "failed" as const }) }));
  } else {
    const detail = (cmd.error ?? "The command did not run.").slice(0, 200);
    done = change.changes.map((c) => ({ ...c, outcome: "failed" as const, detail }));
  }
  if (done.some((c) => c.key === PATH_HASH && c.outcome === "applied")) await leavePathHash(ctx, radio);
  const status = changeStatus(done);
  await db.transaction(async (tx) => {
    const { until: _, ...rest } = change;
    await tx
      .update(radios)
      .set({
        deviceChange: { ...rest, status, at: (cmd.completedAt ?? new Date()).toISOString(), changes: done },
      })
      .where(and(eq(radios.id, radioId), sql`${radios.deviceChange}->>'id' = ${change.id}`));
    await appendAuditEvent(tx, {
      actorKind: "system",
      action: "config.change_finished",
      resourceType: "radio",
      resourceId: radioId,
      commandId: cmd.id,
      details: {
        changeSetId: change.id,
        requestedBy: change.requestedBy,
        status,
        ...(late ? { late: true } : {}),
        outcomes: done.map(({ key, from, to, outcome }) => ({ key, from, to, outcome })),
      },
    });
  });
}

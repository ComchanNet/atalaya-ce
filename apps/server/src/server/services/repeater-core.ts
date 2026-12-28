// Helpers shared by the repeater and settings services.
import type { commands } from "@atalaya/db";
import { configSnapshots, radios, type Database } from "@atalaya/db";
import type { ConfigReadResult, ConfigValues, FieldReadState, PlanContext } from "@atalaya/driver-core";
import { and, eq } from "drizzle-orm";
import { NotFoundError, repeaterAudience } from "../dal";
import { publishUserEvent } from "../gateway/bus";
import { issueCommand, type CommandInput, type Ctx } from "./edges";

export type RepeaterStatus =
  "pending" | "untrusted" | "unsupported" | "reading" | "ready" | "partial" | "read_failed";

/** What a config snapshot holds: values, how each field read, and the firmware that answered. */
export interface SnapshotConfig {
  values: ConfigValues;
  fields: Record<string, FieldReadState>;
  firmware?: string;
  board?: string;
  complete: boolean;
}

/** Statuses in which the radio is trusted and the repeater can be read or commanded. */
export const TRUSTED: RepeaterStatus[] = ["reading", "ready", "partial", "read_failed"];

/** Whether the result came after the server had given up on the command (see gateway.ts). */
export const isLate = (cmd: { result: unknown }) => (cmd.result as { late?: boolean } | null)?.late === true;

/**
 * Whether the repeater's settings were read or applied by something else since this command: its
 * own values are then older than the ones on record. Only a late result, or a follow-up run
 * again after a failure, can be.
 */
export async function isSuperseded(
  db: Database,
  cmd: typeof commands.$inferSelect,
  currentSnapshotId: string | null,
): Promise<boolean> {
  const since = isLate(cmd) ? cmd.sentAt : cmd.completedAt;
  if (!currentSnapshotId || !since) return false;
  const [current] = await db
    .select({ commandId: configSnapshots.commandId, capturedAt: configSnapshots.capturedAt })
    .from(configSnapshots)
    .where(eq(configSnapshots.id, currentSnapshotId));
  return !!current && current.commandId !== cmd.id && current.capturedAt > since;
}

/** Stores what a command read or verified, once however often its follow-up runs. */
export async function saveSnapshot(
  db: Database,
  rep: { id: string; technology: "meshcore" },
  cmd: { id: string },
  source: "read" | "apply",
  config: SnapshotConfig,
): Promise<string> {
  const [saved] = await db
    .select({ id: configSnapshots.id })
    .from(configSnapshots)
    .where(and(eq(configSnapshots.repeaterId, rep.id), eq(configSnapshots.commandId, cmd.id)))
    .limit(1);
  if (saved) return saved.id;
  const [snap] = await db
    .insert(configSnapshots)
    .values({
      repeaterId: rep.id,
      technology: rep.technology,
      config: config as never,
      source,
      commandId: cmd.id,
    })
    .returning({ id: configSnapshots.id });
  return snap!.id;
}

/** Tells everyone who can see the repeater that it changed. */
export async function notifyAudience(db: Database, redis: Ctx["redis"], id: string, extra: string[] = []) {
  const people = new Set([...(await repeaterAudience(db, id)), ...extra]);
  await Promise.all([...people].map((u) => publishUserEvent(redis, u, { kind: "repeater", id })));
}

/** Sends a command to a repeater through its owner's radio, on behalf of `ctx.userId`. */
export async function commandRepeater(
  ctx: Ctx,
  rep: { id: string; radioId: string; publicKey: string },
  input: Omit<CommandInput, "radioId" | "repeaterId" | "targetPublicKey">,
) {
  const [radio] = await ctx.db.select().from(radios).where(eq(radios.id, rep.radioId)).limit(1);
  if (!radio) throw new NotFoundError("The repeater's radio was removed.");
  return issueCommand(ctx, radio, { ...input, repeaterId: rep.id, targetPublicKey: rep.publicKey });
}

/** What the driver plans for: the repeater's firmware and board, when known. */
export function planContext(rep: { firmwareVersion: string | null; board: string | null }): PlanContext {
  return {
    ...(rep.firmwareVersion ? { firmware: rep.firmwareVersion } : {}),
    ...(rep.board ? { board: rep.board } : {}),
  };
}

/** The values in a snapshot. */
export async function valuesOf(db: Database, snapshotId: string | null): Promise<ConfigValues> {
  if (!snapshotId) return {};
  const [snap] = await db
    .select({ config: configSnapshots.config })
    .from(configSnapshots)
    .where(eq(configSnapshots.id, snapshotId));
  return (snap?.config as SnapshotConfig | undefined)?.values ?? {};
}

/** The radio must be active, its edge online and new enough to enroll. */
/** Fields this read did not address keep the values of the current snapshot. */
export async function mergeWithCurrent(
  db: Database,
  snapshotId: string | null,
  read: ConfigReadResult,
): Promise<SnapshotConfig> {
  if (!snapshotId) return read;
  const [prev] = await db
    .select({ config: configSnapshots.config })
    .from(configSnapshots)
    .where(eq(configSnapshots.id, snapshotId));
  return mergeConfig(prev?.config as SnapshotConfig | undefined, read);
}

/** What was just read, over what was known. */
export function mergeConfig(old: SnapshotConfig | undefined, read: ConfigReadResult): SnapshotConfig {
  if (!old) return read;
  const fields = { ...old.fields, ...read.fields };
  const values = { ...old.values, ...read.values };
  const complete = Object.values(fields).every((f) => f.status === "ok" || f.status === "unsupported");
  return {
    values,
    fields,
    firmware: read.firmware ?? old.firmware,
    board: read.board ?? old.board,
    complete,
  } as SnapshotConfig;
}

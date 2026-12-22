// Helpers shared by the repeater and settings services.
import { configSnapshots, radios, type Database } from "@atalaya/db";
import type { ConfigReadResult, ConfigValues, FieldReadState, PlanContext } from "@atalaya/driver-core";
import { eq } from "drizzle-orm";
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
  const old = prev?.config as SnapshotConfig | undefined;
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

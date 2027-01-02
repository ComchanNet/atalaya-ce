// Edge, radio and command operations for the web code. Only the edge's owner may call these; each
// function takes the acting user and checks ownership itself (except `issueCommand`, whose caller
// has authorized the actor through the data access layer). Sockets live in the gateway: these
// functions write rows, then hand work to the replica holding the edge via Redis.
import { trace } from "@opentelemetry/api";
import { instruments, rememberTrace, withSpan } from "../observability";
import { commands, edges, radios, repeaters, type Database } from "@atalaya/db";
import type {
  CommandPriority,
  EdgeDevice,
  Operation,
  RadioSettings,
  TechnologyId,
  TransportConfig,
} from "@atalaya/protocol";
import { and, count, eq, ne, sql } from "drizzle-orm";
import type { Redis } from "ioredis";
import { ConflictError, NotFoundError } from "../dal/errors";
import { STEP_RETRY } from "@atalaya/driver-core";
import { definitions } from "../drivers";
import { kickEdge, publishUserEvent, sendToEdgeOwner } from "../gateway/bus";
import { generateEdgeKey } from "../gateway/keys";
import { seal, type SealKey } from "../secrets";
import { deviceRadio, insertDeviceRadio, ONBOARD, transportProblem } from "./device-radio";

export { ConflictError, ForbiddenError, NotFoundError } from "../dal/errors";

export interface Ctx {
  db: Database;
  redis: Redis;
  userId: string;
  /** Seals repeater passwords on their way to the edge. Needed only to enroll repeaters. */
  sealKey?: SealKey;
  /** Where the request came from, for audit entries services write themselves. */
  request?: { ip: string | null; userAgent: string | null };
  /** The public URL, for links in emails. */
  publicUrl?: string;
}

async function ownedEdge({ db, userId }: Ctx, edgeId: string) {
  const [edge] = await db
    .select()
    .from(edges)
    .where(and(eq(edges.id, edgeId), eq(edges.ownerId, userId)))
    .limit(1);
  if (!edge) throw new NotFoundError("Edge not found");
  return edge;
}

export async function ownedRadio({ db, userId }: Ctx, radioId: string) {
  const [radio] = await db
    .select()
    .from(radios)
    .where(and(eq(radios.id, radioId), eq(radios.ownerId, userId)))
    .limit(1);
  if (!radio) throw new NotFoundError("Radio not found");
  return radio;
}

export const notifyRadio = (ctx: Ctx, radio: { id: string; edgeId: string }) =>
  publishUserEvent(ctx.redis, ctx.userId, { kind: "radio", id: radio.id, edgeId: radio.edgeId });

// ---- edges ---------------------------------------------------------------------------------

/** `id`: one the caller chose, to know the edge by when the answer does not arrive. */
export async function createEdge(ctx: Ctx, name: string, id?: string) {
  const { key, prefix, hash } = generateEdgeKey();
  const [edge] = await ctx.db
    .insert(edges)
    .values({ id, ownerId: ctx.userId, name, keyPrefix: prefix, keyHash: hash })
    .returning();
  return { edge: edge!, key };
}

export async function renameEdge(ctx: Ctx, edgeId: string, name: string) {
  await ownedEdge(ctx, edgeId);
  await ctx.db.update(edges).set({ name }).where(eq(edges.id, edgeId));
}

/** Replaces the key. The old key stops working at once and its connection is closed. */
export async function rotateEdgeKey(ctx: Ctx, edgeId: string) {
  const edge = await ownedEdge(ctx, edgeId);
  if (edge.revokedAt) throw new ConflictError("This edge is revoked.");
  const { key, prefix, hash } = generateEdgeKey();
  await ctx.db.update(edges).set({ keyPrefix: prefix, keyHash: hash }).where(eq(edges.id, edgeId));
  await kickEdge(ctx.redis, { type: "kick", edgeId, reason: "rotated" });
  return { key };
}

/** Permanently disables the edge's key and disconnects it. */
export async function revokeEdge(ctx: Ctx, edgeId: string) {
  const edge = await ownedEdge(ctx, edgeId);
  if (edge.revokedAt) return;
  await ctx.db.update(edges).set({ revokedAt: new Date(), status: "offline" }).where(eq(edges.id, edgeId));
  await kickEdge(ctx.redis, { type: "kick", edgeId, reason: "revoked" });
}

/** Deletes a revoked edge that has no radios left. */
export async function deleteEdge(ctx: Ctx, edgeId: string) {
  const edge = await ownedEdge(ctx, edgeId);
  if (!edge.revokedAt) throw new ConflictError("Revoke the edge's key before deleting it.");
  const [r] = await ctx.db.select({ n: count() }).from(radios).where(eq(radios.edgeId, edgeId));
  if ((r?.n ?? 0) > 0) throw new ConflictError("Remove the edge's radios first.");
  await ctx.db.delete(commands).where(eq(commands.edgeId, edgeId));
  await ctx.db.delete(edges).where(eq(edges.id, edgeId));
}

// ---- radios --------------------------------------------------------------------------------

export interface RadioInput {
  name: string;
  technology: TechnologyId;
  transport: TransportConfig;
}

export async function createRadio(ctx: Ctx, edgeId: string, input: RadioInput) {
  const edge = await ownedEdge(ctx, edgeId);
  if (edge.revokedAt) throw new ConflictError("This edge is revoked.");
  if (input.transport.kind === "onboard")
    throw new ConflictError("A device's own radio attaches itself when the device connects.");
  const problem = transportProblem(edge.device, input.transport.kind);
  if (problem) throw new ConflictError(problem);
  const [radio] = await ctx.db
    .insert(radios)
    .values({
      edgeId,
      ownerId: ctx.userId,
      name: input.name,
      technology: input.technology,
      transport: input.transport.kind,
      transportConfig: input.transport,
    })
    .returning();
  return radio!;
}

/**
 * Attaches the radio of a device whose owner removed it before, or moves it here from the edge that
 * had it. A moved radio keeps its name, settings and repeaters: they trust its key, which is the same.
 */
export async function attachDeviceRadio(ctx: Ctx, edgeId: string) {
  const edge = await ownedEdge(ctx, edgeId);
  if (edge.revokedAt) throw new ConflictError("This edge is revoked.");
  const at = await deviceRadio(ctx.db, edge);
  if (!at) throw new ConflictError("This edge has no radio of its own.");
  if (at.state === "attached") throw new ConflictError("The device's radio is attached already.");
  if (at.state === "changed")
    throw new ConflictError(
      "This device has another public key than the radio attached here. Remove that radio first.",
    );
  const info = (edge.device as EdgeDevice).radio;
  if (at.state !== "elsewhere") {
    const radio = await insertDeviceRadio(ctx.db, edge, info);
    if (!radio) throw new ConflictError("This radio was attached in the meantime.");
    await sendToEdgeOwner(ctx.redis, edgeId, { type: "radio.sync", edgeId });
    await notifyRadio(ctx, radio);
    return { radio, moved: false, movedFrom: null };
  }
  const now = new Date();
  const [radio] = await ctx.db
    .update(radios)
    .set({
      edgeId,
      transport: ONBOARD.kind,
      transportConfig: ONBOARD,
      selfInfo: info,
      status: "active",
      lastTestError: null,
      confirmedBy: ctx.userId,
      confirmedAt: now,
      linkStatus: "connecting",
      linkError: null,
      linkChangedAt: now,
      observerStatus: [],
    })
    .where(and(eq(radios.id, at.radioId), eq(radios.edgeId, at.edgeId)))
    .returning();
  if (!radio) throw new ConflictError("This radio was changed in the meantime. Try again.");
  await ctx.db.update(edges).set({ deviceRadioRemovedAt: null }).where(eq(edges.id, edgeId));
  // The edge it leaves first, so that both never hold it at once for longer than they must.
  if (at.edgeId !== edgeId) await bumpRadioSet(ctx, at.edgeId);
  await bumpRadioSet(ctx, edgeId);
  await notifyRadio(ctx, radio);
  if (at.edgeId !== edgeId) await notifyRadio(ctx, { id: radio.id, edgeId: at.edgeId });
  return { radio, moved: true, movedFrom: at.edgeId === edgeId ? null : at.edgeName };
}

/** Asks the edge to probe the radio. Fails at once if the edge is offline. */
export async function testRadio(ctx: Ctx, radioId: string) {
  const radio = await ownedRadio(ctx, radioId);
  if (radio.status === "active") throw new ConflictError("Disable the radio before testing it again.");
  const problem = transportProblem((await ownedEdge(ctx, radio.edgeId)).device, radio.transport);
  if (problem) throw new ConflictError(problem);
  const testId = crypto.randomUUID();
  await ctx.db
    .update(radios)
    .set({ status: "testing", lastTestId: testId, lastTestedAt: new Date(), lastTestError: null })
    .where(eq(radios.id, radioId));
  const delivered = await sendToEdgeOwner(ctx.redis, radio.edgeId, { type: "radio.test", radioId });
  if (!delivered) {
    await ctx.db
      .update(radios)
      .set({ status: "test_failed", lastTestError: "offline: The edge is not connected." })
      .where(and(eq(radios.id, radioId), eq(radios.lastTestId, testId)));
  }
  await notifyRadio(ctx, radio);
  return { delivered };
}

/** The edge's radio set changed: it gets the new set now if connected, else when it connects. */
export async function bumpRadioSet(ctx: Ctx, edgeId: string) {
  await ctx.db
    .update(edges)
    .set({ radioSetVersion: sql`${edges.radioSetVersion} + 1` })
    .where(eq(edges.id, edgeId));
  await sendToEdgeOwner(ctx.redis, edgeId, { type: "radio.sync", edgeId });
}

/** A tested radio becomes active and joins the set pushed to its edge. */
export async function confirmRadio(ctx: Ctx, radioId: string) {
  const radio = await ownedRadio(ctx, radioId);
  if (radio.status !== "tested" || !radio.selfPublicKey)
    throw new ConflictError("Test the radio successfully before confirming it.");
  await ctx.db
    .update(radios)
    .set({
      status: "active",
      confirmedBy: ctx.userId,
      confirmedAt: new Date(),
      linkStatus: "connecting",
      linkChangedAt: new Date(),
    })
    .where(eq(radios.id, radioId));
  await bumpRadioSet(ctx, radio.edgeId);
  await notifyRadio(ctx, radio);
}

export async function setRadioEnabled(ctx: Ctx, radioId: string, enabled: boolean) {
  const radio = await ownedRadio(ctx, radioId);
  if (enabled) {
    if (radio.status !== "disabled" || !radio.confirmedAt || !radio.selfPublicKey) {
      throw new ConflictError(
        "Only a disabled radio that was confirmed before can be enabled. Test it instead.",
      );
    }
    await ctx.db
      .update(radios)
      .set({ status: "active", linkStatus: "connecting", linkChangedAt: new Date() })
      .where(eq(radios.id, radioId));
  } else {
    if (radio.status !== "active") throw new ConflictError("Only an active radio can be disabled.");
    await ctx.db.update(radios).set({ status: "disabled" }).where(eq(radios.id, radioId));
  }
  await bumpRadioSet(ctx, radio.edgeId);
  await notifyRadio(ctx, radio);
}

/**
 * Changes what the edge sets on the radio whenever it connects. The radio set's new version makes
 * the edge reconnect to it, which sets them now.
 */
export async function setRadioSettings(ctx: Ctx, radioId: string, settings: RadioSettings) {
  const radio = await ownedRadio(ctx, radioId);
  const next = { ...radio.settings, ...settings };
  if (JSON.stringify(next) === JSON.stringify(radio.settings)) return radio;
  await ctx.db.update(radios).set({ settings: next }).where(eq(radios.id, radioId));
  if (radio.status === "active") await bumpRadioSet(ctx, radio.edgeId);
  await notifyRadio(ctx, radio);
  return radio;
}

/**
 * Changes how the edge reaches a radio it already has: the radio moved to another port, or its address
 * changed. Everything else about it stays. The edge uses it only if the radio there has the same key.
 */
export async function setRadioConnection(ctx: Ctx, radioId: string, transport: TransportConfig) {
  const radio = await ownedRadio(ctx, radioId);
  const movable = (kind: TransportConfig["kind"]) => kind === "usb" || kind === "tcp";
  if (!movable(radio.transport) || !movable(transport.kind))
    throw new ConflictError("Only the connection of a radio on USB or TCP can be changed.");
  if (!radio.confirmedAt || radio.status === "testing")
    throw new ConflictError("Confirm the radio before changing its connection.");
  const problem = transportProblem((await ownedEdge(ctx, radio.edgeId)).device, transport.kind);
  if (problem) throw new ConflictError(problem);
  const place = (t: TransportConfig) =>
    t.kind === "tcp" ? `${t.host.toLowerCase()} ${t.port}` : t.kind === "usb" ? t.path : "";
  const others = await ctx.db
    .select({ name: radios.name, transport: radios.transportConfig })
    .from(radios)
    .where(and(eq(radios.edgeId, radio.edgeId), ne(radios.id, radio.id)));
  const other = others.find((r) => place(r.transport as TransportConfig) === place(transport));
  if (other) throw new ConflictError(`This edge reaches "${other.name}" there.`);
  const from = radio.transportConfig as TransportConfig;
  if (place(from) === place(transport)) return { from };
  await ctx.db
    .update(radios)
    .set({
      transport: transport.kind,
      transportConfig: transport,
      ...(radio.status === "active"
        ? { linkStatus: "connecting" as const, linkError: null, linkChangedAt: new Date() }
        : {}),
    })
    .where(eq(radios.id, radio.id));
  if (radio.status === "active") await bumpRadioSet(ctx, radio.edgeId);
  await notifyRadio(ctx, radio);
  return { from };
}

/** Removes a radio. Its repeaters must be removed first, because repeaters cannot move radios. */
export async function removeRadio(ctx: Ctx, radioId: string) {
  const radio = await ownedRadio(ctx, radioId);
  const [r] = await ctx.db.select({ n: count() }).from(repeaters).where(eq(repeaters.radioId, radioId));
  if ((r?.n ?? 0) > 0) throw new ConflictError("Remove this radio's repeaters first.");
  await ctx.db.delete(commands).where(eq(commands.radioId, radioId));
  await ctx.db.delete(radios).where(eq(radios.id, radioId));
  // Or the device would attach it again the next time it connects.
  if (radio.transport === "onboard")
    await ctx.db.update(edges).set({ deviceRadioRemovedAt: new Date() }).where(eq(edges.id, radio.edgeId));
  if (radio.status === "active") await bumpRadioSet(ctx, radio.edgeId);
  await notifyRadio(ctx, radio);
}

// ---- commands ------------------------------------------------------------------------------

/** What travels sealed with a command: never stored, never queued. */
export interface SealedCommand {
  secret?: string;
  /** The unredacted operations, when redaction hid part of them. */
  operations?: Operation[];
}

export interface CommandInput {
  /** The command's id, for a caller that records it before the command is sent. */
  id?: string;
  radioId: string;
  kind: (typeof commands.$inferInsert)["kind"];
  operations: Operation[];
  targetPublicKey?: string;
  repeaterId?: string;
  /** The settings change this command applies. */
  changeSetId?: string;
  priority?: CommandPriority;
  timeoutMs?: number;
  origin?: "user" | "scheduler" | "system";
  /**
   * A repeater admin password for an enroll command. It is sealed and relayed once, never stored,
   * and never queued: if the edge is offline the command fails at once.
   */
  secret?: string;
}

/**
 * Persists a command, then hands it to the replica holding the edge. If the edge is offline the
 * command stays queued and is replayed when the edge reconnects (until it times out), except
 * commands that carry a password, which fail instead.
 */
export async function requestCommand(ctx: Ctx, input: CommandInput) {
  return issueCommand(ctx, await ownedRadio(ctx, input.radioId), input);
}

/**
 * Like `requestCommand`, for a radio the caller has already authorized access through: the data
 * access layer checks the actor's role on the repeater, and the command runs on its owner's radio.
 */
export async function issueCommand(
  ctx: Ctx,
  radio: typeof radios.$inferSelect,
  input: Omit<CommandInput, "radioId">,
) {
  return withSpan(
    "command.issue",
    { "atalaya.command_kind": input.kind, "atalaya.edge_id": radio.edgeId, "atalaya.radio_id": radio.id },
    () => issue(ctx, radio, input),
  );
}

async function issue(ctx: Ctx, radio: typeof radios.$inferSelect, input: Omit<CommandInput, "radioId">) {
  if (radio.status !== "active") throw new ConflictError("The radio is not active.");
  const driver = definitions.get(radio.technology);
  // LoRa loses packets: every step a node may safely get twice is tried again after no reply.
  const operations = input.operations.map((op) =>
    op.retry || !driver.repeatable(op) ? op : { ...op, retry: STEP_RETRY },
  );
  // Stored redacted. When redaction hid something (e.g. `password …`), the edge gets the real
  // operations sealed alongside, like a password, and the command cannot wait in a queue.
  const redacted = operations.map((op) => driver.redact(op));
  const hidden = redacted.some((op, i) => op !== operations[i]);
  const sealedPayload: SealedCommand | undefined =
    input.secret || hidden
      ? {
          ...(input.secret ? { secret: input.secret } : {}),
          ...(hidden ? { operations } : {}),
        }
      : undefined;
  if (sealedPayload && !ctx.sealKey) throw new Error("requestCommand: secrets need ctx.sealKey");
  const [cmd] = await ctx.db
    .insert(commands)
    .values({
      ...(input.id ? { id: input.id } : {}),
      edgeId: radio.edgeId,
      radioId: radio.id,
      repeaterId: input.repeaterId ?? null,
      changeSetId: input.changeSetId ?? null,
      targetPublicKey: input.targetPublicKey ?? null,
      kind: input.kind,
      operations: redacted,
      priority: input.priority ?? "read",
      timeoutMs: input.timeoutMs ?? 60_000,
      requestedBy: input.origin === "scheduler" ? null : ctx.userId,
      origin: input.origin ?? "user",
    })
    .returning();
  instruments.commandsIssued.add(1, { kind: input.kind, origin: input.origin ?? "user" });
  trace.getActiveSpan()?.setAttribute("atalaya.command_id", cmd!.id);
  await rememberTrace(ctx.redis, cmd!.id, input.timeoutMs ?? 60_000);
  const delivered = await sendToEdgeOwner(ctx.redis, radio.edgeId, {
    type: "command",
    commandId: cmd!.id,
    ...(sealedPayload ? { sealed: seal(ctx.sealKey!, JSON.stringify(sealedPayload), cmd!.id) } : {}),
  });
  let command = cmd!;
  if (!delivered && sealedPayload) {
    const [failed] = await ctx.db
      .update(commands)
      .set({
        status: "failed",
        completedAt: new Date(),
        // The caller hears of it at once and tidies up.
        settledAt: new Date(),
        error: "The edge is offline. Try again when it is connected.",
      })
      .where(eq(commands.id, cmd!.id))
      .returning();
    command = failed ?? command;
  }
  await publishUserEvent(ctx.redis, ctx.userId, {
    kind: "command",
    id: cmd!.id,
    edgeId: radio.edgeId,
    repeaterId: cmd!.repeaterId,
  });
  return { command: command!, delivered };
}

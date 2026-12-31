// The radio of an edge that runs on the radio itself (MeshCore firmware). Such an edge has exactly
// one, and its key already proves whose it is, so nobody has to add, test or confirm it.
import { appendAuditEvent, edges, radios, type Database } from "@atalaya/db";
import type { EdgeDevice, RadioInfo, TransportConfig } from "@atalaya/protocol";
import { and, eq, sql } from "drizzle-orm";

export const ONBOARD: TransportConfig = { kind: "onboard" };

/**
 * Where an edge's own radio stands.
 * `attached`: it is one of the edge's radios.
 * `changed`: another key than its radio had. Repeaters trust the old one, so it is not used.
 * `elsewhere`: the owner has this radio already, reached another way, such as over USB.
 * `removed`: the owner removed it. `missing`: not attached yet.
 */
export type DeviceRadio =
  | { state: "attached" | "changed"; radioId: string }
  | { state: "elsewhere"; radioId: string; name: string; edgeId: string; edgeName: string }
  | { state: "removed" | "missing" };

type DeviceEdge = Pick<typeof edges.$inferSelect, "id" | "ownerId" | "device" | "deviceRadioRemovedAt">;

/** Null for an edge that runs on a computer. */
export async function deviceRadio(db: Database, edge: DeviceEdge): Promise<DeviceRadio | null> {
  const device = edge.device as EdgeDevice | null;
  if (!device) return null;
  const [own] = await db
    .select({ id: radios.id, publicKey: radios.selfPublicKey })
    .from(radios)
    .where(and(eq(radios.edgeId, edge.id), eq(radios.transport, "onboard")))
    .limit(1);
  if (own)
    return { state: own.publicKey === device.radio.publicKey ? "attached" : "changed", radioId: own.id };
  const [other] = await db
    .select({ radioId: radios.id, name: radios.name, edgeId: edges.id, edgeName: edges.name })
    .from(radios)
    .innerJoin(edges, eq(edges.id, radios.edgeId))
    .where(
      and(
        eq(radios.ownerId, edge.ownerId),
        eq(radios.technology, "meshcore"),
        eq(radios.selfPublicKey, device.radio.publicKey),
      ),
    )
    .limit(1);
  if (other) return { state: "elsewhere", ...other };
  return { state: edge.deviceRadioRemovedAt ? "removed" : "missing" };
}

/** Adds the device's radio, in use at once. Null when the owner has a radio with its key already. */
export async function insertDeviceRadio(db: Database, edge: DeviceEdge, info: RadioInfo) {
  const now = new Date();
  return db.transaction(async (tx) => {
    // One at a time for an edge: a device that reconnects can say hello twice at once.
    await tx.select({ id: edges.id }).from(edges).where(eq(edges.id, edge.id)).for("update");
    const [own] = await tx
      .select({ id: radios.id })
      .from(radios)
      .where(and(eq(radios.edgeId, edge.id), eq(radios.transport, "onboard")))
      .limit(1);
    if (own) return null;
    const [radio] = await tx
      .insert(radios)
      .values({
        edgeId: edge.id,
        ownerId: edge.ownerId,
        name: info.name.trim() || `Radio ${info.publicKey.slice(0, 8).toUpperCase()}`,
        technology: "meshcore",
        transport: ONBOARD.kind,
        transportConfig: ONBOARD,
        status: "active",
        selfPublicKey: info.publicKey,
        selfInfo: info,
        confirmedAt: now,
        linkStatus: "connecting",
        linkChangedAt: now,
      })
      .onConflictDoNothing()
      .returning();
    if (!radio) return null;
    await tx
      .update(edges)
      .set({ radioSetVersion: sql`${edges.radioSetVersion} + 1`, deviceRadioRemovedAt: null })
      .where(eq(edges.id, edge.id));
    return radio;
  });
}

/**
 * A device said hello: attach its radio if it has none here, or keep what it says about the one it
 * has. The name its owner gave it in Atalaya stays.
 */
export async function onDeviceHello(db: Database, edge: DeviceEdge, device: EdgeDevice) {
  const at = await deviceRadio(db, { ...edge, device });
  if (at?.state === "attached") {
    await db.update(radios).set({ selfInfo: device.radio }).where(eq(radios.id, at.radioId));
    return at;
  }
  if (at?.state !== "missing") return at;
  const radio = await insertDeviceRadio(db, edge, device.radio);
  if (!radio) return deviceRadio(db, { ...edge, device });
  await appendAuditEvent(db, {
    actorKind: "edge",
    action: "radio.attached",
    resourceType: "radio",
    resourceId: radio.id,
    details: { edgeId: edge.id, name: radio.name, board: device.board, publicKey: device.radio.publicKey },
  });
  return { state: "attached", radioId: radio.id } satisfies DeviceRadio;
}

/**
 * Why an edge cannot use a radio reached this way: one on a computer has no radio of its own, and
 * one on a radio has no other. Null: it can.
 */
export function transportProblem(device: unknown, kind: TransportConfig["kind"]): string | null {
  if (!device && kind === "onboard")
    return "This radio is a device that ran the edge itself. The edge now runs on a computer, which cannot reach it.";
  if (device && kind !== "onboard")
    return "This edge now runs on a MeshCore device, which has only its own radio.";
  return null;
}

/**
 * Why an edge cannot use one of its radios as it is now, so that it is neither given it nor sent
 * commands for it. A device with another key than its radio had is another device: repeaters trust the
 * old key, and what is meant for the old one, passwords included, is not for it. Null: it can.
 */
export function radioProblem(
  device: unknown,
  radio: { transport: TransportConfig["kind"]; publicKey: string | null },
): string | null {
  const problem = transportProblem(device, radio.transport);
  if (problem) return problem;
  if (device && radio.publicKey !== (device as EdgeDevice).radio.publicKey)
    return "This device's public key is not the one this radio had. Repeaters trust the old key, so the radio is not used.";
  return null;
}

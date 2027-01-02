// Setting up a new device from its owner's browser: which firmware there is for it, the edge it
// becomes and its key, and its observer. The browser writes the firmware and talks to the device; see
// lib/device-setup.ts for the steps.
import { edges, mqttBrokers, radios } from "@atalaya/db";
import { FLASH_BOARDS, type FlashBoard } from "@atalaya/driver-meshcore";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { Redis } from "ioredis";
import { ConflictError, NotFoundError } from "../dal/errors";
import { downloadFirmware, firmwareReleases, type FirmwareRelease } from "../firmware/releases";
import { edgesOnline } from "../gateway/bus";
import { audit } from "./audit";
import { isService, servicesFor } from "./brokers";
import { deviceRadio, type DeviceRadio } from "./device-radio";
import { attachDeviceRadio, createEdge, rotateEdgeKey, type Ctx } from "./edges";

export interface OfferedFile {
  sha256: string;
  size: number;
}
export interface OfferedFirmware {
  board: FlashBoard;
  version: string;
  /** The release's page on GitHub. */
  page: string;
  /** The program alone, which leaves the device's settings. */
  app: OfferedFile;
  /** The whole flash, for a device that is erased first. */
  merged: OfferedFile;
}

async function releases(redis: Redis, get: typeof fetch): Promise<FirmwareRelease[]> {
  try {
    return (await firmwareReleases(redis, "atalaya", get)).releases;
  } catch (error) {
    // Its own message proposes to upload a file, which is not possible here.
    if (!(error instanceof ConflictError)) throw error;
    throw new ConflictError("Atalaya could not reach GitHub for the firmware. Try again later.");
  }
}

/** The newest files for each board there are any for. */
const newest = (list: FirmwareRelease[]) =>
  FLASH_BOARDS.flatMap((board) => {
    for (const release of list) {
      const app = release.files.find((f) => f.name.startsWith(`${board.variant}-`));
      if (app?.merged) return [{ board, release, app, merged: app.merged }];
    }
    return [];
  });

export async function offeredFirmware(redis: Redis, get: typeof fetch = fetch): Promise<OfferedFirmware[]> {
  return newest(await releases(redis, get)).map(({ board, release, app, merged }) => ({
    board,
    version: release.version,
    page: release.page,
    app: { sha256: app.sha256, size: app.size },
    merged: { sha256: merged.sha256, size: merged.size },
  }));
}

const KEEP_S = 60 * 60;

/** One of the files on offer, kept for an hour. Null: it is not one of them, or no longer. */
export async function offeredBytes(
  redis: Redis,
  sha256: string,
  get: typeof fetch = fetch,
): Promise<Buffer | null> {
  const file = newest(await releases(redis, get))
    .flatMap(({ app, merged }) => [app, merged])
    .find((f) => f.sha256 === sha256);
  if (!file) return null;
  const key = `atalaya:firmware-edge:${sha256}`;
  const kept = await redis.getBuffer(key);
  if (kept) return kept;
  const bytes = await downloadFirmware(file, get);
  await redis.set(key, bytes, "EX", KEEP_S);
  return bytes;
}

// ---- the edge it becomes ---------------------------------------------------------------------

export interface ReusableEdge {
  id: string;
  name: string;
  /** It has a device's radio. One that is erased gets another key, and is not taken for it. */
  hasRadio: boolean;
}

/** The edges a device may take over: those on a device, and those nothing ever used. */
export async function reusableEdges({ db, userId }: Ctx): Promise<ReusableEdge[]> {
  const rows = await db
    .select({ edge: edges, transport: radios.transport })
    .from(edges)
    .leftJoin(radios, eq(radios.edgeId, edges.id))
    .where(and(eq(edges.ownerId, userId), isNull(edges.revokedAt)))
    .orderBy(asc(edges.name));
  const found = new Map<string, ReusableEdge>();
  // A new key would cut off the computer that has the old one, and its radios with it.
  const taken = new Set(
    rows
      .filter(
        (r) => (!r.edge.device && r.edge.lastSeenAt) || (r.transport !== null && r.transport !== "onboard"),
      )
      .map((r) => r.edge.id),
  );
  for (const { edge, transport } of rows)
    if (!taken.has(edge.id)) found.set(edge.id, { id: edge.id, name: edge.name, hasRadio: !!transport });
  return [...found.values()];
}

/** What is being installed, for the audit log. */
export interface DeviceInstall {
  board: string;
  version: string;
  erased: boolean;
}

async function hasEdge({ db, userId }: Ctx, id: string): Promise<boolean> {
  const mine = and(eq(edges.id, id), eq(edges.ownerId, userId));
  return (await db.select({ id: edges.id }).from(edges).where(mine).limit(1)).length > 0;
}

/**
 * A key for the device: of a new edge, or a new one of an edge it takes over. Shown only once. A new edge
 * that is there already was asked for before, and the answer did not arrive: it gets another key.
 */
export async function keyForDevice(
  ctx: Ctx,
  to: { edgeId: string } | { name: string; id: string },
  { board, version, erased }: DeviceInstall,
): Promise<{ edgeId: string; key: string; created: boolean }> {
  let edgeId: string;
  let key: string;
  const created = "name" in to && !(await hasEdge(ctx, to.id));
  if (created) {
    const made = await createEdge(ctx, to.name, to.id);
    edgeId = made.edge.id;
    key = made.key;
    await audit(ctx, {
      action: "edge.created",
      resourceType: "edge",
      resourceId: edgeId,
      details: { name: made.edge.name, keyPrefix: made.edge.keyPrefix },
    });
  } else {
    edgeId = "name" in to ? to.id : to.edgeId;
    if (!(await reusableEdges(ctx)).some((e) => e.id === edgeId))
      throw new ConflictError("This edge cannot be used for a device. Choose another, or a new one.");
    ({ key } = await rotateEdgeKey(ctx, edgeId));
    await audit(ctx, { action: "edge.key_rotated", resourceType: "edge", resourceId: edgeId });
  }
  await audit(ctx, {
    action: "edge.device_setup",
    resourceType: "edge",
    resourceId: edgeId,
    details: { board, version, erased },
  });
  return { edgeId, key, created };
}

export interface SetupState {
  online: boolean;
  /** Null: the device has not connected yet. */
  radio: DeviceRadio | null;
}

/** How far a device is that has its key. A radio its owner once removed is attached again. */
export async function setupState(ctx: Ctx, edgeId: string): Promise<SetupState> {
  const read = async () => {
    const [edge] = await ctx.db
      .select()
      .from(edges)
      .where(and(eq(edges.id, edgeId), eq(edges.ownerId, ctx.userId)))
      .limit(1);
    if (!edge) throw new NotFoundError("Edge not found");
    return deviceRadio(ctx.db, edge);
  };
  let radio = await read();
  if (radio?.state === "removed") {
    await attachDeviceRadio(ctx, edgeId);
    radio = await read();
  }
  return { online: (await edgesOnline(ctx.redis, [edgeId])).has(edgeId), radio };
}

// ---- its observer ----------------------------------------------------------------------------

export interface ObserverChoices {
  brokers: { id: string; name: string; host: string }[];
  /** Known services the user has no broker for yet. `plain`: not encrypted. */
  services: { name: string; host: string; plain: boolean }[];
}

/** What a device's observer can publish to. */
export async function observerChoices({ db, userId }: Ctx): Promise<ObserverChoices> {
  const mine = await db
    .select()
    .from(mqttBrokers)
    .where(eq(mqttBrokers.ownerId, userId))
    .orderBy(asc(mqttBrokers.name));
  const host = (url: string) => new URL(url).hostname;
  return {
    brokers: mine.map((b) => ({ id: b.id, name: b.name, host: host(b.url) })),
    services: servicesFor(true)
      .filter((s) => !mine.some((b) => isService(b, s)))
      .map((s) => ({ name: s.name, host: host(s.url), plain: s.url.startsWith("mqtt:") })),
  };
}

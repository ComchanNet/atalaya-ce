// Firmware for a radio on a computer's edge, installed over the USB cable: from MeshCore's or the
// observer project's releases, or a file its owner uploads. First the file is fetched, checked and kept
// (`prepare…`), so that its owner sees what it is; then the edge is told to install it. Only the radio's
// owner may.
import { createHash } from "node:crypto";
import { commands, edges, type radios, type Database } from "@atalaya/db";
import { compareVersions, parseVersion } from "@atalaya/driver-core";
import { FirmwareFileError, readFirmware } from "@atalaya/driver-core/firmware";
import {
  FLASH_EDGE_REVISION,
  MAX_FIRMWARE_FILE_BYTES,
  wifiSchema,
  type Operation,
  type RadioInfo,
  type Wifi,
} from "@atalaya/protocol";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { installNotice, type InstallNotice } from "@/lib/firmware-install";
import { parseFirmwareName, type FirmwareStage } from "@/lib/firmware-files";
import { ConflictError } from "../dal/errors";
import { downloadFirmware, firmwareReleases, newestKnown, type ReleaseSource } from "../firmware/releases";
import { firmwareFor, holdFirmware, keepFirmware, type StoredFirmware } from "../firmware/store";
import { edgesOnline } from "../gateway/bus";
import { limit } from "../rate-limit";
import { audit } from "./audit";
import { issueCommand, notifyRadio, ownedRadio, type Ctx } from "./edges";

type Radio = typeof radios.$inferSelect;

/** `usb`, `observer`: as FirmwareFileName. `other`: not for this. `unknown`: its name does not say. */
export type FirmwareRole = "usb" | "observer" | "other" | "unknown";
export interface FirmwareSourceInfo {
  kind: "official" | "observer" | "upload";
  board?: string;
  version?: string;
  stage?: FirmwareStage;
}

/** Ten minutes: the most a command may take. Writing takes one or two. */
const TIMEOUT_MS = 600_000;

const ofFlash = sql`${commands.operations} @> '[{"kind":"flash"}]'::jsonb`;
const flashOf = (operations: unknown) =>
  (operations as Operation[]).find((o): o is Extract<Operation, { kind: "flash" }> => o.kind === "flash");

/** Whether a radio's firmware can be installed from here, by how it is attached and its edge's version. */
export const canInstall = (
  radio: Pick<Radio, "transport" | "status">,
  edge: { edgeRevision: number | null; device: unknown },
) =>
  radio.status === "active" &&
  (radio.transport === "usb" || radio.transport === "simulated") &&
  !edge.device &&
  (edge.edgeRevision ?? 1) >= FLASH_EDGE_REVISION;

/** The user's radio, with its edge there to install on it. It need not answer: that may be why. */
async function installableRadio(ctx: Ctx, radioId: string): Promise<Radio> {
  const radio = await ownedRadio(ctx, radioId);
  const [edge] = await ctx.db
    .select({ edgeRevision: edges.edgeRevision, device: edges.device })
    .from(edges)
    .where(eq(edges.id, radio.edgeId));
  if (radio.transport !== "usb" && radio.transport !== "simulated")
    throw new ConflictError("Firmware can only be installed on a radio that is attached over USB.");
  if (!edge || !canInstall(radio, edge))
    throw new ConflictError(
      radio.status === "active"
        ? "This radio's edge is too old to install firmware. Upgrade it first."
        : "The radio is not active.",
    );
  if (!(await edgesOnline(ctx.redis, [radio.edgeId])).size) throw new ConflictError("The edge is offline.");
  if ((await lastInstall(ctx.db, radio.id))?.state === "installing")
    throw new ConflictError("Firmware is being installed on this radio already.");
  return radio;
}

// ---- choosing a file -------------------------------------------------------------------------

export interface PreparedFirmware {
  sha256: string;
  size: number;
  name: string;
  chip: string;
  role: FirmwareRole;
  version: string | null;
  stage: FirmwareStage | null;
  board: string | null;
}

const shown = (f: StoredFirmware): PreparedFirmware => ({
  sha256: f.sha256,
  size: f.size,
  name: f.name,
  chip: f.chip,
  role: f.role,
  version: f.source.version ?? null,
  stage: f.source.stage ?? null,
  board: f.source.board ?? null,
});

/** Checks a file and keeps it for the radio. */
async function prepare(
  ctx: Ctx,
  radio: Radio,
  bytes: Buffer,
  about: Pick<StoredFirmware, "name" | "role" | "source">,
): Promise<PreparedFirmware> {
  let chip: string;
  try {
    ({ chip } = readFirmware(bytes));
  } catch (err) {
    if (err instanceof FirmwareFileError) throw new ConflictError(err.message);
    throw err;
  }
  if (about.role === "other")
    throw new ConflictError(
      "This firmware does not talk to Atalaya over USB or Wi-Fi, so the radio would be lost to it. Choose a companion for USB (companion_radio_usb) or an observer companion.",
    );
  const file: StoredFirmware = {
    ...about,
    chip,
    size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  await keepFirmware(ctx.redis, radio.id, file, bytes);
  return shown(file);
}

/** A name that is safe to show and to log. */
const cleanName = (name: string) =>
  name
    .split(/[\\/]/)
    .at(-1)!
    .replace(/[^\x20-\x7e]/g, "_")
    .slice(-160) || "firmware";

/** `read` gets the file, or null for one that is empty or too large: called once the user may send it. */
export async function prepareUpload(
  ctx: Ctx,
  radioId: string,
  name: string,
  read: () => Promise<Buffer | null>,
) {
  const radio = await installableRadio(ctx, radioId);
  await limit(ctx.redis, "firmware", ctx.userId);
  const bytes = await read();
  if (!bytes?.length)
    throw new ConflictError(`The file is empty or larger than ${MAX_FIRMWARE_FILE_BYTES / 1024 / 1024} MB.`);
  const file = cleanName(name);
  const parsed = parseFirmwareName(file);
  return prepare(ctx, radio, bytes, {
    name: file,
    role: parsed?.role ?? "unknown",
    source: { kind: "upload", ...(parsed?.version ? { version: parsed.version, board: parsed.board } : {}) },
  });
}

export async function prepareRelease(
  ctx: Ctx,
  radioId: string,
  choice: { source: Exclude<ReleaseSource, "atalaya">; sha256: string },
  get: typeof fetch = fetch,
) {
  const radio = await installableRadio(ctx, radioId);
  await limit(ctx.redis, "firmware", ctx.userId);
  const { releases } = await firmwareReleases(ctx.redis, choice.source, get);
  const release = releases.find((r) => r.files.some((f) => f.sha256 === choice.sha256));
  const file = release?.files.find((f) => f.sha256 === choice.sha256);
  if (!release || !file) throw new ConflictError("That version is no longer published. Choose another.");
  return prepare(ctx, radio, await downloadFirmware(file, get), {
    name: file.name,
    role: choice.source === "official" ? "usb" : "observer",
    source: { kind: choice.source, board: file.board, version: release.version, stage: release.stage },
  });
}

// ---- installing it ---------------------------------------------------------------------------

export interface InstallInput {
  /** The file its owner was shown. */
  sha256: string;
  /** Its owner says the file is for this board. */
  boardConfirmed: boolean;
  wifi?: { ssid: string; password: string };
}

const INSTALL_LOCK_MS = 30_000;

/** One at a time for a radio: a second click finds the first one's install, or is refused here. */
export async function installFirmware(ctx: Ctx, radioId: string, input: InstallInput) {
  const { id } = await ownedRadio(ctx, radioId);
  const lock = `atalaya:firmware-install:${id}`;
  if (!(await ctx.redis.set(lock, "1", "PX", INSTALL_LOCK_MS, "NX")))
    throw new ConflictError("Firmware is being installed on this radio already.");
  try {
    return await install(ctx, id, input);
  } finally {
    await ctx.redis.del(lock);
  }
}

async function install(ctx: Ctx, radioId: string, input: InstallInput) {
  const radio = await installableRadio(ctx, radioId);
  const file = await firmwareFor(ctx.redis, radio.id);
  if (!file || file.sha256 !== input.sha256)
    throw new ConflictError("The file is no longer kept, or another was chosen since. Choose it again.");
  if (!input.boardConfirmed) throw new ConflictError("Confirm that the file is for your board.");
  let wifi: Wifi | undefined;
  if (input.wifi?.ssid) {
    const parsed = wifiSchema.safeParse(input.wifi);
    if (!parsed.success)
      throw new ConflictError(
        "The radio takes a Wi-Fi name of up to 32 and a password of up to 63 characters, without accents or symbols outside of English.",
      );
    if (parsed.data.password && parsed.data.password.length < 8)
      throw new ConflictError(
        "A Wi-Fi password has at least 8 characters. Leave it empty for an open network.",
      );
    wifi = parsed.data;
  }
  if (file.role === "observer" && !wifi)
    throw new ConflictError(
      "Observer firmware talks to Atalaya over Wi-Fi: enter the network it should join.",
    );
  if (file.role === "usb") wifi = undefined;

  await holdFirmware(ctx.redis, radio.id);
  const from = (radio.selfInfo as RadioInfo | null)?.firmware;
  const versions = {
    ...(from ? { from } : {}),
    ...(file.source.version ? { to: file.source.version.slice(0, 64) } : {}),
  };
  const { command } = await issueCommand(ctx, radio, {
    // A restart as far as the queue is concerned: once.
    kind: "reboot",
    operations: [
      {
        kind: "flash",
        file: { sha256: file.sha256, size: file.size, name: file.name },
        ...versions,
        ...(wifi ? { wifi } : {}),
      },
    ],
    priority: "interactive",
    timeoutMs: TIMEOUT_MS,
  });
  await audit(ctx, {
    action: "radio.firmware_install",
    resourceType: "radio",
    resourceId: radio.id,
    commandId: command.id,
    details: { file: file.name, sha256: file.sha256, source: file.source.kind, ...versions },
  });
  await notifyRadio(ctx, radio);
  return command;
}

/** How the last install on a radio goes, or went. */
export async function lastInstall(db: Database, radioId: string): Promise<InstallNotice | null> {
  const [r] = await db
    .select()
    .from(commands)
    .where(and(eq(commands.radioId, radioId), isNull(commands.targetPublicKey), ofFlash))
    .orderBy(desc(commands.queuedAt))
    .limit(1);
  if (!r) return null;
  const op = flashOf(r.operations)!;
  const result = r.result as { progress?: { data?: unknown }[]; results?: { data?: unknown }[] } | null;
  return installNotice({
    name: op.file.name,
    to: op.to ?? null,
    status: r.status,
    completedAt: r.completedAt,
    error: r.error,
    data: (r.completedAt ? result?.results : result?.progress)?.at(-1)?.data,
  });
}

/** The board the last file that was installed is for: the next one is most likely for it too. */
export async function lastBoard(db: Database, radioId: string): Promise<string | null> {
  const rows = await db
    .select({ operations: commands.operations })
    .from(commands)
    .where(and(eq(commands.radioId, radioId), eq(commands.status, "succeeded"), ofFlash))
    .orderBy(desc(commands.queuedAt))
    .limit(5);
  for (const r of rows) {
    const board = parseFirmwareName(flashOf(r.operations)!.file.name)?.board;
    if (board) return board;
  }
  return null;
}

/**
 * MeshCore's newest release, if it is newer than what a radio on USB runs. The list of releases is only
 * looked at, not fetched. Null for the numbering of forks (v1.19.0.2): theirs is another list.
 */
export async function newerOfficial(redis: Ctx["redis"], info: RadioInfo | null): Promise<string | null> {
  const runs = /^v?\d+\.\d+\.\d+(?![.\d])/.exec(info?.firmware ?? "")?.[0];
  const newest = await newestKnown(redis, "official");
  if (!runs || !newest || !parseVersion(newest)) return null;
  return compareVersions(newest, runs) > 0 ? newest : null;
}

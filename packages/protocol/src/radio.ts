import { z } from "zod";
import { MAX_FRAME_BYTES } from "./constants";
import { MAX_OBSERVER_BROKERS } from "./observer";

export const technologySchema = z.enum(["meshcore"]);
export type TechnologyId = z.infer<typeof technologySchema>;

/** Where a radio takes connections over the network. */
export const tcpAddressSchema = z.object({
  host: z
    .string()
    .min(1)
    .max(253)
    .regex(/^[A-Za-z0-9.:-]+$/, "Host name or IP address"),
  port: z.number().int().min(1).max(65535),
});

/** How the edge reaches a companion radio. */
export const transportSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("usb"), path: z.string().startsWith("/dev/").max(200) }),
  z.object({ kind: z.literal("tcp"), ...tcpAddressSchema.shape }),
  /** A fake radio with scripted repeaters, for development and tests. */
  z.object({
    kind: z.literal("simulated"),
    seed: z.string().min(1).max(64),
    repeaters: z.number().int().min(0).max(50).default(3),
    /** Make the probe fail at a step, to exercise error handling. */
    failAt: z.enum(["open", "self_info"]).optional(),
  }),
  /** The radio the edge itself runs on. Only for an edge whose `hello` has a `device`. */
  z.object({ kind: z.literal("onboard") }),
]);
export type TransportConfig = z.infer<typeof transportSchema>;

export const nodeTypeSchema = z.enum(["repeater", "companion", "room", "sensor", "unknown"]);

/**
 * The radio's own contact list, which can fill up. Atalaya's policy, set on the radio when the edge
 * connects: add repeaters only, and when full replace the oldest contact.
 */
export const radioContactsSchema = z.object({
  /** How many contacts the radio can hold. */
  max: z.number().int().positive().optional(),
  /** Node types the radio adds to its contacts by itself when it hears them. */
  autoAdd: z.array(nodeTypeSchema).max(5),
  /** When full, the radio replaces its oldest contact (favorites excepted). Absent: unknown. */
  overwriteOldest: z.boolean().optional(),
  /**
   * Whether the radio now follows the policy, cannot (older firmware), or could not be set.
   * `device`: the radio runs the edge itself, and its owner chose otherwise there: that is left alone
   * until it connects again, or for good when they let Atalaya only read it.
   */
  policy: z.enum(["applied", "unsupported", "failed", "device"]),
  error: z.string().max(200).optional(),
});
export type RadioContacts = z.infer<typeof radioContactsSchema>;

export const pathHashSizeSchema = z.union([z.literal(1), z.literal(2), z.literal(3)]);
export type PathHashSize = z.infer<typeof pathHashSizeSchema>;

/** Settings the server keeps for a radio and the edge sets on it whenever it connects. */
export const radioSettingsSchema = z.object({
  /** Hop hash size, in bytes, of floods the radio starts: so of the paths it learns from them. */
  pathHashSize: pathHashSizeSchema.optional(),
});
export type RadioSettings = z.infer<typeof radioSettingsSchema>;

/** What a radio that fetches its own firmware knows about newer firmware. It looks by itself. */
export const firmwareUpdateSchema = z.object({
  /** Newer firmware than it runs. Absent: it found none, or has not looked yet. */
  version: z.string().max(64).optional(),
  /** That one can only be installed with a cable. */
  cable: z.boolean().optional(),
  /** When it last got an answer, in ms since 1970. */
  checkedAt: z.number().int().positive().optional(),
  /** Why it could not look the last time. */
  checkError: z.string().max(200).optional(),
  /** Why the last update did not happen, until it restarts or tries again. */
  failed: z.string().max(200).optional(),
});
export type FirmwareUpdate = z.infer<typeof firmwareUpdateSchema>;

export const radioInfoSchema = z.object({
  publicKey: z.string().regex(/^[0-9a-f]{64}$/),
  name: z.string().max(64),
  firmware: z.string().max(64).optional(),
  model: z.string().max(64).optional(),
  radio: z
    .object({
      freqMHz: z.number(),
      bwKHz: z.number(),
      sf: z.number().int(),
      cr: z.number().int(),
      txPowerDbm: z.number().optional(),
    })
    .optional(),
  batteryMv: z.number().int().optional(),
  /** Set once the edge has connected (a test probe leaves the radio as it is). */
  contacts: radioContactsSchema.optional(),
  /** The hop hash size the radio uses, as it reports it (firmware v1.14 on). */
  pathHashSize: pathHashSizeSchema.optional(),
  /**
   * Its firmware runs CLI commands on the radio itself for whoever holds its link, so its settings,
   * status and a restart are within reach: commands that name no target. Absent: it does not, or
   * the edge is older than this.
   */
  cli: z.boolean().optional(),
  /** Absent: it does not fetch its own firmware, or its edge is too old to ask it. */
  update: firmwareUpdateSchema.optional(),
  /** Why a setting the server asked for could not be set. */
  settingsError: z.string().max(200).optional(),
});
export type RadioInfo = z.infer<typeof radioInfoSchema>;

/**
 * What an edge that runs on the radio itself (in MeshCore firmware) says about it. It has that one
 * radio, and less room than a computer.
 */
export const edgeDeviceSchema = z.object({
  kind: z.literal("firmware"),
  /** The firmware's role, such as "companion". */
  role: z.string().max(32),
  board: z.string().max(64),
  /**
   * What this build can do (see DEVICE_FEATURES). Any string, so that a newer firmware's features
   * are not refused.
   */
  features: z.array(z.string().max(32)).max(32),
  /**
   * It takes MQTT brokers from the server (`observer` in radio.sync), within these limits, next to
   * those set on the device itself. Absent: it publishes only to its own.
   */
  observer: z
    .object({
      /** Connections it can hold, those to its own brokers included. */
      maxBrokers: z.number().int().min(1).max(MAX_OBSERVER_BROKERS),
      maxUrlBytes: z.number().int().min(1).max(512),
      maxUsernameBytes: z.number().int().min(1).max(512),
      maxPasswordBytes: z.number().int().min(1).max(1024),
      maxAudienceBytes: z.number().int().min(1).max(512),
    })
    .optional(),
  /** The largest frame it takes, and the most operations in one command. */
  maxFrameBytes: z.number().int().min(4096).max(MAX_FRAME_BYTES),
  maxOperations: z.number().int().min(1).max(100),
  /** The radio it runs on, as a radio test would report it. */
  radio: radioInfoSchema,
});
export type EdgeDevice = z.infer<typeof edgeDeviceSchema>;

/**
 * How a radio reaches a node. `flood`: every repeater passes the message on, and the reply teaches
 * the radio a path. `direct`: the message follows `path`, the hops' hashes in order (each
 * `hashSize` bytes of the hop's public key, as hex). An empty path is a neighbor heard directly.
 */
export const routeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("flood") }),
  z
    .object({
      kind: z.literal("direct"),
      path: z.string().regex(/^(?:[0-9a-f]{2}){0,64}$/),
      hashSize: z.number().int().min(1).max(3),
    })
    .refine((r) => (r.path.length / 2) % r.hashSize === 0 && r.path.length / 2 / r.hashSize <= 63, {
      message: "A path is whole hops, at most 63.",
    }),
]);
export type Route = z.infer<typeof routeSchema>;

export const discoveredNodeSchema = z.object({
  publicKey: z.string().regex(/^[0-9a-f]{64}$/),
  name: z.string().max(64),
  type: nodeTypeSchema,
  lastAdvertAt: z.number().int().optional(),
  lat: z.number().optional(),
  lon: z.number().optional(),
  rssi: z.number().optional(),
  snr: z.number().optional(),
});
export type DiscoveredNode = z.infer<typeof discoveredNodeSchema>;

export const serialPortSchema = z.object({
  path: z.string().max(200),
  byId: z.string().max(300).optional(),
  manufacturer: z.string().max(200).optional(),
  product: z.string().max(200).optional(),
  serialNumber: z.string().max(200).optional(),
  vendorId: z.string().max(16).optional(),
  productId: z.string().max(16).optional(),
});
export type SerialPortInfo = z.infer<typeof serialPortSchema>;

/**
 * After no reply, or a radio that could not send, wait `delayMs` and run the step again, up to
 * `times` more, within the command's time limit. A node that answers with an error is not asked
 * again. Edges older than this ignore it.
 */
export const stepRetrySchema = z.object({
  times: z.number().int().min(1).max(5),
  delayMs: z.number().int().min(0).max(60_000),
});
export type StepRetry = z.infer<typeof stepRetrySchema>;
const retry = stepRetrySchema.optional();

export const MAX_FIRMWARE_FILE_BYTES = 8 * 1024 * 1024;
/** A Wi-Fi network a radio's console can take: it reads printable characters, and lines of 80. */
export const wifiSchema = z.object({
  ssid: z.string().regex(/^[\x20-\x7e]{1,32}$/),
  password: z.string().regex(/^[\x20-\x7e]{0,63}$/),
});
export type Wifi = z.infer<typeof wifiSchema>;

export const FLASH_PHASES = ["fetching", "starting", "writing", "joining", "restarting"] as const;
/** How far a `flash` operation is. */
export const flashProgressSchema = z.object({
  phase: z.enum(FLASH_PHASES),
  percent: z.number().int().min(0).max(100).optional(),
});
export type FlashProgress = z.infer<typeof flashProgressSchema>;
/**
 * What a `flash` operation ended with: what the radio says it runs now, and where it is. `unreached`,
 * in a failed one: the firmware is installed, but the edge could not connect to the radio at `address`.
 */
export const flashResultSchema = z.object({
  phase: z.enum(["done", "unreached"]),
  firmware: z.string().max(64).optional(),
  model: z.string().max(64).optional(),
  /** It is on Wi-Fi now, no longer on USB. */
  address: tcpAddressSchema.optional(),
});
export type FlashResult = z.infer<typeof flashResultSchema>;

/** Operations the server plans and the edge executes. Logins never carry a password. */
export const operationSchema = z.discriminatedUnion("kind", [
  /** A blank-password login: the repeater answers with the rights it saved for this radio. */
  z.object({ kind: z.literal("login"), role: z.enum(["guest", "admin"]), retry }),
  z.object({
    kind: z.literal("cli"),
    command: z.string().min(1).max(160),
    expect: z.enum(["ok", "value"]).optional(),
    /** A failure is recorded and the command goes on (e.g. a setting this firmware lacks). */
    optional: z.boolean().optional(),
    retry,
  }),
  /**
   * One-time enrollment: log in with the admin password from `credential.set`, record this radio as
   * an admin client on the repeater, then check that a blank-password login gets admin rights.
   */
  z.object({ kind: z.literal("enrol"), retry }),
  z.object({ kind: z.literal("status"), retry }),
  z.object({ kind: z.literal("telemetry"), retry }),
  /**
   * Reads the repeater's neighbor table (the nodes it hears directly) in pages, each asked again
   * after no reply. Carries no `retry` of its own: a step retry would start the walk over.
   */
  z.object({
    kind: z.literal("neighbours"),
    /** Rows a request asks for. The repeater may send fewer: as many as fit in one packet. */
    pageSize: z.number().int().min(1).max(20).optional(),
    /** The row to start at, to resume a walk that stopped part-way. */
    offset: z.number().int().min(0).max(65_535).optional(),
    /** Bytes of each neighbor's public key the repeater sends. */
    prefixBytes: z.union([z.literal(4), z.literal(6), z.literal(8)]).optional(),
    retry,
  }),
  z.object({ kind: z.literal("reboot"), retry }),
  /**
   * Radio-level, only for a device with the `update` feature: install the newest firmware and
   * restart. The device answers first, and is then away for a minute or more. `from` and `to` are for
   * the record: what it ran and what its owner was offered. It may find something newer by then.
   */
  z.object({
    kind: z.literal("update"),
    from: z.string().max(64).optional(),
    to: z.string().max(64).optional(),
    retry,
  }),
  /**
   * Radio-level, only for a radio on USB: fetch a firmware file from the server, write it over the
   * cable and connect again. Reports FlashProgress as the step's data meanwhile. Not stopped once it
   * writes: a radio with half a program does not start.
   */
  z.object({
    kind: z.literal("flash"),
    file: z.object({
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      size: z.number().int().min(1).max(MAX_FIRMWARE_FILE_BYTES),
      name: z.string().max(200),
    }),
    /** For the record: what the radio ran, and what this is. */
    from: z.string().max(64).optional(),
    to: z.string().max(64).optional(),
    /**
     * The new firmware talks to Atalaya over Wi-Fi and not over USB: give it the network, and say
     * where on it the radio is.
     */
    wifi: wifiSchema.optional(),
    retry,
  }),
  /** Radio-level: refresh the radio's contact list. Needs no target. */
  z.object({ kind: z.literal("discover"), retry }),
]);
export type Operation = z.infer<typeof operationSchema>;

/** Why an operation failed, so the server can react without parsing messages. */
export const operationErrorCodeSchema = z.enum([
  /** The repeater did not answer in time. */
  "timeout",
  /** The repeater no longer gives this radio admin rights: enroll it again. */
  "untrusted",
  /** The password was refused during enrollment. */
  "auth",
  /** The firmware is too old, or lacks the command. */
  "unsupported",
  /** The radio cannot reach the node (not in its contacts, or the link is down). */
  "unreachable",
  "error",
]);
export type OperationErrorCode = z.infer<typeof operationErrorCodeSchema>;

export const operationResultSchema = z.object({
  index: z.number().int().min(0),
  ok: z.boolean(),
  data: z.unknown().optional(),
  error: z.string().max(500).optional(),
  code: operationErrorCodeSchema.optional(),
  durationMs: z.number().int().min(0),
});
export type OperationResult = z.infer<typeof operationResultSchema>;

/** One row of a repeater's neighbor table. */
export const neighbourRowSchema = z.object({
  /** The first bytes of the neighbor's public key, as hex. */
  prefix: z.string().regex(/^[0-9a-f]{8,16}$/),
  /** Seconds since the repeater last heard it. */
  heardSecsAgo: z.number().int().min(0),
  /** Signal-to-noise ratio of what it heard, in dB. */
  snr: z.number(),
});
export type NeighbourRow = z.infer<typeof neighbourRowSchema>;

/** The result of a `neighbours` operation. */
export const neighboursResultSchema = z.object({
  /** How many neighbors the repeater has in all. */
  total: z.number().int().min(0),
  /** The row this walk started at. */
  offset: z.number().int().min(0),
  rows: z.array(neighbourRowSchema).max(500),
  /** False when a page got no reply after its tries: `rows` holds the pages read before it. */
  complete: z.boolean(),
  stoppedCode: operationErrorCodeSchema.optional(),
  stoppedError: z.string().max(200).optional(),
  /** Requests answered, for logs. */
  pages: z.number().int().min(0),
  /** `cli`: firmware without the paged request; only what fits in one reply. */
  source: z.enum(["binary", "cli"]),
});
export type NeighboursResult = z.infer<typeof neighboursResultSchema>;

/**
 * Parses the reply to the CLI `neighbors` command: one `PREFIX:secs_ago:snr×4` line per
 * neighbor, or "-none-". Lines that do not fit are skipped.
 */
export function parseNeighboursCli(text: string): NeighbourRow[] {
  const rows: NeighbourRow[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.trim().match(/^([0-9a-fA-F]{8,16}):(\d+):(-?\d+)$/);
    if (m) rows.push({ prefix: m[1]!.toLowerCase(), heardSecsAgo: Number(m[2]), snr: Number(m[3]) / 4 });
  }
  return rows;
}

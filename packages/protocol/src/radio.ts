import { z } from "zod";

export const technologySchema = z.enum(["meshcore"]);
export type TechnologyId = z.infer<typeof technologySchema>;

/** How the edge reaches a companion radio. */
export const transportSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("usb"), path: z.string().startsWith("/dev/").max(200) }),
  z.object({
    kind: z.literal("tcp"),
    host: z
      .string()
      .min(1)
      .max(253)
      .regex(/^[A-Za-z0-9.:-]+$/, "Host name or IP address"),
    port: z.number().int().min(1).max(65535),
  }),
  /** A fake radio with scripted repeaters, for development and tests. */
  z.object({
    kind: z.literal("simulated"),
    seed: z.string().min(1).max(64),
    repeaters: z.number().int().min(0).max(50).default(3),
    /** Make the probe fail at a step, to exercise error handling. */
    failAt: z.enum(["open", "self_info"]).optional(),
  }),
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
  /** Whether the radio now follows the policy, cannot (older firmware), or could not be set. */
  policy: z.enum(["applied", "unsupported", "failed"]),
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
  /** Why a setting the server asked for could not be set. */
  settingsError: z.string().max(200).optional(),
});
export type RadioInfo = z.infer<typeof radioInfoSchema>;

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
  z.object({ kind: z.literal("neighbours"), count: z.number().int().min(1).max(100).optional(), retry }),
  z.object({ kind: z.literal("reboot"), retry }),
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

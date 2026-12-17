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
});
export type RadioInfo = z.infer<typeof radioInfoSchema>;

export const nodeTypeSchema = z.enum(["repeater", "companion", "room", "sensor", "unknown"]);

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

/** Operations the server plans and the edge executes. Logins never carry a password. */
export const operationSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("login"), role: z.enum(["guest", "admin"]) }),
  z.object({
    kind: z.literal("cli"),
    command: z.string().min(1).max(160),
    expect: z.enum(["ok", "value"]).optional(),
  }),
  z.object({ kind: z.literal("status") }),
  z.object({ kind: z.literal("telemetry") }),
  z.object({ kind: z.literal("neighbours"), count: z.number().int().min(1).max(100).optional() }),
  z.object({ kind: z.literal("reboot") }),
  /** Radio-level: refresh the radio's contact list. Needs no target. */
  z.object({ kind: z.literal("discover") }),
]);
export type Operation = z.infer<typeof operationSchema>;

export const operationResultSchema = z.object({
  index: z.number().int().min(0),
  ok: z.boolean(),
  data: z.unknown().optional(),
  error: z.string().max(500).optional(),
  durationMs: z.number().int().min(0),
});
export type OperationResult = z.infer<typeof operationResultSchema>;

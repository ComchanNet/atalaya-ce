import { z } from "zod";
import {
  discoveredNodeSchema,
  edgeDeviceSchema,
  operationResultSchema,
  operationSchema,
  radioInfoSchema,
  radioSettingsSchema,
  routeSchema,
  serialPortSchema,
  technologySchema,
  transportSchema,
} from "./radio";
import { observerBrokerStatusSchema, radioObserverSchema } from "./observer";

const uuid = z.uuid();
const pubKey = z.string().regex(/^[0-9a-f]{64}$/);

export const radioLinkStateSchema = z.enum(["connecting", "connected", "disconnected", "error"]);
export type RadioLinkState = z.infer<typeof radioLinkStateSchema>;

export const commandPriority = z.enum(["interactive", "apply", "read", "telemetry"]);
export type CommandPriority = z.infer<typeof commandPriority>;

export const syncedRadioSchema = z.object({
  radioId: uuid,
  technology: technologySchema,
  transport: transportSchema,
  /** The public key the radio reported when it was tested. The edge refuses a radio with another key. */
  publicKey: pubKey,
  /** Set on the radio whenever the edge connects to it. */
  settings: radioSettingsSchema.optional(),
  /** Publish what the radio hears to MQTT brokers. Absent: it is no observer. */
  observer: radioObserverSchema.optional(),
  /**
   * Report the nodes the radio hears (adverts, and its contacts after connecting). False for a
   * radio that is only an observer, with no repeaters: Atalaya has no use for them. Absent: true.
   * A `discover` command still reports them.
   */
  reportNodes: z.boolean().optional(),
});
export type SyncedRadio = z.infer<typeof syncedRadioSchema>;

/** Payload schemas, keyed by message type. */
export const payloads = {
  // edge -> server
  hello: z.object({
    protocolVersion: z.number().int(),
    agentVersion: z.string().max(64),
    technologies: z.array(technologySchema),
    serialPorts: z.array(serialPortSchema).max(64),
    radioSetVersion: z.number().int().min(0),
    /** EDGE_REVISION of the edge's build. Absent: an edge from before there was one. */
    edgeRevision: z.number().int().min(1).max(1_000_000).optional(),
    /** Set by an edge that runs on the radio itself. Absent: one that runs on a computer. */
    device: edgeDeviceSchema.optional(),
  }),
  "edge.inventory": z.object({ serialPorts: z.array(serialPortSchema).max(64) }),
  "radio.test.result": z.discriminatedUnion("ok", [
    z.object({ testId: uuid, radioId: uuid, ok: z.literal(true), info: radioInfoSchema }),
    z.object({
      testId: uuid,
      radioId: uuid,
      ok: z.literal(false),
      step: z.enum(["validate", "open", "self_info", "timeout", "busy", "unsupported"]),
      error: z.string().max(500),
    }),
  ]),
  "radio.sync.ack": z.object({
    version: z.number().int().min(0),
    radios: z.array(
      z.object({ radioId: uuid, state: radioLinkStateSchema, error: z.string().max(500).optional() }),
    ),
  }),
  "radio.status": z.object({
    radioId: uuid,
    state: radioLinkStateSchema,
    error: z.string().max(500).optional(),
    info: radioInfoSchema.optional(),
  }),
  "cmd.ack": z.object({ commandId: uuid, queuePosition: z.number().int().min(0) }),
  "cmd.progress": z.object({ commandId: uuid, result: operationResultSchema }),
  "cmd.result": z.object({
    commandId: uuid,
    status: z.enum(["succeeded", "failed", "timeout", "cancelled"]),
    results: z.array(operationResultSchema).max(200),
    error: z.string().max(500).optional(),
    /**
     * For a command to a node: the route the radio held when the command started, and the one it
     * holds now (a flooded reply teaches it a path). Absent when the radio has no contact for it.
     */
    route: z
      .object({
        used: routeSchema.optional(),
        now: routeSchema.optional(),
        /** Why the route the server asked for could not be set. */
        error: z.string().max(200).optional(),
      })
      .optional(),
  }),
  "node.discovered": z.object({ radioId: uuid, nodes: z.array(discoveredNodeSchema).max(500) }),
  "node.advert": z.object({ radioId: uuid, node: discoveredNodeSchema }),
  /** Whether a repeater trusts this radio as an admin, after enrollment or when a login shows it changed. */
  "credential.status": z.object({
    radioId: uuid,
    publicKey: pubKey,
    trusted: z.boolean(),
    /** Repeater firmware, when the edge read it. */
    firmware: z.string().max(64).optional(),
    reason: z.string().max(500).optional(),
  }),
  /** How a radio's observer brokers are doing; sent when one changes, and only to a server that sent brokers. */
  "observer.status": z.object({ radioId: uuid, brokers: z.array(observerBrokerStatusSchema).max(8) }),
  // server -> edge
  welcome: z.object({
    edgeId: uuid,
    heartbeatMs: z.number().int().positive(),
    maxFrameBytes: z.number().int().positive(),
  }),
  "radio.test": z.object({
    testId: uuid,
    radioId: uuid,
    technology: technologySchema,
    transport: transportSchema,
  }),
  "radio.sync": z.object({ version: z.number().int().min(0), radios: z.array(syncedRadioSchema).max(64) }),
  "cmd.request": z.object({
    commandId: uuid,
    radioId: uuid,
    /** Absent for radio-level operations such as `discover`. */
    target: z
      .object({
        publicKey: pubKey,
        /** Set the radio's route to the node before the operations. Absent: keep what it has. */
        route: routeSchema.optional(),
      })
      .optional(),
    operations: z.array(operationSchema).min(1).max(100),
    priority: commandPriority,
    timeoutMs: z.number().int().min(1000).max(600_000),
  }),
  "cmd.cancel": z.object({ commandId: uuid }),
  /**
   * A repeater admin password for one enroll command. Sent just before its `cmd.request`, held in
   * memory only, used once and then dropped. Never logged, stored or replayed.
   */
  "credential.set": z.object({ commandId: uuid, secret: z.string().min(1).max(64) }),
  "edge.revoke": z.object({ reason: z.enum(["revoked", "rotated"]) }),
  /** The server handled the CONFIRMED message with this id: the edge need not send it again. */
  received: z.object({ id: uuid }),
  // both
  ping: z.object({}),
  pong: z.object({}),
} as const;

export type MessageType = keyof typeof payloads;
export type Payload<T extends MessageType> = z.infer<(typeof payloads)[T]>;

export const EDGE_TO_SERVER = [
  "hello",
  "edge.inventory",
  "radio.test.result",
  "radio.sync.ack",
  "radio.status",
  "cmd.ack",
  "cmd.progress",
  "cmd.result",
  "node.discovered",
  "node.advert",
  "credential.status",
  "observer.status",
  "ping",
  "pong",
] as const satisfies readonly MessageType[];

export const SERVER_TO_EDGE = [
  "welcome",
  "radio.test",
  "radio.sync",
  "cmd.request",
  "cmd.cancel",
  "credential.set",
  "edge.revoke",
  "received",
  "ping",
  "pong",
] as const satisfies readonly MessageType[];

/** Messages the edge keeps until the server confirms them. Handling one twice changes nothing. */
export const CONFIRMED: readonly MessageType[] = ["cmd.result", "radio.test.result", "credential.status"];

export type EdgeToServerType = (typeof EDGE_TO_SERVER)[number];
export type ServerToEdgeType = (typeof SERVER_TO_EDGE)[number];

export interface Envelope<T extends MessageType = MessageType> {
  v: 1;
  type: T;
  id: string;
  ts: number;
  payload: Payload<T>;
  replyTo?: string;
}

/** A parsed message whose `type` narrows `payload`. */
export type Message<T extends MessageType = MessageType> = { [K in T]: Envelope<K> }[T];

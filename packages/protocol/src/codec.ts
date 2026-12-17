import { randomUUID } from "node:crypto";
import { z } from "zod";
import { MAX_FRAME_BYTES } from "./constants";
import {
  EDGE_TO_SERVER,
  SERVER_TO_EDGE,
  payloads,
  type Envelope,
  type Message,
  type MessageType,
  type Payload,
} from "./messages";

const envelopeSchema = z.object({
  v: z.literal(1),
  type: z.string().max(64),
  id: z.uuid(),
  ts: z.number().int(),
  payload: z.unknown(),
  replyTo: z.uuid().optional(),
});

export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProtocolError";
  }
}

export function encode<T extends MessageType>(type: T, payload: Payload<T>, replyTo?: string): string {
  const envelope: Envelope<T> = {
    v: 1,
    type,
    id: randomUUID(),
    ts: Date.now(),
    payload,
    ...(replyTo ? { replyTo } : {}),
  };
  const text = JSON.stringify(envelope);
  if (Buffer.byteLength(text) > MAX_FRAME_BYTES)
    throw new ProtocolError(`${type} exceeds ${MAX_FRAME_BYTES} bytes`);
  return text;
}

function decode<T extends MessageType>(raw: string | Buffer, allowed: readonly T[]): Message<T> {
  const size = typeof raw === "string" ? Buffer.byteLength(raw) : raw.byteLength;
  if (size > MAX_FRAME_BYTES) throw new ProtocolError("frame too large");
  let json: unknown;
  try {
    json = JSON.parse(raw.toString());
  } catch {
    throw new ProtocolError("frame is not JSON");
  }
  const env = envelopeSchema.safeParse(json);
  if (!env.success) throw new ProtocolError("invalid envelope");
  const type = env.data.type as T;
  if (!(allowed as readonly string[]).includes(type))
    throw new ProtocolError(`unexpected message type ${env.data.type}`);
  const payload = payloads[type].safeParse(env.data.payload);
  if (!payload.success) {
    const where = payload.error.issues[0];
    throw new ProtocolError(
      `invalid ${type}: ${where?.path.join(".") || "payload"} ${where?.message ?? ""}`.trim(),
    );
  }
  return { ...env.data, type, payload: payload.data } as Message<T>;
}

/** Parses a frame the server received from an edge. Throws ProtocolError. */
export const decodeFromEdge = (raw: string | Buffer) => decode(raw, EDGE_TO_SERVER);
/** Parses a frame the edge received from the server. Throws ProtocolError. */
export const decodeFromServer = (raw: string | Buffer) => decode(raw, SERVER_TO_EDGE);

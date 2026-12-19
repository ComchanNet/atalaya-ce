// What a MeshCore observer publishes to MQTT: the packets its radio hears, a raw copy, and its
// status. The formats follow meshcore-packet-capture, which brokers such as meshcore-mqtt-broker
// and consumers such as CoreScope read. Pure functions: the edge does the publishing.
import { createHash } from "node:crypto";
import type { RadioInfo } from "@atalaya/protocol";

/** The packet route types in a header's low two bits. */
const ROUTE = { transportFlood: 0, flood: 1, direct: 2, transportDirect: 3 } as const;
const PAYLOAD_TRACE = 9;

export interface ParsedPacket {
  routeType: number;
  /** F: flood (with or without transport codes), D: direct, T: direct with transport codes. */
  route: "F" | "D" | "T";
  payloadType: number;
  /** The path length byte as sent: hop count, and the hash size less one in the top two bits. */
  pathLen: number;
  /** The hops' hashes, uppercase hex, in order. */
  hops: string[];
  payload: Uint8Array;
}

const hexUpper = (b: Uint8Array) => Buffer.from(b).toString("hex").toUpperCase();

/** Reads a packet's header, path and payload; null when it is too short to be one. */
export function parsePacket(raw: Uint8Array): ParsedPacket | null {
  if (raw.length < 2) return null;
  const header = raw[0]!;
  const routeType = header & 0x03;
  const payloadType = (header >> 2) & 0x0f;
  let at = 1;
  if (routeType === ROUTE.transportFlood || routeType === ROUTE.transportDirect) at += 4;
  if (raw.length < at + 1) return null;
  const pathLen = raw[at]!;
  at += 1;
  const hashSize = (pathLen >> 6) + 1;
  const count = pathLen & 0x3f;
  if (hashSize > 3 || raw.length < at + count * hashSize) return null;
  const hops: string[] = [];
  for (let i = 0; i < count; i++)
    hops.push(hexUpper(raw.subarray(at + i * hashSize, at + (i + 1) * hashSize)));
  at += count * hashSize;
  return {
    routeType,
    route: routeType === ROUTE.direct ? "D" : routeType === ROUTE.transportDirect ? "T" : "F",
    payloadType,
    pathLen,
    hops,
    payload: raw.subarray(at),
  };
}

/**
 * The packet's hash, as observers report it so consumers can match one packet heard by many:
 * SHA-256 of the payload type, (for a trace, the path length as two bytes, little-endian,) and
 * the payload; the first 8 bytes in uppercase hex. The path is left out: it grows on every hop.
 */
export function packetHash(p: ParsedPacket): string {
  const sha = createHash("sha256").update(Uint8Array.of(p.payloadType));
  if (p.payloadType === PAYLOAD_TRACE) sha.update(Uint8Array.of(p.pathLen & 0xff, 0));
  return sha.update(p.payload).digest("hex").slice(0, 16).toUpperCase();
}

export interface ObserverOrigin {
  /** The radio's name, as it adverts. */
  name: string;
  /** The radio's public key (hex). */
  publicKey: string;
}

export interface Heard {
  at: number;
  snr: number;
  rssi: number;
  raw: Uint8Array;
}

const two = (n: number) => String(n).padStart(2, "0");

/** The JSON for `…/packets`. Values are strings, as in the format it follows. */
export function packetMessage(origin: ObserverOrigin, heard: Heard): Record<string, string> | null {
  const p = parsePacket(heard.raw);
  if (!p) return null;
  const t = new Date(heard.at);
  return {
    origin: origin.name,
    origin_id: origin.publicKey.toUpperCase(),
    timestamp: t.toISOString(),
    type: "PACKET",
    direction: "rx",
    time: `${two(t.getUTCHours())}:${two(t.getUTCMinutes())}:${two(t.getUTCSeconds())}`,
    date: `${two(t.getUTCDate())}/${two(t.getUTCMonth() + 1)}/${t.getUTCFullYear()}`,
    len: String(heard.raw.length),
    packet_type: String(p.payloadType),
    route: p.route,
    payload_len: String(p.payload.length),
    raw: hexUpper(heard.raw),
    SNR: String(heard.snr),
    RSSI: String(heard.rssi),
    hash: packetHash(p),
    ...(p.route !== "F" ? { path: p.hops.join(",") } : {}),
  };
}

/** The JSON for `…/raw`: the packet's bytes only. */
export function rawMessage(origin: ObserverOrigin, heard: Heard): Record<string, string> {
  return {
    origin_id: origin.publicKey.toUpperCase(),
    timestamp: new Date(heard.at).toISOString(),
    type: "RAW",
    data: hexUpper(heard.raw),
  };
}

/** The JSON for `…/status` (retained): online with what the radio is, or offline. */
export function statusMessage(
  origin: ObserverOrigin,
  status: "online" | "offline",
  at: number,
  info?: Pick<RadioInfo, "firmware" | "model" | "radio">,
  client?: string,
): Record<string, string> {
  const r = info?.radio;
  return {
    status,
    timestamp: new Date(at).toISOString(),
    origin: origin.name,
    origin_id: origin.publicKey.toUpperCase(),
    ...(info?.model ? { model: info.model } : {}),
    ...(info?.firmware ? { firmware_version: info.firmware } : {}),
    ...(r ? { radio: `${r.freqMHz},${r.bwKHz},${r.sf},${r.cr}` } : {}),
    ...(client ? { client_version: client } : {}),
  };
}

/** The topics an observer publishes to: `meshcore/<IATA>/<PUBLIC KEY>/<kind>`. */
export function observerTopic(iata: string, publicKey: string, kind: "packets" | "raw" | "status"): string {
  return `meshcore/${iata.toUpperCase()}/${publicKey.toUpperCase()}/${kind}`;
}

const b64url = (s: string) => Buffer.from(s, "utf8").toString("base64url");

/**
 * A MeshCore auth token: JWT-shaped, signed with the radio's Ed25519 identity key. The broker
 * takes it as the MQTT password, with the username `v1_<PUBLIC KEY>`. `sign` signs the ASCII
 * bytes of `header.payload` (on the radio); the signature goes in as hex.
 */
export async function authToken(
  claims: { publicKey: string; audience?: string; client?: string; now: number; ttlSeconds: number },
  sign: (data: Uint8Array) => Promise<Uint8Array>,
): Promise<{ username: string; password: string; expiresAt: number }> {
  const iat = Math.floor(claims.now / 1000);
  const exp = iat + claims.ttlSeconds;
  const header = b64url(JSON.stringify({ alg: "Ed25519", typ: "JWT" }));
  const payload = b64url(
    JSON.stringify({
      publicKey: claims.publicKey.toUpperCase(),
      iat,
      exp,
      ...(claims.audience ? { aud: claims.audience } : {}),
      ...(claims.client ? { client: claims.client } : {}),
    }),
  );
  const input = `${header}.${payload}`;
  const signature = await sign(new TextEncoder().encode(input));
  return {
    username: `v1_${claims.publicKey.toUpperCase()}`,
    password: `${input}.${Buffer.from(signature).toString("hex")}`,
    expiresAt: exp * 1000,
  };
}

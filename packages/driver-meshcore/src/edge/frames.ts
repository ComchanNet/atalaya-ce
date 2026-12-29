// Companion protocol frames the edge reads byte by byte, where meshcore.js drops fields we need
// (firmware version, login rights). Frame layouts follow the MeshCore companion firmware.

import type { Route } from "@atalaya/protocol";

export const Code = {
  Ok: 0,
  Err: 1,
  ContactsStart: 2,
  Contact: 3,
  EndOfContacts: 4,
  SelfInfo: 5,
  Sent: 6,
  ContactMsgRecv: 7,
  CurrTime: 9,
  NoMoreMessages: 10,
  BatteryVoltage: 12,
  DeviceInfo: 13,
  ContactMsgRecvV3: 16,
  PushAdvert: 0x80,
  /** [0x81, public key 32]: the radio stored a new path to this contact (a flooded reply taught it). */
  PushPathUpdated: 0x81,
  PushMsgWaiting: 0x83,
  PushLoginSuccess: 0x85,
  PushLoginFail: 0x86,
  PushStatusResponse: 0x87,
  /** [0x88, snr×4 int8, rssi int8, raw packet…]: every packet the radio hears. */
  PushLogRxData: 0x88,
  PushNewAdvert: 0x8a,
  PushTelemetryResponse: 0x8b,
  /** [0x8c, reserved, tag u32 LE, data…]: the reply to a binary request, matched by its tag. */
  PushBinaryResponse: 0x8c,
  /** [24, kind, …]: see `Stats`. */
  Stats: 24,
  AutoAddConfig: 25,
  /** [29, reply…]: what the radio's own CLI answered. */
  CliReply: 29,
  /** [19, 0, max data length u32 LE]: a signing session is open. */
  SignStart: 19,
  /** [20, signature 64]: the identity key's Ed25519 signature of the data sent. */
  Signature: 20,
  Disabled: 15,
} as const;

export const Cmd = {
  AppStart: 1,
  SendTxtMsg: 2,
  GetContacts: 4,
  SetDeviceTime: 6,
  /** A whole contact record (the layout of `CONTACT`), the code byte 9 instead of 3. */
  AddUpdateContact: 9,
  SyncNextMessage: 10,
  /** [13, public key 32]: forget the path, so the next message floods. */
  ResetPath: 13,
  /** [19, "reboot"]: restarts at once, without an answer. */
  Reboot: 19,
  GetBatteryVoltage: 20,
  DeviceQuery: 22,
  SendLogin: 26,
  SendStatusReq: 27,
  /** [30, public key 32] → the contact record (code 3), or ERR 2 when it is no contact. */
  GetContactByKey: 30,
  SendTelemetryReq: 39,
  /** [38, manual_add_contacts]: 1 = add only the types in the auto-add config, 0 = add every advert. */
  SetOtherParams: 38,
  /** [58, auto-add bits] (a third byte would set max hops; leaving it out keeps them). */
  SetAutoAddConfig: 58,
  /** [59] → [25, auto-add bits, max hops]. Firmware without it answers ERR. */
  GetAutoAddConfig: 59,
  /**
   * [61, 0, mode]: the hop hash size of floods the radio starts, less one (0 to 2), kept in flash.
   * ERR 6 for a mode it does not know. Read back in DEVICE_INFO.
   */
  SetPathHashMode: 61,
  /** [33] → SignStart; [34, data…] → OK, as often as needed; [35] → Signature. */
  SignStart: 33,
  SignData: 34,
  SignFinish: 35,
  /** [56, kind] → [24, kind, …] (protocol v8 on). */
  GetStats: 56,
  /** [66, line…] → CliReply (protocol v14 on). Older firmware answers ERR 1. */
  RunCli: 66,
  /** [50, public key 32, request type, params…] → SENT, whose expected ack is the reply's tag. */
  SendBinaryReq: 50,
} as const;

/** Binary request types a repeater answers (firmware v1.9.0 on for neighbors). */
export const BinaryReq = { GetNeighbours: 0x06 } as const;

/** The companion's auto-add bits: which node types it adds to its contacts by itself, and when full. */
export const AutoAdd = {
  /** When the contact list is full, replace the contact changed longest ago (never a favorite). */
  OverwriteOldest: 1 << 0,
  Chat: 1 << 1,
  Repeater: 1 << 2,
  Room: 1 << 3,
  Sensor: 1 << 4,
} as const;
export const AUTO_ADD_BITS = 0x1f;

export const TXT_CLI = 1;

/** Byte offsets in a contact record: RESP_CODE_CONTACT (3) and CMD_ADD_UPDATE_CONTACT (9). */
export const CONTACT = { key: 1, pathLen: 35, path: 36, size: 148 } as const;
/** A contact's path length when it has no path: messages to it flood. */
export const OUT_PATH_UNKNOWN = 0xff;
const MAX_PATH_BYTES = 64;

/**
 * The route a contact's stored path stands for. The path length's top two bits are the hop hash
 * size less one (1 to 3 bytes), the low six the hop count. Undefined for a length this code cannot
 * read (a reserved hash size, or more bytes than a path holds).
 */
export function routeOf(pathLen: number, path: Uint8Array): Route | undefined {
  const len = pathLen & 0xff;
  if (len === OUT_PATH_UNKNOWN) return { kind: "flood" };
  const hashSize = (len >> 6) + 1;
  // No hops: a neighbor. The size bits mean nothing then, so it is one route whatever they say.
  if ((len & 63) === 0 && hashSize < 4) return { kind: "direct", path: "", hashSize: 1 };
  const bytes = (len & 63) * hashSize;
  if (hashSize > 3 || bytes > MAX_PATH_BYTES || bytes > path.length) return undefined;
  return { kind: "direct", path: hex(path.subarray(0, bytes)), hashSize };
}

/** A route as a contact's path length byte and its 64 path bytes. */
export function encodeRoute(route: Route): { pathLen: number; path: Uint8Array } {
  const path = new Uint8Array(MAX_PATH_BYTES);
  if (route.kind === "flood") return { pathLen: OUT_PATH_UNKNOWN, path };
  const bytes = fromHex(route.path);
  path.set(bytes.subarray(0, MAX_PATH_BYTES));
  return { pathLen: ((route.hashSize - 1) << 6) | (bytes.length / route.hashSize), path };
}

/** A contact record from GET_CONTACT_BY_KEY (or the contact list), with its route. */
export function parseContact(f: Uint8Array): { publicKey: string; route?: Route; raw: Uint8Array } | null {
  if (f[0] !== Code.Contact || f.length < CONTACT.path + MAX_PATH_BYTES) return null;
  const route = routeOf(f[CONTACT.pathLen]!, f.subarray(CONTACT.path, CONTACT.path + MAX_PATH_BYTES));
  return {
    publicKey: hex(f.subarray(CONTACT.key, CONTACT.key + 32)),
    ...(route ? { route } : {}),
    raw: f,
  };
}

/** CMD_ADD_UPDATE_CONTACT from a contact record the radio sent, with only the route changed. */
export function withRoute(record: Uint8Array, route: Route): Uint8Array {
  const out = Uint8Array.from(record);
  out[0] = Cmd.AddUpdateContact;
  const { pathLen, path } = encodeRoute(route);
  out[CONTACT.pathLen] = pathLen;
  out.set(path, CONTACT.path);
  return out;
}

const cstring = (bytes: Uint8Array) => {
  const end = bytes.indexOf(0);
  return new TextDecoder().decode(end === -1 ? bytes : bytes.subarray(0, end)).trim();
};

export interface DeviceInfo {
  protocolVersion: number;
  buildDate?: string;
  manufacturer?: string;
  /** Semantic firmware version, e.g. "v1.11.0" (newer firmware only). */
  version?: string;
  /** How many contacts the radio can hold. */
  maxContacts?: number;
  /** The hop hash size (bytes) of floods it starts: its path hash mode + 1 (protocol v10 on). */
  pathHashSize?: number;
}

/**
 * RESP_CODE_DEVICE_INFO: code, version code, max contacts / 2, max channels, BLE PIN (4),
 * build date (12), manufacturer (40), firmware version (20). Older firmware stops early, so read
 * whatever is there.
 */
export function parseDeviceInfo(frame: Uint8Array): DeviceInfo {
  const info: DeviceInfo = { protocolVersion: frame[1] ?? 0 };
  if (frame.length > 2 && frame[2]) info.maxContacts = frame[2] * 2;
  if (frame.length > 8) info.buildDate = cstring(frame.subarray(8, 20)) || undefined;
  if (frame.length > 20) info.manufacturer = cstring(frame.subarray(20, 60)) || undefined;
  if (frame.length > 60) info.version = cstring(frame.subarray(60, 80)) || undefined;
  // [80] client repeat, [81] path hash mode.
  if (info.protocolVersion >= 10 && frame.length > 81 && frame[81]! < 3) info.pathHashSize = frame[81]! + 1;
  if (!info.version) {
    // Some builds put the version elsewhere in the tail; take the first thing that looks like one.
    const tail = new TextDecoder().decode(frame.subarray(Math.min(frame.length, 8)));
    info.version = tail.match(/v\d+\.\d+(?:\.\d+)?/)?.[0];
  }
  return info;
}

/** The kinds of stats the radio keeps of itself. */
export const Stats = { Core: 0, Radio: 1, Packets: 2 } as const;

/**
 * A RESP_CODE_STATS frame, under the names a repeater's status has. Core: battery mV u16, uptime s
 * u32, error flags u16, send queue u8. Radio: noise floor i16, last RSSI i8, last SNR × 4 i8, airtime
 * sending and receiving s u32. Packets: received, sent, sent as floods and direct, received as both,
 * and (newer firmware) receive errors, all u32. Null when it is another kind, or cut short.
 */
export function parseStats(frame: Uint8Array, kind: number): Record<string, number> | null {
  if (frame[0] !== Code.Stats || frame[1] !== kind) return null;
  const v = new DataView(frame.buffer, frame.byteOffset + 2, frame.byteLength - 2);
  if (kind === Stats.Core && v.byteLength >= 9)
    return {
      batteryMv: v.getUint16(0, true),
      uptimeS: v.getUint32(2, true),
      errEvents: v.getUint16(6, true),
      txQueueLen: v.getUint8(8),
    };
  if (kind === Stats.Radio && v.byteLength >= 12)
    return {
      noiseFloor: v.getInt16(0, true),
      lastRssi: v.getInt8(2),
      lastSnr: v.getInt8(3) / 4,
      txAirtimeS: v.getUint32(4, true),
      rxAirtimeS: v.getUint32(8, true),
    };
  if (kind === Stats.Packets && v.byteLength >= 24) {
    const names = ["packetsRecv", "packetsSent", "sentFlood", "sentDirect", "recvFlood", "recvDirect"];
    if (v.byteLength >= 28) names.push("recvErrors");
    return Object.fromEntries(names.map((name, i) => [name, v.getUint32(i * 4, true)]));
  }
  return null;
}

export interface LoginReply {
  prefix: string;
  ok: boolean;
  admin: boolean;
  /** ACL permissions the repeater reports (newer firmware). */
  permissions?: number;
}

/** PUSH_CODE_LOGIN_SUCCESS: code, is_admin, prefix (6), tag (4), permissions, firmware level. */
export function parseLogin(frame: Uint8Array): LoginReply | null {
  if (frame[0] === Code.PushLoginSuccess) {
    const permissions = frame.length > 12 ? frame[12] : undefined;
    const admin = (frame[1] ?? 0) !== 0 || (permissions !== undefined && (permissions & 3) === 3);
    return {
      prefix: hex(frame.subarray(2, 8)),
      ok: true,
      admin,
      ...(permissions !== undefined ? { permissions } : {}),
    };
  }
  if (frame[0] === Code.PushLoginFail) return { prefix: hex(frame.subarray(2, 8)), ok: false, admin: false };
  return null;
}

/**
 * RESP_CODE_SENT: code, flood flag, expected ack (4), estimated timeout in ms (4). For a binary
 * request the expected ack is the tag its reply carries.
 */
export function parseSent(frame: Uint8Array): { estTimeoutMs: number; tag: number } | null {
  if (frame[0] !== Code.Sent || frame.length < 10) return null;
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  return { estTimeoutMs: view.getUint32(6, true), tag: view.getUint32(2, true) };
}

/**
 * REQ_TYPE_GET_NEIGHBOURS: type, version 0, count, offset u16 LE, order (0: newest first), prefix
 * length, 4 random bytes (so a repeated request is not taken for a replay).
 */
export function neighboursRequest(
  count: number,
  offset: number,
  prefixBytes: number,
  salt: number,
): Uint8Array {
  const out = new Uint8Array(11);
  const view = new DataView(out.buffer);
  out[0] = BinaryReq.GetNeighbours;
  out[1] = 0;
  out[2] = count;
  view.setUint16(3, offset, true);
  out[5] = 0;
  out[6] = prefixBytes;
  view.setUint32(7, salt >>> 0, true);
  return out;
}

/** PUSH_CODE_BINARY_RESPONSE: code, reserved, tag u32 LE, the response data. */
export function parseBinaryResponse(frame: Uint8Array): { tag: number; data: Uint8Array } | null {
  if (frame[0] !== Code.PushBinaryResponse || frame.length < 6) return null;
  const tag = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(2, true);
  return { tag, data: frame.subarray(6) };
}

export interface NeighboursPage {
  total: number;
  rows: { prefix: string; heardSecsAgo: number; snr: number }[];
}

/**
 * A neighbors reply: total u16 LE, count u16 LE, then per row the key prefix, seconds since
 * heard (u32 LE) and SNR × 4 (int8). Null when the data is shorter than its count says.
 */
export function parseNeighbours(data: Uint8Array, prefixBytes: number): NeighboursPage | null {
  if (data.length < 4) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const total = view.getUint16(0, true);
  const count = view.getUint16(2, true);
  const size = prefixBytes + 5;
  if (data.length < 4 + count * size) return null;
  const rows: NeighboursPage["rows"] = [];
  for (let i = 0; i < count; i++) {
    const at = 4 + i * size;
    rows.push({
      prefix: hex(data.subarray(at, at + prefixBytes)),
      heardSecsAgo: view.getUint32(at + prefixBytes, true),
      snr: view.getInt8(at + prefixBytes + 4) / 4,
    });
  }
  return { total, rows };
}

export const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
export const fromHex = (text: string) => new Uint8Array(Buffer.from(text, "hex"));

// Companion protocol frames the edge reads byte by byte, where meshcore.js drops fields we need
// (firmware version, login rights). Frame layouts follow the MeshCore companion firmware.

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
  PushMsgWaiting: 0x83,
  PushLoginSuccess: 0x85,
  PushLoginFail: 0x86,
  PushStatusResponse: 0x87,
  PushNewAdvert: 0x8a,
  PushTelemetryResponse: 0x8b,
  AutoAddConfig: 25,
} as const;

export const Cmd = {
  AppStart: 1,
  SendTxtMsg: 2,
  GetContacts: 4,
  SetDeviceTime: 6,
  AddUpdateContact: 9,
  SyncNextMessage: 10,
  GetBatteryVoltage: 20,
  DeviceQuery: 22,
  SendLogin: 26,
  SendStatusReq: 27,
  SendTelemetryReq: 39,
  /** [38, manual_add_contacts]: 1 = add only the types in the auto-add config, 0 = add every advert. */
  SetOtherParams: 38,
  /** [58, auto-add bits] (a third byte would set max hops; leaving it out keeps them). */
  SetAutoAddConfig: 58,
  /** [59] → [25, auto-add bits, max hops]. Firmware without it answers ERR. */
  GetAutoAddConfig: 59,
} as const;

/** The companion's auto-add bits: which node types it adds to its contacts by itself, and when full. */
export const AutoAdd = {
  /** When the contact list is full, replace the contact changed longest ago (never a favourite). */
  OverwriteOldest: 1 << 0,
  Chat: 1 << 1,
  Repeater: 1 << 2,
  Room: 1 << 3,
  Sensor: 1 << 4,
} as const;
export const AUTO_ADD_BITS = 0x1f;

export const TXT_CLI = 1;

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
  if (!info.version) {
    // Some builds put the version elsewhere in the tail; take the first thing that looks like one.
    const tail = new TextDecoder().decode(frame.subarray(Math.min(frame.length, 8)));
    info.version = tail.match(/v\d+\.\d+(?:\.\d+)?/)?.[0];
  }
  return info;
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

/** RESP_CODE_SENT: code, flood flag, expected ack (4), estimated timeout in ms (4). */
export function parseSent(frame: Uint8Array): { estTimeoutMs: number } | null {
  if (frame[0] !== Code.Sent || frame.length < 10) return null;
  return { estTimeoutMs: new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(6, true) };
}

export const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
export const fromHex = (text: string) => new Uint8Array(Buffer.from(text, "hex"));

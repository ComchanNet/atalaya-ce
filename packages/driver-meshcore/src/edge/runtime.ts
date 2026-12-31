// MeshCore, edge half: one companion radio over USB, TCP or the simulator. Logs in to repeaters with
// a blank password (the repeater answers with the rights it saved for this radio), sends CLI
// commands and matches their replies, and enrolls the radio as a trusted admin client.
import {
  abortable,
  OperationError,
  ProbeError,
  STEP_RETRY,
  type ExecuteOptions,
  type RadioRuntime,
  type RuntimeEvents,
  type RuntimeFactory,
} from "@atalaya/driver-core";
import type {
  DiscoveredNode,
  FirmwareUpdate,
  NeighbourRow,
  NeighboursResult,
  Operation,
  PathHashSize,
  RadioContacts,
  RadioInfo,
  RadioSettings,
  Route,
  TransportConfig,
} from "@atalaya/protocol";
import { CayenneLpp, type Connection, type Contact, type ContactMessage } from "@liamcottle/meshcore.js";
import { EventEmitter } from "node:events";
import { ACL_ADMIN, classifyReply } from "../cli-table";
import { firmwareFromVer, meshcore } from "../definition";
import {
  AUTO_ADD_BITS,
  AutoAdd,
  Cmd,
  Code,
  CONTACT,
  encodeRoute,
  fromHex,
  hex,
  neighboursRequest,
  parseBinaryResponse,
  parseContact,
  parseDeviceInfo,
  parseLogin,
  parseNeighbours,
  parseSent,
  parseStats,
  routeOf,
  Stats,
  TXT_CLI,
  withRoute,
  type DeviceInfo,
  type LoginReply,
  type NeighboursPage,
} from "./frames";
import { TRANSPORT_ERROR, TRANSPORT_OPEN } from "./transports";
import { parseUpdateCheck, updateRefusal } from "./update-check";

/** How long after an unknown node's advert the contacts are read again. Tests shorten it. */
export const CONTACT_REFRESH = { afterMs: 2_000 };

export interface MeshcoreOptions {
  /** Creates the (unopened) connection for a transport. */
  createConnection(transport: TransportConfig): Connection;
  selfInfoTimeoutMs?: number;
  /** How long a blank-password login is trusted before the next one. */
  sessionTtlMs?: number;
  /** Bounds for waiting on one reply over LoRa (the radio's own estimate sits in between). */
  minReplyMs?: number;
  maxReplyMs?: number;
  /**
   * How long the radio may take to confirm it sent a request (RESP_CODE_SENT), before any reply.
   * Some companions take several seconds: an openHop companion over Wi-Fi took about 4.4 s.
   */
  sendConfirmMs?: number;
  /** The wait before asking again for a neighbors page that got no reply. */
  pageRetryDelayMs?: number;
}

/** Tries of one neighbors page: the first and STEP_RETRY's. */
const PAGE_TRIES = 1 + STEP_RETRY.times;
/** The most neighbors one walk returns: well inside the edge's result limit. */
export const MAX_NEIGHBOURS = 200;
/** Requests one walk may make, whatever the repeater says its total is. */
const MAX_PAGES = 40;

const NODE_TYPES: Record<number, DiscoveredNode["type"]> = {
  1: "companion",
  2: "repeater",
  3: "room",
  4: "sensor",
};
const LPP_NAMES: Record<number, string> = {
  2: "analog",
  103: "temperature",
  104: "humidity",
  115: "pressure",
  116: "voltage",
  117: "current",
  120: "percentage",
  121: "altitude",
  128: "power",
};

type Frame = Uint8Array;

function toNode(c: Contact): DiscoveredNode {
  const lat = c.advLat / 1e6;
  const lon = c.advLon / 1e6;
  return {
    publicKey: hex(c.publicKey),
    name: (c.advName || hex(c.publicKey).slice(0, 8)).slice(0, 64),
    type: NODE_TYPES[c.type] ?? "unknown",
    ...(c.lastAdvert ? { lastAdvertAt: c.lastAdvert * 1000 } : {}),
    ...(lat || lon ? { lat, lon } : {}),
  };
}

/** Rejects with `error()` after `ms`, or when `signal` aborts. Always clears its timer. */
/** Bytes per CMD_SIGN_DATA frame: well inside a companion frame (172 bytes). */
const SIGN_CHUNK = 128;

function within<T>(p: Promise<T>, ms: number, error: () => Error, signal?: AbortSignal): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(error()), ms);
  });
  return abortable(Promise.race([p, guard]), signal).finally(() => clearTimeout(timer));
}

/** The requests of meshcore.js used here that do not mind whether they were sent, and what sends them. */
const SENT_BY = {
  getSelfInfo: "sendCommandAppStart",
  getContacts: "sendCommandGetContacts",
  syncNextMessage: "sendCommandSyncNextMessage",
} as const;

/**
 * Makes such a request. One that cannot be sent, as on a link that closed just now, fails here. In
 * meshcore.js it would be a rejection nobody handles, which ends the edge.
 */
function ask<K extends keyof typeof SENT_BY>(conn: Connection, request: K): ReturnType<Connection[K]> {
  const send = SENT_BY[request];
  return new Promise((resolve, reject) => {
    const guarded = Object.create(conn, {
      [send]: { value: () => conn[send]().catch(reject) },
    }) as Connection;
    guarded[request]().then(resolve, reject);
  }) as ReturnType<Connection[K]>;
}

/**
 * Waits for the first raw frame `match` accepts. Register it before sending the request. The
 * waiter never rejects unhandled, so a request that fails early can simply `cancel()` it.
 */
function nextFrame<T>(
  conn: Connection,
  match: (f: Frame) => T | null | undefined,
  ms: number,
  signal?: AbortSignal,
  onTimeout: () => Error = () => new OperationError("timeout", "no answer"),
) {
  let onRx: ((f: Frame | number[]) => void) | undefined;
  const found = new Promise<T>((resolve) => {
    onRx = (raw) => {
      const v = match(raw instanceof Uint8Array ? raw : Uint8Array.from(raw));
      if (v != null) resolve(v);
    };
    conn.on("rx", onRx);
  });
  const cancel = () => {
    if (onRx) conn.off("rx", onRx);
  };
  const promise = within(found, ms, onTimeout, signal).finally(cancel);
  promise.catch(() => undefined);
  return { promise, cancel };
}

/** Opens the link and waits for the companion handshake. Returns what the radio said about itself. */
async function open(conn: Connection, signal: AbortSignal | undefined): Promise<DeviceInfo | undefined> {
  let deviceInfo: DeviceInfo | undefined;
  let opened = false;
  const listeners: [string, (...a: any[]) => void][] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
  const listen = <A extends unknown[]>(event: string, cb: (...a: A) => void) => {
    conn.on(event, cb as never);
    listeners.push([event, cb as never]);
  };
  try {
    await abortable(
      new Promise<void>((resolve, reject) => {
        listen("rx", (raw: Frame | number[]) => {
          const f = raw instanceof Uint8Array ? raw : Uint8Array.from(raw);
          if (f[0] === Code.DeviceInfo) deviceInfo = parseDeviceInfo(f);
        });
        listen(TRANSPORT_OPEN, () => (opened = true));
        listen(TRANSPORT_ERROR, (err: Error) =>
          reject(new ProbeError(opened ? "self_info" : "open", err?.message ?? "The link failed")),
        );
        listen("disconnected", () =>
          reject(new ProbeError(opened ? "self_info" : "open", "The link closed")),
        );
        listen("connected", () => resolve());
        conn.connect().catch((err: Error) => reject(new ProbeError("open", err.message)));
      }),
      signal,
    );
  } catch (err) {
    if (signal?.aborted && opened)
      throw new ProbeError(
        "self_info",
        "The port opened but no MeshCore companion radio answered. Check that it runs companion firmware.",
      );
    throw err;
  } finally {
    for (const [e, cb] of listeners) conn.off(e, cb);
  }
  return deviceInfo;
}

class MeshcoreRadio implements RadioRuntime {
  readonly #events = new EventEmitter();
  readonly #contacts = new Map<string, Contact>();
  /** When each repeater last accepted a blank-password admin login. */
  readonly #sessions = new Map<string, number>();
  /** Sender timestamps must increase per repeater, or it drops the command as a replay. */
  readonly #lastTs = new Map<string, number>();
  /** Who waits for a repeater's CLI reply, and the tag that reply carries. */
  readonly #replies = new Map<string, { tag: string | undefined; resolve: (text: string) => void }>();
  /** The last tagged line to each repeater. */
  readonly #lastLine = new Map<string, { command: string; tag: string }>();
  #tags = Math.floor(Math.random() * 36 ** 2);
  #conn: Connection | undefined;
  #selfKey = "";
  #closing = false;
  #draining: Promise<void> | undefined;
  #drainAgain = false;
  #refreshTimer: NodeJS.Timeout | undefined;
  /** When the radio last sent any frame. */
  #heardAt: number | undefined;
  /** What the radio said about itself, last time it was asked. */
  #info: RadioInfo | undefined;

  constructor(
    private readonly transport: TransportConfig,
    private readonly opts: Required<MeshcoreOptions>,
  ) {}

  on<E extends keyof RuntimeEvents>(event: E, listener: RuntimeEvents[E]): void {
    this.#events.on(event, listener);
  }

  // ---- link ------------------------------------------------------------------------------

  /** Opens the link. A probe (radio test) only reads: it sets neither the contact policy nor settings. */
  async connect(
    signal?: AbortSignal,
    { probe = false, settings = {} }: { probe?: boolean; settings?: RadioSettings } = {},
  ): Promise<RadioInfo> {
    const conn = this.opts.createConnection(this.transport);
    this.#conn = conn;
    try {
      const deviceInfo = await open(conn, signal);
      const { info, manualAdd } = await this.#identify(conn, deviceInfo, signal);
      this.#selfKey = info.publicKey;
      if (deviceInfo?.pathHashSize) info.pathHashSize = deviceInfo.pathHashSize as PathHashSize;
      if (!probe) {
        info.contacts = await this.#contactPolicy(conn, manualAdd, deviceInfo, signal);
        await this.#applySettings(conn, info, settings, signal);
        if (await this.#hasCli(conn, deviceInfo, signal)) info.cli = true;
      }
      this.#info = info;
      this.#listen(conn);
      await abortable(conn.setDeviceTime(Math.floor(Date.now() / 1000)), signal).catch(() => undefined);
      void this.#drain();
      return info;
    } catch (err) {
      this.#closing = true;
      await Promise.resolve(conn.close()).catch(() => undefined);
      throw err;
    }
  }

  async #identify(
    conn: Connection,
    device: DeviceInfo | undefined,
    signal?: AbortSignal,
  ): Promise<{ info: RadioInfo; manualAdd: number }> {
    const self = await within(
      ask(conn, "getSelfInfo"),
      this.opts.selfInfoTimeoutMs,
      () =>
        new ProbeError(
          "self_info",
          "The radio did not report its identity. Is it a MeshCore companion radio?",
        ),
      signal,
    );
    const check = meshcore.checkFirmware("radio", device?.version);
    if (!check.ok) throw new ProbeError("unsupported", check.message);
    const battery = await within(
      conn.getBatteryVoltage(),
      3000,
      () => new Error("no battery reading"),
      signal,
    ).catch(() => null);
    const info: RadioInfo = {
      publicKey: hex(self.publicKey),
      name: self.name.slice(0, 64),
      ...(device?.version
        ? { firmware: [device.version, device.buildDate].filter(Boolean).join(" ").slice(0, 64) }
        : {}),
      ...(device?.manufacturer ? { model: device.manufacturer.slice(0, 64) } : {}),
      radio: {
        freqMHz: self.radioFreq / 1000,
        bwKHz: self.radioBw / 1000,
        sf: self.radioSf,
        cr: self.radioCr,
        txPowerDbm: self.txPower,
      },
      ...(battery?.batteryMilliVolts ? { batteryMv: battery.batteryMilliVolts } : {}),
    };
    return { info, manualAdd: self.manualAddContacts };
  }

  /**
   * Whether the radio runs CLI commands on itself. Its version says it may; asking finds the forks that
   * refuse. No answer is no refusal: a radio can be busy for seconds after it starts.
   */
  async #hasCli(conn: Connection, device: DeviceInfo | undefined, signal?: AbortSignal): Promise<boolean> {
    if (!device || device.protocolVersion < CLI_PROTOCOL) return false;
    return this.#ownLine(conn, "ver", signal, 3000).then(
      (reply) => classifyReply(reply) === "ok",
      (err: unknown) => {
        if (signal?.aborted) throw err;
        return !(err instanceof OperationError && err.code === "unsupported");
      },
    );
  }

  async checkUpdate(signal: AbortSignal): Promise<FirmwareUpdate | "running" | null> {
    if (!this.#info?.cli) return null;
    return parseUpdateCheck(await this.#ownLine(this.#link(), "ota check", signal), Date.now());
  }

  /** Reads again what `connect` read, without setting anything. */
  async refresh(signal: AbortSignal): Promise<RadioInfo> {
    const conn = this.#link();
    const device = await this.#request(
      conn,
      [Cmd.DeviceQuery, APP_PROTOCOL],
      (f) => (f[0] === Code.DeviceInfo ? parseDeviceInfo(f) : null),
      signal,
    );
    const { info } = await this.#identify(conn, device, signal);
    const { contacts, cli, settingsError } = this.#info ?? {};
    this.#info = {
      ...info,
      ...(device.pathHashSize ? { pathHashSize: device.pathHashSize as PathHashSize } : {}),
      ...(contacts ? { contacts } : {}),
      ...(cli ? { cli } : {}),
      ...(settingsError ? { settingsError } : {}),
    };
    return this.#info;
  }

  // ---- contact policy --------------------------------------------------------------------

  /** Sends one raw command frame and waits for the first frame `match` accepts. */
  async #request<T>(
    conn: Connection,
    frame: number[],
    match: (f: Frame) => T | null | undefined,
    signal?: AbortSignal,
    ms = 5000,
  ): Promise<T> {
    const reply = nextFrame(conn, match, ms, signal, () => new Error("The radio did not answer."));
    try {
      await conn.sendToRadioFrame(Uint8Array.from(frame));
      return await reply.promise;
    } finally {
      reply.cancel();
    }
  }

  /**
   * Signs `data` with the radio's identity key (CMD_SIGN_START, _DATA in chunks, _FINISH). The key
   * never leaves the radio. The caller keeps other commands off the radio meanwhile: the data
   * chunks are answered with a plain OK.
   */
  async sign(data: Uint8Array, signal: AbortSignal): Promise<Uint8Array> {
    const conn = this.#link();
    const failed = (what: string) => new OperationError("unsupported", `The radio could not sign: ${what}.`);
    const max = await this.#request(
      conn,
      [Cmd.SignStart],
      (f) =>
        f[0] === Code.SignStart
          ? new DataView(f.buffer, f.byteOffset, f.byteLength).getUint32(2, true)
          : f[0] === Code.Err || f[0] === Code.Disabled
            ? -1
            : null,
      signal,
    );
    if (max < 0) throw failed("its firmware has no signing");
    if (data.length > max)
      throw new OperationError("error", `The radio could not sign: the data is longer than ${max} bytes.`);
    // It took the session. Firmware that then goes quiet (some forks do, and can stop answering
    // for a while) will not sign: say so, so the caller does not ask it again.
    const quiet = (err: unknown) => {
      if (signal.aborted || err instanceof OperationError) throw err;
      throw failed("it stopped answering once signing started, so its firmware does not finish signing");
    };
    for (let i = 0; i < data.length; i += SIGN_CHUNK) {
      const ok = await this.#request(
        conn,
        [Cmd.SignData, ...data.subarray(i, i + SIGN_CHUNK)],
        (f) => (f[0] === Code.Ok ? true : f[0] === Code.Err ? false : null),
        signal,
      ).catch(quiet);
      if (!ok) throw failed("it refused the data");
    }
    const sig = await this.#request(
      conn,
      [Cmd.SignFinish],
      (f) => (f[0] === Code.Signature ? f.slice(1, 65) : f[0] === Code.Err ? new Uint8Array() : null),
      signal,
    ).catch(quiet);
    if (sig.length !== 64) throw failed(sig.length ? "the signature was cut short" : "it refused to finish");
    return sig;
  }

  /** The radio's auto-add bits, or null when its firmware has no auto-add config. */
  async #autoAddConfig(conn: Connection, signal?: AbortSignal): Promise<number | null> {
    const r = await this.#request(
      conn,
      [Cmd.GetAutoAddConfig],
      (f) => (f[0] === Code.AutoAddConfig ? { bits: f[1] ?? 0 } : f[0] === Code.Err ? { bits: null } : null),
      signal,
    );
    return r.bits;
  }

  async #set(conn: Connection, frame: number[], what: string, signal?: AbortSignal) {
    const ok = await this.#request(
      conn,
      frame,
      (f) => (f[0] === Code.Ok ? true : f[0] === Code.Err ? false : null),
      signal,
    );
    if (!ok) throw new Error(`The radio refused to ${what}.`);
  }

  /**
   * Makes the radio's contact list hold what Atalaya needs, set on the radio itself: it adds
   * repeaters only (manual-add mode with the repeater bit), and when the list is full it replaces
   * the oldest contact. Writes only what differs, then reads both back. Firmware without the
   * auto-add config is left alone: its only switch is all types or none. Never fails the connect.
   */
  async #contactPolicy(
    conn: Connection,
    manualAdd: number,
    device: DeviceInfo | undefined,
    signal?: AbortSignal,
  ): Promise<RadioContacts> {
    const max = device?.maxContacts ? { max: device.maxContacts } : {};
    let bits: number | null = null;
    try {
      bits = await this.#autoAddConfig(conn, signal);
      if (bits === null) return { ...max, autoAdd: manualAdd & 1 ? [] : ALL_TYPES, policy: "unsupported" };
      const wanted = (bits & ~AUTO_ADD_BITS) | CONTACT_POLICY;
      // The bits first: manual-add mode with no repeater bit would briefly add nothing.
      if (bits !== wanted)
        await this.#set(conn, [Cmd.SetAutoAddConfig, wanted], "set its auto-add config", signal);
      if (!(manualAdd & 1))
        await this.#set(conn, [Cmd.SetOtherParams, 1], "stop adding every contact", signal);
      if (bits !== wanted || !(manualAdd & 1)) {
        bits = await this.#autoAddConfig(conn, signal);
        manualAdd = (
          await within(ask(conn, "getSelfInfo"), 5000, () => new Error("The radio did not answer."), signal)
        ).manualAddContacts;
      }
      const applied = bits !== null && (bits & AUTO_ADD_BITS) === CONTACT_POLICY && (manualAdd & 1) === 1;
      return {
        ...max,
        ...contactsOf(manualAdd, bits ?? 0),
        policy: applied ? "applied" : "failed",
        ...(applied ? {} : { error: "The radio kept other contact settings." }),
      };
    } catch (err) {
      if (signal?.aborted) throw err;
      return {
        ...max,
        ...(bits === null ? { autoAdd: manualAdd & 1 ? [] : ALL_TYPES } : contactsOf(manualAdd, bits)),
        policy: "failed",
        error: (err as Error).message.slice(0, 200),
      };
    }
  }

  /** Sets what the server keeps for this radio, where it differs. Never fails the connect. */
  async #applySettings(conn: Connection, info: RadioInfo, settings: RadioSettings, signal?: AbortSignal) {
    const want = settings.pathHashSize;
    if (!want || want === info.pathHashSize) return;
    if (!info.pathHashSize) {
      info.settingsError = "This firmware has no path hash size. Update the radio to v1.14 or later.";
      return;
    }
    try {
      await this.#set(conn, [Cmd.SetPathHashMode, 0, want - 1], "set its path hash size", signal);
      info.pathHashSize = want;
    } catch (err) {
      if (signal?.aborted) throw err;
      info.settingsError = (err as Error).message.slice(0, 200);
    }
  }

  #listen(conn: Connection) {
    this.#heardAt = Date.now();
    conn.on("rx", () => (this.#heardAt = Date.now()));
    conn.on("disconnected", () => this.#dropped(conn, new Error("The radio link closed")));
    conn.on(TRANSPORT_ERROR, (err: Error) => this.#dropped(conn, err));
    conn.on(Code.PushMsgWaiting, () => void this.#drain());
    // meshcore.js reads the RX log push: SNR already divided by 4.
    conn.on(
      Code.PushLogRxData,
      ({ lastSnr, lastRssi, raw }: { lastSnr: number; lastRssi: number; raw: Uint8Array }) =>
        this.#events.emit("heard", {
          at: Date.now(),
          snr: lastSnr,
          rssi: lastRssi,
          raw: Uint8Array.from(raw),
        }),
    );
    // Heard but not added to the radio's contacts (its auto-add settings skip the type, or the
    // list is full): report it, but it is no contact. One added by the radio comes as PushAdvert.
    conn.on(Code.PushNewAdvert, (c: Contact) => this.#events.emit("advert", toNode(c)));
    conn.on(Code.PushAdvert, ({ publicKey }: { publicKey: Uint8Array }) => {
      const known = this.#contacts.get(hex(publicKey));
      if (known) this.#events.emit("advert", { ...toNode(known), lastAdvertAt: Date.now() });
      else this.#scheduleRefresh();
    });
  }

  /** The link is gone: said once, and the connection closed if it is still open. */
  #dropped(conn: Connection, err: Error) {
    if (this.#closing || this.#conn !== conn) return;
    this.#conn = undefined;
    this.#events.emit("disconnected", err);
    void Promise.resolve(conn.close()).catch(() => undefined);
  }

  lastHeardAt(): number | undefined {
    return this.#heardAt;
  }

  /**
   * Asks for the battery, which the radio answers by itself, even while it waits on the air for
   * a repeater. Only that answer counts: a socket can stay open with no radio serving it (a
   * companion that took another client, say, without closing this one), and frames sent before
   * may still arrive.
   */
  async ping(signal: AbortSignal): Promise<void> {
    const conn = this.#link();
    const reply = nextFrame(
      conn,
      (f) => f[0] === Code.BatteryVoltage || f[0] === Code.Err || null,
      60_000,
      signal,
      () => new Error("The radio did not answer."),
    );
    try {
      await conn.sendToRadioFrame(Uint8Array.from([Cmd.GetBatteryVoltage]));
      await reply.promise;
    } finally {
      reply.cancel();
    }
  }

  /** An advert from a node we do not know yet: refresh contacts soon, once. */
  #scheduleRefresh() {
    if (this.#refreshTimer) return;
    this.#refreshTimer = setTimeout(() => {
      this.#refreshTimer = undefined;
      // One event for the whole list: a full contact list is hundreds of nodes.
      void this.discoverNodes().then(
        (nodes) => {
          if (nodes.length) this.#events.emit("nodes", nodes);
        },
        () => undefined,
      );
    }, CONTACT_REFRESH.afterMs);
    this.#refreshTimer.unref();
  }

  async disconnect(): Promise<void> {
    this.#closing = true;
    clearTimeout(this.#refreshTimer);
    const conn = this.#conn;
    this.#conn = undefined;
    await Promise.resolve(conn?.close()).catch(() => undefined);
  }

  #link(): Connection {
    if (!this.#conn) throw new OperationError("unreachable", "The radio is not connected.");
    return this.#conn;
  }

  // ---- messages --------------------------------------------------------------------------

  /** Pulls queued messages off the radio and hands CLI replies to whoever waits for them. */
  #drain(): Promise<void> {
    if (this.#draining) {
      this.#drainAgain = true;
      return this.#draining;
    }
    this.#draining = (async () => {
      do {
        this.#drainAgain = false;
        for (let i = 0; i < 50; i++) {
          const conn = this.#conn;
          if (!conn) return;
          const next = await within(ask(conn, "syncNextMessage"), 5000, () => new Error("no answer")).catch(
            () => null,
          );
          if (!next) break;
          if (next.contactMessage) this.#onMessage(next.contactMessage);
        }
      } while (this.#drainAgain);
    })().finally(() => (this.#draining = undefined));
    return this.#draining;
  }

  #onMessage(m: ContactMessage) {
    if (m.txtType !== TXT_CLI) return;
    const waiting = this.#replies.get(hex(m.pubKeyPrefix));
    if (!waiting) return;
    const tag = TAGGED.exec(m.text)?.[1];
    // A late reply to an earlier command carries that one's tag, not this one's.
    if (tag === waiting.tag) waiting.resolve(tag ? m.text.slice(tag.length + 1) : m.text);
  }

  /**
   * The tag of a CLI line, which the repeater puts in front of its reply ("ab|"). Firmware does so
   * from v1.9 on, the oldest that can be enrolled. A line sent again keeps its tag: a late reply to
   * the first try answers it too. Undefined when the line has no room for one.
   */
  #tag(id: string, command: string, again: boolean): string | undefined {
    if (command.length < 2 || Buffer.byteLength(command) + 3 > MAX_TEXT) return undefined;
    const last = this.#lastLine.get(id);
    if (again && last?.command === command) return last.tag;
    this.#tags = (this.#tags + 1) % 36 ** 2;
    const tag = this.#tags.toString(36).padStart(2, "0");
    this.#lastLine.set(id, { command, tag });
    return tag;
  }

  // ---- contacts --------------------------------------------------------------------------

  async discoverNodes(signal?: AbortSignal): Promise<DiscoveredNode[]> {
    const conn = this.#link();
    const contacts = await within(
      ask(conn, "getContacts"),
      20_000,
      () => new OperationError("timeout", "The radio did not list its contacts."),
      signal,
    );
    this.#contacts.clear();
    for (const c of contacts) this.#contacts.set(hex(c.publicKey), c);
    return contacts.map(toNode);
  }

  /** The contact for a node, adding a repeater the radio has not heard yet (e.g. a pasted key). */
  async #contact(target: string | undefined, signal: AbortSignal): Promise<Uint8Array> {
    if (!target) throw new OperationError("error", "This operation needs a target node.");
    if (!this.#contacts.has(target)) await this.discoverNodes(signal).catch(() => undefined);
    if (!this.#contacts.has(target)) {
      const key = fromHex(target);
      await within(
        this.#link().addOrUpdateContact(key, 2, 0, 0xff, new Uint8Array(64), target.slice(0, 8), 0, 0, 0),
        5000,
        () => new Error("no answer"),
        signal,
      ).catch((err: unknown) => {
        if (signal.aborted) throw err;
        // meshcore.js rejects with nothing when the radio answers with an error.
        throw new OperationError(
          "unreachable",
          err instanceof Error
            ? "The radio did not answer when asked to add this node to its contacts."
            : "The radio refused to add this node to its contacts. Its contact list may be full.",
        );
      });
      await this.discoverNodes(signal).catch(() => undefined);
    }
    return fromHex(target);
  }

  // ---- routes ----------------------------------------------------------------------------

  /**
   * The radio's own record of a contact: null when it is no contact, "unsupported" when the
   * firmware cannot look one up by key.
   */
  async #record(conn: Connection, key: Uint8Array, signal: AbortSignal) {
    const id = hex(key);
    const r = await this.#request(
      conn,
      [Cmd.GetContactByKey, ...key],
      (f) => {
        if (f[0] === Code.Err) return { c: f[1] === ERR_UNSUPPORTED ? ("unsupported" as const) : null };
        const c = parseContact(f);
        return c && c.publicKey === id ? { c } : null;
      },
      signal,
      ROUTE_READ_MS,
    );
    return r.c;
  }

  async route(target: string, signal: AbortSignal): Promise<Route | undefined> {
    const key = fromHex(target);
    const rec = await this.#record(this.#link(), key, signal);
    if (rec !== "unsupported") return rec?.route;
    await this.discoverNodes(signal);
    const c = this.#contacts.get(target);
    return c ? routeOf(c.outPathLen, c.outPath) : undefined;
  }

  async setRoute(target: string, route: Route, signal: AbortSignal): Promise<void> {
    const conn = this.#link();
    const key = await this.#contact(target, signal);
    if (route.kind === "flood") {
      await this.#set(conn, [Cmd.ResetPath, ...key], "forget its path to the repeater", signal);
    } else {
      let rec = await this.#record(conn, key, signal);
      if (rec === "unsupported") {
        const c = this.#contacts.get(target);
        rec = c ? { publicKey: target, raw: recordOf(c) } : null;
      }
      if (!rec) throw new Error("The radio has no contact for the repeater.");
      await this.#set(conn, [...withRoute(rec.raw, route)], "store the path to the repeater", signal);
    }
    const cached = this.#contacts.get(target);
    if (cached) {
      const e = encodeRoute(route);
      cached.outPathLen = e.pathLen;
      cached.outPath = e.path;
    }
  }

  // ---- requests --------------------------------------------------------------------------

  /**
   * Sends a request and waits for the radio to confirm it went out (RESP_CODE_SENT); returns the
   * radio's estimate for the reply. A companion busy on the air may not confirm in time (one that
   * also repeats traffic missed 15 s once, then sent the same login at once): when the radio still
   * answers, the request goes once more. One that does not answer fails at once. Not with `once`:
   * the caller tries again itself, or the request must not go out twice.
   */
  async #sendConfirmed(conn: Connection, send: () => Promise<void>, signal: AbortSignal, once = false) {
    for (let attempt = 0; ; attempt++) {
      const sent = this.#sent(conn, signal);
      try {
        await send();
        return await sent.promise;
      } catch (err) {
        if (once || attempt > 0 || signal.aborted || !(err instanceof Unconfirmed)) throw err;
        await this.ping(AbortSignal.any([signal, AbortSignal.timeout(10_000)])).catch(() => {
          throw err;
        });
      } finally {
        sent.cancel();
      }
    }
  }

  /** Waits for RESP_CODE_SENT after a request. */
  #sent(conn: Connection, signal: AbortSignal) {
    return nextFrame(
      conn,
      (f) => {
        if (f[0] === Code.Err) return { err: true as const, estTimeoutMs: 0 };
        const s = parseSent(f);
        return s ? { err: false as const, ...s } : null;
      },
      this.opts.sendConfirmMs,
      signal,
      // The radio itself, not the repeater, went quiet: not a reply timeout.
      () => new Unconfirmed(),
    );
  }

  #replyWindow(estTimeoutMs: number) {
    return Math.min(
      this.opts.maxReplyMs,
      Math.max(this.opts.minReplyMs, Math.round(estTimeoutMs * 1.5) + 3000),
    );
  }

  async #login(key: Uint8Array, password: string, signal: AbortSignal, once = false): Promise<LoginReply> {
    const conn = this.#link();
    const prefix = hex(key.subarray(0, 6));
    const reply = nextFrame(
      conn,
      (f) => {
        const l = parseLogin(f);
        return l && l.prefix === prefix ? l : null;
      },
      this.opts.maxReplyMs + 5000,
      signal,
    );
    try {
      const s = await this.#sendConfirmed(conn, () => conn.sendCommandSendLogin(key, password), signal, once);
      if (s.err) throw new OperationError("unreachable", "The radio refused to send the login.");
      return await within(
        reply.promise,
        this.#replyWindow(s.estTimeoutMs),
        () => new OperationError("timeout", "No reply to the login."),
        signal,
      );
    } finally {
      reply.cancel();
    }
  }

  /** A blank-password admin login, unless one succeeded recently. `once`: the caller tries again. */
  async #session(key: Uint8Array, signal: AbortSignal, force = false, once = false): Promise<void> {
    const id = hex(key);
    const last = this.#sessions.get(id);
    if (!force && last && Date.now() - last < this.opts.sessionTtlMs) return;
    this.#sessions.delete(id);
    let reply: LoginReply;
    try {
      const login = () => this.#login(key, "", signal, once);
      reply = await (once ? login() : this.#again(login));
    } catch (err) {
      if (err instanceof OperationError && err.code === "timeout")
        throw new OperationError(
          "timeout",
          "No reply to the login. The repeater may be out of range, or it may no longer trust this radio.",
        );
      throw err;
    }
    if (!reply.ok || !reply.admin) {
      const reason = reply.ok
        ? "The repeater gives this radio guest access only. Enroll the radio again with the admin password."
        : "The repeater refused this radio's login. Enroll the radio again with the admin password.";
      this.#events.emit("trust", { publicKey: id, trusted: false, reason });
      throw new OperationError("untrusted", reason);
    }
    this.#sessions.set(id, Date.now());
  }

  #nextTimestamp(id: string): number {
    const ts = Math.max(Math.floor(Date.now() / 1000), (this.#lastTs.get(id) ?? 0) + 1);
    this.#lastTs.set(id, ts);
    return ts;
  }

  /** Sends one CLI line and returns the repeater's reply text. */
  async #cliOnce(
    key: Uint8Array,
    command: string,
    signal: AbortSignal,
    attempt: number,
    { awaitReply = true, once = false, tagged = true } = {},
  ): Promise<string> {
    const conn = this.#link();
    const id = hex(key);
    const prefix = id.slice(0, 12);
    if (this.#replies.has(prefix))
      throw new OperationError("error", "Another command to this repeater is still running.");
    let resolveReply!: (text: string) => void;
    const replied = new Promise<string>((r) => (resolveReply = r));
    const tag = awaitReply && tagged ? this.#tag(id, command, attempt > 0) : undefined;
    if (awaitReply) this.#replies.set(prefix, { tag, resolve: resolveReply });
    const line = tag ? `${tag}|${command}` : command;
    try {
      // A message sent again needs a fresh timestamp, or the repeater drops it as a replay.
      const s = await this.#sendConfirmed(
        conn,
        () => conn.sendCommandSendTxtMsg(TXT_CLI, attempt, this.#nextTimestamp(id), key, line),
        signal,
        once,
      );
      if (s.err) throw new OperationError("unreachable", "The radio refused to send the command.");
      if (!awaitReply) return "sent";
      return await within(
        replied,
        this.#replyWindow(s.estTimeoutMs),
        () => new OperationError("timeout", `No reply to "${nameOf(command)}".`),
        signal,
      );
    } finally {
      if (this.#replies.get(prefix)?.resolve === resolveReply) this.#replies.delete(prefix);
    }
  }

  /**
   * One more try when a reply was lost on the air (a timeout). LoRa drops packets: on a real link
   * an enroll lost the reply to setperm or to the check login, and failed though the repeater had
   * done its part. Each step is safe to repeat; a retried message gets a fresh timestamp.
   */
  async #again<T>(run: (attempt: number) => Promise<T>): Promise<T> {
    try {
      return await run(0);
    } catch (err) {
      if (!(err instanceof OperationError) || err.code !== "timeout") throw err;
      return run(1);
    }
  }

  /**
   * CLI, tried again after a fresh login: a lost reply and an expired session look the same. With
   * `attempt` the caller does the trying. A line that must not be repeated is sent once whatever
   * happens: a repeater that is erasing itself does not reply either.
   */
  async #cli(
    key: Uint8Array,
    op: Extract<Operation, { kind: "cli" }>,
    signal: AbortSignal,
    attempt?: number,
  ): Promise<string> {
    const { command } = op;
    if (attempt !== undefined) {
      await this.#session(key, signal, attempt > 0, true);
      return this.#cliOnce(key, command, signal, attempt, { once: true });
    }
    await this.#session(key, signal);
    const once = !meshcore.repeatable(op);
    try {
      return await this.#cliOnce(key, command, signal, 0, { once });
    } catch (err) {
      if (once || !(err instanceof OperationError) || err.code !== "timeout") throw err;
      await this.#session(key, signal, true);
      return this.#cliOnce(key, command, signal, 1);
    }
  }

  async execute(
    target: string | undefined,
    op: Operation,
    signal: AbortSignal,
    opts?: ExecuteOptions,
  ): Promise<unknown> {
    const conn = this.#link();
    if (op.kind === "discover") return this.discoverNodes(signal);
    // No target: the radio itself.
    if (!target) return this.#executeOwn(conn, op, signal);
    const key = await this.#contact(target, signal);
    const attempt = opts?.attempt;
    const once = attempt !== undefined;
    switch (op.kind) {
      case "login": {
        if (op.role === "admin") {
          await this.#session(key, signal, true, once);
          return { role: "admin" };
        }
        const r = await this.#login(key, "", signal, once);
        if (!r.ok) throw new OperationError("auth", "The repeater refused a blank-password login.");
        if (r.admin) this.#sessions.set(hex(key), Date.now());
        return { role: r.admin ? "admin" : "guest" };
      }
      case "cli": {
        const reply = await this.#cli(key, op, signal, meshcore.repeatable(op) ? attempt : undefined);
        return answered(op, reply);
      }
      case "status": {
        const stats = await abortable(conn.getStatus(key, 3000), signal).catch((err: unknown) => {
          throw new OperationError(
            err === "timeout" ? "timeout" : "error",
            "No status reply from the repeater.",
          );
        });
        return {
          batteryMv: stats.batt_milli_volts,
          txQueueLen: stats.curr_tx_queue_len,
          noiseFloor: stats.noise_floor,
          lastRssi: stats.last_rssi,
          lastSnr: stats.last_snr / 4,
          packetsRecv: stats.n_packets_recv,
          packetsSent: stats.n_packets_sent,
          txAirtimeS: stats.total_air_time_secs,
          rxAirtimeS: stats.total_rx_air_time_secs ?? undefined,
          uptimeS: stats.total_up_time_secs,
          sentFlood: stats.n_sent_flood,
          sentDirect: stats.n_sent_direct,
          recvFlood: stats.n_recv_flood,
          recvDirect: stats.n_recv_direct,
          // Older firmware leaves it out of the reply.
          recvErrors: stats.n_recv_errors ?? undefined,
          errEvents: stats.err_events,
          directDups: stats.n_direct_dups,
          floodDups: stats.n_flood_dups,
        };
      }
      case "telemetry": {
        const t = await abortable(conn.getTelemetry(key, 3000), signal).catch((err: unknown) => {
          throw new OperationError(
            err === "timeout" ? "timeout" : "error",
            "No telemetry reply from the repeater.",
          );
        });
        return {
          lpp: CayenneLpp.parse(t.lppSensorData).map((s) => ({
            ...s,
            type: LPP_NAMES[s.type] ?? String(s.type),
          })),
        };
      }
      case "neighbours":
        return this.#neighbours(key, op, signal);
      case "reboot":
        await this.#session(key, signal);
        await this.#cliOnce(key, "reboot", signal, 0, { awaitReply: false, once: true });
        this.#sessions.delete(hex(key));
        return "sent";
      case "enrol":
        return this.#enrol(key, opts?.secret, signal, once);
    }
  }

  // ---- the radio itself -------------------------------------------------------------------

  /**
   * Runs an operation on the radio itself, which answers over its link: nothing goes on the air, and
   * no login is needed.
   */
  async #executeOwn(conn: Connection, op: Operation, signal: AbortSignal): Promise<unknown> {
    switch (op.kind) {
      case "cli":
        return answered(op, await this.#ownLine(conn, op.command, signal));
      case "status": {
        const stats: Record<string, number> = {};
        for (const kind of Object.values(Stats))
          Object.assign(
            stats,
            await this.#request(
              conn,
              [Cmd.GetStats, kind],
              (f) => parseStats(f, kind) ?? (f[0] === Code.Err ? {} : null),
              signal,
            ).catch(noAnswer(signal)),
          );
        if (!Object.keys(stats).length)
          throw new OperationError("unsupported", "This radio's firmware keeps no stats of itself.");
        return stats;
      }
      case "reboot":
        await conn.sendToRadioFrame(Uint8Array.from([Cmd.Reboot, ...Buffer.from("reboot")]));
        // A USB port of the radio's own closes with it. One behind a serial chip stays open and goes
        // quiet, so close it: what the radio says of itself is read again once it is back.
        setTimeout(() => this.#dropped(conn, new Error("The radio is restarting.")), RESTART_MS).unref();
        return "sent";
      case "update": {
        // It looks once more before it answers.
        const reply = await this.#ownLine(conn, "ota update", signal, UPDATE_LINE_MS);
        const refused = updateRefusal(reply);
        if (refused) throw new OperationError("error", refused);
        // It does nothing else while it installs, and then restarts: the link is of no more use.
        setTimeout(
          () => this.#dropped(conn, new Error("The radio is installing firmware.")),
          UPDATE_MS,
        ).unref();
        return reply;
      }
      default:
        throw new OperationError("error", "This operation needs a target node.");
    }
  }

  /**
   * Runs one line in the radio's own CLI. The line carries a tag, which comes back in front of the
   * reply: a late reply to an earlier line is not taken for this one's.
   */
  async #ownLine(conn: Connection, command: string, signal?: AbortSignal, ms = OWN_LINE_MS): Promise<string> {
    this.#tags = (this.#tags + 1) % 36 ** 2;
    const tag = `${this.#tags.toString(36).padStart(2, "0")}|`;
    const reply = await this.#request(
      conn,
      [Cmd.RunCli, ...Buffer.from(tag + command)],
      (f) => {
        if (f[0] === Code.Err) return { refused: true as const };
        if (f[0] !== Code.CliReply) return null;
        const text = new TextDecoder().decode(f.subarray(1));
        if (text.startsWith(tag)) return { text: text.slice(tag.length) };
        return TAGGED.test(text) ? null : { text }; // a line it could not read is refused without the tag
      },
      signal,
      ms,
    ).catch(noAnswer(signal, `The radio did not answer "${nameOf(command)}".`));
    if ("refused" in reply)
      throw new OperationError("unsupported", "This radio's firmware takes no commands over its link.");
    return reply.text;
  }

  // ---- neighbors ------------------------------------------------------------------------

  /**
   * Keeps every binary response the radio pushes while a page is asked for, so a late reply to an
   * earlier try still answers it (LoRa replies can arrive after the wait for them ended), and one
   * that arrives in the same chunk as its SENT is not missed.
   */
  #binaryReplies(conn: Connection) {
    const seen = new Map<number, Uint8Array>();
    let wake: (() => void) | undefined;
    const onRx = (raw: Frame | number[]) => {
      const r = parseBinaryResponse(raw instanceof Uint8Array ? raw : Uint8Array.from(raw));
      if (!r) return;
      seen.set(r.tag, Uint8Array.from(r.data));
      wake?.();
    };
    conn.on("rx", onRx);
    const take = (tags: Set<number>) => {
      for (const t of tags) {
        const d = seen.get(t);
        if (d) return d;
      }
      return undefined;
    };
    return {
      /** Resolves with the reply to any of `tags`, which may grow while it waits. */
      wait(tags: Set<number>, ms: number, signal: AbortSignal): Promise<Uint8Array> {
        const found = new Promise<Uint8Array>((resolve) => {
          const check = () => {
            const d = take(tags);
            if (d) {
              wake = undefined;
              resolve(d);
            }
          };
          wake = check;
          check();
        });
        return within(
          found,
          ms,
          () => new OperationError("timeout", "No reply to the neighbors request."),
          signal,
        );
      },
      close() {
        wake = undefined;
        conn.off("rx", onRx);
      },
    };
  }

  /**
   * One page of the neighbor table, tried up to PAGE_TRIES times after no reply. Before a try
   * again the login is renewed: a lost reply and an expired session look the same.
   */
  async #neighboursPage(
    key: Uint8Array,
    offset: number,
    count: number,
    prefixBytes: number,
    signal: AbortSignal,
  ): Promise<NeighboursPage> {
    const conn = this.#link();
    const replies = this.#binaryReplies(conn);
    const tags = new Set<number>();
    const read = (data: Uint8Array) => {
      const page = parseNeighbours(data, prefixBytes);
      if (!page)
        throw new OperationError("error", "The repeater sent a neighbors reply that could not be read.");
      return page;
    };
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          if (attempt > 0) await this.#session(key, signal, true);
          const req = neighboursRequest(count, offset, prefixBytes, Math.floor(Math.random() * 2 ** 32));
          const s = await this.#sendConfirmed(
            conn,
            () => conn.sendCommandSendBinaryReq(key, req),
            signal,
            true,
          );
          if (s.err)
            throw new OperationError("unreachable", "The radio refused to send the neighbors request.");
          tags.add(s.tag);
          return read(await replies.wait(tags, this.#replyWindow(s.estTimeoutMs), signal));
        } catch (err) {
          const again =
            !signal.aborted &&
            attempt + 1 < PAGE_TRIES &&
            err instanceof OperationError &&
            (err.code === "timeout" || err.code === "unreachable");
          if (!again) throw err;
          // A reply to an earlier try may still arrive while we wait to ask again.
          const late = await replies.wait(tags, this.opts.pageRetryDelayMs, signal).catch(() => undefined);
          if (late) return read(late);
        }
      }
    } finally {
      replies.close();
    }
  }

  /**
   * Reads the neighbor table page by page, newest first. A page that gets no reply after its tries
   * ends the walk with what was read (`complete: false`), so the server can resume from there; the
   * step fails only when nothing was read. A neighbor heard again during the walk moves to the
   * front and shifts the rest, so a walk from the start that comes out short reads once more.
   */
  async #neighbours(
    key: Uint8Array,
    op: Extract<Operation, { kind: "neighbours" }>,
    signal: AbortSignal,
  ): Promise<NeighboursResult> {
    const pageSize = op.pageSize ?? 8;
    const prefixBytes = op.prefixBytes ?? 4;
    const start = op.offset ?? 0;
    await this.#session(key, signal);
    const rows = new Map<string, NeighbourRow>();
    const merge = (page: NeighbourRow[]) => {
      for (const r of page) {
        const had = rows.get(r.prefix);
        if (!had || r.heardSecsAgo < had.heardSecsAgo) rows.set(r.prefix, r);
      }
    };
    let total = 0;
    let pages = 0;
    let offset = start;
    let reread = false;
    const result = (extra: Partial<NeighboursResult> = {}): NeighboursResult => ({
      total,
      offset: start,
      rows: [...rows.values()].slice(0, MAX_NEIGHBOURS),
      complete: true,
      pages,
      source: "binary",
      ...extra,
    });
    while (pages < MAX_PAGES && rows.size < MAX_NEIGHBOURS) {
      let page;
      try {
        page = await this.#neighboursPage(key, offset, pageSize, prefixBytes, signal);
      } catch (err) {
        if (pages === 0) throw err;
        // Out of time (or canceled) part-way: the pages read still go back, to be resumed.
        if (signal.aborted)
          return result({
            complete: false,
            stoppedCode: "timeout",
            stoppedError: "The read ran out of time.",
          });
        if (!(err instanceof OperationError)) throw err;
        return result({ complete: false, stoppedCode: err.code, stoppedError: err.message.slice(0, 200) });
      }
      pages++;
      total = page.total;
      merge(page.rows);
      offset += page.rows.length;
      if (page.rows.length > 0 && offset < page.total) continue;
      if (start === 0 && !reread && rows.size < page.total) {
        reread = true;
        offset = 0;
        continue;
      }
      break;
    }
    return result();
  }

  /**
   * Makes the repeater trust this radio: admin login with the password, record this radio's key in
   * the repeater's access list, then confirm a blank-password login gets admin rights. The
   * password lives only in this call.
   */
  async #enrol(key: Uint8Array, secret: string | undefined, signal: AbortSignal, once: boolean) {
    const id = hex(key);
    if (!secret)
      throw new OperationError("auth", "The admin password did not reach the edge. Enter it again.");
    let login: LoginReply;
    try {
      const password = secret;
      login = await this.#again(() => this.#login(key, password, signal, once));
    } catch (err) {
      if (err instanceof OperationError && err.code === "timeout")
        throw new OperationError(
          "timeout",
          "No reply to the admin login. Check the password (a repeater ignores a wrong one) and that the repeater is in range.",
        );
      throw err;
    }
    secret = undefined;
    if (!login.ok) throw new OperationError("auth", "The repeater refused the admin password.");
    if (!login.admin)
      throw new OperationError(
        "auth",
        "That password gave guest access. Enter the repeater's admin password.",
      );
    this.#sessions.set(id, Date.now());

    // Without a tag: firmware too old to be enrolled may not know them, and has to say so.
    const ver = await this.#again((attempt) =>
      this.#cliOnce(key, "ver", signal, attempt, { once, tagged: false }),
    );
    const firmware = firmwareFromVer(ver);
    const check = meshcore.checkFirmware("node", firmware);
    if (!check.ok) throw new OperationError("unsupported", check.message);

    // Older builds may not know setperm; the admin login itself may already have saved the radio.
    // The blank-password login below is what decides.
    const setperm = await this.#again((attempt) =>
      this.#cliOnce(key, `setperm ${this.#selfKey} ${ACL_ADMIN}`, signal, attempt, { once }),
    ).catch((err: Error) => err.message);

    this.#sessions.delete(id);
    const verify = await this.#again(() => this.#login(key, "", signal, once)).catch(() => null);
    if (!verify?.ok || !verify.admin) {
      throw new OperationError(
        "untrusted",
        `The repeater did not keep this radio as an admin client (setperm answered "${setperm.slice(0, 80)}").`,
      );
    }
    this.#sessions.set(id, Date.now());
    this.#events.emit("trust", { publicKey: id, trusted: true, ...(firmware ? { firmware } : {}) });
    return {
      role: "admin",
      ...(firmware ? { firmware } : {}),
      ...(check.warning ? { warning: check.warning } : {}),
    };
  }
}

/**
 * A contact lookup is local to the radio, but a radio still sending a request may not answer it
 * at once: a real one took 8 s to confirm a send.
 */
const ROUTE_READ_MS = 8000;

/** The companion protocol from which a radio may run CLI commands on itself. */
const CLI_PROTOCOL = 14;
/** The companion protocol the edge says it speaks: what meshcore.js says when it connects. */
const APP_PROTOCOL = 3;
/** How long the radio may take to run a line itself. Some write to flash, or start hardware. */
const OWN_LINE_MS = 10_000;
/** How long after asking the radio to restart its link is closed: the request is out by then. */
const RESTART_MS = 500;
/** `ota update` fetches the list of builds first. */
const UPDATE_LINE_MS = 40_000;
/** By then a radio that takes an update has stopped answering. */
const UPDATE_MS = 10_000;

/** What a CLI line came to: its reply, or the error the reply is. */
function answered(op: Extract<Operation, { kind: "cli" }>, reply: string): string {
  const kind = classifyReply(reply);
  // A reply that repeats a password goes no further than this: not to the log or the outbox.
  const shown = meshcore.redactResult(op, { index: 0, ok: true, data: reply, durationMs: 0 }).data as string;
  if (kind !== "ok") throw new OperationError(kind, shown.slice(0, 300));
  return shown;
}

/** The radio itself did not answer: a timeout, unless the command was stopped or its link failed. */
const noAnswer =
  (signal?: AbortSignal, message = "The radio did not answer.") =>
  (err: unknown): never => {
    if (signal?.aborted || err instanceof OperationError) throw err;
    throw new OperationError("timeout", message);
  };

/** The most text one message carries (MAX_TEXT_LEN in the firmware). */
const MAX_TEXT = 160;
/** A CLI reply with the tag of the line it answers. */
const TAGGED = /^([0-9a-z]{2})\|/;

/** A CLI line in an error: its first two words, never a password. */
function nameOf(command: string): string {
  const shown = meshcore.redact({ kind: "cli", command });
  return (shown.kind === "cli" ? shown.command : command).trim().split(/\s+/).slice(0, 2).join(" ");
}

/** The radio did not confirm it sent a request. */
class Unconfirmed extends OperationError {
  constructor() {
    super("unreachable", "The radio did not confirm it sent the request.");
  }
}

/** ERR_CODE_UNSUPPORTED_CMD: the firmware does not know the command. */
const ERR_UNSUPPORTED = 1;

/** A contact record (RESP_CODE_CONTACT layout) built from meshcore.js's parsed contact. */
function recordOf(c: Contact): Uint8Array {
  const f = new Uint8Array(CONTACT.size);
  const v = new DataView(f.buffer);
  f[0] = Code.Contact;
  f.set(c.publicKey.subarray(0, 32), CONTACT.key);
  f[33] = c.type;
  f[34] = c.flags;
  f[CONTACT.pathLen] = c.outPathLen & 0xff;
  f.set(c.outPath.subarray(0, 64), CONTACT.path);
  f.set(new TextEncoder().encode(c.advName).subarray(0, 31), 100);
  v.setUint32(132, c.lastAdvert >>> 0, true);
  v.setInt32(136, c.advLat | 0, true);
  v.setInt32(140, c.advLon | 0, true);
  v.setUint32(144, c.lastMod >>> 0, true);
  return f;
}

/** Atalaya's contact policy for companions: add repeaters only; when full, replace the oldest. */
const CONTACT_POLICY = AutoAdd.Repeater | AutoAdd.OverwriteOldest;
const TYPE_BITS: [number, DiscoveredNode["type"]][] = [
  [AutoAdd.Chat, "companion"],
  [AutoAdd.Repeater, "repeater"],
  [AutoAdd.Room, "room"],
  [AutoAdd.Sensor, "sensor"],
];
const ALL_TYPES = TYPE_BITS.map(([, t]) => t);

/** What a radio adds by itself: every type unless in manual-add mode, then those with their bit. */
function contactsOf(manualAdd: number, bits: number): Pick<RadioContacts, "autoAdd" | "overwriteOldest"> {
  return {
    autoAdd: manualAdd & 1 ? TYPE_BITS.filter(([b]) => bits & b).map(([, t]) => t) : ALL_TYPES,
    overwriteOldest: (bits & AutoAdd.OverwriteOldest) !== 0,
  };
}

export function createMeshcoreFactory(options: MeshcoreOptions): RuntimeFactory {
  const opts: Required<MeshcoreOptions> = {
    selfInfoTimeoutMs: 8000,
    sessionTtlMs: 10 * 60_000,
    minReplyMs: 8000,
    maxReplyMs: 30_000,
    sendConfirmMs: 15_000,
    pageRetryDelayMs: STEP_RETRY.delayMs,
    ...options,
  };
  return {
    async probe(transport, signal) {
      const radio = new MeshcoreRadio(transport, opts);
      try {
        return await radio.connect(signal, { probe: true });
      } finally {
        await radio.disconnect();
      }
    },
    create(transport) {
      return new MeshcoreRadio(transport, opts);
    },
  };
}

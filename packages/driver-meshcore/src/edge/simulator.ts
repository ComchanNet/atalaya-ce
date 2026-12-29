// A simulated MeshCore companion radio and the repeaters it hears, speaking the companion frame
// protocol. The real MeshCore runtime drives it, so development and tests exercise the same code as
// real radios. The same seed always yields the same identities.
//
// Simulated repeaters accept the admin password "password" (the MeshCore default), keep an access
// list, allow read-only logins, and answer the CLI in MeshCore's style. The last of three or more
// runs firmware v1.8.2, which Atalaya refuses, to show the upgrade path.
import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Connection } from "@liamcottle/meshcore.js";
import type { Route, TransportConfig } from "@atalaya/protocol";
import { BinaryReq, Cmd, Code, CONTACT, encodeRoute, hex, routeOf, Stats, TXT_CLI } from "./frames";
import { cloneRegions, regionCli, seedRegions, type SimRegions } from "./sim-regions";
import { OWN_FRAMES, TRANSPORT_ERROR, TRANSPORT_OPEN } from "./transports";

type Sim = Extract<TransportConfig, { kind: "simulated" }>;

export const SIM_ADMIN_PASSWORD = "password";
const GUEST_PASSWORD = "hello";

const PLACES = [
  "Hilltop",
  "Water Tower",
  "Ridge",
  "Harbor",
  "Mill",
  "Lighthouse",
  "Quarry",
  "Orchard",
  "Summit",
  "Bridge",
];

/** Prints a number as the firmware does: a 32-bit float, cut after 7 decimals. */
const ftoa = (n: number) => (Math.trunc(Math.fround(n) * 1e7) / 1e7).toFixed(7).replace(/(\.\d+?)0+$/, "$1");

const digest = (text: string) => createHash("sha256").update(text).digest();

interface SimRepeater {
  key: Buffer;
  firmware: string;
  /** What `board` answers. Board-only settings are in `config` only on boards that have them. */
  board: string;
  config: Record<string, string>;
  /** Set with `powersaving`, which `get` and `set` do not know. */
  powerSaving: boolean;
  /** Client public key (hex) → ACL permissions. Survives reboots, like the repeater's flash. */
  acl: Record<string, number>;
  /** Client public key (hex) → rights for this power cycle. */
  sessions: Map<string, number>;
  lastTs: Map<string, number>;
  bootedAt: number;
  /** How the mesh reaches it: see `setSimulatedNetwork`. */
  net: SimNetwork;
  /** Region scopes as they are now, and as `region save` last stored them (what a reboot loads). */
  regions: SimRegions;
  regionsSaved: SimRegions;
  /** Nodes it hears directly, as its neighbor table holds them. */
  neighbours: SimNeighbour[];
}

interface SimNeighbour {
  key: Buffer;
  /** When it was last heard (ms). */
  heardAt: number;
  /** SNR × 4, as the firmware keeps it. */
  snr4: number;
}

/** The data a neighbors reply may carry: what fits in one packet (14 rows of 4-byte prefixes). */
const NEIGHBOURS_REPLY_BYTES = 130;

/**
 * The mesh between the companion and one repeater. Paths are hex, one byte per hop: a relay's
 * first hash byte stands for it, whatever hash size a packet uses.
 */
export interface SimNetwork {
  /** The path a flooded reply teaches the radio. */
  floodPath: string;
  /** Paths a direct message arrives by. */
  working: string[];
  /** Floods do not get through either (the repeater is off the air). */
  down?: boolean;
}

const INSTALL_STEP_MS = 150;

interface World {
  radioKey: Buffer;
  /** What the companion says it runs. */
  firmware: string;
  /** Newer firmware it finds for itself. Undefined: firmware that does not look. */
  newer?: string;
  /** What the companion's own CLI gets and sets. The path hash size is in `prefs`. */
  config: Record<string, string>;
  bootedAt: number;
  repeaters: SimRepeater[];
  /** The companion's own settings, kept like its flash. Fresh radios add every advert. */
  prefs: { manualAdd: number; autoAdd: number; maxHops: number; pathHashMode: number };
  /** The companion's stored path to each repeater (hex key); none means flood. */
  paths: Map<string, Route>;
  /** Open connections to this radio, for `simulateAdvert`. */
  open: Set<SimulatedCompanion>;
  /** "quiet": like some firmware forks, answers SIGN_START and then nothing. */
  signing: "ok" | "quiet";
  /** Signing sessions started, for tests. */
  signStarts: number;
  /** Tests: the radio keeps its links open but answers nothing, as a wedged companion does. */
  mute: boolean;
  /** Tests: the radio refuses new contacts, as one with a full contact list does. */
  contactsFull: boolean;
}

const worlds = new Map<string, World>();
let stateDir: string | undefined;

/** Keeps simulated repeaters' access lists and settings across edge restarts (their "flash"). */
export function configureSimulator(opts: { stateDir?: string }) {
  stateDir = opts.stateDir;
}

function stateFile(seed: string) {
  return stateDir ? join(stateDir, `simulated-${seed.replace(/[^A-Za-z0-9_-]/g, "_")}.json`) : undefined;
}

function world(t: Sim): World {
  const id = `${t.seed}:${t.repeaters}`;
  const existing = worlds.get(id);
  if (existing) return existing;
  const saved = (() => {
    const f = stateFile(t.seed);
    if (!f) return {};
    try {
      return JSON.parse(readFileSync(f, "utf8")) as Record<
        string,
        {
          acl: Record<string, number>;
          config: Record<string, string>;
          powerSaving?: boolean;
          regions?: SimRegions;
        }
      >;
    } catch {
      return {};
    }
  })();
  const repeaters = Array.from({ length: t.repeaters }, (_, i): SimRepeater => {
    const key = digest(`repeater:${t.seed}:${i + 1}`);
    const name = `${PLACES[i % PLACES.length]}${i >= PLACES.length ? ` ${Math.floor(i / PLACES.length) + 1}` : ""}`;
    const old = t.repeaters >= 3 && i === t.repeaters - 1;
    const keep = saved[key.toString("hex")];
    // Every other repeater is a neighbor; the rest are one relay away.
    const floodPath = i % 2 === 0 ? "" : digest(`relay:${t.seed}:${i}`).subarray(0, 1).toString("hex");
    // The first is a Heltec V4.3, whose RF front end has a switchable LNA.
    const heltec = i === 0;
    return {
      key,
      firmware: old ? "v1.8.2" : "v1.19.0",
      board: heltec ? "Heltec V4.3 OLED" : "Simulated repeater",
      config: {
        name,
        lat: (37.77 + i * 0.013).toFixed(6),
        lon: (-122.42 + i * 0.017).toFixed(6),
        radio: "910.525,62.5,7,5",
        tx: "22",
        repeat: "on",
        "advert.interval": "60",
        "flood.advert.interval": "12",
        "flood.max": "64",
        af: "1.0",
        rxdelay: "0.0",
        txdelay: "0.5",
        "direct.txdelay": "0.3",
        "allow.read.only": "on",
        "path.hash.mode": "0",
        "radio.rxgain": "on",
        ...(heltec ? { "radio.fem.rxgain": "off" } : {}),
        "guest.password": GUEST_PASSWORD,
        ...keep?.config,
      },
      powerSaving: keep?.powerSaving ?? false,
      acl: keep?.acl ?? {},
      sessions: new Map(),
      lastTs: new Map(),
      bootedAt: Date.now() - (i + 2) * 86_400_000,
      net: { floodPath, working: [floodPath] },
      regions: cloneRegions(keep?.regions ?? seedRegions()),
      regionsSaved: cloneRegions(keep?.regions ?? seedRegions()),
      neighbours: [],
    };
  });
  // Each repeater hears the others, and some nodes the radio has no contact for: the first hears
  // enough of them that its table takes several pages.
  const now = Date.now();
  repeaters.forEach((r, i) => {
    const heard = (key: Buffer, tag: string): SimNeighbour => {
      const d = digest(`heard:${t.seed}:${i}:${tag}`);
      return { key, heardAt: now - (60 + (d.readUInt32BE(0) % 172_800)) * 1000, snr4: (d[4]! % 88) - 40 };
    };
    const others = repeaters.filter((o) => o !== r).map((o, k) => heard(o.key, `r${k}`));
    const unknown = Array.from({ length: i === 0 ? 16 : 2 }, (_, k) =>
      heard(digest(`neighbour:${t.seed}:${i}:${k}`), `u${k}`),
    );
    r.neighbours = [...others, ...unknown];
  });
  const w: World = {
    radioKey: digest(`radio:${t.seed}`),
    firmware: "v1.19.0",
    config: {
      name: `Sim ${t.seed}`,
      radio: "910.525,62.5,7,5",
      tx: "22",
      "radio.rxgain": "on",
      af: "1.0",
      "int.thresh": "0",
      cad: "off",
    },
    bootedAt: Date.now() - 3 * 3_600_000,
    repeaters,
    prefs: { manualAdd: 0, autoAdd: 0, maxHops: 0, pathHashMode: 0 },
    paths: new Map(),
    open: new Set(),
    signing: "ok",
    signStarts: 0,
    mute: false,
    contactsFull: false,
  };
  worlds.set(id, w);
  return w;
}

function save(t: Sim, w: World) {
  const f = stateFile(t.seed);
  if (!f) return;
  try {
    mkdirSync(stateDir!, { recursive: true });
    const out = Object.fromEntries(
      w.repeaters.map((r) => [
        r.key.toString("hex"),
        { acl: r.acl, config: r.config, powerSaving: r.powerSaving, regions: r.regionsSaved },
      ]),
    );
    writeFileSync(f, JSON.stringify(out));
  } catch {
    // best effort: the simulation still works in memory
  }
}

// ---- frame building ----------------------------------------------------------------------

class Out {
  readonly #parts: Buffer[] = [];
  u8(n: number) {
    this.#parts.push(Buffer.from([n & 0xff]));
    return this;
  }
  i8(n: number) {
    const b = Buffer.alloc(1);
    b.writeInt8(n);
    this.#parts.push(b);
    return this;
  }
  u16(n: number) {
    const b = Buffer.alloc(2);
    b.writeUInt16LE(n);
    this.#parts.push(b);
    return this;
  }
  i16(n: number) {
    const b = Buffer.alloc(2);
    b.writeInt16LE(n);
    this.#parts.push(b);
    return this;
  }
  u32(n: number) {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n >>> 0);
    this.#parts.push(b);
    return this;
  }
  i32(n: number) {
    const b = Buffer.alloc(4);
    b.writeInt32LE(n | 0);
    this.#parts.push(b);
    return this;
  }
  bytes(b: Uint8Array) {
    this.#parts.push(Buffer.from(b));
    return this;
  }
  fixed(text: string, len: number) {
    const b = Buffer.alloc(len);
    b.write(text.slice(0, len - 1));
    this.#parts.push(b);
    return this;
  }
  str(text: string) {
    this.#parts.push(Buffer.from(text));
    return this;
  }
  done() {
    return new Uint8Array(Buffer.concat(this.#parts));
  }
}

function contactFrame(code: number, r: SimRepeater, now: number, route: Route = { kind: "flood" }) {
  const { pathLen, path } = encodeRoute(route);
  return new Out()
    .u8(code)
    .bytes(r.key)
    .u8(2)
    .u8(0)
    .u8(pathLen)
    .bytes(path)
    .fixed(r.config.name ?? "", 32)
    .u32(Math.floor(now / 1000) - 120)
    .i32(Math.round(Number(r.config.lat) * 1e6))
    .i32(Math.round(Number(r.config.lon) * 1e6))
    .u32(Math.floor(now / 1000))
    .done();
}

/** A path's relays, by their first hash byte. */
function relays(route: Extract<Route, { kind: "direct" }>): string {
  const w = route.hashSize * 2;
  return Array.from({ length: route.path.length / w }, (_, i) => route.path.slice(i * w, i * w + 2)).join("");
}

/** A path of one-byte relay ids, as hashes of `size` bytes: each relay's longer hash is stable. */
function atSize(path: string, size: number): string {
  return (path.match(/../g) ?? [])
    .map(
      (h) =>
        h +
        digest(`relay-hash:${h}`)
          .subarray(0, size - 1)
          .toString("hex"),
    )
    .join("");
}

/** Small, stable variation so readings look alive. */
function wobble(seed: Buffer, period: number, amplitude: number): number {
  const phase = (seed.readUInt16BE(0) % 1000) / 1000;
  return Math.sin((Date.now() / period + phase) * 2 * Math.PI) * amplitude;
}

// ---- the companion radio -----------------------------------------------------------------

export class SimulatedCompanion extends Connection {
  override onFrameReceived(frame: Uint8Array | number[]): void {
    if (OWN_FRAMES.has(frame[0] ?? -1)) return void this.emit("rx", frame);
    super.onFrameReceived(frame);
  }

  readonly #world: World;
  readonly #inbox: Uint8Array[] = [];
  readonly #timers = new Set<NodeJS.Timeout>();
  #open = false;
  #advertTimer: NodeJS.Timeout | undefined;
  /** The data of an open signing session. */
  #signing: Buffer[] | undefined;

  constructor(
    private readonly t: Sim,
    /**
     * Tests: how long the radio takes to confirm a send, as a slow real companion does; and replies
     * lost on the air, once each: a CLI command's first word, "admin-login", or "login" (blank password);
     * "sent", a send the radio makes but never confirms; and firmware without the auto-add config
     * (legacyContacts) or without a CLI for whoever holds the link (legacyCli).
     */
    private readonly timing: {
      sentDelayMs?: number;
      lose?: string[];
      legacyContacts?: boolean;
      legacyCli?: boolean;
      /** How late a "neighbours-late" reply arrives. */
      lateMs?: number;
      /** Extra delay (ms) of one reply to a CLI command, by its first word. */
      delay?: Record<string, number>;
      /** Called for each neighbors request that reaches a repeater. */
      onNeighbours?: (repeater: string, offset: number) => void;
    } = {},
  ) {
    super();
    this.#world = world(t);
  }

  override async connect(): Promise<void> {
    this.#later(150, () => {
      if (this.t.failAt === "open")
        return this.emit(TRANSPORT_ERROR, new Error("Simulated radio refused to open"));
      this.#open = true;
      this.#world.open.add(this);
      this.emit(TRANSPORT_OPEN);
      void this.onConnected();
      // A repeater adverts now and then.
      this.#advertTimer = setInterval(() => {
        const r = this.#world.repeaters[Math.floor(Math.random() * this.#world.repeaters.length)];
        // Already a contact: the radio pushes only its key (PushNewAdvert is for one not added).
        if (r) this.advertFrom(r.key);
      }, 45_000);
      this.#advertTimer.unref();
    });
  }

  override async close(): Promise<void> {
    if (!this.#open) return;
    this.#open = false;
    this.#world.open.delete(this);
    clearInterval(this.#advertTimer);
    for (const t of this.#timers) clearTimeout(t);
    this.#timers.clear();
    this.onDisconnected();
  }

  #later(ms: number, fn: () => void) {
    const t = setTimeout(() => {
      this.#timers.delete(t);
      fn();
    }, ms);
    t.unref();
    this.#timers.add(t);
  }

  /** An advert heard from `key`, pushed as the radio does for a contact (its key only). */
  advertFrom(key: Buffer) {
    this.#heard(advertPacket(key, this.#world.repeaters.find((r) => r.key.equals(key))?.config.name));
    this.#push(new Out().u8(Code.PushAdvert).bytes(key).done());
  }

  /** The RX log line the radio pushes for every packet it hears. */
  #heard(raw: Buffer) {
    this.#push(
      new Out()
        .u8(Code.PushLogRxData)
        .i8(Math.round(6.5 * 4))
        .i8(-92)
        .bytes(raw)
        .done(),
    );
  }

  #push(frame: Uint8Array, ms = 5) {
    this.#later(ms, () => {
      if (this.#open) this.onFrameReceived(frame);
    });
  }

  #air() {
    return 150 + Math.round(Math.random() * 350);
  }

  /** The expected ack of the last send: a binary request's reply carries it as its tag. */
  #tag = 0;

  #sent(flood = true, estTimeoutMs = 2500) {
    this.#tag = (this.#tag + 0x9e3779b1) >>> 0;
    if (this.#lost("sent")) return;
    this.#push(
      new Out()
        .u8(Code.Sent)
        .u8(flood ? 1 : 0)
        .u32(this.#tag)
        .u32(estTimeoutMs)
        .done(),
      this.timing.sentDelayMs,
    );
  }

  /**
   * Sends a request to a repeater the way the companion would: direct along its stored path, or
   * flood without one. Reports RESP_CODE_SENT and whether the request arrives. The reply to a
   * flood teaches the radio the network's path, as a real one learns it (`learn`, called once the
   * reply is on its way).
   */
  #route(r: SimRepeater | undefined): { arrives: boolean; learn: () => void } {
    const id = r ? r.key.toString("hex") : "";
    const route = this.#world.paths.get(id) ?? { kind: "flood" };
    this.#sent(route.kind === "flood");
    if (!r) return { arrives: false, learn: () => undefined };
    if (route.kind === "direct")
      return { arrives: r.net.working.includes(relays(route)), learn: () => undefined };
    // A flood carries hashes of the size the radio is set to, and so does the path it teaches.
    const hashSize = this.#world.prefs.pathHashMode + 1;
    return {
      arrives: !r.net.down,
      learn: () => {
        this.#world.paths.set(id, { kind: "direct", path: atSize(r.net.floodPath, hashSize), hashSize });
        this.#push(new Out().u8(Code.PushPathUpdated).bytes(r.key).done());
      },
    };
  }

  /** Whether this reply is lost on the air (each listed kind once). */
  #lost(kind: string): boolean {
    const i = this.timing.lose?.indexOf(kind) ?? -1;
    if (i < 0) return false;
    this.timing.lose!.splice(i, 1);
    return true;
  }

  #repeater(prefixOrKey: Uint8Array) {
    const p = Buffer.from(prefixOrKey.subarray(0, 6));
    return this.#world.repeaters.find((r) => r.key.subarray(0, 6).equals(p));
  }

  override async sendToRadioFrame(data: Uint8Array): Promise<void> {
    if (!this.#open) throw new Error("simulated radio is closed");
    this.emit("tx", data);
    const f = Buffer.from(data);
    const w = this.#world;
    if (w.mute) return;
    switch (f[0]) {
      case Cmd.DeviceQuery:
        return this.#push(
          new Out()
            .u8(Code.DeviceInfo)
            .i8(this.timing.legacyCli ? 10 : 14)
            .u8(175)
            .u8(8)
            .u32(0)
            .fixed("01-Dec-2026", 12)
            .fixed("Simulated companion", 40)
            .fixed(this.timing.legacyCli ? "v1.14.0" : w.firmware, 20)
            .u8(0)
            .u8(w.prefs.pathHashMode)
            .done(),
        );
      case Cmd.AppStart: {
        if (this.t.failAt === "self_info") return; // never answers: the probe times out at self_info
        const [freq = 0, bw = 0, sf = 0, cr = 0] = w.config.radio!.split(",").map(Number);
        return this.#push(
          new Out()
            .u8(Code.SelfInfo)
            .u8(1)
            .u8(Number(w.config.tx))
            .u8(22)
            .bytes(w.radioKey)
            .i32(0)
            .i32(0)
            .bytes(new Uint8Array(3))
            .u8(w.prefs.manualAdd)
            .u32(Math.round(freq * 1000))
            .u32(Math.round(bw * 1000))
            .u8(sf)
            .u8(cr)
            .str(w.config.name!)
            .done(),
        );
      }
      case Cmd.RunCli: {
        if (this.timing.legacyCli) return this.#push(new Out().u8(Code.Err).u8(1).done());
        const line = f.subarray(1).toString();
        // As in a repeater, an optional "ab|" in front of the line comes back in front of the reply.
        const tag = line.length > 4 && line[2] === "|" ? line.slice(0, 3) : "";
        const command = line.slice(tag.length);
        const reply = this.#ownCli(command);
        const verb = command.split(/\s+/)[0]!;
        if (reply === null || this.#lost(`own ${verb}`)) return;
        const extra = this.timing.delay?.[`own ${verb}`] ?? 0;
        delete this.timing.delay?.[`own ${verb}`];
        return this.#push(
          new Out()
            .u8(Code.CliReply)
            .str(tag + reply)
            .done(),
          5 + extra,
        );
      }
      case Cmd.GetStats:
        return this.#push(this.#ownStats(f[1]) ?? new Out().u8(Code.Err).u8(6).done());
      case Cmd.Reboot:
        return this.#restart();
      case Cmd.SetOtherParams:
        w.prefs.manualAdd = f[1] ?? 0;
        return this.#push(new Out().u8(Code.Ok).done());
      case Cmd.SetAutoAddConfig:
        if (this.timing.legacyContacts) return this.#push(new Out().u8(Code.Err).u8(1).done());
        w.prefs.autoAdd = f[1] ?? 0;
        if (f.length >= 3) w.prefs.maxHops = Math.min(f[2]!, 64);
        return this.#push(new Out().u8(Code.Ok).done());
      case Cmd.GetAutoAddConfig:
        if (this.timing.legacyContacts) return this.#push(new Out().u8(Code.Err).u8(1).done());
        return this.#push(new Out().u8(Code.AutoAddConfig).u8(w.prefs.autoAdd).u8(w.prefs.maxHops).done());
      case Cmd.SetPathHashMode:
        if (f[1] !== 0 || f.length < 3) return this.#push(new Out().u8(Code.Err).u8(1).done());
        if (f[2]! >= 3) return this.#push(new Out().u8(Code.Err).u8(6).done());
        w.prefs.pathHashMode = f[2]!;
        return this.#push(new Out().u8(Code.Ok).done());
      case Cmd.SetDeviceTime:
        return this.#push(new Out().u8(Code.Ok).done());
      case Cmd.GetBatteryVoltage:
        return this.#push(new Out().u8(Code.BatteryVoltage).u16(4100).done());
      case Cmd.GetContacts: {
        const now = Date.now();
        this.#push(new Out().u8(Code.ContactsStart).u32(w.repeaters.length).done());
        w.repeaters.forEach((r, i) =>
          this.#push(contactFrame(Code.Contact, r, now, w.paths.get(r.key.toString("hex"))), 6 + i),
        );
        return this.#push(
          new Out()
            .u8(Code.EndOfContacts)
            .u32(Math.floor(now / 1000))
            .done(),
          10 + w.repeaters.length,
        );
      }
      case Cmd.AddUpdateContact: {
        const r = this.#repeater(f.subarray(CONTACT.key, CONTACT.key + 32));
        if (w.contactsFull) return this.#push(new Out().u8(Code.Err).u8(3).done());
        const route = routeOf(f[CONTACT.pathLen] ?? 0xff, f.subarray(CONTACT.path, CONTACT.path + 64));
        if (r && route) w.paths.set(r.key.toString("hex"), route);
        return this.#push(new Out().u8(Code.Ok).done());
      }
      case Cmd.ResetPath: {
        const r = this.#repeater(f.subarray(1, 33));
        if (!r) return this.#push(new Out().u8(Code.Err).u8(2).done());
        w.paths.delete(r.key.toString("hex"));
        return this.#push(new Out().u8(Code.Ok).done());
      }
      case Cmd.GetContactByKey: {
        const r = this.#repeater(f.subarray(1, 33));
        if (!r) return this.#push(new Out().u8(Code.Err).u8(2).done());
        return this.#push(contactFrame(Code.Contact, r, Date.now(), w.paths.get(r.key.toString("hex"))));
      }
      case Cmd.SyncNextMessage: {
        const next = this.#inbox.shift();
        return this.#push(next ?? new Out().u8(Code.NoMoreMessages).done());
      }
      case Cmd.SendLogin:
        return this.#login(f.subarray(1, 33), f.subarray(33).toString());
      case Cmd.SendTxtMsg:
        return this.#text(f);
      case Cmd.SendStatusReq:
        return this.#status(f.subarray(1, 33));
      case Cmd.SendTelemetryReq:
        return this.#telemetry(f.subarray(4, 36));
      case Cmd.SendBinaryReq:
        return this.#binary(f.subarray(1, 33), f.subarray(33));
      case Cmd.SignStart:
        w.signStarts++;
        this.#signing = [];
        return this.#push(new Out().u8(Code.SignStart).u8(0).u32(SIGN_MAX).done());
      case Cmd.SignData: {
        if (w.signing === "quiet") return;
        if (!this.#signing) return this.#push(new Out().u8(Code.Err).u8(4).done());
        const size = this.#signing.reduce((n, b) => n + b.length, 0) + f.length - 1;
        if (size > SIGN_MAX) return this.#push(new Out().u8(Code.Err).u8(3).done());
        this.#signing.push(Buffer.from(f.subarray(1)));
        return this.#push(new Out().u8(Code.Ok).done());
      }
      case Cmd.SignFinish: {
        if (w.signing === "quiet") return;
        if (!this.#signing) return this.#push(new Out().u8(Code.Err).u8(4).done());
        const sig = sign(null, Buffer.concat(this.#signing), signingKey(this.t));
        this.#signing = undefined;
        return this.#push(new Out().u8(Code.Signature).bytes(sig).done());
      }
      default:
        return this.#push(new Out().u8(Code.Err).u8(1).done());
    }
  }

  /** The companion's own CLI, in the words of the companion firmware. Null: no answer. */
  #ownCli(command: string): string | null {
    const w = this.#world;
    if (command === "ver") return `${this.#world.firmware}-sim (Build: 01-Dec-2026)`;
    if (command === "board") return "Simulated companion";
    if (/^ota (check|update)$/.test(command)) return this.#update(command);
    if (command === "gps") return "Error: gps toggle not found";
    if (command === "reboot") {
      this.#restart();
      return null;
    }
    const [, verb, key = "", value = ""] = /^(get|set) (\S+)(?: (.*))?$/.exec(command) ?? [];
    const hash = key === "path.hash.mode";
    if (!verb || !(hash || key in w.config)) return "Unknown command";
    if (verb === "get") return `> ${hash ? w.prefs.pathHashMode : w.config[key]}`;
    if (!value) return "Error: bad params";
    if (hash) w.prefs.pathHashMode = Number(value);
    else w.config[key] = value;
    return key === "radio" ? "OK - reboot to apply" : "OK";
  }

  #update(command: string): string {
    const w = this.#world;
    if (!w.newer) return "Unknown command";
    if (w.newer === w.firmware) return `up to date: ${w.newer} (5acfdd7)`;
    if (command === "ota check")
      return `[1s ago] update available: ${w.firmware} (a1b2c3d) -> ${w.newer} (5acfdd7) (1 behind)`;
    this.#later(300, () => {
      w.firmware = w.newer!;
      this.#restart();
    });
    return `Updating to ${w.newer} (5acfdd7); reboots when done (~30s offline). Check 'ver' after.`;
  }

  #ownStats(kind: number | undefined): Uint8Array | null {
    const up = Math.round((Date.now() - this.#world.bootedAt) / 1000);
    const out = new Out().u8(Code.Stats).u8(kind ?? 0);
    if (kind === Stats.Core) return out.u16(4100).u32(up).u16(0).u8(0).done();
    if (kind === Stats.Radio) return out.i16(-112).i8(-92).i8(26).u32(120).u32(340).done();
    if (kind !== Stats.Packets) return null;
    return out.u32(1832).u32(1207).u32(700).u32(507).u32(1400).u32(432).u32(9).done();
  }

  /** Restarts the companion: its link closes, as a USB port of its own does. */
  #restart() {
    this.#world.bootedAt = Date.now();
    this.#later(20, () => void this.close());
  }

  #login(key: Uint8Array, password: string) {
    const r = this.#repeater(key);
    const via = this.#route(r);
    if (!r || !via.arrives) return; // not a simulated repeater, or lost on the way: no reply
    const me = this.#world.radioKey.toString("hex");
    let rights: number | null = null;
    if (password === SIM_ADMIN_PASSWORD) rights = 3;
    else if (password && password === r.config["guest.password"]) rights = 0;
    else if (!password && r.acl[me] !== undefined) rights = r.acl[me]!;
    else if (!password && r.config["allow.read.only"] === "on") rights = 0;
    if (rights === null) return; // a repeater ignores a wrong password
    r.sessions.set(me, rights);
    if (this.#lost(password ? "admin-login" : "login")) return;
    via.learn();
    const admin = (rights & 3) === 3;
    this.#push(
      new Out()
        .u8(Code.PushLoginSuccess)
        .u8(admin ? 1 : 0)
        .bytes(r.key.subarray(0, 6))
        .u32(0)
        .u8(rights)
        .u8(1)
        .done(),
      this.#air(),
    );
  }

  #text(f: Buffer) {
    const txtType = f[1]!;
    const ts = f.readUInt32LE(3);
    const r = this.#repeater(f.subarray(7, 13));
    const text = f.subarray(13).toString().trim();
    const via = this.#route(r);
    if (!r || !via.arrives || txtType !== TXT_CLI) return;
    const me = this.#world.radioKey.toString("hex");
    if (ts <= (r.lastTs.get(me) ?? 0)) return; // replay: dropped
    r.lastTs.set(me, ts);
    if (((r.sessions.get(me) ?? 0) & 3) !== 3) return; // CLI is for admins only
    // From v1.9: an optional "ab|" in front of the line comes back in front of the reply.
    const tag =
      text.length > 4 && text[2] === "|" && !/^v1\.[0-8]\./.test(r.firmware) ? text.slice(0, 3) : "";
    const command = text.slice(tag.length);
    const answer = this.#cli(r, command);
    const verb = command.split(/\s+/)[0]!;
    if (answer === null || this.#lost(verb)) return;
    const reply = `${tag}${answer}`;
    const extra = this.timing.delay?.[verb] ?? 0;
    delete this.timing.delay?.[verb];
    via.learn();
    this.#later(this.#air() + extra, () => {
      this.#inbox.push(
        new Out()
          .u8(Code.ContactMsgRecvV3)
          .i8(30)
          .u8(0)
          .u8(0)
          .bytes(r.key.subarray(0, 6))
          .u8(1)
          .u8(TXT_CLI)
          .u32(Math.floor(Date.now() / 1000))
          .str(reply)
          .done(),
      );
      this.#push(new Out().u8(Code.PushMsgWaiting).done());
    });
  }

  #cli(r: SimRepeater, command: string): string | null {
    const [verb = "", key = "", ...rest] = command.split(/\s+/);
    const value = rest.join(" ");
    switch (verb.toLowerCase()) {
      case "ver":
        return `${r.firmware}-sim (Build: 01-Dec-2026)`;
      case "board":
        return r.board;
      case "advert":
        return "OK - Advert sent";
      case "clock":
        return new Date().toISOString();
      case "reboot":
        r.sessions.clear();
        r.bootedAt = Date.now();
        r.regions = cloneRegions(r.regionsSaved); // what was not saved is gone
        return null; // reboots without answering
      case "get":
        if (key === "lat" || key === "lon") return `> ${ftoa(Number(r.config[key]))}`;
        return key in r.config ? `> ${r.config[key]}` : `??: ${key}`;
      case "set":
        if (!(key in r.config) || !value) return `unknown config: ${key}`;
        r.config[key] = value;
        save(this.t, this.#world);
        return key === "radio" ? "OK - reboot to apply" : "OK";
      case "powersaving":
        if (/^v1\.(\d|1[01])\./.test(r.firmware)) return "Unknown command"; // from v1.12
        if (key !== "on" && key !== "off") return r.powerSaving ? "on" : "off";
        r.powerSaving = key === "on";
        save(this.t, this.#world);
        if (key === "off") return "off";
        // An ESP32 board, such as the Heltec, waits before its first sleep.
        return r.board.startsWith("Heltec") ? "on - After 2 minutes" : "on - Immediate effect";
      case "setperm": {
        const perms = Number(value);
        if (!/^[0-9a-f]{64}$/i.test(key) || !Number.isInteger(perms)) return "Err - bad params";
        r.acl[key.toLowerCase()] = perms;
        save(this.t, this.#world);
        return "OK";
      }
      case "password":
        return `password now: ${[key, value].filter(Boolean).join(" ")}`;
      case "stats-core": {
        const up = Math.round((Date.now() - r.bootedAt) / 1000);
        return JSON.stringify({
          battery_mv: Math.round(3950 + wobble(r.key, 86_400_000, 150)),
          uptime_secs: up,
          errors: 0,
          queue_len: 0,
        });
      }
      case "stats-radio":
        return JSON.stringify({
          noise_floor: Math.round(-112 + wobble(r.key.subarray(1), 3_600_000, 4)),
          last_rssi: Math.round(-88 + wobble(r.key.subarray(2), 600_000, 8)),
          last_snr: 7.25,
          tx_air_secs: 120,
          rx_air_secs: 340,
        });
      case "stats-packets":
        return JSON.stringify({
          recv: 1832,
          sent: 1207,
          flood_tx: 700,
          direct_tx: 507,
          flood_rx: 1400,
          direct_rx: 432,
        });
      case "neighbors":
      case "neighbours": {
        // One reply: the firmware stops at what fits, newest first.
        const lines = sortedNeighbours(r).map(
          (n) =>
            `${n.key.subarray(0, 4).toString("hex").toUpperCase()}:${Math.floor((Date.now() - n.heardAt) / 1000)}:${n.snr4}`,
        );
        const out: string[] = [];
        for (const l of lines) if ([...out, l].join("\n").length <= 140) out.push(l);
        return out.length ? out.join("\n") : "-none-";
      }
      default:
        // The firmware matches the first six letters, so "regions" works too. From v1.10.
        if (verb.toLowerCase().startsWith("region") && !/^v1\.[0-9]\./.test(r.firmware))
          return regionCli(r.regions, command, () => {
            r.regionsSaved = cloneRegions(r.regions);
            save(this.t, this.#world);
          });
        return "Unknown command";
    }
  }

  #status(key: Uint8Array) {
    const r = this.#repeater(key);
    const via = this.#route(r);
    const me = this.#world.radioKey.toString("hex");
    if (!r || !via.arrives || !r.sessions.has(me)) return;
    via.learn();
    const up = Math.round((Date.now() - r.bootedAt) / 1000);
    const data = new Out()
      .u16(Math.round(3950 + wobble(r.key, 86_400_000, 150)))
      .u16(0)
      .i16(Math.round(-112 + wobble(r.key.subarray(1), 3_600_000, 4)))
      .i16(Math.round(-88 + wobble(r.key.subarray(2), 600_000, 8)))
      .u32(1200 + Math.round(up / 40))
      .u32(800 + Math.round(up / 60))
      .u32(Math.round(up / 300))
      .u32(up)
      .u32(400)
      .u32(380)
      .u32(700)
      .u32(500)
      .u16(0)
      .i16(Math.round((7.5 + wobble(r.key.subarray(3), 600_000, 3)) * 4))
      .u16(3)
      .u16(12)
      .u32(Math.round(up / 200))
      .u32(90 + Math.round(up / 400))
      .done();
    this.#push(
      new Out().u8(Code.PushStatusResponse).u8(0).bytes(r.key.subarray(0, 6)).bytes(data).done(),
      this.#air(),
    );
  }

  /**
   * A binary request (v1.9 on): only GET_NEIGHBOURS is simulated. Logged-in clients only. The
   * reply holds as many rows as fit in one packet, whatever count was asked for.
   */
  #binary(key: Uint8Array, req: Uint8Array) {
    const r = this.#repeater(key);
    const via = this.#route(r);
    const tag = this.#tag;
    const me = this.#world.radioKey.toString("hex");
    if (!r || !via.arrives || !r.sessions.has(me)) return;
    if (/^v1\.[0-8]\./.test(r.firmware) || req[0] !== BinaryReq.GetNeighbours || req.length < 7) return;
    const view = Buffer.from(req);
    const count = view[2]!;
    const offset = view.readUInt16LE(3);
    const prefix = view[6]!;
    const all = sortedNeighbours(r);
    const fit = Math.floor((NEIGHBOURS_REPLY_BYTES - 4) / (prefix + 5));
    const rows = all.slice(offset, offset + Math.min(count, fit));
    this.timing.onNeighbours?.(r.key.toString("hex"), offset);
    if (this.#lost("neighbours")) return;
    via.learn();
    const out = new Out().u8(Code.PushBinaryResponse).u8(0).u32(tag).u16(all.length).u16(rows.length);
    for (const n of rows)
      out
        .bytes(n.key.subarray(0, prefix))
        .u32(Math.floor((Date.now() - n.heardAt) / 1000))
        .i8(n.snr4);
    const late = this.#lost("neighbours-late");
    this.#push(out.done(), late ? (this.timing.lateMs ?? 10_000) : this.#air());
  }

  #telemetry(key: Uint8Array) {
    const r = this.#repeater(key);
    const via = this.#route(r);
    if (!r || !via.arrives) return;
    via.learn();
    const volts = Math.round((3.95 + wobble(r.key, 86_400_000, 0.15)) * 100);
    const temp = Math.round((21.5 + wobble(r.key.subarray(4), 86_400_000, 6)) * 10);
    const lpp = Buffer.alloc(8);
    lpp.writeUInt8(1, 0);
    lpp.writeUInt8(116, 1);
    lpp.writeUInt16BE(volts, 2);
    lpp.writeUInt8(1, 4);
    lpp.writeUInt8(103, 5);
    lpp.writeInt16BE(temp, 6);
    this.#push(
      new Out().u8(Code.PushTelemetryResponse).u8(0).bytes(r.key.subarray(0, 6)).bytes(lpp).done(),
      this.#air(),
    );
  }
}

/**
 * Changes the mesh between a simulated radio and one of its repeaters (hex key), as a moved relay
 * or a new one would. The radio keeps the path it stored, which may then no longer work.
 */
export function setSimulatedNetwork(t: Sim, publicKey: string, net: Partial<SimNetwork>) {
  const r = world(t).repeaters.find((x) => x.key.toString("hex") === publicKey);
  if (!r) throw new Error(`no simulated repeater ${publicKey}`);
  r.net = { ...r.net, ...net };
}

const SIGN_MAX = 8 * 1024;

/**
 * The key a simulated radio signs with. Not the radio's public key (that is a plain hash), so
 * brokers that check the signature refuse it; `simulatedSigningKey` gives tests its public half.
 */
function signingKey(t: Sim): KeyObject {
  const seed = createHash("sha256").update(`signing:${t.seed}`).digest();
  // PKCS#8 for an Ed25519 seed: a fixed 16-byte prefix, then the 32-byte seed.
  return createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]),
    format: "der",
    type: "pkcs8",
  });
}

/** The public key a simulated radio's signatures verify with, for tests. */
export function simulatedSigningKey(t: Sim): KeyObject {
  return createPublicKey(signingKey(t));
}

/** A flood advert from `key`, as heard with no hops: header, path length 0, key, time, name. */
function advertPacket(key: Buffer, name = "Simulated"): Buffer {
  const ts = Buffer.alloc(4);
  ts.writeUInt32LE(Math.floor(Date.now() / 1000));
  // Header: flood (1), payload type advert (4). App data: flags (repeater, named), then the name.
  return Buffer.concat([
    Buffer.from([0x11, 0]),
    key,
    ts,
    Buffer.alloc(64),
    Buffer.from([0x82]),
    Buffer.from(name),
  ]);
}

/**
 * An advert reaches a simulated radio from `publicKey` (hex), for tests. A key the radio has no
 * contact for makes the edge read its contacts again.
 */
/** Makes a simulated radio sign, or go quiet once signing starts; returns sessions started so far. */
export function simulateSigning(t: Sim, mode?: "ok" | "quiet"): number {
  const w = world(t);
  if (mode) w.signing = mode;
  return w.signStarts;
}

/** Has a simulated radio find newer firmware for itself, as an observer companion does. */
export function simulateNewer(t: Sim, version: string | undefined) {
  world(t).newer = version;
}

/** Pretends to write firmware to a simulated radio, which then says it runs `version`. */
export async function simulateInstall(
  t: Sim,
  version: string | undefined,
  progress: (percent: number) => void,
): Promise<void> {
  for (let percent = 0; percent <= 100; percent += 20) {
    progress(percent);
    await new Promise((r) => setTimeout(r, INSTALL_STEP_MS));
  }
  const w = world(t);
  if (version) w.firmware = version.slice(0, 19);
  w.bootedAt = Date.now();
}

/** Makes a simulated radio go quiet or refuse new contacts, for tests. */
export function simulateRadio(t: Sim, state: { mute?: boolean; contactsFull?: boolean }) {
  Object.assign(world(t), state);
}

/** A repeater's neighbor table, newest first, as the firmware sorts it by default. */
function sortedNeighbours(r: SimRepeater): SimNeighbour[] {
  return [...r.neighbours].sort((a, b) => b.heardAt - a.heardAt);
}

/** A simulated repeater (hex key) hears a new node now, for tests: it goes to the front of its table. */
export function simulateNeighbourHeard(t: Sim, publicKey: string, snr = 5) {
  const r = world(t).repeaters.find((x) => x.key.toString("hex") === publicKey);
  if (!r) throw new Error(`no simulated repeater ${publicKey}`);
  r.neighbours.push({
    key: digest(`new:${publicKey}:${r.neighbours.length}`),
    heardAt: Date.now(),
    snr4: snr * 4,
  });
}

export function simulateAdvert(t: Sim, publicKey: string) {
  for (const c of world(t).open) c.advertFrom(Buffer.from(publicKey, "hex"));
}

/** The repeaters a simulated radio hears, for tests. */
export function simulatedRepeaterKeys(t: Sim): string[] {
  return world(t).repeaters.map((r) => hex(r.key));
}

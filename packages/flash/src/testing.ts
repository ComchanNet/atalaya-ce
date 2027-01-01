// Radios as the flashing code meets them on a serial port: an ESP32's loader with its memory, and the
// console of observer firmware. For tests, and Node only.
import { samplePartitionTable } from "@atalaya/driver-core/firmware-samples";
import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import type { FlashDevice, FlashPort, FlashPorts } from "./port";
import type { SerialLike, SerialPortLike } from "./web-serial";

/** A port whose other end is `radio`. */
export function port(radio: {
  data(bytes: Uint8Array, reply: (b: Uint8Array) => void): void;
  signals?(l: { dtr: boolean; rts: boolean }): void;
  baud?(n: number): void;
  closed?(): void;
}): FlashPort & { drop(): void } {
  let open = true;
  const self: FlashPort & { drop(): void } = {
    onData: undefined,
    get open() {
      return open;
    },
    async write(bytes) {
      if (!open) throw new Error("port is closed");
      radio.data(bytes, (b) => setImmediate(() => open && self.onData?.(b)));
    },
    async signals(l) {
      if (!open) throw new Error("port is closed");
      radio.signals?.(l);
    },
    async setBaud(n) {
      radio.baud?.(n);
    },
    async close() {
      if (open) radio.closed?.();
      open = false;
    },
    drop() {
      open = false;
    },
  };
  return self;
}

// ---- ESP32 -----------------------------------------------------------------------------------

export const slip = (b: Uint8Array) =>
  Buffer.from([
    0xc0,
    ...[...b].flatMap((x) => (x === 0xc0 ? [0xdb, 0xdc] : x === 0xdb ? [0xdb, 0xdd] : [x])),
    0xc0,
  ]);

export function unslip(onFrame: (f: Buffer) => void) {
  let frame: number[] = [];
  let esc = false;
  return (bytes: Uint8Array) => {
    for (const b of bytes) {
      if (b === 0xc0) {
        if (frame.length) onFrame(Buffer.from(frame));
        frame = [];
      } else if (b === 0xdb) esc = true;
      else {
        frame.push(esc ? (b === 0xdc ? 0xc0 : 0xdb) : b);
        esc = false;
      }
    }
  };
}

export class FakeEsp32 implements FlashPorts {
  readonly flash = Buffer.alloc(0x1000000, 0xff);
  /** "program": it runs. "loader": it takes commands. */
  mode: "program" | "loader" = "program";
  restarts = 0;
  stub = false;
  /** Unplugs itself once this many bytes of program have arrived. */
  unplugAfter = Infinity;
  bauds: number[] = [];
  /** Holds up the whole edge for this long while it waits for the loader's helper program to start. */
  stallMs = 0;
  readonly device: FlashDevice;
  #lines = { dtr: false, rts: false };
  #write: { at: number; size: number; got: Buffer[] } | undefined;
  #received = 0;

  constructor(
    readonly chipId = 9,
    readonly kind: "own-usb" | "usb-chip" = "own-usb",
    layout?: Parameters<typeof samplePartitionTable>[0] | null,
  ) {
    if (layout !== null) samplePartitionTable(layout ?? undefined).copy(this.flash, 0x8000);
    this.device = {
      path: "/dev/ttyACM0",
      byId: "/dev/serial/by-id/usb-radio-if00",
      ...(kind === "own-usb"
        ? { vendorId: "303a", productId: "1001" }
        : { vendorId: "10c4", productId: "ea60" }),
    };
  }

  async list() {
    return [this.device];
  }

  async open(_path: string, baud: number) {
    this.bauds.push(baud);
    let reply!: (b: Uint8Array) => void;
    let reads = 0;
    const take = unslip((f) => {
      if (reads > 0) return void reads--; // acknowledges a packet of memory it read
      if (this.mode !== "loader" || f[0] !== 0) return;
      this.#command(f[1]!, f.subarray(8), (val, data = Buffer.alloc(0), after = []) => {
        const head = Buffer.alloc(8);
        head[0] = 1;
        head[1] = f[1]!;
        head.writeUInt16LE(data.length + 2, 2);
        head.writeUInt32LE(val >>> 0, 4);
        reply(slip(Buffer.concat([head, data, Buffer.alloc(2)])));
        reads = f[1] === 0xd2 ? after.length : 0;
        for (const a of after) reply(slip(a));
      });
      if (this.#received >= this.unplugAfter) p.drop();
    });
    const p = port({
      data: (bytes, r) => {
        reply = r;
        take(bytes);
      },
      baud: (n) => this.bauds.push(n),
      signals: (l) => {
        // Reset runs the loader when the other line is held: as it starts on the chip's own port, as
        // it ends behind a USB chip.
        const edge = this.kind === "own-usb" ? l.rts && !this.#lines.rts : !l.rts && this.#lines.rts;
        if (edge) {
          this.mode = l.dtr ? "loader" : "program";
          this.stub = false;
          if (this.mode === "program") this.restarts++;
        }
        this.#lines = l;
      },
    });
    return p;
  }

  #command(op: number, d: Buffer, answer: (val: number, data?: Buffer, after?: Buffer[]) => void) {
    switch (op) {
      case 0x08:
        for (let i = 0; i < 8; i++) answer(this.stub ? 0 : 0x20120707);
        return;
      case 0x14: {
        const info = Buffer.alloc(20);
        info.writeUInt32LE(this.chipId, 12);
        return answer(0, info);
      }
      case 0x06:
        this.stub = true;
        if (this.stallMs)
          setImmediate(() => {
            for (const until = Date.now() + this.stallMs; Date.now() < until;);
          });
        return answer(0, undefined, [Buffer.from("OHAI")]);
      case 0x10:
        this.#write = { at: d.readUInt32LE(12), size: d.readUInt32LE(0), got: [] };
        return answer(0);
      case 0x11:
        this.#write!.got.push(Buffer.from(d.subarray(16)));
        // The program, or a whole flash; not the small parts before it.
        if (this.#write!.at >= 0x10000 || this.#write!.at === 0) this.#received += d.length - 16;
        return answer(0);
      case 0x13: {
        const w = this.#write!;
        inflateSync(Buffer.concat(w.got)).copy(this.flash, w.at);
        const [at, size] = [d.readUInt32LE(0), d.readUInt32LE(4)];
        return answer(
          0,
          createHash("md5")
            .update(this.flash.subarray(at, at + size))
            .digest(),
        );
      }
      case 0xd0:
        this.flash.fill(0xff);
        return answer(0);
      case 0xd2: {
        const [at, size] = [d.readUInt32LE(0), d.readUInt32LE(4)];
        return answer(0, undefined, [this.flash.subarray(at, at + size)]);
      }
      default:
        return answer(0);
    }
  }
}

// ---- the console of observer firmware --------------------------------------------------------

export class FakeConsole implements FlashPorts {
  readonly settings: Record<string, string> = {};
  joined = false;
  restarts = 0;
  /** What was typed while it started is lost. */
  readyAt = Date.now() + 100;
  /** Typed and not ended yet. It stays when the port is closed, until the device restarts. */
  line = "";

  /**
   * `status`: it has the Atalaya edge built in, whose link is in this state once it is on the network.
   * `repeater`: it answers as MeshCore's repeaters do. `wifiSwitch: false`: newer firmware, whose Wi-Fi is on whenever it has a network.
   */
  constructor(
    private readonly opts: {
      wifi?: boolean;
      wifiSwitch?: boolean;
      password?: string;
      status?: string;
      repeater?: boolean;
    } = {},
  ) {}

  async list() {
    return [{ path: "/dev/ttyACM0" }];
  }

  async open() {
    const p = port({
      data: (bytes, reply) => {
        if (Date.now() < this.readyAt) return;
        for (const c of Buffer.from(bytes).toString()) {
          reply(Buffer.from(c));
          if (c !== "\r") {
            this.line += c;
            continue;
          }
          const typed = this.line;
          this.line = "";
          if (typed === "reboot") {
            this.restarts++;
            this.readyAt = Date.now() + 100;
            this.joined = this.settings["wifi.pwd"] === (this.opts.password ?? "right");
            return p.drop();
          }
          reply(Buffer.from("DEBUG: something else\r\n"));
          reply(Buffer.from(`  ${this.opts.repeater ? "-> " : ""}${this.#run(typed)}\r\n`));
        }
      },
    });
    return p;
  }

  #run(line: string): string {
    if (this.opts.wifi === false) return "Error: unknown command";
    if (line === "get wifi.ssid") return `> ${this.settings["wifi.ssid"] ?? "(not set)"}`;
    if (line === "get wifi.ip") return this.joined ? "> 192.0.2.7" : "> (not connected)";
    if (this.opts.status !== undefined) {
      if (line === "ver") return "v1.19.0.2-atalaya (Build: 1 Jan 2027)";
      if (line === "board") return "Heltec V4 OLED";
      if (line === "get name" || line === "get radio") return `> ${this.settings[line.slice(4)] ?? ""}`;
      if (line === "get atalaya.status")
        return `> ${this.joined ? this.opts.status : "waiting for network for 3s, atalaya.test"}`;
      if (/^set name .*[[\]\\:,?*]/.test(line)) return "Error, bad chars";
    }
    const set = /^set (\S+) (.*)$/.exec(line);
    if (!set || (set[1] === "wifi.enabled" && this.opts.wifiSwitch === false))
      return "Error: unknown command";
    this.settings[set[1]!] = set[2]!;
    return `> ${set[1]} is now ${set[2]}`;
  }
}

// ---- a browser's serial ports ----------------------------------------------------------------

class FakeSerialPort extends EventTarget implements SerialPortLike {
  readable: ReadableStream<Uint8Array> | null = null;
  writable: WritableStream<Uint8Array> | null = null;
  opened = 0;
  /** Another program has it. */
  busy = false;
  /** Opens, and the browser then takes it for lost although it is there. */
  drops = false;
  lost = false;
  #port: FlashPort | undefined;
  #in: ReadableStreamDefaultController<Uint8Array> | undefined;

  constructor(
    readonly radio: FlashPorts,
    readonly ids = { usbVendorId: 0x303a, usbProductId: 0x1001 },
  ) {
    super();
  }
  getInfo() {
    return this.ids;
  }
  async open({ baudRate }: { baudRate: number }) {
    if (this.lost || this.busy) throw new DOMException("Failed to open serial port.", "NetworkError");
    if (this.readable) throw new DOMException("The port is already open.", "InvalidStateError");
    this.#port = await this.radio.open("usb", baudRate);
    this.#port.onData = (b) => this.#in?.enqueue(Uint8Array.from(b));
    this.readable = new ReadableStream({ start: (c) => void (this.#in = c) });
    this.writable = new WritableStream({ write: (b) => this.#port!.write(b) });
    this.opened++;
    if (this.drops)
      setTimeout(() => {
        this.#in?.error(new DOMException("The device has been lost.", "NetworkError"));
        this.readable = this.writable = null;
      }, 5);
  }
  async setSignals(s: { dataTerminalReady?: boolean; requestToSend?: boolean }) {
    this.#lines = {
      dtr: s.dataTerminalReady ?? this.#lines.dtr,
      rts: s.requestToSend ?? this.#lines.rts,
    };
    await this.#port!.signals(this.#lines);
  }
  #lines = { dtr: false, rts: false };
  async close() {
    if (this.readable?.locked || this.writable?.locked) throw new TypeError("Cannot cancel a locked stream");
    this.readable = this.writable = null;
    await this.#port?.close();
  }
  lose() {
    this.lost = true;
    this.#in?.error(new DOMException("The device has been lost.", "NetworkError"));
    this.readable = this.writable = null;
    void this.#port?.close();
  }
}

/** `navigator.serial` with radios behind it. What it lists is what its user has allowed. */
export class FakeSerial extends EventTarget implements SerialLike {
  allowed: FakeSerialPort[] = [];
  /** What the user picks from the browser's list. Undefined: closes it. */
  pick: FakeSerialPort | undefined;
  asked = 0;

  plug(radio: FlashPorts, ids?: FakeSerialPort["ids"]) {
    return new FakeSerialPort(radio, ids);
  }
  async getPorts() {
    return [...this.allowed];
  }
  async requestPort() {
    this.asked++;
    if (!this.pick) throw new DOMException("No port selected by the user.", "NotFoundError");
    if (!this.allowed.includes(this.pick)) this.allowed.push(this.pick);
    return this.pick;
  }
  unplug(port: FakeSerialPort) {
    port.lose();
    this.allowed = this.allowed.filter((p) => p !== port);
    this.#tell("disconnect", port);
  }
  /** One the user has allowed before is plugged in. */
  appear(port: FakeSerialPort) {
    this.allowed.push(port);
    this.#tell("connect", port);
  }
  #tell(type: string, port: FakeSerialPort) {
    const event = new Event(type);
    Object.defineProperty(event, "target", { value: port });
    this.dispatchEvent(event);
  }
}

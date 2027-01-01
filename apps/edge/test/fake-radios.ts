// Radios as the flashing code meets them on a serial port: an ESP32's loader with its memory, an
// nRF52's update mode, and the console of observer firmware.
import { crc16, type Firmware } from "@atalaya/driver-core/firmware";
import { samplePartitionTable } from "@atalaya/driver-core/firmware-samples";
import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import { createInstaller } from "../src/flash";
import type { FlashPort, FlashPorts } from "../src/flash/port";
import type { SerialDevice } from "../src/serial";

/** Installs `firmware` and says how it went. */
export async function install(ports: FlashPorts, firmware: Firmware, path = "/dev/ttyACM0") {
  const percents: number[] = [];
  let written = false;
  const error = await createInstaller({ server: "wss://atalaya.test", apiKey: "k", ports })
    .write(path, firmware, {
      progress: (p) => void percents.push(p.percent ?? -1),
      writing: () => void (written = true),
    })
    .then(
      () => null,
      (err: Error) => err.message,
    );
  return { percents, written, error };
}

/** A port whose other end is `radio`. */
function port(radio: {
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

const slip = (b: Uint8Array) =>
  Buffer.from([
    0xc0,
    ...[...b].flatMap((x) => (x === 0xc0 ? [0xdb, 0xdc] : x === 0xdb ? [0xdb, 0xdd] : [x])),
    0xc0,
  ]);

function unslip(onFrame: (f: Buffer) => void) {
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
  readonly device: SerialDevice;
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
        if (this.#write!.at >= 0x10000) this.#received += d.length - 16;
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
      case 0xd2: {
        const [at, size] = [d.readUInt32LE(0), d.readUInt32LE(4)];
        return answer(0, undefined, [this.flash.subarray(at, at + size)]);
      }
      default:
        return answer(0);
    }
  }
}

// ---- nRF52 -----------------------------------------------------------------------------------

export class FakeNrf52 implements FlashPorts {
  mode: "program" | "update" | "away" = "program";
  program: Buffer | undefined;
  /** Loses this many packets before it takes one. */
  lose = 0;
  /** Stops answering after this many packets. */
  dieAfter = Infinity;
  /** The edge sees only the one port it was given. */
  onlyOnePort = false;
  packets = 0;
  others: SerialDevice[] = [];
  readonly normal: SerialDevice = {
    path: "/dev/ttyACM0",
    byId: "/dev/serial/by-id/usb-Seeed_XIAO_ABC123-if00",
    vendorId: "2886",
    productId: "8044",
    serialNumber: "ABC123",
  };
  readonly updating: SerialDevice = {
    path: "/dev/ttyACM1",
    byId: "/dev/serial/by-id/usb-Seeed_XIAO_BOOT-if00",
    vendorId: "2886",
    productId: "0044",
    serialNumber: "123ABC",
  };

  async list() {
    const it =
      this.mode === "program"
        ? [this.normal]
        : this.mode === "update" && !this.onlyOnePort
          ? [this.updating]
          : [];
    return [...this.others, ...it];
  }

  async open(path: string, baud: number) {
    const here = this.mode === "program" ? this.normal : this.updating;
    if (this.mode === "away" || (path !== here.path && path !== here.byId)) throw new Error("no such port");
    if (this.mode === "program") {
      let dtr = false;
      return port({
        data: () => undefined,
        signals: (l) => {
          if (dtr && !l.dtr && baud === 1200) {
            this.mode = "away";
            setTimeout(() => (this.mode = "update"), 50);
          }
          dtr = l.dtr;
        },
      });
    }
    let expected = 1;
    let size = 0;
    let init: Buffer | undefined;
    const got: Buffer[] = [];
    let reply!: (b: Uint8Array) => void;
    const take = unslip((f) => {
      const body = f.subarray(0, -2);
      if (crc16(body) !== f.readUInt16LE(f.length - 2)) return;
      if (((f[0]! + f[1]! + f[2]! + f[3]!) & 0xff) !== 0) return;
      if (this.lose > 0) return void this.lose--;
      if (++this.packets > this.dieAfter) return;
      const seq = f[0]! & 7;
      if (seq === expected) {
        expected = (expected + 1) % 8;
        const d = body.subarray(8);
        switch (body.readUInt32LE(4)) {
          case 3:
            size = d.readUInt32LE(12);
            break;
          case 1:
            init = Buffer.from(d);
            break;
          case 4:
            got.push(Buffer.from(d));
            break;
          case 5: {
            const app = Buffer.concat(got);
            if (app.length === size && init && init.readUInt16LE(init.length - 4) === crc16(app)) {
              this.program = app;
              setTimeout(() => {
                this.mode = "program";
                p.drop();
              }, 30);
            }
          }
        }
      }
      const ack = Buffer.from([expected << 3, 0, 0, 0]);
      ack[3] = -ack[0]! & 0xff;
      reply(slip(ack));
    });
    const p = port({
      data: (bytes, r) => {
        reply = r;
        take(bytes);
      },
    });
    return p;
  }
}

// ---- the console of observer firmware --------------------------------------------------------

export class FakeConsole implements FlashPorts {
  readonly settings: Record<string, string> = {};
  joined = false;
  restarts = 0;
  /** What was typed while it started is lost. */
  readyAt = Date.now() + 100;

  /** `wifiSwitch: false`: newer firmware, whose Wi-Fi is on whenever it has a network. */
  constructor(private readonly opts: { wifi?: boolean; wifiSwitch?: boolean; password?: string } = {}) {}

  async list() {
    return [{ path: "/dev/ttyACM0" }];
  }

  async open() {
    let line = "";
    const p = port({
      data: (bytes, reply) => {
        if (Date.now() < this.readyAt) return;
        for (const c of Buffer.from(bytes).toString()) {
          reply(Buffer.from(c));
          if (c !== "\r") {
            line += c;
            continue;
          }
          const typed = line;
          line = "";
          if (typed === "reboot") {
            this.restarts++;
            this.readyAt = Date.now() + 100;
            this.joined = this.settings["wifi.pwd"] === (this.opts.password ?? "right");
            return p.drop();
          }
          reply(Buffer.from("DEBUG: something else\r\n"));
          reply(Buffer.from(`  ${this.#run(typed)}\r\n`));
        }
      },
    });
    return p;
  }

  #run(line: string): string {
    if (this.opts.wifi === false) return "Error: unknown command";
    if (line === "get wifi.ssid") return `> ${this.settings["wifi.ssid"] ?? "(not set)"}`;
    if (line === "get wifi.ip") return this.joined ? "> 192.0.2.7" : "> (not connected)";
    const set = /^set (\S+) (.*)$/.exec(line);
    if (!set || (set[1] === "wifi.enabled" && this.opts.wifiSwitch === false))
      return "Error: unknown command";
    this.settings[set[1]!] = set[2]!;
    return `> ${set[1]} is now ${set[2]}`;
  }
}

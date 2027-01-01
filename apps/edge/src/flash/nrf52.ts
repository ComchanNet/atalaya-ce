// Writes firmware to an nRF52 radio through the Adafruit start-up code these boards ship with. Opening
// its port at 1200 baud restarts it into its update mode, where it comes back as another USB device and
// takes the program in numbered packets: Nordic's serial DFU, as adafruit-nrfutil speaks it. Its settings
// lie elsewhere and stay.
import { delay } from "@atalaya/driver-core";
import { crc16, type Nrf52Firmware } from "@atalaya/driver-core/firmware";
import type { SerialDevice } from "../serial";
import type { WriteHooks } from "./index";
import { openSoon, type FlashPort, type FlashPorts } from "./port";

const TOUCH_BAUD = 1200;
const BAUD = 115_200;
const DfuPacket = { init: 1, start: 3, data: 4, stop: 5 } as const;
/** The package holds a program, no start-up code. */
const PROGRAM_ONLY = 4;
const CHUNK = 512;
const PAGE = 4096;
/** The slowest these chips erase and write one page. */
const ERASE_PAGE_MS = 90;
const WRITE_PAGE_MS = 103;

/** Waits, shortened by tests. */
export const NRF52_TIMES = {
  /** For the radio to leave after the 1200 baud touch, and to come back. */
  leaveMs: 4_000,
  backMs: 15_000,
  ackMs: 2_000,
  scale: 1,
};
const TRIES = 3;

export async function writeNrf52(
  ports: FlashPorts,
  path: string,
  firmware: Nrf52Firmware,
  { progress, writing }: WriteHooks,
): Promise<void> {
  const port = await openSoon(ports, await updateMode(ports, path), BAUD);
  const dfu = new Dfu(port);
  const wait = (ms: number) => delay(ms * NRF52_TIMES.scale);
  try {
    await wait(100);
    const { app, init } = firmware;
    const pages = Math.ceil(app.length / PAGE) + 1;
    try {
      await dfu.send(words(DfuPacket.start, PROGRAM_ONLY, 0, 0, app.length));
    } catch {
      throw new Error(
        "The radio did not go into its update mode. Press its reset button twice quickly, then try again.",
      );
    }
    // From here on it has no whole program until the last packet.
    writing();
    await wait(Math.max(500, pages * ERASE_PAGE_MS));
    await dfu.send(Buffer.concat([words(DfuPacket.init), init, Buffer.alloc(2)]));
    for (let at = 0, n = 0; at < app.length; at += CHUNK, n++) {
      await dfu.send(Buffer.concat([words(DfuPacket.data), app.subarray(at, at + CHUNK)]));
      // It writes a page at a time, and hears nothing meanwhile.
      if (n % (PAGE / CHUNK) === 0) await wait(WRITE_PAGE_MS);
      progress({
        phase: "writing",
        percent: Math.floor((100 * Math.min(at + CHUNK, app.length)) / app.length),
      });
    }
    await wait(WRITE_PAGE_MS);
    await dfu.send(words(DfuPacket.stop));
    // It checks the program, and older start-up code copies it into place first. Then it restarts.
    const until = Date.now() + pages * (ERASE_PAGE_MS + WRITE_PAGE_MS) * NRF52_TIMES.scale;
    while (port.open && Date.now() < until) await delay(50);
  } finally {
    await port.close();
  }
}

// ---- finding it in its update mode ------------------------------------------------------------

const same = (a: SerialDevice, b: SerialDevice) =>
  a.path === b.path && a.vendorId === b.vendorId && a.productId === b.productId && a.byId === b.byId;
/** USB vendors of the start-up code, which numbers its products as the radio's own do, less 0x8000. */
const BOOT_VENDORS = ["239a", "2886"];
const inUpdateMode = (d: SerialDevice) =>
  BOOT_VENDORS.includes(d.vendorId ?? "") && parseInt(d.productId ?? "ffff", 16) < 0x8000;

const NOT_BACK =
  "The radio left for its update mode, and the edge does not see it there. If the edge runs in a container, it needs all of /dev, not only the radio's port. Then press the radio's reset button twice quickly and try again.";

/** Restarts the radio into its update mode. Resolves with the port it is on there. */
async function updateMode(ports: FlashPorts, path: string): Promise<string> {
  const before = await ports.list();
  const radio = before.find((d) => d.path === path || d.byId === path);
  if (!radio) {
    // Left in its update mode by an install that did not finish: there it has another name.
    const found = before.filter(
      (d) =>
        inUpdateMode(d) &&
        (!d.serialNumber || !path.startsWith("/dev/serial/by-id/") || path.includes(d.serialNumber)),
    );
    if (found.length === 1) return found[0]!.path;
    throw new Error("The radio is not plugged in.");
  }
  if (inUpdateMode(radio)) return radio.path;

  const touch = await openSoon(ports, path, TOUCH_BAUD);
  // It leaves when the line drops at this speed.
  await touch.signals({ dtr: true, rts: true }).catch(() => undefined);
  await delay(100);
  await touch.signals({ dtr: false, rts: false }).catch(() => undefined);
  await touch.close();

  const start = Date.now();
  let left = false;
  for (;;) {
    await delay(100);
    const now = await ports.list();
    left ||= !now.some((d) => same(d, radio));
    const fresh = now.filter((d) => !before.some((b) => same(b, d)));
    const it = fresh.find((d) => d.serialNumber && d.serialNumber === radio.serialNumber);
    if (it) return it.path;
    if (left && fresh.length === 1) return fresh[0]!.path;
    if (!left && Date.now() - start > NRF52_TIMES.leaveMs) return radio.path; // it may be there already
    if (Date.now() - start > NRF52_TIMES.backMs) throw new Error(NOT_BACK);
  }
}

// ---- packets ----------------------------------------------------------------------------------

function words(...values: number[]): Buffer {
  const b = Buffer.alloc(values.length * 4);
  values.forEach((v, i) => b.writeUInt32LE(v, i * 4));
  return b;
}

const END = 0xc0;
const ESC = 0xdb;

/** One packet: header, payload and checksum, between end marks. */
export function dfuFrame(seq: number, payload: Uint8Array): Buffer {
  const header = Buffer.from([
    seq | (((seq + 1) % 8) << 3) | 0xc0, // with a checksum, and to be acknowledged
    14 | ((payload.length & 0x0f) << 4),
    (payload.length & 0xff0) >> 4,
    0,
  ]);
  header[3] = -(header[0]! + header[1]! + header[2]!) & 0xff;
  const body = Buffer.concat([header, payload]);
  const crc = crc16(body);
  const out = [END];
  for (const b of [...body, crc & 0xff, crc >> 8])
    if (b === END) out.push(ESC, 0xdc);
    else if (b === ESC) out.push(ESC, 0xdd);
    else out.push(b);
  out.push(END);
  return Buffer.from(out);
}

class Dfu {
  #seq = 0;
  #frame: number[] = [];
  #escaped = false;
  /** Called with the number of the packet the radio wants next. */
  #acked: ((next: number) => void) | undefined;

  constructor(private readonly port: FlashPort) {
    port.onData = (bytes) => bytes.forEach((b) => this.#take(b));
  }

  #take(b: number) {
    if (b === END) {
      if (this.#frame.length >= 4) this.#acked?.((this.#frame[0]! >> 3) & 7);
      this.#frame = [];
      this.#escaped = false;
    } else if (b === ESC) this.#escaped = true;
    else {
      this.#frame.push(this.#escaped ? (b === 0xdc ? END : ESC) : b);
      this.#escaped = false;
    }
  }

  /** Sends a packet until the radio says it has it. One it gets twice it only acknowledges again. */
  async send(payload: Uint8Array): Promise<void> {
    this.#seq = (this.#seq + 1) % 8;
    const frame = dfuFrame(this.#seq, payload);
    const wanted = (this.#seq + 1) % 8;
    for (let i = 0; i < TRIES; i++) {
      if (!this.port.open) break;
      let timer: NodeJS.Timeout | undefined;
      const answer = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), NRF52_TIMES.ackMs);
        this.#acked = (next) => {
          if (next === wanted) resolve(true);
        };
      });
      try {
        await this.port.write(frame);
        if (await answer) return;
      } finally {
        clearTimeout(timer);
        this.#acked = undefined;
      }
    }
    throw new Error("The radio stopped answering while it was being updated. Try again.");
  }
}

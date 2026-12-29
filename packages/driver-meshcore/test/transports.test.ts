import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { UsbCompanion } from "../src/edge/transports";

/** What a real V4 had waiting: whole frames nobody read, then one cut off by its full buffer. */
const stale = Buffer.from([0x3e, 2, 0, 0x83, 0, 0x3e, 40, 0, 0x88, 1, 2, 3]);
/** Device info: protocol 14, then what the firmware says of itself. */
const deviceInfo = Buffer.from([0x3e, 82, 0, 13, 14, ...new Array<number>(80).fill(0)]);

const ports = vi.hoisted(() => [] as { sent: Buffer[] }[]);

vi.mock("serialport", () => ({
  SerialPort: class extends EventEmitter {
    isOpen = false;
    sent: Buffer[] = [];
    constructor() {
      super();
      ports.push(this);
    }
    open(cb: (err: null) => void) {
      this.isOpen = true;
      cb(null);
      setImmediate(() => this.emit("data", stale));
    }
    write(bytes: Buffer, cb: () => void) {
      this.sent.push(bytes);
      cb();
      if (bytes[3] === 22) setImmediate(() => this.emit("data", deviceInfo));
    }
    close(cb: () => void) {
      this.isOpen = false;
      cb();
      this.emit("close");
    }
  },
}));

let conn: UsbCompanion | undefined;
afterEach(() => conn?.close());

it("drops what waited in a USB port before it asks the radio anything", async () => {
  conn = new UsbCompanion("/dev/ttyACM0");
  const frames: number[] = [];
  conn.on("rx", (f: Uint8Array | number[]) => frames.push(f[0] ?? -1));
  const connected = new Promise((resolve) => conn?.on("connected", resolve));
  await conn.connect();
  expect(ports[0]?.sent).toEqual([]);
  await connected;
  expect(frames).toEqual([13]);
});

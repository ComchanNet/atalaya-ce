// Radios as the flashing code meets them on a serial port: those it shares with browsers, and an
// nRF52's update mode.
import { crc16, type Firmware } from "@atalaya/driver-core/firmware";
import type { FlashPorts } from "@atalaya/flash";
import { port, slip, unslip } from "@atalaya/flash/testing";
import { createInstaller } from "../src/flash";
import type { SerialDevice } from "../src/serial";

export { FakeConsole, FakeEsp32 } from "@atalaya/flash/testing";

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

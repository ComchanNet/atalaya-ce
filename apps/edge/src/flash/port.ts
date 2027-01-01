// The serial ports of the computer the edge runs on, as the flashing code uses them.
import type { FlashPort, FlashPorts } from "@atalaya/flash";
import { controlLines, type ControlLines } from "./lines";
import { listSerialDevices } from "../serial";

export const serialPorts: FlashPorts = {
  list: listSerialDevices,
  async open(path, baud) {
    const { SerialPort } = await import("serialport");
    const port = new SerialPort({ path, baudRate: baud, autoOpen: false });
    const settle = (run: (done: (err: Error | null | undefined) => void) => void) =>
      new Promise<void>((resolve, reject) => run((err) => (err ? reject(err) : resolve())));
    await settle((done) => port.open(done));
    let lines: ControlLines | undefined;
    const self: FlashPort = {
      onData: undefined,
      get open() {
        return port.isOpen;
      },
      write: (bytes) =>
        settle((done) => {
          port.write(Buffer.from(bytes), (err) => (err ? done(err) : port.drain(done)));
        }),
      async signals({ dtr, rts }) {
        if (!lines)
          try {
            return await settle((done) => port.set({ dtr, rts, brk: false }, done));
          } catch (err) {
            const { fd } = (port.port ?? {}) as { fd?: number | null };
            if (process.platform !== "linux" || typeof fd !== "number") throw err;
            lines = controlLines(fd);
          }
        await lines.set({ dtr, rts });
      },
      setBaud: (baudRate) => settle((done) => port.update({ baudRate }, done)),
      async close() {
        await lines?.close();
        await new Promise<void>((resolve) => (port.isOpen ? port.close(() => resolve()) : resolve()));
      },
    };
    port.on("data", (data: Buffer) => self.onData?.(data));
    // Without a listener an unplugged port would end the edge. Writes fail and reads run out of time.
    port.on("error", () => undefined);
    return self;
  },
};

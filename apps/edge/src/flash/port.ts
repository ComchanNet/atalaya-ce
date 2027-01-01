// A serial port as the flashing code uses it: raw bytes, the control lines and the speed. The real one
// is `serialport`; tests put a simulated radio behind the same interface.
import { delay } from "@atalaya/driver-core";
import { controlLines, type ControlLines } from "./lines";
import { listSerialDevices, type SerialDevice } from "../serial";

export interface FlashPort {
  write(bytes: Uint8Array): Promise<void>;
  /** Sets both control lines at once. */
  signals(lines: { dtr: boolean; rts: boolean }): Promise<void>;
  setBaud(baud: number): Promise<void>;
  close(): Promise<void>;
  onData: ((bytes: Uint8Array) => void) | undefined;
  /** Whether it is still there: a radio that restarts takes its own USB port with it. */
  readonly open: boolean;
}

export interface FlashPorts {
  open(path: string, baud: number): Promise<FlashPort>;
  list(): Promise<SerialDevice[]>;
}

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

/** Opens a port that may only just be coming back, or is still being let go of. */
export async function openSoon(
  ports: FlashPorts,
  path: string,
  baud: number,
  ms = 5_000,
): Promise<FlashPort> {
  const until = Date.now() + ms;
  for (;;) {
    try {
      return await ports.open(path, baud);
    } catch (err) {
      if (Date.now() >= until) throw new Error(`Could not open ${path}: ${(err as Error).message}`);
      await delay(250);
    }
  }
}

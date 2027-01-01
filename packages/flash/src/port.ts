// A serial port as the flashing code uses it: raw bytes, the control lines and the speed. An edge has
// `serialport` behind it, a browser its own serial ports, and tests a simulated radio.
import { delay } from "@atalaya/driver-core";
import { PortInUse } from "./error";

/** A port there is. Edges know more about one than browsers do. */
export interface FlashDevice {
  path: string;
  byId?: string;
  serialNumber?: string;
  /** In hexadecimal, such as "303a". */
  vendorId?: string;
  productId?: string;
}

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
  list(): Promise<FlashDevice[]>;
}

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
      if (Date.now() < until) {
        await delay(250);
        continue;
      }
      if (err instanceof PortInUse) throw err;
      throw new Error(`Could not open ${path}: ${(err as Error).message}`);
    }
  }
}

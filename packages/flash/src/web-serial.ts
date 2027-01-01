// The serial ports of a browser, as the flashing code uses them. A radio that restarts can take its USB
// port with it and come back as another one, which the browser may or may not still let the page use.
import { delay } from "@atalaya/driver-core";
import { md5 } from "@noble/hashes/legacy.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { FlashError, PortInUse } from "./error";
import type { Md5 } from "./esp32";
import type { FlashDevice, FlashPort, FlashPorts } from "./port";

export { PortInUse };

export interface SerialPortLike {
  readonly readable: ReadableStream<Uint8Array> | null;
  readonly writable: WritableStream<Uint8Array> | null;
  getInfo(): { usbVendorId?: number; usbProductId?: number };
  open(o: { baudRate: number }): Promise<void>;
  setSignals(s: { dataTerminalReady?: boolean; requestToSend?: boolean }): Promise<void>;
  close(): Promise<void>;
}
/** `navigator.serial`. */
export interface SerialLike {
  /** The ports the user has allowed this page to use, and that are there. */
  getPorts(): Promise<SerialPortLike[]>;
  requestPort(o: { filters: UsbIds[] }): Promise<SerialPortLike>;
  addEventListener(type: "connect" | "disconnect", listener: (event: Event) => void): void;
}
type UsbIds = { usbVendorId: number; usbProductId?: number };

/** Waits, shortened by tests. */
export const WEB_SERIAL_TIMES = {
  /** How long a radio gets to come back by itself before its owner is asked to choose it again. */
  regainMs: 15_000,
  /** How long a port that does not open may still be on its way out or in. */
  busyMs: 3_000,
  pollMs: 250,
  /** How long a port is watched after it was chosen. One that gets dropped is dropped at once. */
  settleMs: 300,
};

export class NoPortChosen extends Error {
  constructor() {
    super("No port was chosen.");
    this.name = "NoPortChosen";
  }
}
export const browserMd5: Md5 = (data) => bytesToHex(md5(data));

export class WebSerialPorts implements FlashPorts {
  readonly path = "usb";
  #port: SerialPortLike | undefined;
  #ids: { usbVendorId?: number; usbProductId?: number } = {};
  /** Allowed ports that are not this radio's: nothing is ever sent to them. */
  #others = new Set<SerialPortLike>();
  #opened: WebSerialPort | undefined;
  #released = false;

  constructor(
    private readonly serial: SerialLike,
    private readonly filters: readonly UsbIds[],
    /** Resolves when the owner asks for the browser's list again, which it opens only on a click. */
    private readonly chooseAgain: () => Promise<void>,
  ) {
    serial.addEventListener("disconnect", (event) => {
      if ((event.target as unknown) === this.#port) this.#port = undefined;
    });
    // While this radio is there, one that is plugged in is another.
    serial.addEventListener("connect", (event) => {
      if (this.#port) this.#others.add(event.target as unknown as SerialPortLike);
    });
  }

  /** Has the owner choose the radio, and makes sure that its port opens. Call it on a click. */
  async choose(): Promise<void> {
    await this.#pick();
    const port = await this.open(this.path, 115_200);
    await delay(WEB_SERIAL_TIMES.settleMs);
    const dropped = !port.open;
    await port.close();
    // On Linux, esptool and others made with pyserial leave the port set to return from a read at once
    // (VMIN 0). Chromium keeps that, and takes the empty read for a lost device. A page cannot change it.
    if (dropped && this.#port && (await this.serial.getPorts()).includes(this.#port))
      throw new FlashError(
        "port-dropped",
        "The browser lost this port right after opening it. Unplug the radio, plug it in again and choose it once more.",
      );
  }

  /** Closes the port, also in the middle of something, and opens it no more. */
  async release(): Promise<void> {
    this.#released = true;
    await this.#opened?.close();
  }

  async #pick() {
    let port: SerialPortLike;
    try {
      port = await this.serial.requestPort({ filters: [...this.filters] });
    } catch {
      throw new NoPortChosen();
    }
    await this.#take(port);
  }

  async #take(port: SerialPortLike) {
    this.#port = port;
    this.#ids = port.getInfo();
    this.#others = new Set((await this.serial.getPorts()).filter((p) => p !== port));
  }

  async list(): Promise<FlashDevice[]> {
    const hex = (n: number | undefined) => n?.toString(16).padStart(4, "0");
    return [
      { path: this.path, vendorId: hex(this.#ids.usbVendorId), productId: hex(this.#ids.usbProductId) },
    ];
  }

  async open(_path: string, baud: number): Promise<FlashPort> {
    let busySince: number | undefined;
    for (;;) {
      const port = this.#port ?? (await this.#regain());
      this.#mustBeWanted();
      try {
        await port.open({ baudRate: baud });
        this.#opened = new WebSerialPort(port, baud, () => this.#port === port);
        if (this.#released) await this.#opened.close();
        else return this.#opened;
      } catch {
        if (this.#port !== port) continue; // it has gone in the meantime
        busySince ??= Date.now();
        if (Date.now() - busySince > WEB_SERIAL_TIMES.busyMs) throw new PortInUse();
        await delay(WEB_SERIAL_TIMES.pollMs);
      }
    }
  }

  #mustBeWanted() {
    if (this.#released) throw new Error("The page was left.");
  }

  /** Waits for the radio to come back, or for its owner to choose it again. */
  async #regain(): Promise<SerialPortLike> {
    const until = Date.now() + WEB_SERIAL_TIMES.regainMs;
    while (Date.now() < until) {
      this.#mustBeWanted();
      const back = (await this.serial.getPorts()).filter((p) => !this.#others.has(p) && this.#alike(p));
      // Two alike cannot be told apart: the wrong one would get the firmware, or the key.
      if (back.length > 1) break;
      if (back[0]) {
        await this.#take(back[0]);
        return back[0];
      }
      await delay(WEB_SERIAL_TIMES.pollMs);
    }
    for (;;) {
      await this.chooseAgain();
      try {
        await this.#pick();
        return this.#port!;
      } catch (error) {
        if (!(error instanceof NoPortChosen)) throw error;
      }
    }
  }

  #alike(port: SerialPortLike) {
    const { usbVendorId, usbProductId } = port.getInfo();
    return usbVendorId === this.#ids.usbVendorId && usbProductId === this.#ids.usbProductId;
  }
}

class WebSerialPort implements FlashPort {
  onData: ((bytes: Uint8Array) => void) | undefined;
  #reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  #reading: Promise<void>;
  #writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
  #closed = false;

  constructor(
    private readonly port: SerialPortLike,
    private baud: number,
    private readonly there: () => boolean,
  ) {
    this.#reading = this.#read();
  }

  get open() {
    return !this.#closed && this.there() && !!this.port.readable;
  }

  async #read() {
    // After a fault on the line, such as lost bytes, the port has a new stream to read from.
    while (!this.#closed && this.port.readable) {
      const reader = this.port.readable.getReader();
      this.#reader = reader;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          this.onData?.(value);
        }
      } catch {
        // Gone, or a fault: the loop sees which.
      } finally {
        reader.releaseLock();
      }
      await delay(0);
    }
  }

  async write(bytes: Uint8Array) {
    const writer = this.open ? this.port.writable?.getWriter() : undefined;
    if (!writer) throw new Error("The port is closed.");
    this.#writer = writer;
    try {
      await writer.write(bytes);
    } finally {
      this.#writer = undefined;
      writer.releaseLock();
    }
  }

  async signals({ dtr, rts }: { dtr: boolean; rts: boolean }) {
    await this.port.setSignals({ dataTerminalReady: dtr, requestToSend: rts });
    // Windows' own driver for these ports tells the chip of RTS only when DTR is set after it.
    await this.port.setSignals({ dataTerminalReady: dtr });
  }

  /** Browsers set the speed only when they open a port. */
  async setBaud(baud: number) {
    if (baud === this.baud) return;
    await this.#release();
    await this.port.open({ baudRate: baud });
    this.baud = baud;
    this.#closed = false;
    this.#reading = this.#read();
  }

  async #release() {
    this.#closed = true;
    await this.#reader?.cancel().catch(() => undefined);
    await this.#reading;
    // A port that is still being written to does not close.
    await this.#writer?.abort().catch(() => undefined);
    await this.port.close().catch(() => undefined);
  }

  async close() {
    if (!this.#closed) await this.#release();
  }
}

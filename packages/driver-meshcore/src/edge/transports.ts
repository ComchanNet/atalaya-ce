// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- types for meshcore.js, which ships none
/// <reference path="./meshcore.d.ts" />
// USB and TCP links to a companion radio. meshcore.js frames the bytes; these subclasses open the
// link themselves so open errors reach the caller instead of the console.
import { SerialConnection, TCPConnection } from "@liamcottle/meshcore.js";
import type { SerialPort } from "serialport";
import { Code } from "./frames";

/**
 * Replies meshcore.js does not know, which it would log as "unhandled frame". The runtime reads
 * them from the raw "rx" event, so they skip the library's parser.
 */
export const OWN_FRAMES: ReadonlySet<number> = new Set([Code.AutoAddConfig, Code.Stats, Code.CliReply]);

/** Emitted once the byte stream is open, before the companion handshake. */
export const TRANSPORT_OPEN = "atalaya:transport-open";
/** Emitted when the byte stream fails. Carries an Error. */
export const TRANSPORT_ERROR = "atalaya:transport-error";

/** How long the port must be quiet before the radio is asked anything, and how long to wait for that. */
const QUIET_MS = 150;
const SETTLE_MS = 1_000;

/**
 * Until the returned promise settles, `heard` is to be called for what arrives. A radio on USB reports what
 * it hears even while nobody reads, until its buffer is full. The last of those frames is cut off, and would
 * swallow the first answer.
 */
function settled(): { heard: () => void; quiet: Promise<void> } {
  let heard = () => {};
  const quiet = new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      clearTimeout(limit);
      resolve();
    };
    const limit = setTimeout(done, SETTLE_MS);
    let timer = setTimeout(done, QUIET_MS);
    heard = () => {
      clearTimeout(timer);
      timer = setTimeout(done, QUIET_MS);
    };
  });
  return { heard, quiet };
}

export class UsbCompanion extends SerialConnection {
  override onFrameReceived(frame: Uint8Array | number[]): void {
    if (OWN_FRAMES.has(frame[0] ?? -1)) return void this.emit("rx", frame);
    super.onFrameReceived(frame);
  }

  #port: SerialPort | undefined;

  constructor(readonly path: string) {
    super();
  }

  override async connect(): Promise<void> {
    const { SerialPort } = await import("serialport");
    const port = new SerialPort({ path: this.path, baudRate: 115200, autoOpen: false });
    this.#port = port;
    let stale: (() => void) | undefined;
    port.on("data", (data: Buffer) => (stale ? stale() : void this.onDataReceived(data)));
    port.on("error", (err: Error) => this.emit(TRANSPORT_ERROR, err));
    port.on("close", () => this.onDisconnected());
    port.open((err) => {
      if (err) return this.emit(TRANSPORT_ERROR, err);
      this.emit(TRANSPORT_OPEN);
      const { heard, quiet } = settled();
      stale = heard;
      void quiet.then(() => {
        stale = undefined;
        if (port.isOpen) void this.onConnected();
      });
    });
  }

  override async write(bytes: Uint8Array): Promise<void> {
    const port = this.#port;
    if (!port?.isOpen) throw new Error("serial port is closed");
    await new Promise<void>((resolve, reject) =>
      port.write(Buffer.from(bytes), (err) => (err ? reject(err) : resolve())),
    );
  }

  override async close(): Promise<void> {
    const port = this.#port;
    if (!port?.isOpen) return;
    await new Promise<void>((resolve) => port.close(() => resolve()));
  }
}

/**
 * A name with several addresses, such as one for IPv4 and one for IPv6, fails with an error for each of
 * them, inside one that says nothing.
 */
const explained = (err: Error): Error =>
  !err.message && err instanceof AggregateError
    ? new Error(err.errors.map((e: Error) => e.message).join("; ") || "The connection failed.")
    : err;

export class TcpCompanion extends TCPConnection {
  override onFrameReceived(frame: Uint8Array | number[]): void {
    if (OWN_FRAMES.has(frame[0] ?? -1)) return void this.emit("rx", frame);
    super.onFrameReceived(frame);
  }

  override async connect(): Promise<void> {
    const { Socket } = await import("node:net");
    const socket = new Socket();
    this.socket = socket;
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 15_000);
    socket.on("data", (data: Buffer) => this.onSocketDataReceived(data));
    socket.on("error", (err: Error) => this.emit(TRANSPORT_ERROR, explained(err)));
    socket.on("close", () => this.onDisconnected());
    socket.connect(this.port, this.host, () => {
      this.emit(TRANSPORT_OPEN);
      void this.onConnected();
    });
  }

  override close(): void {
    this.socket?.destroy();
  }
}

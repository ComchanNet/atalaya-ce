// Writes firmware to an ESP32 radio with Espressif's own esptool-js, which speaks to the loader every
// chip has in ROM. Only the program is replaced. Where it goes is read from the chip, not from the file:
// the radio's settings, name and keys lie next to it, in places a file made for another layout would hit.
import { delay } from "@atalaya/driver-core";
import {
  PARTITION_TABLE_AT,
  PARTITION_TABLE_BYTES,
  programSlot,
  readPartitions,
  startNote,
} from "@atalaya/driver-core/partitions";
import type { Esp32Firmware } from "@atalaya/driver-core/firmware";
import type { FlashProgress } from "@atalaya/protocol";
import { ESPLoader, Transport } from "esptool-js";
import type { FlashPort, FlashPorts } from "./port";

export interface WriteHooks {
  progress(p: FlashProgress): void;
  /** Called right before the first change to the radio: from here on it must not be stopped. */
  writing(): void;
}
/** In hexadecimal. Browsers have none of their own. */
export type Md5 = (data: Uint8Array) => string;

const ROM_BAUD = 115_200;
/** For a radio with a USB chip in front of it. One on its own USB port ignores the speed. */
const FAST_BAUD = 460_800;

const UNPLUGGED = "The radio was unplugged. Plug it in again and try once more.";

/** Puts a FlashPort under esptool-js, which expects a browser's serial port. */
class PortTransport extends Transport {
  #port: FlashPort | undefined;
  #lines = { dtr: false, rts: false };

  constructor(
    private readonly ports: FlashPorts,
    private readonly path: string,
    private readonly usb: { vendorId?: string; productId?: string } | undefined,
  ) {
    super({} as ConstructorParameters<typeof Transport>[0], false);
  }

  override getInfo = () => "";
  override getVid = () => hexId(this.usb?.vendorId);
  override getPid = () => hexId(this.usb?.productId);
  override trace(): void {}
  override async readLoop(): Promise<void> {}
  override async flushOutput(): Promise<void> {}
  override async waitForUnlock(): Promise<void> {}

  override async connect(baud = ROM_BAUD): Promise<void> {
    const port = await this.ports.open(this.path, baud);
    this.#port = port;
    this.baudrate = baud;
    const self = this as unknown as { buffer: Uint8Array };
    self.buffer = new Uint8Array(0);
    port.onData = (bytes) => {
      const both = new Uint8Array(self.buffer.length + bytes.length);
      both.set(self.buffer);
      both.set(bytes, self.buffer.length);
      self.buffer = both;
    };
  }

  override async disconnect(): Promise<void> {
    const port = this.#port;
    this.#port = undefined;
    await port?.close();
  }

  /** Does not wait out the time for an answer from a radio that is no longer there. */
  override async read(timeout: number): Promise<Uint8Array> {
    let timer: ReturnType<typeof setInterval> | undefined;
    const gone = new Promise<never>((_, reject) => {
      timer = setInterval(() => {
        if (!this.#port?.open) reject(new Error(UNPLUGGED));
      }, 100);
    });
    const answer = this.#answer(timeout);
    answer.catch(() => undefined);
    try {
      return await Promise.race([answer, gone]);
    } finally {
      clearInterval(timer);
    }
  }

  /**
   * esptool-js looks at the clock before it looks at what came in. When the program itself was held up for
   * longer than the time for an answer, as short as 200 ms, it gave up on one that was there.
   */
  async #answer(timeout: number): Promise<Uint8Array> {
    try {
      return await super.read(timeout);
    } catch (err) {
      await delay(0);
      if ((this as unknown as { buffer: Uint8Array }).buffer.length === 0) throw err;
      return super.read(timeout);
    }
  }

  override async write(data: Uint8Array): Promise<void> {
    if (!this.#port?.open) throw new Error(UNPLUGGED);
    await this.#port.write(this.slipWriter(data));
  }

  override async changeBaudrate(baud: number): Promise<boolean> {
    await this.#port?.setBaud(baud);
    this.baudrate = baud;
    return false;
  }

  async #set(lines: Partial<{ dtr: boolean; rts: boolean }>) {
    this.#lines = { ...this.#lines, ...lines };
    await this.#port?.signals(this.#lines);
  }
  override setRTS = (state: boolean) => this.#set({ rts: state });
  override setDTR = (state: boolean) => this.#set({ dtr: state });
  override setSignals = (dtr?: boolean, rts?: boolean) =>
    this.#set({ ...(dtr === undefined ? {} : { dtr }), ...(rts === undefined ? {} : { rts }) });

  /** Restarts the chip into its program: a pulse on its reset line. */
  async restart(): Promise<void> {
    if (!this.#port?.open) return;
    await this.setSignals(false, true);
    await delay(200);
    await this.setSignals(false, false);
    await delay(200);
  }
}

const hexId = (id: string | undefined) => (id ? parseInt(id, 16) : undefined);

export async function writeEsp32(
  ports: FlashPorts,
  path: string,
  firmware: Esp32Firmware,
  { progress, writing }: WriteHooks,
  md5: Md5,
): Promise<void> {
  const device = (await ports.list()).find((d) => d.path === path || d.byId === path);
  const transport = new PortTransport(ports, path, device);
  try {
    const loader = new ESPLoader({
      transport,
      baudrate: device?.vendorId === "303a" ? ROM_BAUD : FAST_BAUD,
      // It would write its progress to the log.
      terminal: { clean: () => undefined, write: () => undefined, writeLine: () => undefined },
    });
    try {
      await loader.main();
    } catch (err) {
      throw new Error(
        `The radio did not go into its update mode. Hold its BOOT button while you plug it in, then try again. (${firstLine(err)})`,
      );
    }
    const chip = loader.chip.CHIP_NAME;
    if (chip !== firmware.chip)
      throw new Error(
        `This firmware is for an ${firmware.chip}, and the radio has an ${chip}. Nothing was changed.`,
      );
    const table = readPartitions(await loader.readFlash(PARTITION_TABLE_AT, PARTITION_TABLE_BYTES));
    const slot = table && programSlot(table);
    if (!slot)
      throw new Error(
        "The radio's memory has no layout Atalaya can read, so it cannot tell where the settings are. Nothing was changed.",
      );
    if (firmware.app.length > slot.size)
      throw new Error(
        `This firmware needs ${kib(firmware.app.length)} KiB, and the radio's memory is laid out for ${kib(slot.size)} KiB. Installing it would erase the radio's settings, so nothing was changed.`,
      );
    writing();
    const write = (
      data: Uint8Array,
      address: number,
      reportProgress?: (_: number, n: number, of: number) => void,
    ) =>
      loader.writeFlash({
        fileArray: [{ data, address }],
        flashMode: "keep",
        flashFreq: "keep",
        flashSize: "keep",
        eraseAll: false,
        compress: true,
        // Each part is read back by the chip and compared.
        calculateMD5Hash: md5,
        ...(reportProgress ? { reportProgress } : {}),
      });
    await write(firmware.app, slot.offset, (_, written, total) =>
      progress({ phase: "writing", percent: Math.floor((100 * written) / total) }),
    );
    // Last, so that a radio unplugged before this still starts the program it had in the other slot.
    const note = startNote(table);
    if (note) await write(new Uint8Array(note.size).fill(0xff), note.offset);
  } finally {
    await transport.restart().catch(() => undefined);
    await transport.disconnect().catch(() => undefined);
  }
}

const kib = (bytes: number) => Math.ceil(bytes / 1024);
const firstLine = (err: unknown) =>
  String((err as Error)?.message ?? err)
    .split("\n")[0]!
    .slice(0, 120);

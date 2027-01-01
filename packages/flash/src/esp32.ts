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
  type Partition,
} from "@atalaya/driver-core/partitions";
import type { Esp32Firmware } from "@atalaya/driver-core/firmware";
import type { FlashProgress } from "@atalaya/protocol";
import { ESPLoader, Transport } from "esptool-js";
import { FlashError, PortInUse } from "./error";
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
const unplugged = () => new FlashError("unplugged", UNPLUGGED);

/** Puts a FlashPort under esptool-js, which expects a browser's serial port. */
class PortTransport extends Transport {
  /** Why the port did not open. esptool-js reports every failure as a radio that does not answer. */
  inUse: PortInUse | undefined;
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
    const port = await this.ports.open(this.path, baud).catch((err: unknown) => {
      if (err instanceof PortInUse) this.inUse = err;
      throw err;
    });
    this.inUse = undefined;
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
        if (!this.#port?.open) reject(unplugged());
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
    if (!this.#port?.open) throw unplugged();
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

/** Runs `use` with the radio in its update mode, and restarts it into its program at the end. */
async function inUpdateMode<T>(
  ports: FlashPorts,
  path: string,
  use: (loader: ESPLoader, chip: string) => Promise<T>,
): Promise<T> {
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
      if (transport.inUse) throw transport.inUse;
      throw new FlashError(
        "no-update-mode",
        `The radio did not go into its update mode. Hold its BOOT button while you plug it in, then try again. (${firstLine(err)})`,
      );
    }
    return await use(loader, loader.chip.CHIP_NAME);
  } finally {
    await transport.restart().catch(() => undefined);
    await transport.disconnect().catch(() => undefined);
  }
}

function sameChip(firmware: string, radio: string) {
  if (radio !== firmware)
    throw new FlashError(
      "wrong-chip",
      `This firmware is for an ${firmware}, and the radio has an ${radio}. Nothing was changed.`,
    );
}

/** Where a program of this size goes without touching the radio's settings. */
async function roomFor(loader: ESPLoader, size: number): Promise<{ table: Partition[]; slot: Partition }> {
  const table = readPartitions(await loader.readFlash(PARTITION_TABLE_AT, PARTITION_TABLE_BYTES));
  const slot = table && programSlot(table);
  if (!slot)
    throw new FlashError(
      "no-layout",
      "The radio's memory has no layout Atalaya can read, so it cannot tell where the settings are. Nothing was changed.",
    );
  if (size > slot.size)
    throw new FlashError(
      "too-large",
      `This firmware needs ${kib(size)} KiB, and the radio's memory is laid out for ${kib(slot.size)} KiB. Installing it would erase the radio's settings, so nothing was changed.`,
    );
  return { table, slot };
}

function write(
  loader: ESPLoader,
  data: Uint8Array,
  address: number,
  md5: Md5,
  opts: { eraseAll?: boolean; progress?: WriteHooks["progress"] } = {},
) {
  const { eraseAll = false, progress } = opts;
  return loader.writeFlash({
    fileArray: [{ data, address }],
    flashMode: "keep",
    flashFreq: "keep",
    flashSize: "keep",
    eraseAll,
    compress: true,
    // Each part is read back by the chip and compared.
    calculateMD5Hash: md5,
    ...(progress
      ? {
          reportProgress: (_: number, written: number, total: number) =>
            progress({ phase: "writing", percent: Math.floor((100 * written) / total) }),
        }
      : {}),
  });
}

/** Replaces the program. The radio's settings, name and keys stay. */
export function writeEsp32(
  ports: FlashPorts,
  path: string,
  firmware: Esp32Firmware,
  { progress, writing }: WriteHooks,
  md5: Md5,
): Promise<void> {
  return inUpdateMode(ports, path, async (loader, chip) => {
    sameChip(firmware.chip, chip);
    const { table, slot } = await roomFor(loader, firmware.app.length);
    writing();
    await write(loader, firmware.app, slot.offset, md5, { progress });
    // Last, so that a radio unplugged before this still starts the program it had in the other slot.
    const note = startNote(table);
    if (note) await write(loader, new Uint8Array(note.size).fill(0xff), note.offset, md5);
  });
}

/**
 * Erases the radio, its keys too, and writes a whole flash. Without the erasing its settings would
 * stay: they lie behind the end of the file.
 */
export function eraseAndWrite(
  ports: FlashPorts,
  path: string,
  image: { chip: string; bytes: Uint8Array },
  { progress, writing }: WriteHooks,
  md5: Md5,
): Promise<void> {
  return inUpdateMode(ports, path, async (loader, chip) => {
    sameChip(image.chip, chip);
    writing();
    await write(loader, image.bytes, 0, md5, { eraseAll: true, progress });
  });
}

export interface ChipInfo {
  chip: string;
  /** Whether a program of that size fits without erasing the radio's settings. */
  canKeep: boolean;
  whyNot?: string;
}

/** Looks at the chip and its memory, and changes nothing. */
export function readChip(ports: FlashPorts, path: string, appSize: number): Promise<ChipInfo> {
  return inUpdateMode(ports, path, async (loader, chip) => {
    try {
      await roomFor(loader, appSize);
      return { chip, canKeep: true };
    } catch (error) {
      if (!(error instanceof FlashError) || error.code === "unplugged") throw error;
      return { chip, canKeep: false, whyNot: error.message };
    }
  });
}

const kib = (bytes: number) => Math.ceil(bytes / 1024);
const firstLine = (err: unknown) =>
  String((err as Error)?.message ?? err)
    .split("\n")[0]!
    .slice(0, 120);

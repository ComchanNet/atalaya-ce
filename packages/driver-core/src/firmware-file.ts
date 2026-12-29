// Reads a firmware file: which chip it is for, whether it is whole, and the program inside it. The
// server checks a file with it before a radio's owner is asked, and the edge again before it writes.
// Node only (zlib, crypto), so not part of the package's index, which browsers import too.
import { MAX_FIRMWARE_FILE_BYTES } from "@atalaya/protocol";
import { createHash } from "node:crypto";
import { inflateRawSync } from "node:zlib";

/** The largest file taken: more than any MeshCore build, and than a radio's flash has room for. */
export const MAX_FIRMWARE_BYTES = MAX_FIRMWARE_FILE_BYTES;

/** The file cannot be installed. The message is for the person who chose it. */
export class FirmwareFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FirmwareFileError";
  }
}

export interface Esp32Firmware {
  platform: "esp32";
  /** As Espressif's tools name it, such as "ESP32-S3". */
  chip: string;
  /** The program alone, also when the file holds a whole flash. */
  app: Uint8Array;
  /** The file held a whole flash: start-up code, partition table and program. */
  merged: boolean;
}

export interface Nrf52Firmware {
  platform: "nrf52";
  chip: "nRF52";
  app: Uint8Array;
  /** What the radio's update mode checks before it takes the program. */
  init: Uint8Array;
}

export type Firmware = Esp32Firmware | Nrf52Firmware;

/** Reads a file, or throws a FirmwareFileError that says what is wrong with it. */
export function readFirmware(bytes: Uint8Array): Firmware {
  if (!bytes.length) throw new FirmwareFileError("The file is empty.");
  if (bytes.length > MAX_FIRMWARE_BYTES)
    throw new FirmwareFileError(`The file is larger than ${MAX_FIRMWARE_BYTES / 1024 / 1024} MB.`);
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (file.length > 4 && file.readUInt32LE(0) === ZIP_ENTRY) return readDfuPackage(file);
  if (file.subarray(0, 4).toString("latin1") === "UF2\n")
    throw new FirmwareFileError(
      "This is a UF2 file, which only works by copying it onto the radio's USB drive. Choose the .zip file of the same build.",
    );
  if (/^:[0-9A-Fa-f]{10}/.test(file.subarray(0, 11).toString("latin1")))
    throw new FirmwareFileError("This is a HEX file, for a programmer. It cannot be installed over USB.");
  return readEsp32(file);
}

// ---- ESP32 -----------------------------------------------------------------------------------

/** Chip numbers in an image's header. */
const ESP_CHIPS: Record<number, string> = {
  0: "ESP32",
  2: "ESP32-S2",
  5: "ESP32-C3",
  9: "ESP32-S3",
  12: "ESP32-C2",
  13: "ESP32-C6",
  16: "ESP32-H2",
  18: "ESP32-P4",
  23: "ESP32-C5",
};
const IMAGE_MAGIC = 0xe9;
const IMAGE_HEADER = 24;
const SEGMENT_HEADER = 8;
/** An app's description is the first thing in it. Start-up code has none. */
const APP_DESCRIPTION = 0xabcd5432;
export const PARTITION_TABLE_AT = 0x8000;
export const PARTITION_TABLE_BYTES = 0xc00;

const NOT_FIRMWARE =
  "This is not firmware Atalaya can install. Choose a .bin file (ESP32) or a .zip (nRF52).";

function readEsp32(file: Buffer): Esp32Firmware {
  const table = file.length > PARTITION_TABLE_AT + PARTITION_ENTRY ? partitionsIn(file) : null;
  if (!table) {
    if (file[0] !== IMAGE_MAGIC) throw new FirmwareFileError(NOT_FIRMWARE);
    return { platform: "esp32", merged: false, ...readImage(file) };
  }
  const slot = programSlot(table);
  if (!slot || slot.offset >= file.length)
    throw new FirmwareFileError("This file holds a whole flash, but no program where it should be.");
  return { platform: "esp32", merged: true, ...readImage(file.subarray(slot.offset)) };
}

const partitionsIn = (file: Buffer) =>
  readPartitions(file.subarray(PARTITION_TABLE_AT, PARTITION_TABLE_AT + PARTITION_TABLE_BYTES));

/** Checks an app image to its last byte, and cuts off what follows it. */
function readImage(image: Buffer): { chip: string; app: Uint8Array } {
  const cut = new FirmwareFileError("The file is damaged or incomplete. Download it again.");
  if (image.length < IMAGE_HEADER + SEGMENT_HEADER + 4) throw cut;
  if (image[0] !== IMAGE_MAGIC) throw new FirmwareFileError(NOT_FIRMWARE);
  const chip = ESP_CHIPS[image.readUInt16LE(12)];
  if (!chip) throw new FirmwareFileError("This firmware is for a chip Atalaya does not know.");
  if (image.readUInt32LE(IMAGE_HEADER + SEGMENT_HEADER) !== APP_DESCRIPTION)
    throw new FirmwareFileError(
      "This file is only a part of the firmware, such as its start-up code. Choose the firmware itself.",
    );
  let at = IMAGE_HEADER;
  let checksum = 0xef;
  for (let i = 0; i < image[1]!; i++) {
    if (at + SEGMENT_HEADER > image.length) throw cut;
    const size = image.readUInt32LE(at + 4);
    at += SEGMENT_HEADER;
    if (at + size > image.length) throw cut;
    for (const b of image.subarray(at, at + size)) checksum ^= b;
    at += size;
  }
  // Padded so that the checksum is the last byte of a block of 16.
  const end = (at | 15) + 1;
  if (end > image.length || image[end - 1] !== checksum) throw cut;
  const hashed = image[23] === 1;
  const total = end + (hashed ? 32 : 0);
  if (total > image.length) throw cut;
  if (hashed) {
    const hash = createHash("sha256").update(image.subarray(0, end)).digest();
    if (!hash.equals(image.subarray(end, total))) throw cut;
  }
  return { chip, app: image.subarray(0, total) };
}

export interface Partition {
  type: number;
  subtype: number;
  offset: number;
  size: number;
  label: string;
}
const PARTITION_ENTRY = 32;
const PARTITION_MAGIC = 0x50aa;
const APP = 0;
const DATA = 1;
const OTA_DATA = 0;

/** An ESP32's partition table, or null when there is none at that place. */
export function readPartitions(table: Uint8Array): Partition[] | null {
  const b = Buffer.from(table.buffer, table.byteOffset, table.byteLength);
  const found: Partition[] = [];
  for (let at = 0; at + PARTITION_ENTRY <= b.length; at += PARTITION_ENTRY) {
    if (b.readUInt16LE(at) !== PARTITION_MAGIC) break;
    found.push({
      type: b[at + 2]!,
      subtype: b[at + 3]!,
      offset: b.readUInt32LE(at + 4),
      size: b.readUInt32LE(at + 8),
      label: b
        .subarray(at + 12, at + 28)
        .toString("latin1")
        .replace(/\0.*$/s, ""),
    });
  }
  return found.length ? found : null;
}

/** Where the program goes that the chip starts when it has no note of another: the first slot. */
export const programSlot = (table: Partition[]) =>
  table.filter((p) => p.type === APP).sort((a, b) => a.offset - b.offset)[0];

/** The note of which slot to start. Blank, the chip starts the first. */
export const startNote = (table: Partition[]) => table.find((p) => p.type === DATA && p.subtype === OTA_DATA);

// ---- nRF52 -----------------------------------------------------------------------------------

/** The kind of device the radios' update mode takes programs for. */
const NRF52_DEVICE = 0x0052;

function readDfuPackage(zip: Buffer): Nrf52Firmware {
  const files = readZip(zip);
  const text = files.get("manifest.json");
  if (!text)
    throw new FirmwareFileError(
      "This .zip file is not a firmware package: it has no manifest.json. Do not unpack or repack the download.",
    );
  const json = text().toString("utf8");
  let manifest: Record<string, { bin_file?: unknown; dat_file?: unknown } | undefined>;
  try {
    manifest = (JSON.parse(json) as { manifest: typeof manifest }).manifest;
    if (!manifest || typeof manifest !== "object") throw new Error("no manifest");
  } catch {
    throw new FirmwareFileError("The firmware package's manifest.json cannot be read.");
  }
  if (["softdevice", "bootloader", "softdevice_bootloader"].some((k) => manifest[k]))
    throw new FirmwareFileError(
      "This package also replaces the radio's start-up code, which Atalaya does not install. Choose the firmware itself.",
    );
  const part = (name: unknown) => {
    const read = typeof name === "string" ? files.get(name) : undefined;
    if (!read) throw new FirmwareFileError("The firmware package is incomplete. Download it again.");
    return read();
  };
  const app = part(manifest.application?.bin_file);
  const init = part(manifest.application?.dat_file);
  if (!app.length || init.length < 14 || init.length > 512)
    throw new FirmwareFileError("The firmware package is damaged. Download it again.");
  if (init.readUInt16LE(0) !== NRF52_DEVICE)
    throw new FirmwareFileError("This firmware package is not for an nRF52 radio.");
  if (init.readUInt16LE(init.length - 2) !== crc16(app))
    throw new FirmwareFileError("The firmware package is damaged. Download it again.");
  return { platform: "nrf52", chip: "nRF52", app, init };
}

/** CRC-16/CCITT-FALSE, which the radios' update mode uses for the program and for each packet. */
export function crc16(bytes: Uint8Array, crc = 0xffff): number {
  for (const b of bytes) {
    crc = ((crc >> 8) | (crc << 8)) & 0xffff;
    crc ^= b;
    crc ^= (crc & 0xff) >> 4;
    crc ^= (crc << 12) & 0xffff;
    crc ^= ((crc & 0xff) << 5) & 0xffff;
  }
  return crc & 0xffff;
}

const ZIP_ENTRY = 0x04034b50;
const ZIP_DIRECTORY = 0x02014b50;
const ZIP_END = 0x06054b50;
const MAX_ZIP_ENTRIES = 64;

/** The files in a .zip archive by name, each unpacked when it is asked for. */
function readZip(zip: Buffer): Map<string, () => Buffer> {
  const bad = new FirmwareFileError("The .zip file is damaged or incomplete. Download it again.");
  // The end record is last, but for a comment of up to 64 KiB.
  let end = zip.length - 22;
  while (end >= 0 && end > zip.length - 22 - 0x10000 && zip.readUInt32LE(end) !== ZIP_END) end--;
  if (end < 0 || zip.readUInt32LE(end) !== ZIP_END) throw bad;
  const files = new Map<string, () => Buffer>();
  try {
    const count = zip.readUInt16LE(end + 10);
    if (count > MAX_ZIP_ENTRIES) throw bad;
    let at = zip.readUInt32LE(end + 16);
    for (let i = 0; i < count; i++) {
      if (zip.readUInt32LE(at) !== ZIP_DIRECTORY) throw bad;
      const method = zip.readUInt16LE(at + 10);
      const packed = zip.readUInt32LE(at + 20);
      const size = zip.readUInt32LE(at + 24);
      const nameLength = zip.readUInt16LE(at + 28);
      const start = zip.readUInt32LE(at + 42);
      const name = zip.subarray(at + 46, at + 46 + nameLength).toString("utf8");
      files.set(name, () => unpack(zip, start, method, packed, size, bad));
      at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    }
  } catch {
    throw bad;
  }
  return files;
}

function unpack(zip: Buffer, start: number, method: number, packed: number, size: number, bad: Error) {
  try {
    if (zip.readUInt32LE(start) !== ZIP_ENTRY || size > MAX_FIRMWARE_BYTES) throw bad;
    const from = start + 30 + zip.readUInt16LE(start + 26) + zip.readUInt16LE(start + 28);
    const data = zip.subarray(from, from + packed);
    if (data.length !== packed || (method !== 0 && method !== 8)) throw bad;
    const out = method === 0 ? data : inflateRawSync(data, { maxOutputLength: size || 1 });
    if (out.length !== size) throw bad;
    return out;
  } catch {
    throw bad;
  }
}

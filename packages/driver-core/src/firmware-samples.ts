// Firmware files made up for tests: whole and valid, with nothing that runs in them.
import { createHash } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { crc16, PARTITION_TABLE_AT } from "./firmware-file";

/** An ESP32 program of about `size` bytes. */
export function sampleEsp32App({ chipId = 9, size = 20_000, fill = 0x5a } = {}): Buffer {
  const data = Buffer.alloc(size & ~3, fill);
  data.writeUInt32LE(0xabcd5432, 0);
  const header = Buffer.alloc(24);
  header[0] = 0xe9;
  header[1] = 1; // segments
  header.writeUInt16LE(chipId, 12);
  header[23] = 1; // a hash follows
  const segment = Buffer.alloc(8);
  segment.writeUInt32LE(0x3c000020, 0);
  segment.writeUInt32LE(data.length, 4);
  const body = Buffer.concat([header, segment, data]);
  const padded = Buffer.concat([body, Buffer.alloc((body.length | 15) + 1 - body.length)]);
  padded[padded.length - 1] = data.reduce((c, b) => c ^ b, 0xef);
  return Buffer.concat([padded, createHash("sha256").update(padded).digest()]);
}

export interface SamplePartition {
  type: number;
  subtype: number;
  offset: number;
  size: number;
  label: string;
}
/** How MeshCore lays out 16 MB, as on a Heltec V4. */
export const SAMPLE_LAYOUT: SamplePartition[] = [
  { type: 1, subtype: 2, offset: 0x9000, size: 0x5000, label: "nvs" },
  { type: 1, subtype: 0, offset: 0xe000, size: 0x2000, label: "otadata" },
  { type: 0, subtype: 0x10, offset: 0x10000, size: 0x640000, label: "app0" },
  { type: 0, subtype: 0x11, offset: 0x650000, size: 0x640000, label: "app1" },
  { type: 1, subtype: 0x82, offset: 0xc90000, size: 0x360000, label: "spiffs" },
];

export function samplePartitionTable(layout = SAMPLE_LAYOUT): Buffer {
  const table = Buffer.alloc(0xc00, 0xff);
  layout.forEach((p, i) => {
    const at = i * 32;
    table.fill(0, at, at + 32);
    table.writeUInt16LE(0x50aa, at);
    table[at + 2] = p.type;
    table[at + 3] = p.subtype;
    table.writeUInt32LE(p.offset, at + 4);
    table.writeUInt32LE(p.size, at + 8);
    table.write(p.label, at + 12, "latin1");
  });
  return table;
}

/** A whole flash up to the end of the program, as `-merged.bin` files are. */
export function sampleMerged(app: Buffer, layout = SAMPLE_LAYOUT): Buffer {
  const at = layout.find((p) => p.type === 0)!.offset;
  const flash = Buffer.alloc(at + app.length, 0xff);
  flash[0] = 0xe9;
  samplePartitionTable(layout).copy(flash, PARTITION_TABLE_AT);
  app.copy(flash, at);
  return flash;
}

export function sampleZip(files: Record<string, Buffer | string>, { deflate = true } = {}): Buffer {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let at = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content);
    const packed = deflate ? deflateRawSync(data) : data;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(deflate ? 8 : 0, 10);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(at, 42);
    parts.push(local, Buffer.from(name), packed);
    directory.push(entry, Buffer.from(name));
    at += 30 + name.length + packed.length;
  }
  const list = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(list.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, list, end]);
}

/** What adafruit-nrfutil writes next to the program: device, versions, SoftDevice, checksum. */
export function sampleInit(app: Buffer, device = 0x52): Buffer {
  const init = Buffer.alloc(14);
  init.writeUInt16LE(device, 0);
  init.writeUInt16LE(0xffff, 2);
  init.writeUInt32LE(0xffffffff, 4);
  init.writeUInt16LE(1, 8);
  init.writeUInt16LE(0x00b6, 10);
  init.writeUInt16LE(crc16(app), 12);
  return init;
}

/** An nRF52 package around a program of `size` bytes. */
export function sampleDfuPackage({
  size = 9_000,
  device = 0x52,
  manifest = {} as object,
  deflate = true,
} = {}) {
  const app = Buffer.from(Array.from({ length: size }, (_, i) => (i * 7) & 0xff));
  return sampleZip(
    {
      "firmware.bin": app,
      "firmware.dat": sampleInit(app, device),
      "manifest.json": JSON.stringify({
        manifest: {
          application: { bin_file: "firmware.bin", dat_file: "firmware.dat" },
          dfu_version: 0.5,
          ...manifest,
        },
      }),
    },
    { deflate },
  );
}

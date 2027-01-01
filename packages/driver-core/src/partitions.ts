// How an ESP32's memory is laid out, read from the table that is in it. Runs in browsers too.

export const PARTITION_TABLE_AT = 0x8000;
export const PARTITION_TABLE_BYTES = 0xc00;

export interface Partition {
  type: number;
  subtype: number;
  offset: number;
  size: number;
  label: string;
}
export const PARTITION_ENTRY = 32;
const PARTITION_MAGIC = 0x50aa;
const APP = 0;
const DATA = 1;
const OTA_DATA = 0;

/** An ESP32's partition table, or null when there is none at that place. */
export function readPartitions(table: Uint8Array): Partition[] | null {
  const b = new DataView(table.buffer, table.byteOffset, table.byteLength);
  const found: Partition[] = [];
  for (let at = 0; at + PARTITION_ENTRY <= b.byteLength; at += PARTITION_ENTRY) {
    if (b.getUint16(at, true) !== PARTITION_MAGIC) break;
    found.push({
      type: table[at + 2]!,
      subtype: table[at + 3]!,
      offset: b.getUint32(at + 4, true),
      size: b.getUint32(at + 8, true),
      label: String.fromCharCode(...table.subarray(at + 12, at + 28)).replace(/\0.*$/s, ""),
    });
  }
  return found.length ? found : null;
}

/** Where the program goes that the chip starts when it has no note of another: the first slot. */
export const programSlot = (table: Partition[]) =>
  table.filter((p) => p.type === APP).sort((a, b) => a.offset - b.offset)[0];

/** The note of which slot to start. Blank, the chip starts the first. */
export const startNote = (table: Partition[]) => table.find((p) => p.type === DATA && p.subtype === OTA_DATA);

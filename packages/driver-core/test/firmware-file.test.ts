import { describe, expect, it } from "vitest";
import {
  crc16,
  MAX_FIRMWARE_BYTES,
  programSlot,
  readFirmware,
  readPartitions,
  startNote,
} from "../src/firmware-file";
import {
  SAMPLE_LAYOUT,
  sampleDfuPackage,
  sampleEsp32App,
  sampleMerged,
  samplePartitionTable,
  sampleZip,
} from "../src/firmware-samples";

const problem = (bytes: Uint8Array) => {
  try {
    readFirmware(bytes);
  } catch (err) {
    return (err as Error).message;
  }
  return "taken";
};

describe("ESP32 firmware", () => {
  it("is read alone, and out of a whole flash", () => {
    const app = sampleEsp32App();
    expect(readFirmware(app)).toMatchObject({ platform: "esp32", chip: "ESP32-S3", merged: false });
    const merged = readFirmware(sampleMerged(app));
    expect(merged).toMatchObject({ platform: "esp32", chip: "ESP32-S3", merged: true });
    expect(Buffer.from(merged.app).equals(app)).toBe(true);
    expect(readFirmware(sampleEsp32App({ chipId: 5 }))).toMatchObject({ chip: "ESP32-C3" });
    // What follows the program is no part of it.
    expect(readFirmware(Buffer.concat([app, Buffer.alloc(4096, 0xff)])).app).toHaveLength(app.length);
  });

  it("is refused when cut off or changed", () => {
    const app = sampleEsp32App();
    expect(problem(app.subarray(0, app.length - 1))).toMatch(/damaged or incomplete/);
    expect(problem(app.subarray(0, 9000))).toMatch(/damaged or incomplete/);
    // One bit in the program, and two that leave the simple checksum as it was.
    const bit = Buffer.from(app);
    bit[5000]! ^= 1;
    expect(problem(bit)).toMatch(/damaged/);
    bit[5001]! ^= 1;
    expect(problem(bit)).toMatch(/damaged/);
    const merged = sampleMerged(app);
    expect(problem(merged.subarray(0, 0x10000 + 200))).toMatch(/damaged or incomplete/);
    expect(problem(merged.subarray(0, 0xf000))).toMatch(/no program/);
  });

  it("is not a part of it, for another chip, or another kind of file", () => {
    const boot = sampleEsp32App();
    boot.writeUInt32LE(0, 32);
    expect(problem(boot)).toMatch(/only a part/);
    expect(problem(sampleEsp32App({ chipId: 77 }))).toMatch(/does not know/);
    expect(problem(Buffer.from("UF2\nWQ]\x9e and more"))).toMatch(/UF2/);
    expect(problem(Buffer.from(":020000040000FA\n"))).toMatch(/HEX/);
    expect(problem(Buffer.from("<html>Not found</html>"))).toMatch(/not firmware/);
    expect(problem(Buffer.alloc(0))).toMatch(/empty/);
    expect(problem(Buffer.alloc(MAX_FIRMWARE_BYTES + 1))).toMatch(/larger than 8 MB/);
  });

  it("reads where things are on the chip", () => {
    const table = readPartitions(samplePartitionTable())!;
    expect(table).toEqual(SAMPLE_LAYOUT);
    expect(programSlot(table)?.label).toBe("app0");
    expect(startNote(table)?.offset).toBe(0xe000);
    expect(readPartitions(Buffer.alloc(0xc00, 0xff))).toBeNull();
  });
});

describe("nRF52 firmware", () => {
  it("is read from its package, packed or not", () => {
    for (const deflate of [true, false]) {
      const f = readFirmware(sampleDfuPackage({ deflate }));
      expect(f).toMatchObject({ platform: "nrf52", chip: "nRF52" });
      expect(f.app).toHaveLength(9000);
      expect(f.platform === "nrf52" && f.init.length).toBe(14);
    }
    // The check value published for this checksum.
    expect(crc16(Buffer.from("123456789"))).toBe(0x29b1);
  });

  it("is refused when damaged, or not a program for these radios", () => {
    const whole = sampleDfuPackage({ deflate: false });
    const changed = Buffer.from(whole);
    changed[2000]! ^= 1;
    expect(problem(changed)).toMatch(/damaged/);
    expect(problem(whole.subarray(0, 5000))).toMatch(/damaged or incomplete/);
    expect(problem(sampleDfuPackage({ device: 0x51 }))).toMatch(/not for an nRF52/);
    expect(problem(sampleZip({ "readme.txt": "hello" }))).toMatch(/no manifest\.json/);
    expect(problem(sampleZip({ "manifest.json": "{" }))).toMatch(/cannot be read/);
    expect(
      problem(sampleZip({ "manifest.json": '{"manifest":{"application":{"bin_file":"a","dat_file":"b"}}}' })),
    ).toMatch(/incomplete/);
    expect(problem(sampleDfuPackage({ manifest: { softdevice_bootloader: {} } }))).toMatch(/start-up code/);
  });

  it("does not unpack more than the package says", () => {
    const zip = sampleZip({ "manifest.json": "x".repeat(100_000) });
    // The directory now promises 10 bytes.
    const at = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    zip.writeUInt32LE(10, at + 24);
    expect(problem(zip)).toMatch(/damaged/);
  });
});

import { createHash } from "node:crypto";
import { sampleEsp32App, sampleMerged } from "@atalaya/driver-core/firmware-samples";
import { describe, expect, it } from "vitest";
import { eraseAndWrite, readChip, writeEsp32 } from "../src";
import { FakeEsp32 } from "../src/testing";

const md5 = (d: Uint8Array) => createHash("md5").update(d).digest("hex");
const PORT = "/dev/ttyACM0";
const app = sampleEsp32App();
const bytes = sampleMerged(app);

function hooks() {
  const seen = { percents: [] as number[], written: false };
  return {
    seen,
    progress: (p: { percent?: number }) => void seen.percents.push(p.percent ?? -1),
    writing: () => void (seen.written = true),
  };
}

describe("erasing a radio", { timeout: 30_000 }, () => {
  it("leaves nothing but the new firmware", async () => {
    const radio = new FakeEsp32();
    radio.flash.fill(0x42, 0x9000, 0xf000); // settings
    radio.flash.fill(0x42, 0xc90000, 0xc91000); // the radio's key
    const h = hooks();
    await eraseAndWrite(radio, PORT, { chip: "ESP32-S3", bytes }, h, md5);
    expect(radio.flash.subarray(0, bytes.length).equals(bytes)).toBe(true);
    expect(radio.flash.subarray(bytes.length).every((b) => b === 0xff)).toBe(true);
    expect(h.seen.percents.at(-1)).toBe(100);
    expect(radio.mode).toBe("program");
  });

  it("says 0% once it is erased, and nothing before", async () => {
    const radio = new FakeEsp32();
    radio.flash.fill(0x42, 0xc90000, 0xc91000);
    const keyAt: [number, boolean][] = [];
    const progress = ({ percent }: { percent?: number }) =>
      void keyAt.push([percent ?? -1, radio.flash[0xc90000] === 0x42]);
    await eraseAndWrite(radio, PORT, { chip: "ESP32-S3", bytes }, { ...hooks(), progress }, md5);
    expect(keyAt[0]).toEqual([0, false]);
  });

  it("changes nothing on another chip", async () => {
    const radio = new FakeEsp32(5);
    const before = md5(radio.flash);
    const h = hooks();
    await expect(eraseAndWrite(radio, PORT, { chip: "ESP32-S3", bytes }, h, md5)).rejects.toMatchObject({
      code: "wrong-chip",
    });
    expect(md5(radio.flash)).toBe(before);
    expect(h.seen.written).toBe(false);
  });

  it("says when the radio is unplugged, and works the next time", async () => {
    const radio = new FakeEsp32();
    radio.unplugAfter = 1;
    await expect(eraseAndWrite(radio, PORT, { chip: "ESP32-S3", bytes }, hooks(), md5)).rejects.toMatchObject(
      { code: "unplugged" },
    );
    radio.unplugAfter = Infinity;
    await eraseAndWrite(radio, PORT, { chip: "ESP32-S3", bytes }, hooks(), md5);
    expect(radio.flash.subarray(0, bytes.length).equals(bytes)).toBe(true);
  });
});

describe("looking at the chip", { timeout: 30_000 }, () => {
  it("says whether its settings can stay, and changes nothing", async () => {
    const radio = new FakeEsp32();
    const before = md5(radio.flash);
    expect(await readChip(radio, PORT, app.length)).toEqual({ chip: "ESP32-S3", canKeep: true });
    expect(md5(radio.flash)).toBe(before);
    expect(radio.restarts).toBe(1);
  });

  it("says why they cannot", async () => {
    expect(await readChip(new FakeEsp32(9, "own-usb", null), PORT, app.length)).toMatchObject({
      canKeep: false,
      whyNot: expect.stringContaining("no layout"),
    });
    expect(await readChip(new FakeEsp32(), PORT, 0x640001)).toMatchObject({
      canKeep: false,
      whyNot: expect.stringContaining("6400 KiB"),
    });
  });
});

it("errors of the other way to write have codes too", { timeout: 30_000 }, async () => {
  const firmware = { platform: "esp32" as const, chip: "ESP32-C3", app, merged: false };
  await expect(writeEsp32(new FakeEsp32(), PORT, firmware, hooks(), md5)).rejects.toMatchObject({
    code: "wrong-chip",
  });
});

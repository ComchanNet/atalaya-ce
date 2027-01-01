// In a file of its own: checking what was written keeps a slow machine busy for so long that the other
// radios' tests would run out of time beside it.
import { readFirmware } from "@atalaya/driver-core/firmware";
import { SAMPLE_LAYOUT, sampleEsp32App, sampleMerged } from "@atalaya/driver-core/firmware-samples";
import { describe, expect, it } from "vitest";
import { FakeEsp32, install } from "./fake-radios";

/** A few of the pieces it is sent in. */
const app = sampleEsp32App({ size: 60_000 });
const BY_ID = "/dev/serial/by-id/usb-radio-if00";

// At the same time: most of each is the pauses a real chip needs.
describe.concurrent("an ESP32 radio", { timeout: 30_000 }, () => {
  it.each(["own-usb", "usb-chip"] as const)("gets the program and nothing else (%s)", async (kind) => {
    const radio = new FakeEsp32(9, kind);
    // It runs the program an update over the air put in the second slot.
    radio.flash.fill(0x11, 0x9000, 0xe000);
    radio.flash.fill(0x22, 0xe000, 0x10000);
    radio.flash.fill(0x33, 0x650000, 0x660000);
    radio.flash.fill(0x44, 0xc90000, 0xca0000);
    const before = Buffer.from(radio.flash);
    const r = await install(radio, readFirmware(sampleMerged(app)), BY_ID);
    expect(r).toMatchObject({ error: null, written: true });
    expect(r.percents.at(-1)).toBe(100);
    expect(radio.flash.subarray(0x10000, 0x10000 + app.length).equals(app)).toBe(true);
    // The note of which slot to start is blank, so it starts the first.
    expect(radio.flash.subarray(0xe000, 0x10000).every((b) => b === 0xff)).toBe(true);
    for (const [from, to] of [
      [0, 0xe000],
      [0x650000, 0x1000000],
    ] as const)
      expect(radio.flash.subarray(from, to).equals(before.subarray(from, to))).toBe(true);
    expect(radio.mode).toBe("program");
    expect(radio.restarts).toBe(1);
    expect(radio.bauds).toEqual(kind === "own-usb" ? [115200] : [115200, 460800]);
  });

  it.each([
    ["firmware for another chip", new FakeEsp32(5), /for an ESP32-S3, and the radio has an ESP32-C3/],
    [
      "firmware its memory is not laid out for",
      new FakeEsp32(9, "own-usb", [
        ...SAMPLE_LAYOUT.slice(0, 2),
        { type: 0, subtype: 0x10, offset: 0x10000, size: 0x20000, label: "app0" },
      ]),
      /needs 196 KiB.*laid out for 128 KiB.*would erase the radio's settings/,
    ],
    ["memory it cannot read", new FakeEsp32(9, "own-usb", null), /no layout Atalaya can read/],
  ])("keeps what it has, given %s", async (_, radio, message) => {
    const before = Buffer.from(radio.flash);
    const r = await install(radio, readFirmware(sampleEsp32App({ size: 200_000 })));
    expect(r.error).toMatch(message);
    expect(r.written).toBe(false);
    expect(radio.flash.equals(before)).toBe(true);
    expect(radio.mode).toBe("program");
  });

  it("is not given up on because the edge was busy when it answered", async () => {
    const radio = new FakeEsp32();
    radio.stallMs = 300; // it has 200
    expect((await install(radio, readFirmware(app))).error).toBeNull();
  });

  it("is still told to start its other program when it was unplugged part-way", async () => {
    const radio = new FakeEsp32();
    radio.flash.fill(0x22, 0xe000, 0x10000);
    radio.unplugAfter = 100;
    const r = await install(radio, readFirmware(app));
    expect(r.error).toMatch(/unplugged|stopped/i);
    expect(r.written).toBe(true);
    expect(radio.flash.subarray(0xe000, 0x10000).every((b) => b === 0x22)).toBe(true);
    // Plugged in again, it takes the firmware.
    radio.unplugAfter = Infinity;
    expect((await install(radio, readFirmware(app))).error).toBeNull();
  });
});

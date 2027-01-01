import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FLASH_BOARDS, RADIO_PRESETS } from "../src/index";

describe("the boards a browser can set up", () => {
  it("are named once, and run the firmware with the edge built in", () => {
    expect(new Set(FLASH_BOARDS.map((b) => b.id)).size).toBe(FLASH_BOARDS.length);
    for (const b of FLASH_BOARDS) {
      expect(b.variant, b.id).toMatch(/_companion_observer_mqtt$/);
      expect(b.usb.length, b.id).toBeGreaterThan(0);
    }
  });

  // With ATALAYA_FIRMWARE_VARIANTS=<firmware>/scripts/atalaya-variants.txt
  it.skipIf(!process.env.ATALAYA_FIRMWARE_VARIANTS)("are all built for a release", () => {
    const built = readFileSync(process.env.ATALAYA_FIRMWARE_VARIANTS!, "utf8").split(/\s+/);
    for (const b of FLASH_BOARDS) expect(built).toContain(b.variant);
  });
});

it("frequencies are within what the firmware takes", () => {
  expect(RADIO_PRESETS.map((p) => [p.id, p.freqMHz, p.bwKHz, p.sf, p.cr])).toEqual([
    ["us", 910.525, 62.5, 7, 5],
    ["eu", 869.618, 62.5, 8, 5],
  ]);
});

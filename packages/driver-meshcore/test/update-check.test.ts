import { describe, expect, it } from "vitest";
import { parseUpdateCheck, updateRefusal } from "../src/edge/update-check";

describe("an observer companion's update commands", () => {
  const at = 1_800_000_000_000;

  it.each([
    [
      "[12s ago] update available: v1.19.0.1 (a1b2c3d) -> v1.19.0.2 (5acfdd7) (1 behind)",
      { version: "v1.19.0.2", checkedAt: at },
    ],
    [
      "update available: a1b2c3d -> v1.20.0.1 (5acfdd7) (new base) [partition change: cable flash]",
      { version: "v1.20.0.1", cable: true, checkedAt: at },
    ],
    ["up to date: v1.19.0.2 (5acfdd7)", { checkedAt: at }],
    ["OTA check started; run 'ota check' again in a few seconds", "running"],
    ["ERR: OTA update pending; retry check later", "running"],
    ["ERR: WiFi not connected", { checkError: "WiFi not connected" }],
    ["", { checkError: "It gave no answer." }],
    ["Unknown command", null],
    ["ERR: online OTA not supported on this build", null],
    ["ERR: online OTA not available", null],
  ])("reads %j", (reply, expected) => {
    expect(parseUpdateCheck(reply, at)).toEqual(expected);
  });

  it("knows a start from a refusal", () => {
    expect(updateRefusal("Updating to v1.19.0.2 (5acfdd7); reboots when done (~30s offline).")).toBeNull();
    expect(updateRefusal("Beginning update... (node will reboot if successful)")).toBeNull();
    expect(updateRefusal("OK: already up to date: v1.19.0.2 (5acfdd7)")).toMatch(/already up to date/);
    expect(updateRefusal("ERR: v1.20.0.1 (5acfdd7) needs cable flash (partition change)")).toBe(
      "v1.20.0.1 (5acfdd7) needs cable flash (partition change)",
    );
  });
});

import { MIN_PROTOCOL_VERSION, PROTOCOL_VERSION } from "@atalaya/protocol";
import { describe, expect, it } from "vitest";
import { edgeVersion } from "../src/lib/edge-version";

describe("an edge's version", () => {
  it("says nothing about an edge that is up to date, or never connected", () => {
    expect(edgeVersion(PROTOCOL_VERSION)).toBeNull();
    expect(edgeVersion(null)).toBeNull();
  });

  it("tells an edge the server refuses from one that is out of date", () => {
    expect(edgeVersion(MIN_PROTOCOL_VERSION - 1)).toEqual({ state: "refused" });
    expect(edgeVersion(PROTOCOL_VERSION + 1)).toEqual({ state: "newer" });
  });

  it("names something missing for every older version it accepts", () => {
    for (let v = MIN_PROTOCOL_VERSION; v < PROTOCOL_VERSION; v++) {
      const version = edgeVersion(v);
      expect(version?.state === "outdated" && version.missing.length).toBeGreaterThan(0);
    }
  });

  it("names only what that version lacks", () => {
    const missing = (v: number) => {
      const version = edgeVersion(v);
      return version?.state === "outdated" ? version.missing.join(" ") : "";
    };
    expect(missing(2)).toMatch(/MQTT/);
    expect(missing(3)).toMatch(/erase and start ota/);
    expect(missing(3)).not.toMatch(/MQTT/);
  });
});

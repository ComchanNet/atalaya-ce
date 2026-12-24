import { EDGE_REVISION, MIN_PROTOCOL_VERSION, PROTOCOL_VERSION } from "@atalaya/protocol";
import { describe, expect, it } from "vitest";
import { edgeVersion, REVISIONS } from "../src/lib/edge-version";

const of = (protocolVersion: number | null, edgeRevision: number | null = EDGE_REVISION) =>
  edgeVersion({ protocolVersion, edgeRevision });

describe("an edge's version", () => {
  it("says nothing about an edge that is up to date, or never connected", () => {
    expect(of(PROTOCOL_VERSION)).toBeNull();
    expect(of(null, null)).toBeNull();
  });

  it("tells an edge the server refuses from one that is out of date", () => {
    expect(of(MIN_PROTOCOL_VERSION - 1)).toEqual({ state: "refused" });
    expect(of(PROTOCOL_VERSION + 1)).toEqual({ state: "newer" });
  });

  it("names something missing for every older version it accepts", () => {
    for (let v = MIN_PROTOCOL_VERSION; v < PROTOCOL_VERSION; v++) {
      const version = of(v);
      expect(version?.state === "outdated" && version.missing.length).toBeGreaterThan(0);
    }
  });

  it("names only what that version lacks", () => {
    const missing = (v: number) => {
      const version = of(v);
      return version?.state === "outdated" ? version.missing.join(" ") : "";
    };
    expect(missing(2)).toMatch(/MQTT/);
    expect(missing(3)).toMatch(/erase and start ota/);
    expect(missing(3)).not.toMatch(/MQTT/);
  });
});

describe("an edge's revision", () => {
  const revisions: [number, string][] = [
    [2, "second"],
    [3, "third"],
  ];
  const at = (edgeRevision: number | null) =>
    edgeVersion({ protocolVersion: PROTOCOL_VERSION, edgeRevision }, revisions);

  it("names each change the edge is behind on", () => {
    expect(at(2)).toEqual({ state: "outdated", missing: ["third"] });
    expect(at(1)).toEqual({ state: "outdated", missing: ["second", "third"] });
  });

  it("takes an edge that names none for the first", () => {
    expect(at(null)).toEqual(at(1));
  });

  it("says nothing about an edge that has them all, or more than the server knows", () => {
    expect(at(3)).toBeNull();
    expect(at(4)).toBeNull();
  });

  it("has a line for every revision, and none for one no edge has", () => {
    const listed = [...new Set(REVISIONS.map(([r]) => r))].sort((a, b) => a - b);
    expect(listed).toEqual(Array.from({ length: EDGE_REVISION - 1 }, (_, i) => i + 2));
  });
});

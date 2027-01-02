import {
  EDGE_REVISION,
  MIN_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  RECEIVED_PROTOCOL_VERSION,
} from "@atalaya/protocol";
import { describe, expect, it } from "vitest";
import { edgeVersion, REVISIONS } from "../src/lib/edge-version";

const of = (protocolVersion: number | null, edgeRevision: number | null = EDGE_REVISION) =>
  edgeVersion({ protocolVersion, edgeRevision, device: null });

describe("an edge's version", () => {
  it("says nothing about an edge that is up to date, or never connected", () => {
    expect(of(PROTOCOL_VERSION)).toBeNull();
    expect(of(null, null)).toBeNull();
  });

  it("tells an edge the server refuses from one that is out of date", () => {
    expect(of(MIN_PROTOCOL_VERSION - 1)).toEqual({ state: "refused" });
    expect(of(PROTOCOL_VERSION + 1)).toEqual({ state: "newer" });
  });

  it("names something missing for every older version that lacks something", () => {
    // Version 7 is for edges that run on a radio: the others lack nothing for being on 6.
    expect(of(RECEIVED_PROTOCOL_VERSION)).toBeNull();
    for (let v = MIN_PROTOCOL_VERSION; v < RECEIVED_PROTOCOL_VERSION; v++) {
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
    expect(missing(4)).toMatch(/neighbors/);
    expect(missing(5)).not.toMatch(/neighbors/);
  });
});

describe("an edge's revision", () => {
  const revisions: [number, string][] = [
    [2, "second"],
    [3, "third"],
  ];
  const at = (edgeRevision: number | null) =>
    edgeVersion({ protocolVersion: PROTOCOL_VERSION, edgeRevision, device: null }, revisions);

  it("names each change the edge is behind on", () => {
    expect(at(2)).toEqual({ state: "outdated", missing: ["third"] });
    expect(at(1)).toEqual({ state: "outdated", missing: ["second", "third"] });
  });

  it("says nothing about a device's firmware, which has none, unless the server refuses it", () => {
    const device = (protocolVersion: number) =>
      edgeVersion({ protocolVersion, edgeRevision: null, device: { kind: "firmware" } }, revisions);
    expect(device(PROTOCOL_VERSION)).toBeNull();
    expect(device(PROTOCOL_VERSION + 1)).toEqual({ state: "newer" });
    expect(device(MIN_PROTOCOL_VERSION - 1)).toEqual({ state: "refused" });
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

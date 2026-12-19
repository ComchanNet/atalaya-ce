import { describe, expect, it } from "vitest";
import { encode, type DiscoveredNode } from "@atalaya/protocol";
import { backoffDelay, LinkBackoff } from "../src/backoff";
import { edgeHealth } from "../src/health";
import { nodeBatches } from "../src/radio/batches";
import { gatewayUrl, loadConfig } from "../src/config";

describe("edge config", () => {
  it("builds a wss gateway URL from the server URL", () => {
    expect(gatewayUrl("https://atalaya.example.com/some/path?x=1", false)).toBe(
      "wss://atalaya.example.com/api/edge/v1/ws",
    );
  });

  it("refuses plain text unless allowed", () => {
    expect(() => gatewayUrl("http://localhost:3000", false)).toThrow(/https/);
    expect(gatewayUrl("http://localhost:3000", true)).toBe("ws://localhost:3000/api/edge/v1/ws");
  });

  it("validates the API key shape without echoing it", () => {
    let message = "";
    try {
      loadConfig({ ATALAYA_API_KEY: "secret-value", ATALAYA_URL: "https://a.example" });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/ATALAYA_API_KEY/);
    expect(message).not.toContain("secret-value");
    expect(
      loadConfig({ ATALAYA_API_KEY: `atl_edge_0123abcd_${"k".repeat(43)}`, ATALAYA_URL: "https://a.example" })
        .ATALAYA_DATA_DIR,
    ).toBe("/data");
  });
});

describe("backoff", () => {
  it("grows exponentially with jitter and caps at 60s", () => {
    expect(backoffDelay(0, () => 0)).toBe(500);
    expect(backoffDelay(0, () => 1)).toBe(1000);
    expect(backoffDelay(3, () => 1)).toBe(8000);
    expect(backoffDelay(20, () => 1)).toBe(60_000);
  });
});

describe("link backoff", () => {
  it("keeps growing while links drop as soon as they open, and starts over after one that lasted", () => {
    let now = 0;
    const b = new LinkBackoff(
      30_000,
      () => now,
      () => 1,
    );
    expect(b.next()).toBe(1000);
    // Up for a moment, then dropped: no fresh start, as a radio that takes another client does.
    b.up();
    now += 500;
    expect(b.next()).toBe(2000);
    b.up();
    now += 500;
    expect(b.next()).toBe(4000);
    b.up();
    now += 30_000;
    expect(b.next()).toBe(1000);
  });
});

describe("node batches", () => {
  it("splits a full contact list so every message fits a frame", () => {
    // 510 contacts (a full list) with the longest names, some of them in multibyte characters.
    const nodes: DiscoveredNode[] = Array.from({ length: 510 }, (_, i) => ({
      publicKey: i.toString(16).padStart(64, "0"),
      name: (i % 2 ? "Ñ" : "R").repeat(64),
      type: "repeater",
      lastAdvertAt: 1_800_000_000_000,
      lat: 12.345678,
      lon: -123.456789,
      rssi: -120,
      snr: -12.25,
    }));
    const batches = nodeBatches(nodes);
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.flat()).toEqual(nodes);
    const radioId = "00000000-0000-4000-8000-000000000000";
    for (const b of batches) expect(() => encode("node.discovered", { radioId, nodes: b })).not.toThrow();
    expect(nodeBatches([])).toEqual([]);
  });
});

describe("edge health", () => {
  const radio = (state: "connected" | "error", since: number) => ({ radioId: "r1", state, since });

  it("fails only once a radio has been down past the grace period", () => {
    const now = 1_000_000;
    expect(
      edgeHealth({ server: "connected", radios: [radio("connected", 0)], graceMs: 600_000, now }).ok,
    ).toBe(true);
    const recent = edgeHealth({
      server: "connected",
      radios: [radio("error", now - 60_000)],
      graceMs: 600_000,
      now,
    });
    expect(recent).toMatchObject({ ok: true, radios: [{ downFor: 60_000 }] });
    expect(recent.failing).toBeUndefined();
    const long = edgeHealth({
      server: "connected",
      radios: [radio("error", now - 700_000)],
      graceMs: 600_000,
      now,
    });
    expect(long).toMatchObject({ ok: false, failing: ["r1"] });
    // 0 keeps radios out of it.
    expect(edgeHealth({ server: "connected", radios: [radio("error", 0)], graceMs: 0, now }).ok).toBe(true);
  });

  it("fails when the server refuses the edge's key, whatever the radios do", () => {
    expect(edgeHealth({ server: "revoked", radios: [], graceMs: 600_000 }).ok).toBe(false);
    expect(edgeHealth({ server: "connecting", radios: [], graceMs: 600_000 }).ok).toBe(true);
  });
});

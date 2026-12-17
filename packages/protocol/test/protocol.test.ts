import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  decodeFromEdge,
  decodeFromServer,
  EDGE_KEY_PATTERN,
  encode,
  MAX_FRAME_BYTES,
  ProtocolError,
} from "../src";

describe("protocol codec", () => {
  it("round-trips a message and narrows its payload", () => {
    const commandId = randomUUID();
    const msg = decodeFromEdge(encode("cmd.ack", { commandId, queuePosition: 2 }));
    expect(msg.type).toBe("cmd.ack");
    if (msg.type === "cmd.ack") expect(msg.payload.commandId).toBe(commandId);
  });

  it("rejects messages sent in the wrong direction", () => {
    const frame = encode("radio.sync", { version: 1, radios: [] });
    expect(() => decodeFromEdge(frame)).toThrow(/unexpected message type radio.sync/);
    expect(decodeFromServer(frame).type).toBe("radio.sync");
  });

  it("validates payloads and envelopes", () => {
    expect(() => decodeFromEdge("{")).toThrow(ProtocolError);
    expect(() =>
      decodeFromEdge(JSON.stringify({ v: 2, type: "ping", id: randomUUID(), ts: 1, payload: {} })),
    ).toThrow(/envelope/);
    const bad = JSON.stringify({
      v: 1,
      type: "cmd.ack",
      id: randomUUID(),
      ts: 1,
      payload: { commandId: "x", queuePosition: 0 },
    });
    expect(() => decodeFromEdge(bad)).toThrow(/invalid cmd.ack: commandId/);
  });

  it("refuses frames over the size limit", () => {
    const huge = JSON.stringify({
      v: 1,
      type: "ping",
      id: randomUUID(),
      ts: 1,
      payload: { pad: "x".repeat(MAX_FRAME_BYTES) },
    });
    expect(() => decodeFromEdge(huge)).toThrow(/too large/);
  });

  it("keeps passwords out of operations", () => {
    const frame = encode("cmd.request", {
      commandId: randomUUID(),
      radioId: randomUUID(),
      target: { publicKey: "a".repeat(64) },
      operations: [{ kind: "login", role: "admin" }],
      priority: "read",
      timeoutMs: 30_000,
    });
    // Unknown keys such as a password are stripped by the schema.
    const tampered = frame.replace('"role":"admin"', '"role":"admin","password":"hunter2"');
    const msg = decodeFromServer(tampered);
    expect(JSON.stringify(msg)).not.toContain("hunter2");
  });

  it("matches the edge key format", () => {
    expect(EDGE_KEY_PATTERN.test(`atl_edge_0123abcd_${"A".repeat(43)}`)).toBe(true);
    expect(EDGE_KEY_PATTERN.test("atl_edge_short")).toBe(false);
  });
});

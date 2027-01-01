import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  brokerUrlError,
  decodeFromEdge,
  decodeFromServer,
  EDGE_KEY_PATTERN,
  type EdgeDevice,
  encode,
  FIRMWARE_EDGE_PROTOCOL_VERSION,
  MAX_FRAME_BYTES,
  observerRegionSchema,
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

  it("takes what a device says about itself, features it does not know included", () => {
    const device: EdgeDevice = {
      kind: "firmware",
      role: "companion",
      board: "Heltec V4",
      features: ["nodes", "something-newer"],
      observer: {
        maxBrokers: 5,
        maxUrlBytes: 63,
        maxUsernameBytes: 31,
        maxPasswordBytes: 63,
        maxAudienceBytes: 63,
      },
      maxFrameBytes: 16_384,
      maxOperations: 32,
      radio: { publicKey: "a".repeat(64), name: "Ridge" },
    };
    const hello = {
      protocolVersion: FIRMWARE_EDGE_PROTOCOL_VERSION,
      agentVersion: "1.19.0",
      technologies: ["meshcore" as const],
      serialPorts: [],
      radioSetVersion: 0,
    };
    const msg = decodeFromEdge(encode("hello", { ...hello, device }));
    expect(msg.type === "hello" && msg.payload.device).toEqual(device);
    // An edge on a computer has none.
    const plain = decodeFromEdge(encode("hello", hello));
    expect(plain.type === "hello" && plain.payload.device).toBeUndefined();
    for (const bad of [{ maxFrameBytes: 100 }, { maxFrameBytes: MAX_FRAME_BYTES + 1 }, { maxOperations: 0 }])
      expect(() => decodeFromEdge(encode("hello", { ...hello, device: { ...device, ...bad } }))).toThrow(
        /invalid hello: device/,
      );
  });

  it("matches the edge key format", () => {
    expect(EDGE_KEY_PATTERN.test(`atl_edge_0123abcd_${"A".repeat(43)}`)).toBe(true);
    expect(EDGE_KEY_PATTERN.test("atl_edge_short")).toBe(false);
  });
});

describe("observers", () => {
  it("takes broker addresses that MQTT clients can reach, and nothing else", () => {
    for (const ok of [
      "wss://mqtt.example.org/mqtt",
      "ws://10.0.0.5:8883",
      "mqtts://mqtt.example.org:8883",
      "mqtt://broker.lan",
    ])
      expect(brokerUrlError(ok)).toBeNull();
    expect(brokerUrlError("https://mqtt.example.org")).toMatch(/must start with/);
    expect(brokerUrlError("wss://user:pw@mqtt.example.org")).toMatch(/own fields/);
    expect(brokerUrlError("mqtts://mqtt.example.org/topic")).toMatch(/take a path/);
    expect(brokerUrlError("mqtt.example.org")).toMatch(/must start with|Enter/);
  });

  it("takes an airport code or TEST as the region, in capitals", () => {
    expect(observerRegionSchema.parse(" aus ")).toBe("AUS");
    expect(observerRegionSchema.parse("test")).toBe("TEST");
    expect(observerRegionSchema.safeParse("XX").success).toBe(false);
    expect(observerRegionSchema.safeParse("AUST").success).toBe(false);
  });
});

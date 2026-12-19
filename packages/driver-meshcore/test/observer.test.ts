import { generateKeyPairSync, sign, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  authToken,
  observerTopic,
  packetMessage,
  parsePacket,
  rawMessage,
  statusMessage,
} from "../src/observer";

const origin = { name: "Ridge", publicKey: "ab".repeat(32) };
const at = Date.UTC(2026, 2, 7, 9, 5, 3, 250);

// Header: version 0, payload type 2 (text), route 2 (direct). Two hops of 2 bytes: path length
// 0b01_000010. Then 5 payload bytes.
const direct = Uint8Array.from([0x0a, 0x42, 0xc2, 0x11, 0xe2, 0x22, 1, 2, 3, 4, 5]);
// Flood (route 1) advert (type 4) with transport codes absent and no hops yet.
const flood = Uint8Array.from([0x11, 0x00, 9, 9, 9]);

describe("observer messages", () => {
  it("reads a packet's route, type, hops and payload", () => {
    expect(parsePacket(direct)).toMatchObject({
      route: "D",
      payloadType: 2,
      hops: ["C211", "E222"],
      payload: Uint8Array.from([1, 2, 3, 4, 5]),
    });
    expect(parsePacket(flood)).toMatchObject({ route: "F", payloadType: 4, hops: [] });
    // Transport flood: four bytes of transport codes before the path length.
    expect(parsePacket(Uint8Array.from([0x10, 1, 2, 3, 4, 0x01, 0xaa, 7]))).toMatchObject({
      route: "F",
      hops: ["AA"],
      payload: Uint8Array.of(7),
    });
    expect(parsePacket(Uint8Array.from([0x0a, 0x05, 1]))).toBeNull(); // path runs past the end
  });

  it("formats packets as observers do, with a hash that ignores the path", () => {
    const m = packetMessage(origin, { at, snr: 6.25, rssi: -97, raw: direct })!;
    expect(m).toEqual({
      origin: "Ridge",
      origin_id: "AB".repeat(32),
      timestamp: "2026-03-07T09:05:03.250Z",
      type: "PACKET",
      direction: "rx",
      time: "09:05:03",
      date: "07/03/2026",
      len: "11",
      packet_type: "2",
      route: "D",
      payload_len: "5",
      raw: "0A42C211E2220102030405",
      SNR: "6.25",
      RSSI: "-97",
      hash: expect.stringMatching(/^[0-9A-F]{16}$/),
      path: "C211,E222",
    });
    // The same packet one hop later: a longer path, the same hash.
    const later = Uint8Array.from([0x0a, 0x43, 0xc2, 0x11, 0xe2, 0x22, 0x33, 0x44, 1, 2, 3, 4, 5]);
    expect(packetMessage(origin, { at, snr: 1, rssi: -110, raw: later })!.hash).toBe(m.hash);
    expect(packetMessage(origin, { at, snr: 0, rssi: -90, raw: flood })).not.toHaveProperty("path");
    expect(rawMessage(origin, { at, snr: 0, rssi: 0, raw: flood })).toEqual({
      origin_id: "AB".repeat(32),
      timestamp: "2026-03-07T09:05:03.250Z",
      type: "RAW",
      data: "1100090909",
    });
    expect(observerTopic("aus", origin.publicKey, "packets")).toBe(`meshcore/AUS/${"AB".repeat(32)}/packets`);
  });

  it("describes the observer in its status", () => {
    expect(
      statusMessage(
        origin,
        "online",
        at,
        { firmware: "v1.11.0", model: "Heltec V3", radio: { freqMHz: 910.525, bwKHz: 62.5, sf: 7, cr: 5 } },
        "atalaya-edge/1",
      ),
    ).toEqual({
      status: "online",
      timestamp: "2026-03-07T09:05:03.250Z",
      origin: "Ridge",
      origin_id: "AB".repeat(32),
      model: "Heltec V3",
      firmware_version: "v1.11.0",
      radio: "910.525,62.5,7,5",
      client_version: "atalaya-edge/1",
    });
    expect(statusMessage(origin, "offline", at)).toEqual({
      status: "offline",
      timestamp: "2026-03-07T09:05:03.250Z",
      origin: "Ridge",
      origin_id: "AB".repeat(32),
    });
  });

  it("makes an auth token any Ed25519 verifier accepts", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const pub = publicKey.export({ format: "jwk" }).x!;
    const pubHex = Buffer.from(pub, "base64url").toString("hex");
    const token = await authToken(
      {
        publicKey: pubHex,
        audience: "mqtt.example.org",
        client: "atalaya-edge/1",
        now: at,
        ttlSeconds: 3600,
      },
      async (data) => sign(null, data, privateKey),
    );
    expect(token.username).toBe(`v1_${pubHex.toUpperCase()}`);
    expect(token.expiresAt).toBe(Math.floor(at / 1000) * 1000 + 3_600_000);
    const [h, p, s] = token.password.split(".");
    expect(JSON.parse(Buffer.from(h!, "base64url").toString())).toEqual({ alg: "Ed25519", typ: "JWT" });
    expect(JSON.parse(Buffer.from(p!, "base64url").toString())).toEqual({
      publicKey: pubHex.toUpperCase(),
      iat: Math.floor(at / 1000),
      exp: Math.floor(at / 1000) + 3600,
      aud: "mqtt.example.org",
      client: "atalaya-edge/1",
    });
    expect(s).toMatch(/^[0-9a-f]{128}$/);
    expect(verify(null, Buffer.from(`${h}.${p}`), publicKey, Buffer.from(s!, "hex"))).toBe(true);
  });
});

// A MeshCore device that runs the edge itself, as its firmware will: one radio, its own, and less
// room than a computer. It says hello, takes the radio sync, and answers commands as it is told to.
import { decodeFromServer, encode, FIRMWARE_EDGE_PROTOCOL_VERSION } from "@atalaya/protocol";
import type { EdgeDevice, Message, Payload } from "@atalaya/protocol";
import WebSocket from "ws";

export interface SimulatedDevice {
  /** Every message the server sent. */
  received: Message[];
  /** Resolves with the close code. */
  closed: Promise<number>;
  stop(): void;
}

/** What a Heltec V4 with the companion observer says about itself. */
export function heltecV4(publicKey: string, over: Partial<EdgeDevice> = {}): EdgeDevice {
  return {
    kind: "firmware",
    role: "companion",
    board: "Heltec V4 OLED",
    features: ["nodes"],
    // The sizes of the firmware's MQTT slots, less the byte that ends a string.
    observer: {
      maxBrokers: 5,
      maxUrlBytes: 63,
      maxUsernameBytes: 31,
      maxPasswordBytes: 63,
      maxAudienceBytes: 63,
    },
    maxFrameBytes: 16_384,
    maxOperations: 32,
    radio: {
      publicKey,
      name: "Ridge companion",
      firmware: "1.19.0",
      model: "Heltec V4 OLED",
      radio: { freqMHz: 910.525, bwKHz: 62.5, sf: 7, cr: 5, txPowerDbm: 22 },
      contacts: { max: 350, autoAdd: ["repeater"], overwriteOldest: true, policy: "applied" },
    },
    ...over,
  };
}

export function startSimulatedDevice(
  url: string,
  apiKey: string,
  device: EdgeDevice,
  answer: (request: Payload<"cmd.request">) => Payload<"cmd.result">["results"] = (r) =>
    r.operations.map((_, index) => ({ index, ok: true, durationMs: 1 })),
): SimulatedDevice {
  const received: Message[] = [];
  const ws = new WebSocket(url, { headers: { authorization: `Bearer ${apiKey}` } });
  const closed = new Promise<number>((resolve) => ws.on("close", resolve));
  ws.on("error", () => undefined); // the close that follows says why
  ws.on("open", () =>
    ws.send(
      encode("hello", {
        protocolVersion: FIRMWARE_EDGE_PROTOCOL_VERSION,
        agentVersion: device.radio.firmware ?? "1.19.0",
        technologies: ["meshcore"],
        serialPorts: [],
        radioSetVersion: 0,
        device,
      }),
    ),
  );
  ws.on("message", (raw) => {
    const msg = decodeFromServer(raw.toString());
    received.push(msg);
    if (msg.type === "radio.sync") {
      const radios = msg.payload.radios.map(({ radioId, transport, publicKey }) => {
        // It knows no other radio, and refuses to be one with another key.
        const mine = transport.kind === "onboard" && publicKey === device.radio.publicKey;
        return mine
          ? { radioId, state: "connected" as const }
          : { radioId, state: "error" as const, error: "Not this device's radio" };
      });
      ws.send(encode("radio.sync.ack", { version: msg.payload.version, radios }));
      for (const r of radios)
        if (r.state === "connected") ws.send(encode("radio.status", { ...r, info: device.radio }));
      for (const { radioId, observer } of msg.payload.radios)
        if (observer)
          ws.send(
            encode("observer.status", {
              radioId,
              brokers: observer.brokers.map((b) => ({ brokerId: b.brokerId, state: "connected" as const })),
            }),
          );
    } else if (msg.type === "cmd.request") {
      const { commandId } = msg.payload;
      ws.send(encode("cmd.ack", { commandId, queuePosition: 0 }));
      const results = answer(msg.payload);
      const { operations } = msg.payload;
      const optional = (index: number) => {
        const op = operations[index];
        return op?.kind === "cli" && !!op.optional;
      };
      const status = results.every((r) => r.ok || optional(r.index)) ? "succeeded" : "failed";
      ws.send(encode("cmd.result", { commandId, status, results }));
    }
  });
  return { received, closed, stop: () => ws.close() };
}

/**
 * The console of the companion observer firmware, as far as Atalaya uses it on the device itself:
 * give it to `startSimulatedDevice` as `answer`. `settings` is what the device has, by CLI name.
 */
export function companionConsole(over: Record<string, string> = {}) {
  const settings: Record<string, string> = {
    name: "Ridge companion",
    radio: "910.525,62.5,7,5",
    tx: "22",
    "radio.rxgain": "on",
    af: "1.0",
    "int.thresh": "0",
    cad: "on",
    "path.hash.mode": "0",
    "tz.offset": "-6.0",
    "wifi.ssid": "home",
    ...over,
  };
  const lines: string[] = [];
  let gps = "off";
  let restarts = 0;
  let updates = 0;
  const run = (line: string): string => {
    lines.push(line);
    if (line === "ver") return "v1.19.0-observer (Build: 27 Dec 2026)";
    if (line === "board") return "Heltec V4 OLED";
    if (line === "gps") return `> ${gps}, deactivated, no fix, 0 sats`;
    const turn = /^gps (on|off)$/.exec(line);
    if (turn) {
      gps = turn[1]!;
      return "OK";
    }
    const [, verb, name, value] = /^(get|set) (\S+)(?: (.*))?$/.exec(line) ?? [];
    if (verb === "set" && name === "wifi.pwd") return "OK - reboot to apply";
    if (!verb || !(name! in settings)) return "Unknown command";
    if (verb === "get") return `> ${settings[name!]}`;
    settings[name!] = value ?? "";
    return name === "radio" || name === "wifi.ssid" ? "OK - reboot to apply" : "OK";
  };
  const answer = (r: Payload<"cmd.request">): Payload<"cmd.result">["results"] =>
    r.operations.map((op, index) => {
      if (op.kind === "status")
        return {
          index,
          ok: true,
          durationMs: 1,
          data: { batteryMv: 4123, noiseFloor: -101, lastRssi: -80, lastSnr: 6.25, uptimeS: 3700 },
        };
      if (op.kind === "reboot") {
        restarts++;
        return { index, ok: true, durationMs: 1 };
      }
      if (op.kind === "update") {
        updates++;
        return { index, ok: true, durationMs: 1, data: "sent" };
      }
      if (op.kind !== "cli") return { index, ok: false, durationMs: 1, code: "unsupported", error: "No." };
      const data = run(op.command);
      return data === "Unknown command"
        ? { index, ok: false, durationMs: 1, code: "unsupported", error: data }
        : { index, ok: true, durationMs: 1, data };
    });
  return { settings, lines, answer, restarts: () => restarts, updates: () => updates };
}

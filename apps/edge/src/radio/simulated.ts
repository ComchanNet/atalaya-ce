// A fake MeshCore companion radio with scripted repeaters. The same seed always yields the same
// identities, so a simulated radio can be removed and added again like a real one.
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import type { DiscoveredNode, Operation, RadioInfo, TransportConfig } from "@atalaya/protocol";
import { delay, ProbeError, type RadioRuntime, type RuntimeEvents, type RuntimeFactory } from "./runtime";

const PLACES = [
  "Hilltop",
  "Water Tower",
  "Ridge",
  "Harbor",
  "Mill",
  "Lighthouse",
  "Quarry",
  "Orchard",
  "Summit",
  "Bridge",
];

const key = (text: string) => createHash("sha256").update(text).digest("hex");

type Sim = Extract<TransportConfig, { kind: "simulated" }>;

function radioInfo(t: Sim): RadioInfo {
  return {
    publicKey: key(`radio:${t.seed}`),
    name: `Sim ${t.seed}`,
    firmware: "v1.19.0 (simulated)",
    model: "Simulated companion",
    radio: { freqMHz: 910.525, bwKHz: 62.5, sf: 7, cr: 5, txPowerDbm: 22 },
    batteryMv: 4100,
  };
}

function repeatersFor(t: Sim): DiscoveredNode[] {
  return Array.from({ length: t.repeaters }, (_, i) => ({
    publicKey: key(`repeater:${t.seed}:${i + 1}`),
    name: `${PLACES[i % PLACES.length]}${i >= PLACES.length ? ` ${Math.floor(i / PLACES.length) + 1}` : ""}`,
    type: "repeater" as const,
    lastAdvertAt: Date.now() - (i + 1) * 60_000,
  }));
}

/** Small, stable variation so charts and status checks look alive. */
function wobble(seed: string, period: number, amplitude: number): number {
  const phase = (parseInt(key(seed).slice(0, 6), 16) % 1000) / 1000;
  return Math.sin((Date.now() / period + phase) * 2 * Math.PI) * amplitude;
}

class SimulatedRadio implements RadioRuntime {
  readonly #events = new EventEmitter();
  #connected = false;
  #advertTimer: NodeJS.Timeout | undefined;
  readonly #nodes: DiscoveredNode[];
  readonly #startedAt = Date.now();

  constructor(private readonly t: Sim) {
    this.#nodes = repeatersFor(t);
  }

  on<E extends keyof RuntimeEvents>(event: E, listener: RuntimeEvents[E]): void {
    this.#events.on(event, listener);
  }

  async connect(signal?: AbortSignal): Promise<RadioInfo> {
    await delay(150, signal);
    if (this.t.failAt === "open") throw new Error("Simulated radio refused to open");
    this.#connected = true;
    // A repeater adverts now and then.
    this.#advertTimer = setInterval(() => {
      const node = this.#nodes[Math.floor(Math.random() * this.#nodes.length)];
      if (node) this.#events.emit("advert", { ...node, lastAdvertAt: Date.now() });
    }, 45_000);
    this.#advertTimer.unref();
    return radioInfo(this.t);
  }

  async disconnect(): Promise<void> {
    clearInterval(this.#advertTimer);
    this.#connected = false;
  }

  async discoverNodes(signal?: AbortSignal): Promise<DiscoveredNode[]> {
    await delay(100, signal);
    return this.#nodes;
  }

  async execute(target: string | undefined, op: Operation, signal: AbortSignal): Promise<unknown> {
    if (!this.#connected) throw new Error("radio not connected");
    await delay(80 + Math.random() * 170, signal);
    if (op.kind === "discover") return this.discoverNodes(signal);
    const node = this.#nodes.find((n) => n.publicKey === target);
    if (!node) throw new Error("node not reachable from this radio");
    const s = node.publicKey;
    switch (op.kind) {
      case "login":
        // Simulated repeaters have this radio enrolled, so a blank-password login gets admin.
        return { role: "admin" };
      case "status":
        return {
          batteryMv: Math.round(3950 + wobble(s, 86_400_000, 150)),
          noiseFloor: Math.round(-112 + wobble(`${s}n`, 3_600_000, 4)),
          lastRssi: Math.round(-88 + wobble(`${s}r`, 600_000, 8)),
          lastSnr: Math.round((7.5 + wobble(`${s}s`, 600_000, 3)) * 4) / 4,
          uptimeS: Math.round((Date.now() - this.#startedAt) / 1000) + 3 * 86_400,
          packetsRecv: 1200 + Math.round((Date.now() - this.#startedAt) / 4000),
          packetsSent: 800 + Math.round((Date.now() - this.#startedAt) / 6000),
          txQueueLen: 0,
          errEvents: 0,
        };
      case "telemetry":
        return {
          lpp: [
            { channel: 1, type: "voltage", value: 3.95 },
            { channel: 1, type: "temperature", value: 21.5 + wobble(`${s}t`, 86_400_000, 6) },
          ],
        };
      case "neighbours":
        return this.#nodes
          .filter((n) => n.publicKey !== s)
          .slice(0, op.count ?? 10)
          .map((n) => ({ publicKey: n.publicKey, snr: 6.5 }));
      case "reboot":
        return "OK";
      case "cli": {
        const [verb, field, ...rest] = op.command.trim().split(/\s+/);
        if (verb === "ver") return "v1.19.0 (simulated)";
        if (verb === "get" && field === "name") return node.name;
        if (verb === "get") return "0";
        if (verb === "set" && field && rest.length) return "OK";
        throw new Error(`Error: unknown command "${op.command}"`);
      }
    }
  }
}

export const simulatedFactory: RuntimeFactory = {
  async probe(transport, signal) {
    if (transport.kind !== "simulated") throw new ProbeError("unsupported", "not a simulated transport");
    await delay(300, signal);
    if (transport.failAt === "open") throw new ProbeError("open", "Simulated radio refused to open");
    if (transport.failAt === "self_info")
      throw new ProbeError("self_info", "Simulated radio did not answer getSelfInfo");
    return radioInfo(transport);
  },
  create(transport) {
    if (transport.kind !== "simulated") throw new Error("not a simulated transport");
    return new SimulatedRadio(transport);
  },
};

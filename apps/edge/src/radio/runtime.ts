// The edge side of a technology driver. Milestone 2 moves this interface into packages/driver-core
// and adds the MeshCore implementation; milestone 1 ships the simulated radio only.
import type { DiscoveredNode, Operation, RadioInfo, TransportConfig } from "@atalaya/protocol";

export class ProbeError extends Error {
  constructor(
    readonly step: "open" | "self_info" | "unsupported",
    message: string,
  ) {
    super(message);
    this.name = "ProbeError";
  }
}

export interface RuntimeEvents {
  disconnected: (error?: Error) => void;
  advert: (node: DiscoveredNode) => void;
}

/** One connected radio. */
export interface RadioRuntime {
  connect(signal?: AbortSignal): Promise<RadioInfo>;
  disconnect(): Promise<void>;
  discoverNodes(signal?: AbortSignal): Promise<DiscoveredNode[]>;
  /** Runs one operation against `target` (a node's public key) or the radio itself. */
  execute(target: string | undefined, op: Operation, signal: AbortSignal): Promise<unknown>;
  on<E extends keyof RuntimeEvents>(event: E, listener: RuntimeEvents[E]): void;
}

export interface RuntimeFactory {
  /** Opens a temporary link, reads the radio's identity, and closes the link. */
  probe(transport: TransportConfig, signal: AbortSignal): Promise<RadioInfo>;
  create(transport: TransportConfig): RadioRuntime;
}

/** Abortable sleep. */
export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal!.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

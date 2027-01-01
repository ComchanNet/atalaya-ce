// The edge half of a technology driver: talks to a radio. Runs only on the edge.
import type {
  DiscoveredNode,
  FirmwareUpdate,
  Operation,
  OperationErrorCode,
  RadioInfo,
  RadioSettings,
  Route,
  TransportConfig,
} from "@atalaya/protocol";

/** A radio test failed at a step the UI can explain. */
export class ProbeError extends Error {
  constructor(
    readonly step: "open" | "self_info" | "unsupported",
    message: string,
  ) {
    super(message);
    this.name = "ProbeError";
  }
}

/** An operation failed for a reason the server acts on (see OperationErrorCode). */
export class OperationError extends Error {
  constructor(
    readonly code: OperationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "OperationError";
  }
}

/** Trust news the runtime learns while working, reported to the server as `credential.status`. */
export interface TrustEvent {
  publicKey: string;
  trusted: boolean;
  firmware?: string;
  reason?: string;
}

export interface RuntimeEvents {
  disconnected: (error?: Error) => void;
  advert: (node: DiscoveredNode) => void;
  /** The radio's contacts read again, all at once: report them in one message, not one each. */
  nodes: (nodes: DiscoveredNode[]) => void;
  /** Every packet the radio hears, as its RX log reports it. */
  heard: (packet: HeardPacket) => void;
  trust: (event: TrustEvent) => void;
}

export interface ExecuteOptions {
  /** The admin password for an `enrol` operation. Used once; never stored. */
  secret?: string;
  /**
   * Which try of the step this is, from 0, when the caller tries it again itself (`retry`). Each
   * message then goes out once per try: retries at two levels would multiply over the air.
   */
  attempt?: number;
}

/** A packet the radio heard, with its signal: what an observer publishes. */
export interface HeardPacket {
  /** When it was heard (ms since the epoch). */
  at: number;
  snr: number;
  rssi: number;
  raw: Uint8Array;
}

/** One connected radio. */
export interface RadioRuntime {
  /** Opens the link, and sets `settings` on the radio where they differ. */
  connect(signal?: AbortSignal, opts?: { settings?: RadioSettings }): Promise<RadioInfo>;
  disconnect(): Promise<void>;
  discoverNodes(signal?: AbortSignal): Promise<DiscoveredNode[]>;
  /** Runs one operation against `target` (a node's public key) or the radio itself. */
  execute(
    target: string | undefined,
    op: Operation,
    signal: AbortSignal,
    opts?: ExecuteOptions,
  ): Promise<unknown>;
  on<E extends keyof RuntimeEvents>(event: E, listener: RuntimeEvents[E]): void;
  /** The route the radio holds for a node, or undefined when it has no contact for it. */
  route?(target: string, signal: AbortSignal): Promise<Route | undefined>;
  /** Sets the radio's route to a node, adding the node to its contacts if need be. */
  setRoute?(target: string, route: Route, signal: AbortSignal): Promise<void>;
  /** Signs `data` with the radio's own identity key, which never leaves the radio. */
  sign?(data: Uint8Array, signal: AbortSignal): Promise<Uint8Array>;
  /** When the radio last sent anything over the link (ms since the epoch). */
  lastHeardAt?(): number | undefined;
  /** Asks the radio something it answers by itself; rejects when no answer comes. */
  ping?(signal: AbortSignal): Promise<void>;
  /**
   * Asks a radio that fetches its own firmware whether there is newer. "running": it is still looking,
   * so ask again soon. Null: it does not fetch any.
   */
  checkUpdate?(signal: AbortSignal): Promise<FirmwareUpdate | "running" | null>;
  /** What the radio says about itself now, after a command that may have changed its settings. */
  refresh?(signal: AbortSignal): Promise<RadioInfo>;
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

/** Resolves with `promise`, or rejects when `signal` aborts first. */
export function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

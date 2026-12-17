// Holds one link and one queue per confirmed radio, applies radio.sync, runs radio tests and
// executes commands. Radios work in parallel; each radio runs one command at a time.
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  RADIO_TEST_TIMEOUT_MS,
  type DiscoveredNode,
  type MessageType,
  type OperationResult,
  type Payload,
  type RadioInfo,
  type RadioLinkState,
  type SyncedRadio,
  type TransportConfig,
} from "@atalaya/protocol";
import type { Logger } from "pino";
import { backoffDelay } from "../backoff";
import { checkTransport, sameEndpoint } from "../rules";
import { RadioQueue } from "./queue";
import { ProbeError, type RadioRuntime, type RuntimeFactory } from "./runtime";
import { simulatedFactory } from "./simulated";

export type Send = <T extends MessageType>(
  type: T,
  payload: Payload<T>,
  opts?: { durable?: boolean },
) => void;

const unsupportedFactory: RuntimeFactory = {
  async probe() {
    throw new ProbeError(
      "unsupported",
      "USB and TCP radios need the MeshCore driver, which arrives in the next release.",
    );
  },
  create() {
    throw new Error("USB and TCP radios need the MeshCore driver, which arrives in the next release.");
  },
};

export function factoryFor(transport: TransportConfig): RuntimeFactory {
  return transport.kind === "simulated" ? simulatedFactory : unsupportedFactory;
}

const MAX_RESULT_BYTES = 16 * 1024;
const COMPLETED_CACHE = 500;

type AbortReason = { type: "timeout" } | { type: "cancelled" } | { type: "removed" };

class RadioLink {
  state: RadioLinkState = "connecting";
  error: string | undefined;
  info: RadioInfo | undefined;
  runtime: RadioRuntime | undefined;
  readonly queue = new RadioQueue();
  #attempt = 0;
  #timer: NodeJS.Timeout | undefined;
  #stopped = false;

  constructor(
    readonly spec: SyncedRadio,
    private readonly mgr: RadioManager,
  ) {}

  start(): void {
    void this.#connect();
  }

  async #connect(): Promise<void> {
    if (this.#stopped) return;
    this.#setState("connecting");
    try {
      await checkTransport(this.spec.transport, this.mgr.allowedHosts);
      const runtime = factoryFor(this.spec.transport).create(this.spec.transport);
      const info = await runtime.connect(AbortSignal.timeout(RADIO_TEST_TIMEOUT_MS));
      if (info.publicKey !== this.spec.publicKey) {
        await runtime.disconnect().catch(() => undefined);
        throw new Error(
          `A different radio answered (public key ${info.publicKey.slice(0, 8)}…). Check the port, or test the radio again.`,
        );
      }
      if (this.#stopped) return void (await runtime.disconnect());
      runtime.on("disconnected", (err) => this.#lost(err));
      runtime.on("advert", (node) => this.mgr.send("node.advert", { radioId: this.spec.radioId, node }));
      this.runtime = runtime;
      this.info = info;
      this.#attempt = 0;
      this.#setState("connected");
      this.queue.resume();
      const nodes = await runtime
        .discoverNodes(AbortSignal.timeout(30_000))
        .catch(() => [] as DiscoveredNode[]);
      if (nodes.length) this.mgr.send("node.discovered", { radioId: this.spec.radioId, nodes });
    } catch (err) {
      this.#retry(err as Error);
    }
  }

  #lost(err?: Error) {
    if (this.#stopped) return;
    this.runtime = undefined;
    this.queue.pause();
    this.#retry(err ?? new Error("radio disconnected"), "disconnected");
  }

  #retry(err: Error, state: RadioLinkState = "error") {
    if (this.#stopped) return;
    this.#setState(state, err.message);
    const wait = backoffDelay(this.#attempt++);
    this.mgr.log.warn({ radioId: this.spec.radioId, err: err.message, retryInMs: wait }, "radio link down");
    this.#timer = setTimeout(() => void this.#connect(), wait);
  }

  #setState(state: RadioLinkState, error?: string) {
    if (state === this.state && error === this.error) return;
    this.state = state;
    this.error = error;
    this.mgr.send("radio.status", {
      radioId: this.spec.radioId,
      state,
      ...(error ? { error: error.slice(0, 500) } : {}),
      ...(state === "connected" && this.info ? { info: this.info } : {}),
    });
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    clearTimeout(this.#timer);
    this.queue.clear({ type: "removed" } satisfies AbortReason);
    await this.runtime?.disconnect().catch(() => undefined);
    this.runtime = undefined;
  }
}

export interface RadioManagerOptions {
  dataDir: string;
  allowedHosts: string[] | null;
  logger: Logger;
  send: Send;
}

export class RadioManager {
  readonly links = new Map<string, RadioLink>();
  readonly allowedHosts: string[] | null;
  readonly log: Logger;
  readonly send: Send;
  version = 0;
  readonly #file: string;
  readonly #completed = new Map<string, Payload<"cmd.result">>();
  readonly #testing = new Set<string>();

  constructor(opts: RadioManagerOptions) {
    this.allowedHosts = opts.allowedHosts;
    this.log = opts.logger.child({ component: "radios" });
    this.send = opts.send;
    this.#file = join(opts.dataDir, "radios.json");
  }

  /** Reconnects the last confirmed set before the server answers. */
  async loadSaved(): Promise<void> {
    try {
      const saved = JSON.parse(await readFile(this.#file, "utf8")) as {
        version: number;
        radios: SyncedRadio[];
      };
      await this.#apply(saved.version, saved.radios);
      this.log.info({ version: saved.version, radios: saved.radios.length }, "restored saved radio set");
    } catch {
      // first start, or an unreadable file: wait for the server's set
    }
  }

  async applySync(sync: Payload<"radio.sync">): Promise<Payload<"radio.sync.ack">> {
    await this.#apply(sync.version, sync.radios);
    const tmp = `${this.#file}.tmp`;
    await writeFile(tmp, JSON.stringify({ version: sync.version, radios: sync.radios }));
    await rename(tmp, this.#file);
    return {
      version: this.version,
      radios: [...this.links.values()].map((l) => ({
        radioId: l.spec.radioId,
        state: l.state,
        ...(l.error ? { error: l.error.slice(0, 500) } : {}),
      })),
    };
  }

  async #apply(version: number, radios: SyncedRadio[]): Promise<void> {
    const wanted = new Map(radios.map((r) => [r.radioId, r]));
    for (const [id, link] of this.links) {
      const next = wanted.get(id);
      if (!next || JSON.stringify(next) !== JSON.stringify(link.spec)) {
        this.links.delete(id);
        await link.stop();
        this.log.info({ radioId: id }, next ? "radio changed; reconnecting" : "radio removed");
      }
    }
    for (const spec of radios) {
      if (this.links.has(spec.radioId)) continue;
      const link = new RadioLink(spec, this);
      this.links.set(spec.radioId, link);
      link.start();
    }
    this.version = version;
  }

  /** Re-sends every radio's state, e.g. after reconnecting to the server. */
  reportAll(): void {
    for (const l of this.links.values()) {
      this.send("radio.status", {
        radioId: l.spec.radioId,
        state: l.state,
        ...(l.error ? { error: l.error.slice(0, 500) } : {}),
        ...(l.state === "connected" && l.info ? { info: l.info } : {}),
      });
    }
  }

  async test(req: Payload<"radio.test">): Promise<Payload<"radio.test.result">> {
    const base = { testId: req.testId, radioId: req.radioId };
    try {
      await checkTransport(req.transport, this.allowedHosts);
    } catch (err) {
      return { ...base, ok: false, step: "validate", error: (err as Error).message };
    }
    const endpoint = JSON.stringify(req.transport);
    const inUse = [...this.links.values()].some((l) => sameEndpoint(l.spec.transport, req.transport));
    if (inUse || this.#testing.has(endpoint)) {
      return {
        ...base,
        ok: false,
        step: "busy",
        error: "Another radio on this edge is using that connection.",
      };
    }
    this.#testing.add(endpoint);
    const signal = AbortSignal.timeout(RADIO_TEST_TIMEOUT_MS);
    try {
      const info = await factoryFor(req.transport).probe(req.transport, signal);
      return { ...base, ok: true, info };
    } catch (err) {
      if (err instanceof ProbeError) return { ...base, ok: false, step: err.step, error: err.message };
      if (signal.aborted)
        return {
          ...base,
          ok: false,
          step: "timeout",
          error: `No answer within ${RADIO_TEST_TIMEOUT_MS / 1000} s.`,
        };
      return { ...base, ok: false, step: "open", error: (err as Error).message };
    } finally {
      this.#testing.delete(endpoint);
    }
  }

  /** Accepts a command into its radio's queue. Re-sent commands are answered from the cache. */
  command(req: Payload<"cmd.request">): void {
    const done = this.#completed.get(req.commandId);
    if (done) return void this.send("cmd.result", done, { durable: true });
    const link = this.links.get(req.radioId);
    if (!link) {
      return this.#finish({
        commandId: req.commandId,
        status: "failed",
        results: [],
        error: "This radio is not connected to the edge.",
      });
    }
    if (link.queue.has(req.commandId)) {
      return void this.send("cmd.ack", {
        commandId: req.commandId,
        queuePosition: link.queue.position(req.commandId),
      });
    }
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort({ type: "timeout" } satisfies AbortReason),
      req.timeoutMs,
    );
    const position = link.queue.push({
      id: req.commandId,
      priority: req.priority,
      controller,
      run: async (signal) => {
        try {
          await this.#run(link, req, signal);
        } finally {
          clearTimeout(timer);
        }
      },
    });
    this.send("cmd.ack", { commandId: req.commandId, queuePosition: position });
  }

  cancel(commandId: string): void {
    for (const l of this.links.values())
      if (l.queue.cancel(commandId, { type: "cancelled" } satisfies AbortReason)) return;
  }

  async #run(link: RadioLink, req: Payload<"cmd.request">, signal: AbortSignal): Promise<void> {
    const results: OperationResult[] = [];
    const aborted = () => {
      const reason = signal.reason as AbortReason | undefined;
      return reason?.type === "timeout"
        ? ({ status: "timeout", error: "The command did not finish in time." } as const)
        : ({
            status: "cancelled",
            error: reason?.type === "removed" ? "The radio was removed." : "Cancelled.",
          } as const);
    };
    for (const [index, op] of req.operations.entries()) {
      if (signal.aborted) return this.#finish({ commandId: req.commandId, results, ...aborted() });
      const runtime = link.runtime;
      const started = Date.now();
      let result: OperationResult;
      try {
        if (!runtime) throw new Error("radio not connected");
        let data: unknown;
        if (op.kind === "discover") {
          const nodes = await runtime.discoverNodes(signal);
          this.send("node.discovered", { radioId: req.radioId, nodes: nodes.slice(0, 500) });
          data = { nodes: nodes.length };
        } else {
          data = await runtime.execute(req.target?.publicKey, op, signal);
        }
        if (JSON.stringify(data ?? null).length > MAX_RESULT_BYTES) data = { truncated: true };
        result = { index, ok: true, data, durationMs: Date.now() - started };
      } catch (err) {
        if (signal.aborted) return this.#finish({ commandId: req.commandId, results, ...aborted() });
        result = {
          index,
          ok: false,
          error: String((err as Error).message ?? err).slice(0, 500),
          durationMs: Date.now() - started,
        };
      }
      results.push(result);
      this.send("cmd.progress", { commandId: req.commandId, result });
      if (!result.ok)
        return this.#finish({ commandId: req.commandId, status: "failed", results, error: result.error });
    }
    this.#finish({ commandId: req.commandId, status: "succeeded", results });
  }

  #finish(result: Payload<"cmd.result">): void {
    this.#completed.set(result.commandId, result);
    if (this.#completed.size > COMPLETED_CACHE) this.#completed.delete(this.#completed.keys().next().value!);
    this.send("cmd.result", result, { durable: true });
  }

  async stop(): Promise<void> {
    await Promise.all([...this.links.values()].map((l) => l.stop()));
    this.links.clear();
  }
}

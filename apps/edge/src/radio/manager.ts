// Holds one link and one queue per confirmed radio, applies radio.sync, runs radio tests and
// executes commands. Radios work in parallel; each radio runs one command at a time. A radio set
// up as an observer also publishes what it hears to MQTT brokers while it is connected.
// Repeater admin passwords (credential.set) stay in memory for one enroll command and are dropped.
import { randomUUID } from "node:crypto";
import {
  MESHCORE_TCP_PORT,
  RADIO_TEST_TIMEOUT_MS,
  type DiscoveredNode,
  type FirmwareUpdate,
  type FlashProgress,
  type FlashResult,
  type MessageType,
  type Operation,
  type OperationResult,
  type Payload,
  type RadioInfo,
  type RadioLinkState,
  type Route,
  type SyncedRadio,
  type TechnologyId,
  type TransportConfig,
} from "@atalaya/protocol";
import {
  delay,
  DriverRegistry,
  OperationError,
  ProbeError,
  type RadioRuntime,
  type RuntimeFactory,
} from "@atalaya/driver-core";
import { meshcoreFactory, simulateInstall } from "@atalaya/driver-meshcore/edge";
import type { Logger } from "pino";
import { LinkBackoff } from "../backoff";
import type { Installer } from "../flash";
import { Observer, SigningUnavailable } from "../observer";
import { checkTransport, sameEndpoint } from "../rules";
import { nodeBatches } from "./batches";
import { RadioQueue } from "./queue";

export type Send = <T extends MessageType>(
  type: T,
  payload: Payload<T>,
  opts?: { durable?: boolean },
) => void;

/** Edge runtimes by technology. */
export const runtimes = new DriverRegistry<RuntimeFactory>([["meshcore", meshcoreFactory]]);

export function factoryFor(technology: TechnologyId): RuntimeFactory {
  return runtimes.get(technology);
}

const MAX_RESULT_BYTES = 16 * 1024;
const COMPLETED_CACHE = 500;
/** A password waits this long for its enroll command. With it, it is kept until the command ends. */
const CREDENTIAL_TTL_MS = 2 * 60_000;
/** Failures a step with `retry` is tried again after: no reply, or a radio that could not send. */
const RETRIED: readonly string[] = ["timeout", "unreachable"];
/** Optional operations that time out in a row before the command gives up on the node. */
const MAX_OPTIONAL_TIMEOUTS = 2;
/**
 * Reading the radio's route after a command: a local exchange, but a radio still sending may be
 * slow to answer. Short enough that a timed-out command's result still reaches the server, which
 * waits 10 s past the command's limit.
 */
const ROUTE_READ_MS = 8000;

/** When a radio on Wi-Fi is asked whether it found newer firmware for itself. Tests shorten it. */
export const UPDATE_CHECK = {
  /** After it connects. A device that has just started has better things to do. */
  firstMs: 2 * 60_000,
  /** For the answer of a check that runs. */
  pollMs: 3_000,
  everyMs: 6 * 3_600_000,
  /** After it could not look. */
  againMs: 3_600_000,
  answerMs: 15_000,
};

/** How long signing an observer's token may wait for the radio, queue included. */
const SIGN_TIMEOUT_MS = 60_000;

/** How long the radio may take to say what it is like after its settings were changed. */
const REFRESH_TIMEOUT_MS = 15_000;

/**
 * Whether a command ran lines on the radio itself that may have changed it: any but those that read a
 * value. One that restarted it needs no more: connecting again reads everything.
 */
const mayChangeRadio = ({ target, operations }: Payload<"cmd.request">) =>
  !target &&
  operations.some((o) => o.kind === "cli" && o.expect !== "value") &&
  !operations.some((o) => o.kind === "reboot");

/** What a radio's link depends on: a change to it reconnects the radio. */
const linkSpec = ({ observer: _, reportNodes: __, settings: ___, ...rest }: SyncedRadio) =>
  JSON.stringify(rest);

/**
 * Whether the radio must connect again for what the server now asks, which also sets its settings. One
 * the server no longer keeps stays as it is on the radio.
 */
const mustReconnect = (now: SyncedRadio, before: SyncedRadio) =>
  linkSpec(now) !== linkSpec(before) ||
  (now.settings?.pathHashSize !== undefined && now.settings.pathHashSize !== before.settings?.pathHashSize);

/** Whether the server wants the nodes the radio hears. Absent (older servers): yes. */
const reportsNodes = (spec: SyncedRadio) => spec.reportNodes !== false;

/** The route a command to a node started on, and why the route the server asked for was not set. */
type RouteBefore = { used?: Route; error?: string } | undefined;

type AbortReason = { type: "timeout" } | { type: "cancelled" } | { type: "removed" };

/** How the edge checks its radios: how often, how long a radio may be quiet, how long it may take to answer. */
export interface RadioCheck {
  everyMs: number;
  quietMs: number;
  answerMs: number;
}
const RADIO_CHECK: RadioCheck = { everyMs: 30_000, quietMs: 30_000, answerMs: 10_000 };

/** One radio in the edge's health report. */
export interface RadioHealth {
  radioId: string;
  state: RadioLinkState;
  /** When the radio entered this state (ms since the epoch). */
  since: number;
  /** When it was last connected (or added), while it is not. Tries to reconnect do not reset it. */
  downSince?: number;
  /** When the radio last sent anything, while connected. */
  lastHeardAt?: number;
  error?: string;
}

/** How long a radio may take to connect again with new firmware. Its first start can take a while. */
const BACK_MS = 90_000;
/** Progress of an install goes to the server this often at most. */
const PROGRESS_MS = 1_500;

type FlashOp = Extract<Operation, { kind: "flash" }>;

class RadioLink {
  state: RadioLinkState = "connecting";
  error: string | undefined;
  info: RadioInfo | undefined;
  runtime: RadioRuntime | undefined;
  readonly queue = new RadioQueue();
  readonly observer: Observer;
  readonly #backoff = new LinkBackoff();
  /** The next try, while one is scheduled. */
  #timer: NodeJS.Timeout | undefined;
  /** The link being opened or in use: events from any older one are ignored. */
  #current: RadioRuntime | undefined;
  #stopped = false;
  /** Set while firmware is written: the port is not the link's to open. Settles with the install. */
  #installing: Promise<unknown> | undefined;
  /** Asks for newer firmware next, while connected; and what it found last. */
  #updateTimer: NodeJS.Timeout | undefined;
  #updateAt = 0;
  #update: { firmware: string | undefined; found: FirmwareUpdate } | undefined;
  #since = Date.now();
  #downSince: number | undefined = Date.now();
  #checking = false;
  /** Set when the radio, on this firmware, would not sign: it is not asked again. */
  #cannotSign: { firmware: string | undefined; message: string } | undefined;

  constructor(
    public spec: SyncedRadio,
    private readonly mgr: RadioManager,
  ) {
    this.observer = new Observer({
      radioId: spec.radioId,
      log: mgr.log,
      report: (brokers) => mgr.send("observer.status", { radioId: spec.radioId, brokers }),
      sign: (data) => this.#sign(data),
      agentVersion: mgr.agentVersion,
      allowedHosts: mgr.allowedMqttHosts,
    });
  }

  /** Signs with the radio's key as a job of its own, so it never interleaves with a command. */
  #sign(data: Uint8Array): Promise<Uint8Array> {
    if (this.#cannotSign && this.#cannotSign.firmware === this.info?.firmware)
      return Promise.reject(new SigningUnavailable(this.#cannotSign.message));
    return new Promise((resolve, reject) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), SIGN_TIMEOUT_MS);
      this.queue.push({
        id: `sign-${randomUUID()}`,
        priority: "interactive",
        controller,
        run: async (signal) => {
          try {
            const rt = this.runtime;
            if (signal.aborted || !rt) throw new Error("The radio was not free to sign an auth token.");
            if (!rt.sign) throw new Error("This radio cannot sign auth tokens.");
            resolve(await rt.sign(data, AbortSignal.any([signal, AbortSignal.timeout(15_000)])));
          } catch (err) {
            if (err instanceof OperationError && err.code === "unsupported") {
              const message = `${err.message} Token logins need MeshCore companion firmware that signs (CMD_SIGN_*); use a broker with a username and password instead.`;
              this.#cannotSign = { firmware: this.info?.firmware, message };
              return reject(new SigningUnavailable(message));
            }
            reject(err instanceof Error ? err : new Error(String(err)));
          } finally {
            clearTimeout(timer);
          }
        },
      });
    });
  }

  /** The server changed nothing the link depends on: no need to reconnect the radio. */
  updateSpec(spec: SyncedRadio) {
    const observerChanged = JSON.stringify(spec.observer) !== JSON.stringify(this.spec.observer);
    this.spec = spec;
    if (observerChanged && this.state === "connected") void this.observer.update(spec.observer, this.info);
  }

  start(): void {
    void this.#connect();
  }

  async #connect(): Promise<void> {
    if (this.#stopped || this.#installing) return;
    this.#setState("connecting");
    let runtime: RadioRuntime | undefined;
    try {
      await checkTransport(this.spec.transport, this.mgr.allowedHosts);
      const rt = factoryFor(this.spec.technology).create(this.spec.transport);
      runtime = rt;
      this.#current = rt;
      const info = await rt.connect(AbortSignal.timeout(RADIO_TEST_TIMEOUT_MS), {
        ...(this.spec.settings ? { settings: this.spec.settings } : {}),
      });
      if (info.publicKey !== this.spec.publicKey)
        throw new Error(
          `A different radio answered (public key ${info.publicKey.slice(0, 8)}…). Check the port, or test the radio again.`,
        );
      if (this.#stopped) return void (await rt.disconnect());
      if (this.#current !== rt) throw new Error("The radio link closed");
      rt.on("disconnected", (err) => {
        if (this.#current === rt) this.#lost(rt, err);
      });
      // An observer-only radio keeps what it hears for its brokers: the server has no use for it.
      rt.on("advert", (node) => {
        if (reportsNodes(this.spec)) this.mgr.send("node.advert", { radioId: this.spec.radioId, node });
      });
      rt.on("nodes", (nodes) => {
        if (reportsNodes(this.spec)) this.#reportNodes(nodes);
      });
      rt.on("heard", (packet) => this.observer.heard(packet));
      rt.on("trust", (t) =>
        this.mgr.send(
          "credential.status",
          {
            radioId: this.spec.radioId,
            publicKey: t.publicKey,
            trusted: t.trusted,
            ...(t.firmware ? { firmware: t.firmware.slice(0, 64) } : {}),
            ...(t.reason ? { reason: t.reason.slice(0, 500) } : {}),
          },
          { durable: true },
        ),
      );
      const contacts = info.contacts;
      if (contacts && contacts.policy !== "applied")
        this.mgr.log.warn(
          { radioId: this.spec.radioId, policy: contacts.policy, err: contacts.error },
          "radio does not follow the contact policy (repeaters only, overwrite oldest)",
        );
      if (info.settingsError)
        this.mgr.log.warn(
          { radioId: this.spec.radioId, err: info.settingsError },
          "could not set the radio's settings",
        );
      this.runtime = rt;
      this.info = this.#withUpdate(info);
      this.#backoff.up();
      this.#setState("connected");
      this.queue.resume();
      void this.observer.update(this.spec.observer, info);
      if (info.cli && this.spec.transport.kind !== "usb") this.#lookForUpdate(UPDATE_CHECK.firstMs);
      if (!reportsNodes(this.spec)) return;
      const nodes = await rt.discoverNodes(AbortSignal.timeout(30_000)).catch(() => [] as DiscoveredNode[]);
      if (this.#current === rt && reportsNodes(this.spec)) this.#reportNodes(nodes);
    } catch (err) {
      // Close what this try opened: a link left open would hold the radio (some companions serve
      // one client and drop the older one) while the next try opens another.
      if (runtime) {
        await runtime.disconnect().catch(() => undefined);
        if (this.#current !== runtime) return;
        this.#current = undefined;
        if (this.runtime === runtime) {
          this.runtime = undefined;
          this.queue.pause();
          void this.observer.update(undefined, undefined);
        }
      }
      this.#retry(err as Error);
    }
  }

  #lost(runtime: RadioRuntime, err?: Error) {
    if (this.#stopped) return;
    this.#current = undefined;
    this.runtime = undefined;
    this.queue.pause();
    void runtime.disconnect().catch(() => undefined);
    // Nothing to publish without the radio: the brokers hear it go offline.
    void this.observer.update(undefined, undefined);
    this.#retry(err ?? new Error("radio disconnected"), "disconnected");
  }

  /** Nodes in messages that fit a frame, not one message each. Never fails the link. */
  #reportNodes(nodes: DiscoveredNode[]) {
    try {
      for (const batch of nodeBatches(nodes))
        this.mgr.send("node.discovered", { radioId: this.spec.radioId, nodes: batch });
    } catch (err) {
      this.mgr.log.warn(
        { radioId: this.spec.radioId, err: (err as Error).message },
        "could not report the radio's contacts",
      );
    }
  }

  #retry(err: Error, state: RadioLinkState = "error") {
    if (this.#stopped || this.#timer) return;
    this.#setState(state, err.message);
    const wait = this.#backoff.next();
    this.mgr.log.warn({ radioId: this.spec.radioId, err: err.message, retryInMs: wait }, "radio link down");
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.#connect();
    }, wait);
  }

  /**
   * Lets go of the radio while `install` has its port. Afterwards connects again, unless `install`
   * resolves with false: then the radio is no longer there.
   */
  async install(install: () => Promise<boolean>): Promise<void> {
    const old = this.#current;
    this.#current = undefined;
    this.runtime = undefined;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.queue.pause();
    let done!: () => void;
    this.#installing = new Promise<void>((resolve) => (done = resolve));
    this.#setState("disconnected", "Firmware is being installed.");
    let back = true;
    try {
      await old?.disconnect().catch(() => undefined);
      void this.observer.update(undefined, undefined);
      back = await install();
    } finally {
      this.#installing = undefined;
      done();
      if (!this.#stopped) {
        this.#setState(
          "disconnected",
          back ? "Restarting after its firmware was installed." : "On Wi-Fi now.",
        );
        this.#backoff.reset();
        if (back) void this.#connect();
      }
    }
  }

  /** What it found stays true until it runs something else. */
  #withUpdate(info: RadioInfo): RadioInfo {
    if (this.#update && this.#update.firmware !== info.firmware) this.#update = undefined;
    return this.#update ? { ...info, update: this.#update.found } : info;
  }

  /** Asks the radio for newer firmware after `ms`, or when it is due if that is later. */
  #lookForUpdate(ms: number) {
    clearTimeout(this.#updateTimer);
    this.#updateTimer = setTimeout(() => this.#askForUpdate(), Math.max(ms, this.#updateAt - Date.now()));
    this.#updateTimer.unref();
  }

  /** Someone used its `ota` commands: what it found may have changed. */
  lookForUpdateSoon() {
    if (!this.#updateAt) return; // it does not look, or has not been asked yet
    this.#updateAt = 0;
    this.#lookForUpdate(UPDATE_CHECK.pollMs);
  }

  #askForUpdate() {
    const rt = this.runtime;
    if (!rt?.checkUpdate) return;
    const controller = new AbortController();
    this.queue.push({
      id: `update-${randomUUID()}`,
      priority: "telemetry",
      controller,
      run: async (signal) => {
        if (signal.aborted || this.runtime !== rt) return;
        const found = await rt.checkUpdate!(
          AbortSignal.any([signal, AbortSignal.timeout(UPDATE_CHECK.answerMs)]),
        ).catch(() => ({ checkError: "It did not answer." }) as FirmwareUpdate);
        if (this.runtime !== rt || !this.info || found === null) return;
        if (found === "running") return this.#lookForUpdate(UPDATE_CHECK.pollMs);
        const wait = found.checkError ? UPDATE_CHECK.againMs : UPDATE_CHECK.everyMs;
        this.#updateAt = Date.now() + wait;
        this.#lookForUpdate(wait);
        // What it found before may still be so when it cannot look now.
        const last = found.checkError ? this.#update?.found : undefined;
        this.#update = { firmware: this.info.firmware, found: { ...last, ...found } };
        this.info = this.#withUpdate(this.info);
        this.mgr.send("radio.status", { radioId: this.spec.radioId, state: this.state, info: this.info });
      },
    });
  }

  /** What the radio says of itself once it is connected again. */
  async back(ms: number): Promise<RadioInfo> {
    const until = Date.now() + ms;
    while (this.state !== "connected" || !this.info) {
      if (this.#stopped) throw new Error("The firmware was written, but the radio was removed meanwhile.");
      if (Date.now() > until)
        throw new Error(
          `The firmware was written, but the radio has not come back: ${this.error ?? "it does not answer"}`,
        );
      await delay(200);
    }
    return this.info;
  }

  /** A command may have changed the radio's own settings: tell the server what it is like now. */
  async refresh(signal: AbortSignal): Promise<void> {
    const rt = this.runtime;
    const before = this.info;
    if (!rt?.refresh || !before) return;
    let info: RadioInfo;
    try {
      info = await rt.refresh(signal);
    } catch (err) {
      this.mgr.log.warn(
        { radioId: this.spec.radioId, err: (err as Error).message },
        "could not read the radio again",
      );
      return;
    }
    if (this.runtime !== rt || this.#stopped) return;
    // Another identity: repeaters trust the old one. Connecting again says so.
    if (info.publicKey !== this.spec.publicKey)
      return this.#lost(rt, new Error("The radio's public key changed."));
    info = this.#withUpdate(info);
    // The battery alone is no news.
    if (JSON.stringify({ ...info, batteryMv: 0 }) === JSON.stringify({ ...before, batteryMv: 0 })) return;
    this.info = info;
    this.mgr.send("radio.status", { radioId: this.spec.radioId, state: this.state, info });
    void this.observer.update(this.spec.observer, info);
  }

  /**
   * Asks a connected radio that has been quiet whether it still answers. One that does not is
   * dropped and reconnected: its socket may be open with no radio serving it.
   */
  async check(o: RadioCheck): Promise<void> {
    const rt = this.runtime;
    if (this.#checking || this.state !== "connected" || !rt?.ping) return;
    if (Date.now() - (rt.lastHeardAt?.() ?? 0) < o.quietMs) return;
    this.#checking = true;
    try {
      await rt.ping(AbortSignal.timeout(o.answerMs));
    } catch {
      if (this.runtime !== rt || this.#stopped) return;
      this.mgr.log.warn({ radioId: this.spec.radioId }, "radio stopped answering; reconnecting");
      this.#lost(rt, new Error("The radio stopped answering."));
    } finally {
      this.#checking = false;
    }
  }

  health(): RadioHealth {
    const heard = this.state === "connected" ? this.runtime?.lastHeardAt?.() : undefined;
    return {
      radioId: this.spec.radioId,
      state: this.state,
      since: this.#since,
      ...(this.#downSince ? { downSince: this.#downSince } : {}),
      ...(heard ? { lastHeardAt: heard } : {}),
      ...(this.error ? { error: this.error } : {}),
    };
  }

  #setState(state: RadioLinkState, error?: string) {
    if (state === this.state && error === this.error) return;
    if (state !== this.state) this.#since = Date.now();
    this.#downSince = state === "connected" ? undefined : (this.#downSince ?? Date.now());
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
    clearTimeout(this.#updateTimer);
    this.#timer = undefined;
    this.#current = undefined;
    this.queue.clear({ type: "removed" } satisfies AbortReason);
    // A radio with half a program does not start: what is being written is finished first.
    await this.#installing;
    await this.observer.stop();
    await this.runtime?.disconnect().catch(() => undefined);
    this.runtime = undefined;
  }
}

export interface RadioManagerOptions {
  allowedHosts: string[] | null;
  /** Brokers observers may publish to; null allows any. */
  allowedMqttHosts?: string[] | null;
  /** Reported to brokers in observer status messages. */
  agentVersion?: string;
  logger: Logger;
  send: Send;
  /** How the radios are checked; the defaults suit real radios. */
  radioCheck?: Partial<RadioCheck>;
  /** Writes firmware to radios on USB. Absent: the `flash` operation fails. */
  installer?: Installer;
}

export class RadioManager {
  readonly links = new Map<string, RadioLink>();
  readonly allowedHosts: string[] | null;
  readonly allowedMqttHosts: string[] | null;
  readonly agentVersion: string;
  readonly log: Logger;
  readonly send: Send;
  version = 0;
  readonly #completed = new Map<string, Payload<"cmd.result">>();
  readonly #testing = new Set<string>();
  /** commandId → admin password, for enroll commands only. Memory only; dropped when they end. */
  readonly #credentials = new Map<string, { secret: string; timer: NodeJS.Timeout }>();
  readonly #check: RadioCheck;
  readonly #checkTimer: NodeJS.Timeout;
  readonly #installer: Installer | undefined;

  constructor(opts: RadioManagerOptions) {
    this.allowedHosts = opts.allowedHosts;
    this.allowedMqttHosts = opts.allowedMqttHosts ?? null;
    this.agentVersion = opts.agentVersion ?? "0.0.0-dev";
    this.log = opts.logger.child({ component: "radios" });
    this.send = opts.send;
    this.#installer = opts.installer;
    this.#check = { ...RADIO_CHECK, ...opts.radioCheck };
    this.#checkTimer = setInterval(() => void this.checkRadios(), this.#check.everyMs);
    this.#checkTimer.unref();
  }

  /** Checks every connected radio; ones that no longer answer reconnect. */
  async checkRadios(): Promise<void> {
    await Promise.all([...this.links.values()].map((l) => l.check(this.#check)));
  }

  health(): RadioHealth[] {
    return [...this.links.values()].map((l) => l.health());
  }

  async applySync(sync: Payload<"radio.sync">): Promise<Payload<"radio.sync.ack">> {
    // The server sends the whole set each time the edge connects: nothing about radios is kept on disk.
    await this.#apply(sync.version, sync.radios);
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
      if (next && !mustReconnect(next, link.spec)) {
        if (JSON.stringify(next) !== JSON.stringify(link.spec)) link.updateSpec(next);
        continue;
      }
      this.links.delete(id);
      await link.stop();
      this.log.info({ radioId: id }, next ? "radio changed; reconnecting" : "radio removed");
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
      if (l.spec.observer)
        this.send("observer.status", { radioId: l.spec.radioId, brokers: l.observer.status() });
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
      const info = await factoryFor(req.technology).probe(req.transport, signal);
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

  /** Holds a repeater password for the enroll command that follows. Never logged or written. */
  setCredential(commandId: string, secret: string, keepMs = CREDENTIAL_TTL_MS): void {
    this.#dropCredential(commandId);
    const timer = setTimeout(() => this.#credentials.delete(commandId), keepMs);
    timer.unref();
    this.#credentials.set(commandId, { secret, timer });
  }

  /** How many passwords the edge holds now. */
  get passwordsHeld(): number {
    return this.#credentials.size;
  }

  #dropCredential(commandId: string) {
    const c = this.#credentials.get(commandId);
    if (!c) return;
    clearTimeout(c.timer);
    this.#credentials.delete(commandId);
  }

  /** Accepts a command into its radio's queue. Re-sent commands are answered from the cache. */
  command(req: Payload<"cmd.request">): void {
    const done = this.#completed.get(req.commandId);
    if (done) {
      this.#dropCredential(req.commandId);
      return void this.send("cmd.result", done, { durable: true });
    }
    const link = this.links.get(req.radioId);
    if (!link) {
      this.#dropCredential(req.commandId);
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
    // The password is needed again when a login gets no reply. It goes when the command ends, and
    // at its time limit at the latest.
    const secret = this.#credentials.get(req.commandId)?.secret;
    if (secret !== undefined) {
      if (req.operations.some((o) => o.kind === "enrol"))
        this.setCredential(req.commandId, secret, req.timeoutMs);
      else this.#dropCredential(req.commandId);
    }
    const flash = req.operations.find((o) => o.kind === "flash");
    const position = link.queue.push({
      id: req.commandId,
      priority: req.priority,
      controller,
      ...(flash ? { offline: true } : {}),
      run: async (signal) => {
        try {
          if (flash) await this.#flash(link, req.commandId, flash, signal);
          else await this.#run(link, req, signal);
        } finally {
          clearTimeout(timer);
          this.#dropCredential(req.commandId);
        }
        if (!req.target && req.operations.some((o) => o.kind === "cli" && /^ota\b/i.test(o.command.trim())))
          link.lookForUpdateSoon();
        if (mayChangeRadio(req)) await link.refresh(AbortSignal.timeout(REFRESH_TIMEOUT_MS));
      },
    });
    this.send("cmd.ack", { commandId: req.commandId, queuePosition: position });
  }

  cancel(commandId: string): void {
    for (const l of this.links.values())
      if (l.queue.cancel(commandId, { type: "cancelled" } satisfies AbortReason)) return;
  }

  /**
   * Installs firmware: all of the command. Until the radio is written to it can be canceled; after
   * that it is finished whatever else happens.
   */
  async #flash(link: RadioLink, commandId: string, op: FlashOp, signal: AbortSignal): Promise<void> {
    const started = Date.now();
    const durationMs = () => Date.now() - started;
    let sent = 0;
    let phase: FlashProgress["phase"] | undefined;
    const progress = (p: FlashProgress) => {
      if (p.phase === phase && Date.now() - sent < PROGRESS_MS) return;
      sent = Date.now();
      phase = p.phase;
      this.send("cmd.progress", {
        commandId,
        result: { index: 0, ok: true, data: p, durationMs: durationMs() },
      });
    };
    let writing = false;
    let address: { host: string; port: number } | undefined;
    const stopIfAborted = () => {
      if (signal.aborted && !writing) throw new Error("Stopped before anything was changed.");
    };
    const { radioId, transport, publicKey, technology } = link.spec;
    try {
      stopIfAborted();
      if (!this.#installer) throw new Error("This edge cannot install firmware.");
      if (transport.kind !== "usb" && transport.kind !== "simulated")
        throw new Error("Firmware can only be installed on a radio that is attached over USB.");
      progress({ phase: "fetching" });
      const firmware = await this.#installer.fetch(op.file, signal);
      stopIfAborted();
      progress({ phase: "starting" });
      this.log.info({ radioId, file: op.file.name, sha256: op.file.sha256 }, "installing firmware");
      await link.install(async () => {
        if (transport.kind === "simulated") {
          await simulateInstall(transport, op.to, (percent) => progress({ phase: "writing", percent }));
          return true;
        }
        await this.#installer!.write(transport.path, firmware, {
          progress,
          writing: () => {
            stopIfAborted();
            writing = true;
          },
        });
        if (!op.wifi) return true;
        progress({ phase: "joining" });
        address = { host: await this.#installer!.join(transport.path, op.wifi), port: MESHCORE_TCP_PORT };
        return false;
      });
      progress({ phase: "restarting" });
      const info = address
        ? await this.#onWifi(technology, { kind: "tcp", ...address }, publicKey)
        : await link.back(BACK_MS);
      const data: FlashResult = {
        phase: "done",
        ...(info.firmware ? { firmware: info.firmware } : {}),
        ...(info.model ? { model: info.model } : {}),
        ...(address ? { address } : {}),
      };
      this.log.info({ radioId, firmware: info.firmware }, "firmware installed");
      this.#finish({
        commandId,
        status: "succeeded",
        results: [{ index: 0, ok: true, data, durationMs: durationMs() }],
      });
    } catch (err) {
      const error = String((err as Error)?.message ?? err).slice(0, 500);
      const reason =
        signal.aborted && !writing ? (signal.reason as AbortReason | undefined)?.type : undefined;
      this.log.warn({ radioId, err: error }, "firmware was not installed");
      this.#finish({
        commandId,
        status: reason === "timeout" ? "timeout" : reason ? "cancelled" : "failed",
        results: [
          {
            index: 0,
            ok: false,
            // It is there all the same, and no longer on USB: the server has to know.
            ...(address ? { data: { phase: "unreached", address } satisfies FlashResult } : {}),
            error,
            code: "error",
            durationMs: durationMs(),
          },
        ],
        error,
      });
    }
  }

  /** Finds the radio at its new address, and makes sure it is the same one. */
  async #onWifi(
    technology: TechnologyId,
    transport: Extract<TransportConfig, { kind: "tcp" }>,
    publicKey: string,
  ) {
    const until = Date.now() + BACK_MS;
    const at = `The firmware is installed and the radio is on Wi-Fi at ${transport.host}`;
    await checkTransport(transport, this.allowedHosts).catch((err: Error) => {
      throw new Error(`${at}, but this edge may not connect to it: ${err.message}`);
    });
    for (;;) {
      try {
        const info = await factoryFor(technology).probe(
          transport,
          AbortSignal.timeout(RADIO_TEST_TIMEOUT_MS),
        );
        if (info.publicKey === publicKey) return info;
        throw new Error("a different radio answers there");
      } catch (err) {
        if (Date.now() > until)
          throw new Error(`${at}, but the edge cannot connect to it: ${(err as Error).message}`);
        await delay(2_000);
      }
    }
  }

  async #run(link: RadioLink, req: Payload<"cmd.request">, signal: AbortSignal): Promise<void> {
    const results: OperationResult[] = [];
    let optionalTimeouts = 0;
    const route = await this.#routeBefore(link, req, signal);
    const finish = async (r: Omit<Payload<"cmd.result">, "commandId" | "route">) =>
      this.#finish({ commandId: req.commandId, ...r, ...(await this.#routeAfter(link, req, route)) });
    const aborted = () => {
      const reason = signal.reason as AbortReason | undefined;
      return reason?.type === "timeout"
        ? ({ status: "timeout", error: "The command did not finish in time." } as const)
        : ({
            status: "cancelled",
            error: reason?.type === "removed" ? "The radio was removed." : "Canceled.",
          } as const);
    };
    for (const [index, op] of req.operations.entries()) {
      if (signal.aborted) return finish({ results, ...aborted() });
      const retry = op.retry;
      let result!: OperationResult;
      // Cut short while trying again: the last try's failure says more than "did not finish".
      const cutShort = (attempt: number) => {
        if (attempt > 0) {
          results.push(result);
          this.send("cmd.progress", { commandId: req.commandId, result });
        }
        return finish({ results, ...aborted() });
      };
      for (let attempt = 0; ; attempt++) {
        const runtime = link.runtime;
        const started = Date.now();
        try {
          if (!runtime) throw new OperationError("unreachable", "The radio is not connected.");
          let data: unknown;
          if (op.kind === "discover") {
            const nodes = await runtime.discoverNodes(signal);
            for (const batch of nodeBatches(nodes))
              this.send("node.discovered", { radioId: req.radioId, nodes: batch });
            data = { nodes: nodes.length };
          } else {
            const secret = op.kind === "enrol" ? this.#credentials.get(req.commandId)?.secret : undefined;
            data = await runtime.execute(req.target?.publicKey, op, signal, {
              ...(secret ? { secret } : {}),
              ...(retry ? { attempt } : {}),
            });
          }
          if (JSON.stringify(data ?? null).length > MAX_RESULT_BYTES) data = { truncated: true };
          result = { index, ok: true, data, durationMs: Date.now() - started };
        } catch (err) {
          if (signal.aborted) return cutShort(attempt);
          result = {
            index,
            ok: false,
            error: String((err as Error).message ?? err).slice(0, 500),
            code: err instanceof OperationError ? err.code : "error",
            durationMs: Date.now() - started,
          };
        }
        // No reply, or a radio that could not send: worth asking again. An error reply is not.
        const again =
          !result.ok && retry && attempt < retry.times && RETRIED.includes(result.code ?? "error");
        if (!again) break;
        this.log.info(
          { commandId: req.commandId, index, attempt: attempt + 1, err: result.error },
          "step failed; trying it again",
        );
        try {
          await delay(retry.delayMs, signal);
        } catch {
          return cutShort(attempt + 1);
        }
      }
      results.push(result);
      this.send("cmd.progress", { commandId: req.commandId, result });
      if (!result.ok) {
        const optional = op.kind === "cli" && op.optional;
        optionalTimeouts = optional && result.code === "timeout" ? optionalTimeouts + 1 : 0;
        // An optional step may fail (e.g. a setting this firmware lacks) unless the node went quiet.
        if (!optional || optionalTimeouts >= MAX_OPTIONAL_TIMEOUTS)
          return finish({ status: "failed", results, error: result.error });
      } else {
        optionalTimeouts = 0;
      }
    }
    await finish({ status: "succeeded", results });
  }

  /**
   * Before a command to a node: sets the route the server asked for, then reads the one the radio
   * holds. Never fails the command: a radio that cannot do either just sends as it would have.
   */
  async #routeBefore(
    link: RadioLink,
    req: Payload<"cmd.request">,
    signal: AbortSignal,
  ): Promise<RouteBefore> {
    const runtime = link.runtime;
    const target = req.target;
    if (!target || !runtime?.route || req.operations.every((o) => o.kind === "discover")) return undefined;
    let error: string | undefined;
    if (target.route && runtime.setRoute) {
      await runtime.setRoute(target.publicKey, target.route, signal).catch((err: Error) => {
        error = String(err?.message ?? err).slice(0, 200);
        this.log.warn({ radioId: req.radioId, err: error }, "could not set the route to a node");
      });
    }
    const used = await runtime.route(target.publicKey, signal).catch(() => undefined);
    return { ...(used ? { used } : {}), ...(error ? { error } : {}) };
  }

  /** After it: the route the radio holds now, which a flooded reply may have taught it. */
  async #routeAfter(
    link: RadioLink,
    req: Payload<"cmd.request">,
    before: RouteBefore,
  ): Promise<Pick<Payload<"cmd.result">, "route">> {
    const runtime = link.runtime;
    if (!before || !req.target || !runtime?.route) return {};
    // Its own deadline: the command's signal may be what ended it.
    const now = await runtime
      .route(req.target.publicKey, AbortSignal.timeout(ROUTE_READ_MS))
      .catch(() => undefined);
    return { route: { ...before, ...(now ? { now } : {}) } };
  }

  #finish(result: Payload<"cmd.result">): void {
    this.#completed.set(result.commandId, result);
    if (this.#completed.size > COMPLETED_CACHE) this.#completed.delete(this.#completed.keys().next().value!);
    this.send("cmd.result", result, { durable: true });
  }

  async stop(): Promise<void> {
    clearInterval(this.#checkTimer);
    for (const id of [...this.#credentials.keys()]) this.#dropCredential(id);
    await Promise.all([...this.links.values()].map((l) => l.stop()));
    this.links.clear();
  }
}

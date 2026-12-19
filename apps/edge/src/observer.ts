// A radio as an MQTT observer: every packet it hears goes to each of its brokers, in the format
// MeshCore observers use, with a retained status (offline as the last will). Each broker has its
// own connection and backoff, so one that is down never holds up the others. A broker that
// takes MeshCore auth tokens gets a fresh one, signed by the radio, on every connect.
import type { HeardPacket } from "@atalaya/driver-core";
import {
  authToken,
  observerTopic,
  packetMessage,
  rawMessage,
  statusMessage,
  type ObserverOrigin,
} from "@atalaya/driver-meshcore/edge";
import type { ObserverBroker, ObserverBrokerStatus, RadioInfo, RadioObserver } from "@atalaya/protocol";
import mqtt, { type IClientOptions, type MqttClient } from "mqtt";
import type { Logger } from "pino";
import { backoffDelay } from "./backoff";
import { checkBroker } from "./rules";

/** A token lives an hour: brokers check it only when the observer connects. */
const TOKEN_TTL_SECONDS = 3600;
const CONNECT_TIMEOUT_MS = 20_000;
/** Packets waiting while a broker reconnects; older ones are dropped. */
const MAX_BACKLOG = 200;

/** The radio cannot sign auth tokens: trying again will not help. */
export class SigningUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SigningUnavailable";
  }
}

export interface ObserverDeps {
  radioId: string;
  log: Logger;
  /** Reports the brokers' states to the server. */
  report(brokers: ObserverBrokerStatus[]): void;
  /** Signs with the radio's identity key, between its other commands. Rejects with `SigningUnavailable` when it cannot. */
  sign(data: Uint8Array): Promise<Uint8Array>;
  agentVersion: string;
  allowedHosts: string[] | null;
  /** For tests: makes the MQTT client. */
  connect?: (url: string, opts: IClientOptions) => MqttClient;
}

type Radio = Pick<RadioInfo, "publicKey" | "name" | "firmware" | "model" | "radio">;

class BrokerLink {
  state: ObserverBrokerStatus["state"] = "connecting";
  error: string | undefined;
  published = 0;
  #client: MqttClient | undefined;
  #timer: NodeJS.Timeout | undefined;
  #attempt = 0;
  #stopped = false;
  #backlog: [topic: string, payload: string][] = [];

  constructor(
    readonly config: ObserverBroker,
    private readonly region: string,
    private readonly radio: Radio,
    private readonly deps: ObserverDeps,
    private readonly changed: () => void,
  ) {
    void this.#open();
  }

  get origin(): ObserverOrigin {
    return { name: this.radio.name, publicKey: this.radio.publicKey };
  }

  #topic(kind: "packets" | "raw" | "status") {
    return observerTopic(this.region, this.radio.publicKey, kind);
  }

  #status(status: "online" | "offline") {
    return JSON.stringify(
      statusMessage(this.origin, status, Date.now(), this.radio, `atalaya-edge/${this.deps.agentVersion}`),
    );
  }

  #set(state: ObserverBrokerStatus["state"], error?: string) {
    if (this.state === state && this.error === error) return;
    this.state = state;
    this.error = error;
    this.changed();
  }

  async #open() {
    if (this.#stopped) return;
    this.#set("connecting", this.error);
    let opts: IClientOptions;
    try {
      await checkBroker(this.config.url, this.deps.allowedHosts);
      opts = {
        clientId: `atalaya_${this.radio.publicKey.slice(0, 16)}_${Math.random().toString(16).slice(2, 10)}`,
        protocolVersion: 4,
        clean: true,
        keepalive: 60,
        reconnectPeriod: 0, // reconnects are ours, each with a fresh token
        connectTimeout: CONNECT_TIMEOUT_MS,
        will: {
          topic: this.#topic("status"),
          payload: Buffer.from(this.#status("offline")),
          qos: 0,
          retain: true,
        },
        ...(await this.#credentials()),
      };
    } catch (err) {
      // A radio that cannot sign never will: say so and stop, until the observer is set up again.
      if (err instanceof SigningUnavailable) {
        this.deps.log.warn(
          { radioId: this.deps.radioId, broker: host(this.config.url), err: err.message },
          "observer cannot log in",
        );
        return this.#set("error", err.message.slice(0, 300));
      }
      return this.#retry((err as Error).message);
    }
    if (this.#stopped) return;
    const client = (this.deps.connect ?? mqtt.connect)(this.config.url, opts);
    this.#client = client;
    let failure: string | undefined;
    client.on("connect", () => {
      this.#attempt = 0;
      this.#set("connected");
      client.publish(this.#topic("status"), this.#status("online"), { qos: 0, retain: true });
      for (const [topic, payload] of this.#backlog.splice(0)) this.#send(topic, payload);
    });
    client.on("error", (err) => (failure = refusal(err)));
    client.on("close", () => {
      if (this.#client !== client) return;
      this.#client = undefined;
      client.removeAllListeners();
      client.on("error", () => undefined);
      if (!this.#stopped) this.#retry(failure ?? "The broker closed the connection.");
    });
  }

  async #credentials(): Promise<Pick<IClientOptions, "username" | "password">> {
    const auth = this.config.auth;
    if (auth.kind === "password") return { username: auth.username, password: auth.password };
    if (auth.kind === "none") return {};
    const token = await authToken(
      {
        publicKey: this.radio.publicKey,
        ...(auth.audience ? { audience: auth.audience } : {}),
        client: `atalaya-edge/${this.deps.agentVersion}`,
        now: Date.now(),
        ttlSeconds: TOKEN_TTL_SECONDS,
      },
      (data) => this.deps.sign(data),
    );
    return { username: token.username, password: token.password };
  }

  #retry(error: string) {
    if (this.#stopped) return;
    this.#set("error", error.slice(0, 300));
    const wait = backoffDelay(this.#attempt++, Math.random, 2000, 300_000);
    this.deps.log.warn(
      { radioId: this.deps.radioId, broker: host(this.config.url), err: error, retryInMs: wait },
      "observer broker down",
    );
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.#open(), wait);
    this.#timer.unref();
  }

  #send(topic: string, payload: string) {
    const c = this.#client;
    if (!c?.connected) {
      this.#backlog.push([topic, payload]);
      if (this.#backlog.length > MAX_BACKLOG) this.#backlog.splice(0, this.#backlog.length - MAX_BACKLOG);
      return;
    }
    c.publish(topic, payload, { qos: 0 });
    if (topic.endsWith("/packets")) this.published++;
  }

  heard(p: HeardPacket) {
    const packet = packetMessage(this.origin, p);
    if (packet) this.#send(this.#topic("packets"), JSON.stringify(packet));
    this.#send(this.#topic("raw"), JSON.stringify(rawMessage(this.origin, p)));
  }

  /** Says goodbye (offline, retained) and closes. */
  async stop() {
    this.#stopped = true;
    clearTimeout(this.#timer);
    const c = this.#client;
    this.#client = undefined;
    if (!c) return;
    c.removeAllListeners();
    c.on("error", () => undefined);
    if (c.connected)
      await new Promise<void>((resolve) =>
        c.publish(this.#topic("status"), this.#status("offline"), { qos: 0, retain: true }, () => resolve()),
      ).catch(() => undefined);
    await c.endAsync().catch(() => undefined);
  }
}

/** The broker's answer to a refused connect, in words; other errors as they come. */
function refusal(err: Error & { code?: unknown }): string {
  const code = typeof err.code === "number" ? err.code : undefined;
  if (code === 4 || code === 5)
    return "The broker refused the login. Check the username and password, or the token audience.";
  if (code === 2) return "The broker refused the client id.";
  if (code === 3) return "The broker is unavailable.";
  return err.message || "The connection failed.";
}

const host = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return "?";
  }
};

/** A radio's observer: its brokers, kept to the configuration the server sent. */
export class Observer {
  readonly #links = new Map<string, BrokerLink>();
  #config: RadioObserver | undefined;
  #radio: Radio | undefined;
  #reportTimer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: ObserverDeps) {}

  /** Applies the server's configuration (undefined: no observer) for the radio as it is now. */
  async update(config: RadioObserver | undefined, radio: Radio | undefined) {
    const same = JSON.stringify([config, radio]) === JSON.stringify([this.#config, this.#radio]);
    if (same) return;
    const regionOrRadioChanged =
      config?.region !== this.#config?.region || JSON.stringify(radio) !== JSON.stringify(this.#radio);
    this.#config = config;
    this.#radio = radio;
    const wanted = new Map((radio ? (config?.brokers ?? []) : []).map((b) => [b.brokerId, b]));
    const stops: Promise<void>[] = [];
    for (const [id, link] of this.#links) {
      const want = wanted.get(id);
      if (!want || regionOrRadioChanged || JSON.stringify(want) !== JSON.stringify(link.config)) {
        stops.push(link.stop());
        this.#links.delete(id);
      }
    }
    await Promise.all(stops);
    for (const [id, b] of wanted)
      if (!this.#links.has(id))
        this.#links.set(id, new BrokerLink(b, config!.region, radio!, this.deps, () => this.#changed()));
    this.#changed();
  }

  heard(p: HeardPacket) {
    for (const link of this.#links.values()) link.heard(p);
  }

  status(): ObserverBrokerStatus[] {
    return [...this.#links.values()].map((l) => ({
      brokerId: l.config.brokerId,
      state: l.state,
      ...(l.error ? { error: l.error } : {}),
      published: l.published,
    }));
  }

  /** Reports soon, once, however many brokers changed meanwhile. */
  #changed() {
    if (this.#reportTimer || !this.#config) return;
    this.#reportTimer = setTimeout(() => {
      this.#reportTimer = undefined;
      this.deps.report(this.status());
    }, 250);
    this.#reportTimer.unref();
  }

  async stop() {
    clearTimeout(this.#reportTimer);
    await Promise.all([...this.#links.values()].map((l) => l.stop()));
    this.#links.clear();
  }
}

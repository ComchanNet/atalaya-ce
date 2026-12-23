import { randomUUID, verify } from "node:crypto";
import { createServer, type Server } from "node:net";
import type { AddressInfo } from "node:net";
import type { MessageType, ObserverBrokerStatus, Payload, RadioObserver } from "@atalaya/protocol";
import {
  CONTACT_REFRESH,
  simulateAdvert,
  simulatedRepeaterKeys,
  simulatedSigningKey,
  simulateSigning,
} from "@atalaya/driver-meshcore/edge";
import { Aedes } from "aedes";
import pino from "pino";
import { afterEach, describe, expect, it } from "vitest";
import { RadioManager } from "../src/radio/manager";

/** What the edge logged in this test, a JSON line each. */
const logged: string[] = [];
const log = pino({ level: "warn" }, { write: (line: string) => void logged.push(line) });

const waitFor = async <T>(fn: () => T | undefined, ms = 8000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
};

interface Published {
  topic: string;
  payload: Record<string, unknown>;
  retain: boolean;
}

/** An MQTT broker on a free port that checks logins with `check` and records what is published. */
async function broker(check: (username: string, password: string) => boolean) {
  const aedes = await Aedes.createBroker();
  const logins: string[] = [];
  aedes.authenticate = (_client, username, password, done) => {
    const ok = check(username ?? "", password?.toString() ?? "");
    logins.push(`${username}:${ok}`);
    if (ok) done(null, true);
    else done(Object.assign(new Error("bad login"), { returnCode: 4 }), false);
  };
  const published: Published[] = [];
  aedes.on("publish", (packet, client) => {
    if (!client) return;
    published.push({
      topic: packet.topic,
      payload: JSON.parse(packet.payload.toString()) as Record<string, unknown>,
      retain: packet.retain,
    });
  });
  const server: Server = createServer(aedes.handle);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `mqtt://127.0.0.1:${(server.address() as AddressInfo).port}`;
  cleanups.push(async () => {
    await new Promise<void>((r) => aedes.close(() => r()));
    await new Promise<void>((r) => server.close(() => r()));
  });
  return { url, published, logins };
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  logged.length = 0;
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function observerRadio(
  seed: string,
  observer: (publicKey: string) => RadioObserver,
  extra: { reportNodes?: boolean } = {},
) {
  const sent: { type: MessageType; payload: unknown }[] = [];
  const mgr = new RadioManager({
    allowedHosts: null,
    agentVersion: "26.12.1",
    logger: log,
    send: (type, payload) => void sent.push({ type, payload }),
  });
  cleanups.push(() => mgr.stop());
  const sim = { kind: "simulated" as const, seed, repeaters: 2 };
  const radioId = randomUUID();
  const test = await mgr.test({ testId: randomUUID(), radioId, technology: "meshcore", transport: sim });
  const info = (test as Extract<Payload<"radio.test.result">, { ok: true }>).info;
  await mgr.applySync({
    version: 1,
    radios: [
      {
        radioId,
        technology: "meshcore",
        transport: sim,
        publicKey: info.publicKey,
        observer: observer(info.publicKey),
        ...extra,
      },
    ],
  });
  const statuses = () =>
    sent
      .filter((m) => m.type === "observer.status")
      .map((m) => (m.payload as { brokers: ObserverBrokerStatus[] }).brokers);
  return { mgr, sim, radioId, publicKey: info.publicKey, sent, statuses };
}

describe("observer", () => {
  it("publishes status and what the radio hears to a broker with a password", async () => {
    const b = await broker((u, p) => u === "observer" && p === "s3cret");
    const brokerId = randomUUID();
    const { sim, publicKey, statuses } = await observerRadio("obs1", () => ({
      region: "TEST",
      brokers: [
        { brokerId, url: b.url, auth: { kind: "password", username: "observer", password: "s3cret" } },
      ],
    }));
    const KEY = publicKey.toUpperCase();
    const online = await waitFor(() => b.published.find((p) => p.topic === `meshcore/TEST/${KEY}/status`));
    expect(online.retain).toBe(true);
    expect(online.payload).toMatchObject({
      status: "online",
      origin_id: KEY,
      client_version: "atalaya-edge/26.12.1",
    });
    await waitFor(() => (statuses().at(-1)?.[0]?.state === "connected" ? true : undefined));

    const repeater = simulatedRepeaterKeys(sim)[0]!;
    simulateAdvert(sim, repeater);
    const packet = await waitFor(() => b.published.find((p) => p.topic === `meshcore/TEST/${KEY}/packets`));
    expect(packet.payload).toMatchObject({
      type: "PACKET",
      direction: "rx",
      route: "F",
      packet_type: "4",
      SNR: "6.5",
    });
    expect(String(packet.payload.raw)).toContain(repeater.toUpperCase());
    await waitFor(() => b.published.find((p) => p.topic === `meshcore/TEST/${KEY}/raw`));
  });

  it("logs in with a token the radio signs, and reports a refused login", async () => {
    const good = await broker((u, p) => {
      const [h, pl, sig] = p.split(".");
      const claims = JSON.parse(Buffer.from(pl!, "base64url").toString()) as Record<string, unknown>;
      const ok = verify(
        null,
        Buffer.from(`${h}.${pl}`),
        simulatedSigningKey({ kind: "simulated", seed: "obs2", repeaters: 2 }),
        Buffer.from(sig!, "hex"),
      );
      return ok && u === `v1_${String(claims.publicKey)}` && claims.aud === "mqtt.example.org";
    });
    const bad = await broker(() => false);
    const [goodId, badId] = [randomUUID(), randomUUID()];
    const { statuses } = await observerRadio("obs2", () => ({
      region: "AUS",
      brokers: [
        { brokerId: goodId, url: good.url, auth: { kind: "token", audience: "mqtt.example.org" } },
        { brokerId: badId, url: bad.url, auth: { kind: "password", username: "x", password: "wrong" } },
      ],
    }));
    const last = await waitFor(() => {
      const s = statuses().at(-1);
      return s?.find((x) => x.brokerId === goodId)?.state === "connected" &&
        s.find((x) => x.brokerId === badId)?.state === "error"
        ? s
        : undefined;
    });
    expect(last.find((x) => x.brokerId === badId)?.error).toMatch(/refused the login/);
    expect(good.logins.at(-1)).toMatch(/^v1_[0-9A-F]{64}:true$/);
  });

  it("asks a radio that will not sign only once, and says why it cannot log in", async () => {
    const b = await broker(() => true);
    const sim = { kind: "simulated" as const, seed: "obs4", repeaters: 2 };
    simulateSigning(sim, "quiet");
    const brokerId = randomUUID();
    const { statuses } = await observerRadio("obs4", () => ({
      region: "TEST",
      brokers: [{ brokerId, url: b.url, auth: { kind: "token" } }],
    }));
    const failed = await waitFor(
      () =>
        statuses()
          .at(-1)
          ?.find((s) => s.state === "error"),
      30_000,
    );
    expect(failed.error).toMatch(/does not finish signing/);
    // No retry is planned: the radio is not asked to sign again.
    expect(logged.filter((l) => /cannot log in/.test(l))).toHaveLength(1);
    expect(logged.filter((l) => /retryInMs/.test(l))).toEqual([]);
    expect(simulateSigning(sim)).toBe(1);
    expect(b.logins).toEqual([]);
  }, 45_000);

  it("goes offline when the server turns the observer off", async () => {
    const b = await broker(() => true);
    const brokerId = randomUUID();
    const { mgr, sim, radioId, publicKey } = await observerRadio("obs3", () => ({
      region: "TEST",
      brokers: [{ brokerId, url: b.url, auth: { kind: "none" } }],
    }));
    const status = `meshcore/TEST/${publicKey.toUpperCase()}/status`;
    await waitFor(() => b.published.find((p) => p.topic === status));
    await mgr.applySync({
      version: 2,
      radios: [{ radioId, technology: "meshcore", transport: sim, publicKey }],
    });
    const off = await waitFor(() =>
      b.published.find((p) => p.topic === status && p.payload.status === "offline"),
    );
    expect(off.retain).toBe(true);
    // The radio stayed connected: only the observer changed.
    expect(mgr.links.get(radioId)?.state).toBe("connected");
  });

  it("keeps what an observer-only radio hears from the server, but still discovers on request", async () => {
    const { afterMs } = CONTACT_REFRESH;
    CONTACT_REFRESH.afterMs = 100;
    cleanups.push(async () => void (CONTACT_REFRESH.afterMs = afterMs));
    const b = await broker(() => true);
    const brokerId = randomUUID();
    const observer = { region: "TEST", brokers: [{ brokerId, url: b.url, auth: { kind: "none" as const } }] };
    const { mgr, sim, radioId, publicKey, sent } = await observerRadio("obs4", () => observer, {
      reportNodes: false,
    });
    const KEY = publicKey.toUpperCase();
    await waitFor(() => b.published.find((p) => p.topic === `meshcore/TEST/${KEY}/status`));
    expect(mgr.links.get(radioId)?.state).toBe("connected");

    // Heard and published to the broker, but nothing about it goes to the server.
    const repeater = simulatedRepeaterKeys(sim)[0]!;
    simulateAdvert(sim, repeater);
    await waitFor(() => b.published.find((p) => p.topic === `meshcore/TEST/${KEY}/packets`));
    await new Promise((r) => setTimeout(r, 500)); // past the contact refresh an unknown advert starts
    const nodeReports = () => sent.filter((m) => m.type === "node.advert" || m.type === "node.discovered");
    expect(nodeReports()).toEqual([]);
    expect(sent.some((m) => m.type === "radio.status")).toBe(true);

    // A discover command still reports the contacts: the add-repeater dialog asks for them.
    const commandId = randomUUID();
    mgr.command({
      commandId,
      radioId,
      operations: [{ kind: "discover" }],
      priority: "interactive",
      timeoutMs: 20_000,
    });
    await waitFor(() => sent.find((m) => m.type === "cmd.result"));
    expect(sent.filter((m) => m.type === "node.discovered").length).toBeGreaterThan(0);

    // With a repeater added the server asks for nodes again; the radio stays connected.
    const before = nodeReports().length;
    await mgr.applySync({
      version: 2,
      radios: [{ radioId, technology: "meshcore", transport: sim, publicKey, observer }],
    });
    expect(mgr.links.get(radioId)?.state).toBe("connected");
    simulateAdvert(sim, repeater);
    await waitFor(() => (sent.filter((m) => m.type === "node.advert").length ? true : undefined));
    expect(nodeReports().length).toBeGreaterThan(before);
  }, 30_000);
});

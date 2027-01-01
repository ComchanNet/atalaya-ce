import { randomUUID } from "node:crypto";
import type { Payload, TransportConfig } from "@atalaya/protocol";
import type { RuntimeFactory } from "@atalaya/driver-core";
import { readFirmware } from "@atalaya/driver-core/firmware";
import { sampleEsp32App } from "@atalaya/driver-core/firmware-samples";
import { meshcoreFactory, simulateNewer } from "@atalaya/driver-meshcore/edge";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Installer } from "../src/flash";
import { RadioManager, runtimes, UPDATE_CHECK } from "../src/radio/manager";

// The edge looks whether a port is there. These are on every Linux computer, and are never opened.
const PORT = "/dev/null";
const firmware = readFirmware(sampleEsp32App());
const waitFor = async <T>(fn: () => T | undefined, ms = 5000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
};

/** Which simulated radio is behind a link, and whether it answers. */
const wires = new Map<string, { seed: string; dead?: boolean }>();
const wireOf = (t: TransportConfig) => (t.kind === "usb" ? t.path : t.kind === "tcp" ? t.host : "");
const wired = (t: TransportConfig): TransportConfig => {
  const w = wires.get(wireOf(t));
  if (!w) return t;
  return { kind: "simulated", seed: w.seed, repeaters: 1, ...(w.dead ? { failAt: "open" as const } : {}) };
};
const real = runtimes.get("meshcore");
beforeAll(() =>
  runtimes.register("meshcore", {
    probe: (t, signal) => meshcoreFactory.probe(wired(t), signal),
    create: (t) => meshcoreFactory.create(wired(t)),
  } satisfies RuntimeFactory),
);
afterAll(() => runtimes.register("meshcore", real));

async function setup(
  name: string,
  transport: TransportConfig,
  installer?: Partial<Installer>,
  allowedHosts: string[] | null = null,
) {
  const seed = `${name}-${process.pid}`;
  if (wireOf(transport)) wires.set(wireOf(transport), { seed });
  const sent: { type: string; payload: unknown }[] = [];
  const mgr = new RadioManager({
    allowedHosts,
    logger: pino({ level: "silent" }),
    send: (type, payload) => void sent.push({ type, payload }),
    installer: {
      fetch: async () => firmware,
      write: async () => undefined,
      join: async () => "192.0.2.7",
      ...installer,
    },
  });
  const radioId = randomUUID();
  const { publicKey } = await meshcoreFactory.probe(
    { kind: "simulated", seed, repeaters: 1 },
    AbortSignal.timeout(5000),
  );
  await mgr.applySync({ version: 1, radios: [{ radioId, technology: "meshcore", transport, publicKey }] });
  const all = <T extends "radio.status" | "cmd.progress" | "cmd.result">(type: T) =>
    sent.filter((m) => m.type === type).map((m) => m.payload as Payload<T>);
  const state = () => mgr.links.get(radioId)!.state;
  const run = (operations: Payload<"cmd.request">["operations"], timeoutMs = 20_000) => {
    const commandId = randomUUID();
    const send = () => mgr.command({ commandId, radioId, operations, priority: "interactive", timeoutMs });
    send();
    return {
      commandId,
      send,
      result: () => waitFor(() => all("cmd.result").find((r) => r.commandId === commandId), 15_000),
    };
  };
  return { mgr, radioId, all, state, run, seed };
}

const flash = (over: object = {}) =>
  ({
    kind: "flash",
    file: { sha256: "a".repeat(64), size: 10, name: "heltec_v4.bin" },
    to: "v1.20.0",
    ...over,
  }) as Payload<"cmd.request">["operations"][number];

describe("installing firmware", () => {
  it("has the port to itself, then finds the same radio with it", async () => {
    const seen: string[] = [];
    const r = await setup(
      "usb",
      { kind: "usb", path: PORT },
      {
        write: async (path, f, { progress, writing }) => {
          seen.push(path, f.platform, r.state());
          writing();
          for (const percent of [1, 2, 3]) progress({ phase: "writing", percent });
          // Nothing opens the port meanwhile.
          await new Promise((done) => setTimeout(done, 300));
          seen.push(r.state());
        },
      },
    );
    await waitFor(() => (r.state() === "connected" ? true : undefined));
    const install = r.run([flash()]);
    // The server sends a command again when it cannot tell whether it arrived.
    install.send();
    const after = r.run([{ kind: "cli", command: "ver" }]);
    expect(await install.result()).toMatchObject({
      status: "succeeded",
      results: [
        { ok: true, data: { phase: "done", firmware: expect.stringContaining("v1.19.0") as string } },
      ],
    });
    expect(seen).toEqual([PORT, "esp32", "disconnected", "disconnected"]);
    // One report a phase, however often the writing says how far it is.
    const reports = r.all("cmd.progress").filter((p) => p.commandId === install.commandId);
    expect(reports.map((p) => (p.result.data as { phase?: string }).phase)).toEqual([
      "fetching",
      "starting",
      "writing",
      "restarting",
    ]);
    expect(r.all("radio.status").map((s) => s.error)).toContain("Firmware is being installed.");
    expect((await after.result()).status).toBe("succeeded");
    // Sent once more after it is done, it is only answered again.
    install.send();
    expect((await r.run([{ kind: "cli", command: "ver" }]).result()).status).toBe("succeeded");
    expect(r.all("cmd.result").filter((m) => m.commandId === install.commandId)).toHaveLength(2);
    expect(seen).toHaveLength(4);
    await r.mgr.stop();
  });

  it("works on a radio that does not start", async () => {
    const path = "/dev/zero";
    const r = await setup(
      "dead",
      { kind: "usb", path },
      {
        write: async () => void wires.set(path, { seed: r.seed }),
      },
    );
    wires.set(path, { seed: r.seed, dead: true });
    await r.mgr.applySync({ version: 2, radios: [] });
    const { publicKey } = await meshcoreFactory.probe(
      { kind: "simulated", seed: r.seed, repeaters: 1 },
      AbortSignal.timeout(5000),
    );
    await r.mgr.applySync({
      version: 3,
      radios: [{ radioId: r.radioId, technology: "meshcore", transport: { kind: "usb", path }, publicKey }],
    });
    await waitFor(() => (r.state() === "error" ? true : undefined));
    expect(await r.run([flash()]).result()).toMatchObject({ status: "succeeded" });
    expect(r.state()).toBe("connected");
    await r.mgr.stop();
  });

  it("gives the radio back when it fails, and says why", async () => {
    const r = await setup(
      "fails",
      { kind: "usb", path: "/dev/full" },
      {
        write: async () => {
          throw new Error(
            "This firmware is for an ESP32-S3, and the radio has an ESP32-C3. Nothing was changed.",
          );
        },
      },
    );
    await waitFor(() => (r.state() === "connected" ? true : undefined));
    expect(await r.run([flash()]).result()).toMatchObject({
      status: "failed",
      error: expect.stringContaining("ESP32-C3") as string,
    });
    await waitFor(() => (r.state() === "connected" ? true : undefined));
    // Without the file it does not even let go of the radio.
    const statuses = r.all("radio.status").length;
    const none = r.run([flash()]);
    r.mgr.cancel(none.commandId);
    expect((await none.result()).status).toBe("cancelled");
    expect(r.all("radio.status")).toHaveLength(statuses);
    await r.mgr.stop();
  });

  it("is not stopped once it writes, not even by the radio's removal", async () => {
    let finished = false;
    let started = false;
    const r = await setup(
      "stop",
      { kind: "usb", path: "/dev/random" },
      {
        write: async (_, __, { writing }) => {
          writing();
          started = true;
          await new Promise((done) => setTimeout(done, 400));
          finished = true;
        },
      },
    );
    await waitFor(() => (r.state() === "connected" ? true : undefined));
    const install = r.run([flash()]);
    await waitFor(() => (started ? true : undefined));
    r.mgr.cancel(install.commandId);
    await r.mgr.applySync({ version: 2, radios: [] });
    expect(finished).toBe(true);
    expect(await install.result()).toMatchObject({
      status: "failed",
      error: expect.stringContaining("removed meanwhile") as string,
    });
    await r.mgr.stop();
  });

  it("moves a radio with observer firmware to Wi-Fi", async () => {
    const joined: unknown[] = [];
    const wifi = { ssid: "My net", password: "right" };
    const r = await setup(
      "wifi",
      { kind: "usb", path: "/dev/urandom" },
      {
        join: async (path, net) => {
          joined.push(path, net);
          return "192.0.2.7";
        },
      },
    );
    wires.set("192.0.2.7", { seed: r.seed });
    await waitFor(() => (r.state() === "connected" ? true : undefined));
    expect(await r.run([flash({ wifi })]).result()).toMatchObject({
      status: "succeeded",
      results: [{ data: { phase: "done", address: { host: "192.0.2.7", port: 5000 } } }],
    });
    expect(joined).toEqual(["/dev/urandom", wifi]);
    expect(r.all("radio.status").at(-1)).toMatchObject({ state: "disconnected", error: "On Wi-Fi now." });
    await r.mgr.stop();
  });

  it("says where the radio is when it may not connect to it there", async () => {
    const wifi = { ssid: "My net", password: "right" };
    const r = await setup("walled", { kind: "usb", path: "/dev/urandom" }, {}, ["10.9.9.9"]);
    await waitFor(() => (r.state() === "connected" ? true : undefined));
    expect(await r.run([flash({ wifi })]).result()).toMatchObject({
      status: "failed",
      error: expect.stringContaining("ATALAYA_ALLOWED_TCP_HOSTS") as string,
      results: [{ ok: false, data: { phase: "unreached", address: { host: "192.0.2.7", port: 5000 } } }],
    });
    await r.mgr.stop();
  });

  it("only takes a radio on USB", async () => {
    const r = await setup("tcp", { kind: "tcp", host: "192.0.2.8", port: 5000 });
    expect(await r.run([flash()]).result()).toMatchObject({
      status: "failed",
      error: expect.stringContaining("over USB") as string,
    });
    await r.mgr.stop();
  });
});

describe("a radio on Wi-Fi that fetches its own firmware", () => {
  it("is asked for newer firmware, and installs it", async () => {
    Object.assign(UPDATE_CHECK, { firstMs: 50, pollMs: 50 });
    const r = await setup("own", { kind: "tcp", host: "192.0.2.9", port: 5000 });
    simulateNewer({ kind: "simulated", seed: r.seed, repeaters: 1 }, "v1.19.0.2");
    const update = () => r.all("radio.status").at(-1)?.info?.update;
    expect(await waitFor(update)).toEqual({ version: "v1.19.0.2", checkedAt: expect.any(Number) as number });
    // It stays with what else is read of the radio.
    await r.run([{ kind: "cli", command: "set tx 20" }]).result();
    await waitFor(() => (r.all("radio.status").at(-1)?.info?.radio?.txPowerDbm === 20 ? true : undefined));
    expect(update()?.version).toBe("v1.19.0.2");

    expect(await r.run([{ kind: "update", to: "v1.19.0.2" }]).result()).toMatchObject({
      status: "succeeded",
      results: [{ data: expect.stringMatching(/^Updating to v1\.19\.0\.2/) as string }],
    });
    const info = await waitFor(() => {
      const last = r.all("radio.status").at(-1);
      return last?.info?.firmware?.startsWith("v1.19.0.2") ? last.info : undefined;
    }, 10_000);
    expect(info.update?.version).toBeUndefined();
    expect((await r.run([{ kind: "update" }]).result()).error).toMatch(/up to date/);
    await r.mgr.stop();
  }, 20_000);

  it("is left alone when its firmware does not", async () => {
    const r = await setup("plain", { kind: "tcp", host: "192.0.2.10", port: 5000 });
    await waitFor(() => (r.state() === "connected" ? true : undefined));
    await new Promise((done) => setTimeout(done, 300));
    expect(r.all("radio.status").every((s) => !s.info?.update)).toBe(true);
    await r.mgr.stop();
  });
});

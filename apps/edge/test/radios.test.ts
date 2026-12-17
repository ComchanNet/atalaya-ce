import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { MessageType, Payload } from "@atalaya/protocol";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { Outbox } from "../src/outbox";
import { RadioManager } from "../src/radio/manager";
import { RadioQueue } from "../src/radio/queue";
import { simulatedFactory } from "../src/radio/simulated";

const log = pino({ level: "silent" });
type Sent = { type: MessageType; payload: unknown; durable?: boolean };

async function manager() {
  const sent: Sent[] = [];
  const dir = await mkdtemp(join(tmpdir(), "atalaya-edge-"));
  const mgr = new RadioManager({
    dataDir: dir,
    allowedHosts: null,
    logger: log,
    send: (type, payload, opts) => void sent.push({ type, payload, durable: opts?.durable }),
  });
  return { mgr, sent, dir };
}

const waitFor = async <T>(fn: () => T | undefined, ms = 5000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
};

const sim = { kind: "simulated" as const, seed: "t1", repeaters: 2 };

describe("radio queue", () => {
  it("runs higher priority first and reports aborted jobs while paused", async () => {
    const q = new RadioQueue();
    const order: string[] = [];
    const job = (id: string, priority: "interactive" | "read" | "telemetry") => ({
      id,
      priority,
      controller: new AbortController(),
      run: async (signal: AbortSignal) => void order.push(signal.aborted ? `${id}:aborted` : id),
    });
    const a = job("telemetry", "telemetry");
    q.push(a);
    q.push(job("read", "read"));
    q.push(job("cli", "interactive"));
    a.controller.abort();
    await waitFor(() => (order.length === 1 ? true : undefined));
    expect(order).toEqual(["telemetry:aborted"]);
    q.resume();
    await waitFor(() => (order.length === 3 ? true : undefined));
    expect(order).toEqual(["telemetry:aborted", "cli", "read"]);
  });
});

describe("outbox", () => {
  it("keeps frames until they are sent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "atalaya-outbox-"));
    const box = new Outbox(dir);
    await box.append("one");
    await box.append("two");
    expect(await box.flush((f) => f === "one")).toBe(1);
    const sent: string[] = [];
    expect(await box.flush((f) => (sent.push(f), true))).toBe(1);
    expect(sent).toEqual(["two"]);
    expect(await box.flush(() => true)).toBe(0);
  });
});

describe("radio manager with a simulated radio", () => {
  it("tests, syncs, discovers and runs a command; resent commands come from the cache", async () => {
    const { mgr, sent, dir } = await manager();
    const radioId = randomUUID();
    const test = await mgr.test({ testId: randomUUID(), radioId, technology: "meshcore", transport: sim });
    expect(test.ok).toBe(true);
    const info = (test as Extract<Payload<"radio.test.result">, { ok: true }>).info;

    const ack = await mgr.applySync({
      version: 3,
      radios: [{ radioId, technology: "meshcore", transport: sim, publicKey: info.publicKey }],
    });
    expect(ack.version).toBe(3);
    expect(JSON.parse(await readFile(join(dir, "radios.json"), "utf8")).version).toBe(3);

    const nodes = await waitFor(
      () => sent.find((m) => m.type === "node.discovered")?.payload as Payload<"node.discovered"> | undefined,
    );
    expect(nodes.nodes).toHaveLength(2);
    expect(
      sent.some(
        (m) => m.type === "radio.status" && (m.payload as Payload<"radio.status">).state === "connected",
      ),
    ).toBe(true);

    // A radio on the same endpoint cannot be tested while it runs.
    const busy = await mgr.test({
      testId: randomUUID(),
      radioId: randomUUID(),
      technology: "meshcore",
      transport: sim,
    });
    expect(busy).toMatchObject({ ok: false, step: "busy" });

    const commandId = randomUUID();
    const req: Payload<"cmd.request"> = {
      commandId,
      radioId,
      target: { publicKey: nodes.nodes[0]!.publicKey },
      operations: [{ kind: "login", role: "guest" }, { kind: "status" }],
      priority: "interactive",
      timeoutMs: 10_000,
    };
    mgr.command(req);
    const result = await waitFor(
      () => sent.find((m) => m.type === "cmd.result")?.payload as Payload<"cmd.result"> | undefined,
    );
    expect(result.status).toBe("succeeded");
    expect(result.results).toHaveLength(2);
    expect(sent.filter((m) => m.type === "cmd.progress")).toHaveLength(2);
    expect(sent.find((m) => m.type === "cmd.result")?.durable).toBe(true);

    mgr.command(req);
    expect(sent.filter((m) => m.type === "cmd.result")).toHaveLength(2);
    expect(sent.filter((m) => m.type === "cmd.ack")).toHaveLength(1);

    // Removing the radio from the set closes it.
    await mgr.applySync({ version: 4, radios: [] });
    expect(mgr.links.size).toBe(0);
    await mgr.stop();
  });

  it("refuses a radio whose identity changed and fails commands for unknown radios", async () => {
    const { mgr, sent } = await manager();
    const radioId = randomUUID();
    await mgr.applySync({
      version: 1,
      radios: [{ radioId, technology: "meshcore", transport: sim, publicKey: "0".repeat(64) }],
    });
    const status = await waitFor(() =>
      sent.map((m) => m.payload as Payload<"radio.status">).find((p) => p.radioId === radioId && p.error),
    );
    expect(status.error).toMatch(/different radio/);

    mgr.command({
      commandId: randomUUID(),
      radioId: randomUUID(),
      operations: [{ kind: "discover" }],
      priority: "read",
      timeoutMs: 5000,
    });
    expect((sent.at(-1)?.payload as Payload<"cmd.result">).status).toBe("failed");
    await mgr.stop();
  });

  it("times out a command whose radio never connects", async () => {
    const { mgr, sent } = await manager();
    const radioId = randomUUID();
    await mgr.applySync({
      version: 1,
      radios: [
        { radioId, technology: "meshcore", transport: { ...sim, failAt: "open" }, publicKey: "0".repeat(64) },
      ],
    });
    mgr.command({
      commandId: randomUUID(),
      radioId,
      operations: [{ kind: "discover" }],
      priority: "read",
      timeoutMs: 1000,
    });
    const result = await waitFor(
      () => sent.find((m) => m.type === "cmd.result")?.payload as Payload<"cmd.result"> | undefined,
    );
    expect(result.status).toBe("timeout");
    await mgr.stop();
  });

  it("reports probe failures with the failing step", async () => {
    await expect(
      simulatedFactory.probe({ ...sim, failAt: "self_info" }, AbortSignal.timeout(5000)),
    ).rejects.toMatchObject({ step: "self_info" });
    const { mgr } = await manager();
    const usb = await mgr.test({
      testId: randomUUID(),
      radioId: randomUUID(),
      technology: "meshcore",
      transport: { kind: "usb", path: "/dev/null" },
    });
    expect(usb).toMatchObject({ ok: false, step: "unsupported" });
  });
});

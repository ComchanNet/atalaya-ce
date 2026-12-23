import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { MessageType, Operation, Payload } from "@atalaya/protocol";
import { OperationError, type RuntimeFactory } from "@atalaya/driver-core";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { edgeHealth } from "../src/health";
import { Outbox } from "../src/outbox";
import { RadioManager, runtimes } from "../src/radio/manager";
import { RadioQueue } from "../src/radio/queue";
import { meshcoreFactory, SIM_ADMIN_PASSWORD, simulateRadio } from "@atalaya/driver-meshcore/edge";

const log = pino({ level: "silent" });
type Sent = { type: MessageType; payload: unknown; durable?: boolean };

async function manager(radioCheck?: ConstructorParameters<typeof RadioManager>[0]["radioCheck"]) {
  const sent: Sent[] = [];
  const mgr = new RadioManager({
    allowedHosts: null,
    logger: log,
    ...(radioCheck ? { radioCheck } : {}),
    send: (type, payload, opts) => void sent.push({ type, payload, durable: opts?.durable }),
  });
  return { mgr, sent };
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
  const frame = (n: number | string, pad = 0) =>
    JSON.stringify({ id: `id-${n}`, ...(pad ? { pad: "x".repeat(pad) } : {}) });
  const idOf = (f: string) => (JSON.parse(f) as { id: string }).id;
  const tempDir = () => mkdtemp(join(tmpdir(), "atalaya-outbox-"));
  /** A link whose server confirms what `takes` accepts. */
  const link = (box: Outbox, takes: (id: string) => boolean = () => true) => {
    const got: string[] = [];
    const transmit = (f: string) => {
      got.push(idOf(f));
      if (takes(idOf(f))) setImmediate(() => box.received(idOf(f)));
      return true;
    };
    return { got, transmit };
  };
  const quick = { batchMs: 0, confirmMs: 100 };

  it.each([
    ["a file", true],
    ["memory", false],
  ])("keeps frames in %s until they are confirmed", async (_, onDisk) => {
    const box = new Outbox(onDisk ? await tempDir() : null, quick);
    expect(box.persistent).toBe(onDisk);
    await box.append(frame(1));
    await box.append(frame(2));
    expect(await box.flush(link(box, (id) => id === "id-1").transmit)).toBe(1);
    const second = link(box);
    expect(await box.flush(second.transmit)).toBe(1);
    expect(second.got).toEqual(["id-2"]);
    expect(await box.flush(link(box).transmit)).toBe(0);
  });

  it("delivers what was sent just before the link died", async () => {
    const dir = await tempDir();
    const box = new Outbox(dir, quick);
    // The socket takes both; the server gets to confirm only the first.
    await box.send(frame(1), () => true);
    await box.send(frame(2), () => true);
    box.received("id-1");
    await box.disconnected();
    // Another process reads the same file: the edge restarted.
    const after = new Outbox(dir, quick);
    const { got, transmit } = link(after);
    expect(await after.flush(transmit)).toBe(1);
    expect(got).toEqual(["id-2"]);
  });

  it("delivers a backlog of 1,000 without passing the server's limit", async () => {
    // The server's token bucket (300, then 100 a second) and the real pace, both 20 times as fast.
    const box = new Outbox(await tempDir(), { batchMs: 50 });
    const lines = Array.from({ length: 1000 }, (_, i) => frame(i));
    await Promise.all(lines.map((l) => box.append(l)));
    let tokens = 300;
    let at = Date.now();
    let refused = 0;
    const server = link(box, () => {
      tokens = Math.min(300, tokens + (Date.now() - at) * 2);
      at = Date.now();
      if (tokens < 1) return (refused++, false);
      tokens--;
      return true;
    });
    expect(await box.flush(server.transmit)).toBe(1000);
    expect(refused).toBe(0);
    expect(new Set(server.got).size).toBe(1000);
  }, 20_000);

  it("gives up on a frame the server never takes, and not on those around it", async () => {
    const box = new Outbox(null, quick);
    for (const i of [1, 2, 3]) await box.append(frame(i));
    let delivered = 0;
    // The server hangs up on the second, each time.
    for (let i = 0; i < 6; i++)
      delivered += await box.flush((f) => {
        if (idOf(f) === "id-2") void box.disconnected();
        else setImmediate(() => box.received(idOf(f)));
        return true;
      });
    expect(delivered).toBe(2);
    expect(await box.flush(link(box).transmit)).toBe(0);
  });

  it("drops the oldest half when full, and a line cut short", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "outbox.jsonl"), `${frame("whole")}\n{"id":"cut`);
    const cut = new Outbox(dir, quick);
    expect(await cut.flush(link(cut).transmit)).toBe(1);
    expect(await readFile(join(dir, "outbox.jsonl"), "utf8")).toBe("");

    for (const box of [new Outbox(dir, quick), new Outbox(null, quick)]) {
      for (const c of "abcd") await box.append(frame(c, 300_000));
      const { got, transmit } = link(box);
      await box.flush(transmit);
      expect(got).toEqual(["id-b", "id-c", "id-d"]);
    }
  });
});

describe("radio manager with a simulated radio", () => {
  it("tests, syncs, discovers and runs a command; resent commands come from the cache", async () => {
    const { mgr, sent } = await manager();
    const radioId = randomUUID();
    const test = await mgr.test({ testId: randomUUID(), radioId, technology: "meshcore", transport: sim });
    expect(test.ok).toBe(true);
    const info = (test as Extract<Payload<"radio.test.result">, { ok: true }>).info;

    const ack = await mgr.applySync({
      version: 3,
      radios: [{ radioId, technology: "meshcore", transport: sim, publicKey: info.publicKey }],
    });
    expect(ack.version).toBe(3);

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
      meshcoreFactory.probe({ ...sim, failAt: "self_info" }, AbortSignal.timeout(5000)),
    ).rejects.toMatchObject({ step: "self_info" });
    const { mgr } = await manager();
    // /dev/null opens as a device but is no serial port.
    const usb = await mgr.test({
      testId: randomUUID(),
      radioId: randomUUID(),
      technology: "meshcore",
      transport: { kind: "usb", path: "/dev/null" },
    });
    expect(usb).toMatchObject({ ok: false });
    expect((usb as { step: string }).step).toMatch(/open|self_info|timeout/);
  }, 30_000);

  it("enrolls a repeater with a password held in memory, then reads it with optional steps", async () => {
    const { mgr, sent } = await manager();
    const radioId = randomUUID();
    const transport = { kind: "simulated" as const, seed: `enrol-${process.pid}`, repeaters: 2 };
    const test = await mgr.test({ testId: randomUUID(), radioId, technology: "meshcore", transport });
    const info = (test as Extract<Payload<"radio.test.result">, { ok: true }>).info;
    await mgr.applySync({
      version: 1,
      radios: [{ radioId, technology: "meshcore", transport, publicKey: info.publicKey }],
    });
    const nodes = await waitFor(
      () => sent.find((m) => m.type === "node.discovered")?.payload as Payload<"node.discovered"> | undefined,
    );
    const target = { publicKey: nodes.nodes[0]!.publicKey };
    const result = (id: string) =>
      sent.find((m) => m.type === "cmd.result" && (m.payload as Payload<"cmd.result">).commandId === id)
        ?.payload as Payload<"cmd.result"> | undefined;

    // Without the password the enroll fails at once.
    const bare = randomUUID();
    mgr.command({
      commandId: bare,
      radioId,
      target,
      operations: [{ kind: "enrol" }],
      priority: "interactive",
      timeoutMs: 20_000,
    });
    expect((await waitFor(() => result(bare))).results[0]).toMatchObject({ ok: false, code: "auth" });

    const enrol = randomUUID();
    mgr.setCredential(enrol, SIM_ADMIN_PASSWORD);
    mgr.command({
      commandId: enrol,
      radioId,
      target,
      operations: [{ kind: "enrol" }],
      priority: "interactive",
      timeoutMs: 20_000,
    });
    expect((await waitFor(() => result(enrol), 20_000)).status).toBe("succeeded");
    expect(sent.find((m) => m.type === "credential.status")?.payload).toMatchObject({
      radioId,
      publicKey: target.publicKey,
      trusted: true,
      firmware: "1.19.0",
    });
    expect(mgr.passwordsHeld).toBe(0);
    // The password went with the command: nothing in what the edge sent carries it.
    expect(JSON.stringify(sent)).not.toContain(`"${SIM_ADMIN_PASSWORD}"`);

    // A setting the repeater does not know fails on its own; the read goes on.
    const read = randomUUID();
    mgr.command({
      commandId: read,
      radioId,
      target,
      operations: [
        { kind: "login", role: "admin" },
        { kind: "cli", command: "get no.such.setting", optional: true },
        { kind: "cli", command: "get name", optional: true },
      ],
      priority: "read",
      timeoutMs: 20_000,
    });
    const r = await waitFor(() => result(read), 20_000);
    expect(r.status).toBe("succeeded");
    expect(r.results.map((x) => [x.ok, x.code])).toEqual([
      [true, undefined],
      [false, "unsupported"],
      [true, undefined],
    ]);
    expect(r.results[2]!.data).toBe("> Hilltop");
    await mgr.stop();
  }, 60_000);
});

describe("radio check", () => {
  it("counts a radio as down from when it was last connected, through every retry", async () => {
    const { mgr } = await manager();
    await mgr.applySync({
      version: 1,
      radios: [
        {
          radioId: randomUUID(),
          technology: "meshcore",
          // Nothing listens there: each try fails at once and another follows.
          transport: { kind: "tcp", host: "127.0.0.1", port: 1 },
          publicKey: "a".repeat(64),
        },
      ],
    });
    const started = Date.now();
    const states = new Set<number>();
    const healthy = () => edgeHealth({ server: "ready", radios: mgr.health(), graceMs: 2500 });
    expect(healthy().ok).toBe(true);
    await waitFor(() => {
      states.add(mgr.health()[0]!.since);
      return healthy().ok ? undefined : true;
    }, 6000);
    // It went through several states meanwhile, none of which started the time over.
    expect(states.size).toBeGreaterThan(2);
    expect(Date.now() - started).toBeLessThan(4000);
    await mgr.stop();
  }, 10_000);

  it("reconnects a radio that stops answering, and reports it in the health check", async () => {
    // Checked on demand here; a radio counts as quiet at once.
    const { mgr, sent } = await manager({ everyMs: 3_600_000, quietMs: 0, answerMs: 300 });
    const transport = { kind: "simulated" as const, seed: `check-${process.pid}`, repeaters: 1 };
    const radioId = randomUUID();
    const test = await mgr.test({ testId: randomUUID(), radioId, technology: "meshcore", transport });
    const info = (test as Extract<Payload<"radio.test.result">, { ok: true }>).info;
    await mgr.applySync({
      version: 1,
      radios: [{ radioId, technology: "meshcore", transport, publicKey: info.publicKey }],
    });
    await waitFor(() => (mgr.links.get(radioId)?.state === "connected" ? true : undefined));

    // A radio that answers stays connected.
    await mgr.checkRadios();
    expect(mgr.health()).toEqual([
      expect.objectContaining({ radioId, state: "connected", lastHeardAt: expect.any(Number) }),
    ]);

    simulateRadio(transport, { mute: true });
    await mgr.checkRadios();
    expect(mgr.health()[0]).toMatchObject({ state: "disconnected", error: "The radio stopped answering." });
    expect(
      sent.some(
        (m) =>
          m.type === "radio.status" &&
          (m.payload as Payload<"radio.status">).error === "The radio stopped answering.",
      ),
    ).toBe(true);

    // Once it answers again, the edge reconnects it by itself.
    simulateRadio(transport, { mute: false });
    await waitFor(() => (mgr.links.get(radioId)?.state === "connected" ? true : undefined), 8000);
    await mgr.stop();
  }, 15_000);
});

describe("a repeater's password", () => {
  it("is held while its enrollment waits for the radio, and no longer than its time limit", async () => {
    const { mgr, sent } = await manager();
    const radioId = randomUUID();
    await mgr.applySync({
      version: 1,
      radios: [
        {
          radioId,
          technology: "meshcore",
          transport: { kind: "tcp", host: "127.0.0.1", port: 1 },
          publicKey: "a".repeat(64),
        },
      ],
    });
    const commandId = randomUUID();
    mgr.setCredential(commandId, "a password");
    mgr.command({
      commandId,
      radioId,
      target: { publicKey: "b".repeat(64) },
      operations: [{ kind: "enrol" }],
      priority: "interactive",
      timeoutMs: 1000,
    });
    expect(mgr.passwordsHeld).toBe(1);
    await waitFor(() => (mgr.passwordsHeld === 0 ? true : undefined), 1500);
    await waitFor(() => sent.find((m) => m.type === "cmd.result"));
    // Without its command it waits two minutes, and it goes with the edge.
    mgr.setCredential(randomUUID(), "another");
    await mgr.stop();
    expect(mgr.passwordsHeld).toBe(0);
  }, 10_000);
});

describe("steps with a retry", () => {
  it("are tried again after a pause while they get no reply, and not after an error reply", async () => {
    // The simulated radio, with steps answered by a script (a CLI line by its command, any other
    // step by its kind): each fails with the codes listed for it, in turn, then answers.
    const script: Record<string, string[]> = {
      "get name": ["timeout", "unreachable"],
      "get radio": ["timeout", "timeout", "timeout", "timeout"],
      "get lat": ["error"],
      status: ["timeout"],
    };
    const calls: Record<string, number[]> = {};
    const real = runtimes.get("meshcore");
    const scripted: RuntimeFactory = {
      probe: (t, signal) => real.probe(t, signal),
      create: (t) => {
        const rt = real.create(t);
        const execute = rt.execute.bind(rt);
        rt.execute = async (target, op: Operation, signal, opts) => {
          const key = op.kind === "cli" ? op.command : op.kind;
          if (!(key in script)) return execute(target, op, signal, opts);
          (calls[key] ??= []).push(Date.now());
          const code = script[key]!.shift();
          if (code) throw new OperationError(code as never, `scripted ${code}`);
          return `> ${key}`;
        };
        return rt;
      },
    };
    runtimes.register("meshcore", scripted);
    try {
      const { mgr, sent } = await manager();
      const radioId = randomUUID();
      const transport = { kind: "simulated" as const, seed: `retry-${process.pid}`, repeaters: 1 };
      const test = await mgr.test({ testId: randomUUID(), radioId, technology: "meshcore", transport });
      const info = (test as Extract<Payload<"radio.test.result">, { ok: true }>).info;
      await mgr.applySync({
        version: 1,
        radios: [{ radioId, technology: "meshcore", transport, publicKey: info.publicKey }],
      });
      const nodes = await waitFor(
        () =>
          sent.find((m) => m.type === "node.discovered")?.payload as Payload<"node.discovered"> | undefined,
      );
      const retry = { times: 3, delayMs: 200 };
      const commandId = randomUUID();
      mgr.command({
        commandId,
        radioId,
        target: { publicKey: nodes.nodes[0]!.publicKey },
        operations: [
          { kind: "cli", command: "get name", optional: true, retry },
          { kind: "cli", command: "get radio", optional: true, retry },
          { kind: "cli", command: "get lat", optional: true, retry },
          { kind: "status", retry },
        ],
        priority: "read",
        timeoutMs: 20_000,
      });
      const result = await waitFor(
        () =>
          sent.find(
            (m) => m.type === "cmd.result" && (m.payload as Payload<"cmd.result">).commandId === commandId,
          )?.payload as Payload<"cmd.result"> | undefined,
        10_000,
      );
      expect(result.status).toBe("succeeded");
      // Answered on the third try; still silent after three more; an error reply asked once.
      expect(result.results.map((r) => [r.ok, r.code])).toEqual([
        [true, undefined],
        [false, "timeout"],
        [false, "error"],
        [true, undefined],
      ]);
      expect(calls["get name"]).toHaveLength(3);
      expect(calls["get radio"]).toHaveLength(4);
      expect(calls["get lat"]).toHaveLength(1);
      // Not only CLI lines: any step with a retry.
      expect(calls["status"]).toHaveLength(2);
      const [a, b] = calls["get name"]!;
      expect(b! - a!).toBeGreaterThanOrEqual(190);
      // Progress carries each step's last try only.
      const progress = sent.filter(
        (m) => m.type === "cmd.progress" && (m.payload as Payload<"cmd.progress">).commandId === commandId,
      );
      expect(progress).toHaveLength(4);
      await mgr.stop();
    } finally {
      runtimes.register("meshcore", real);
    }
  }, 20_000);
});

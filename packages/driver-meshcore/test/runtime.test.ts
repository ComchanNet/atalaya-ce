// The real MeshCore edge runtime against the simulated companion radio, frame by frame.
import { verify } from "node:crypto";
import type { OperationError, RadioRuntime, TrustEvent } from "@atalaya/driver-core";
import type { DiscoveredNode, Operation, OperationResult } from "@atalaya/protocol";
import { afterAll, describe, expect, it, vi } from "vitest";
import { meshcore } from "../src";
import {
  createMeshcoreFactory,
  setSimulatedNetwork,
  SIM_ADMIN_PASSWORD,
  SimulatedCompanion,
  simulateAdvert,
  simulatedRepeaterKeys,
  simulatedSigningKey,
  simulateRadio,
} from "../src/edge";
import { Cmd, encodeRoute, routeOf } from "../src/edge/frames";

const factory = createMeshcoreFactory({
  createConnection: (t) => {
    if (t.kind !== "simulated") throw new Error("simulated only");
    return new SimulatedCompanion(t);
  },
  selfInfoTimeoutMs: 1000,
  minReplyMs: 1500,
  maxReplyMs: 3000,
});

let n = 0;
const open: RadioRuntime[] = [];
async function radio(repeaters = 3) {
  const transport = { kind: "simulated" as const, seed: `rt-${process.pid}-${++n}`, repeaters };
  const rt = factory.create(transport);
  open.push(rt);
  const trust: TrustEvent[] = [];
  rt.on("trust", (e) => trust.push(e));
  const info = await rt.connect(AbortSignal.timeout(5000));
  const nodes = await rt.discoverNodes(AbortSignal.timeout(5000));
  return { rt, info, nodes, trust, transport };
}

const run = (rt: RadioRuntime, node: DiscoveredNode, op: Operation, secret?: string) =>
  rt.execute(node.publicKey, op, AbortSignal.timeout(15_000), secret ? { secret } : undefined);

// Once, at the end: tests that run side by side must not close each other's radios.
afterAll(async () => {
  for (const rt of open.splice(0)) await rt.disconnect();
});

// Side by side: each has a radio of its own, and mostly waits for what is on the air. The groups
// further down count on short waits, so they take turns.
describe.concurrent("MeshCore runtime", () => {
  it("probes a radio: identity, radio settings and companion firmware", async () => {
    const info = await factory.probe(
      { kind: "simulated", seed: "probe", repeaters: 1 },
      AbortSignal.timeout(5000),
    );
    expect(info.publicKey).toMatch(/^[0-9a-f]{64}$/);
    expect(info).toMatchObject({
      name: "Sim probe",
      model: "Simulated companion",
      radio: { freqMHz: 910.525, bwKHz: 62.5, sf: 7, cr: 5 },
      batteryMv: 4100,
    });
    expect(info.firmware).toMatch(/^v1\.19\.0/);
    expect(info.pathHashSize).toBe(1);
  });

  it("reports the failing probe step", async () => {
    const t = { kind: "simulated" as const, seed: "fail", repeaters: 0 };
    await expect(factory.probe({ ...t, failAt: "open" }, AbortSignal.timeout(5000))).rejects.toMatchObject({
      step: "open",
    });
    await expect(
      factory.probe({ ...t, failAt: "self_info" }, AbortSignal.timeout(5000)),
    ).rejects.toMatchObject({
      step: "self_info",
    });
  });

  it("discovers repeaters from the radio's contacts", async () => {
    const { nodes } = await radio(3);
    expect(nodes.map((x) => x.name)).toEqual(["Hilltop", "Water Tower", "Ridge"]);
    expect(nodes.every((x) => x.type === "repeater" && x.lat !== undefined)).toBe(true);
  });

  it("treats a guest answer to a blank admin login as untrusted, and reads status and telemetry as one", async () => {
    const { rt, nodes, trust } = await radio();
    await expect(run(rt, nodes[0]!, { kind: "login", role: "admin" })).rejects.toMatchObject({
      code: "untrusted",
    });
    expect(trust).toEqual([expect.objectContaining({ publicKey: nodes[0]!.publicKey, trusted: false })]);
    // A guest login is fine for read-only work.
    expect(await run(rt, nodes[0]!, { kind: "login", role: "guest" })).toEqual({ role: "guest" });
    const ops = meshcore.planTelemetryCollect().filter((o) => o.kind !== "login");
    const status = await run(rt, nodes[0]!, ops[0]!);
    const telemetry = (await run(rt, nodes[0]!, ops[1]!)) as { lpp: { type: string }[] };
    expect(status).toMatchObject({
      batteryMv: expect.any(Number),
      noiseFloor: expect.any(Number),
      uptimeS: expect.any(Number),
    });
    expect((status as { recvErrors?: number }).recvErrors).toBeGreaterThan(0);
    expect(telemetry.lpp.map((s) => s.type)).toEqual(["voltage", "temperature"]);
  });

  it("waits for a radio that is slow to confirm a send, within sendConfirmMs", async () => {
    // A real companion took about 4.4 s to confirm each send; the runtime used to give up at 5 s.
    const slow = (sendConfirmMs: number) =>
      createMeshcoreFactory({
        createConnection: (t) => {
          if (t.kind !== "simulated") throw new Error("simulated only");
          return new SimulatedCompanion(t, { sentDelayMs: 600 });
        },
        selfInfoTimeoutMs: 1000,
        minReplyMs: 1500,
        maxReplyMs: 3000,
        sendConfirmMs,
      });
    const connect = async (sendConfirmMs: number) => {
      const rt = slow(sendConfirmMs).create({
        kind: "simulated",
        seed: `slow-${process.pid}-${++n}`,
        repeaters: 1,
      });
      open.push(rt);
      await rt.connect(AbortSignal.timeout(5000));
      const [node] = await rt.discoverNodes(AbortSignal.timeout(5000));
      return { rt, node: node! };
    };

    // Too short even for the one resend: both waits end long before the radio confirms.
    const tooShort = await connect(100);
    await expect(run(tooShort.rt, tooShort.node, { kind: "cli", command: "ver" })).rejects.toMatchObject({
      code: "unreachable",
      message: "The radio did not confirm it sent the request.",
    });

    const enough = await connect(2000);
    await expect(run(enough.rt, enough.node, { kind: "enrol" }, SIM_ADMIN_PASSWORD)).resolves.toMatchObject({
      role: "admin",
    });
  });

  it("enrolls though a reply to every step is lost on the air once", async () => {
    const lossy = createMeshcoreFactory({
      createConnection: (t) => {
        if (t.kind !== "simulated") throw new Error("simulated only");
        return new SimulatedCompanion(t, { lose: ["admin-login", "ver", "setperm", "login"] });
      },
      selfInfoTimeoutMs: 1000,
      minReplyMs: 1500,
      maxReplyMs: 3000,
    });
    const rt = lossy.create({ kind: "simulated", seed: `lossy-${process.pid}-${++n}`, repeaters: 1 });
    open.push(rt);
    await rt.connect(AbortSignal.timeout(5000));
    const [node] = await rt.discoverNodes(AbortSignal.timeout(5000));
    await expect(
      rt.execute(node!.publicKey, { kind: "enrol" }, AbortSignal.timeout(30_000), {
        secret: SIM_ADMIN_PASSWORD,
      }),
    ).resolves.toMatchObject({ role: "admin", firmware: "1.19.0" });
  }, 40_000);

  it("logs in again when the reply to a blank-password login is lost", async () => {
    const { rt, nodes, transport } = await radio(1);
    await run(rt, nodes[0]!, { kind: "enrol" }, SIM_ADMIN_PASSWORD);
    // The same simulated world, through a radio that loses the next login reply.
    const lossy = createMeshcoreFactory({
      createConnection: (t) => {
        if (t.kind !== "simulated") throw new Error("simulated only");
        return new SimulatedCompanion(t, { lose: ["login"] });
      },
      selfInfoTimeoutMs: 1000,
      minReplyMs: 1500,
      maxReplyMs: 3000,
    }).create(transport);
    open.push(lossy);
    await lossy.connect(AbortSignal.timeout(5000));
    await expect(run(lossy, nodes[0]!, { kind: "login", role: "admin" })).resolves.toEqual({ role: "admin" });
  });

  it("enrolls the radio with the admin password, then works with blank-password logins", async () => {
    const { rt, nodes, trust, info, transport } = await radio();
    const node = nodes[0]!;
    const result = await run(rt, node, { kind: "enrol" }, SIM_ADMIN_PASSWORD);
    expect(result).toMatchObject({ role: "admin", firmware: "1.19.0" });
    expect(trust.at(-1)).toMatchObject({ publicKey: node.publicKey, trusted: true, firmware: "1.19.0" });

    // A fresh runtime (no session yet) logs in with a blank password and gets admin rights.
    const again = factory.create(transport);
    open.push(again);
    expect((await again.connect(AbortSignal.timeout(5000))).publicKey).toBe(info.publicKey);
    expect(
      await again.execute(node.publicKey, { kind: "login", role: "admin" }, AbortSignal.timeout(10_000)),
    ).toEqual({ role: "admin" });

    // A full config read through the runtime, interpreted by the definition.
    const readThrough = async (ops: Operation[]) => {
      const results = [];
      for (const [index, op] of ops.entries()) {
        const started = Date.now();
        try {
          const data = await again.execute(node.publicKey, op, AbortSignal.timeout(10_000));
          results.push({ index, ok: true, data, durationMs: Date.now() - started });
        } catch (err) {
          const e = err as OperationError;
          results.push({
            index,
            ok: false,
            error: e.message,
            code: e.code,
            durationMs: Date.now() - started,
          });
        }
      }
      return results;
    };
    const ops = meshcore.planConfigRead({ firmware: "1.19.0" });
    const read = meshcore.parseConfigRead(ops, await readThrough(ops));
    expect(read.values).toMatchObject({
      name: "Hilltop",
      "radio.freq": 910.525,
      repeat: true,
      "radio.rxgain": true,
    });
    // Hilltop is a Heltec V4.3: its front-end gain was not known to ask for until now.
    expect(read.board).toBe("Heltec V4.3 OLED");
    expect(read.complete).toBe(false);
    expect(read.fields["radio.fem.rxgain"]).toBeUndefined();
    const board = { firmware: "1.19.0", board: read.board };
    const more = meshcore.planConfigRead({ ...board, fields: ["radio.fem.rxgain"] });
    const rest = meshcore.parseConfigRead(more, await readThrough(more), board);
    expect(rest.values["radio.fem.rxgain"]).toBe(false);
    expect(rest.fields["radio.fem.rxgain"]).toEqual({ status: "ok" });
  });

  it("sends CLI commands back to back, and answers them as the firmware does", async () => {
    const { rt, nodes } = await radio();
    await run(rt, nodes[1]!, { kind: "enrol" }, SIM_ADMIN_PASSWORD);
    // None is dropped as a replay of the one before it.
    for (const [command, reply] of [
      ["get name", "> Water Tower"],
      ["set name Tower 2", "OK"],
      ["get name", "> Tower 2"],
      // Coordinates come back less exactly than they were set.
      ["set lat 33.00007", "OK"],
      ["get lat", "> 33.0000686"],
      ["set lon -97.22893", "OK"],
      ["get lon", "> -97.2289276"],
      ["set lat 0", "OK"],
      ["get lat", "> 0.0"],
      ["powersaving", "off"],
      ["powersaving on", "on - Immediate effect"],
      ["powersaving", "on"],
      ["powersaving off", "off"],
      ["powersaving", "off"],
    ] as const)
      expect(await run(rt, nodes[1]!, { kind: "cli", command }), command).toBe(reply);
    await expect(run(rt, nodes[1]!, { kind: "cli", command: "frobnicate" })).rejects.toMatchObject({
      code: "unsupported",
    });
  });

  it("changes a repeater's region scopes, verifies them, and keeps them through a reboot", async () => {
    const { rt, nodes } = await radio();
    await run(rt, nodes[1]!, { kind: "enrol" }, SIM_ADMIN_PASSWORD);
    const exec = async (ops: Operation[]) => {
      const results: OperationResult[] = [];
      for (const [index, op] of ops.entries()) {
        try {
          results.push({ index, ok: true, data: await run(rt, nodes[1]!, op), durationMs: 1 });
        } catch (err) {
          const e = err as OperationError;
          results.push({ index, ok: false, error: e.message, code: e.code, durationMs: 1 });
        }
      }
      return results;
    };
    const readOps = meshcore.planConfigRead({ fields: ["regions", "region.default"] });
    const before = meshcore.parseConfigRead(readOps, await exec(readOps));
    expect(before.values).toMatchObject({ regions: "*^ F\n west F\n  bay F", "region.default": "" });

    const current = before.values;
    const changes = meshcore.diffConfig(current, {
      regions: "* F\n east F\n  harbour^\n west F",
      "region.default": "east",
    });
    const ops = meshcore.planApplyAndVerify(changes, current);
    const applied = meshcore.interpretApply(changes, ops, await exec(ops));
    expect(applied.outcomes).toEqual({
      regions: { outcome: "applied" },
      "region.default": { outcome: "applied" },
    });

    await run(rt, nodes[1]!, { kind: "cli", command: "reboot" }).catch(() => undefined);
    await run(rt, nodes[1]!, { kind: "login", role: "admin" });
    const after = meshcore.parseConfigRead(readOps, await exec(readOps));
    expect(after.values).toMatchObject({
      regions: "* F\n east F\n  harbour^\n west F",
      "region.default": "east",
    });
  });

  it("reports its contacts in one event when an advert comes from a node it does not know", async () => {
    const { rt, transport } = await radio(4);
    const single: DiscoveredNode[] = [];
    const batches: DiscoveredNode[][] = [];
    rt.on("advert", (node) => single.push(node));
    rt.on("nodes", (nodes) => batches.push(nodes));
    simulateAdvert(transport, simulatedRepeaterKeys(transport)[0]!);
    await new Promise((r) => setTimeout(r, 300));
    expect(single).toHaveLength(1); // a contact: just that node
    simulateAdvert(transport, "ab".repeat(32));
    await vi.waitFor(() => expect(batches).toHaveLength(1), { timeout: 10_000 }); // read once, a little later
    expect(batches[0]).toHaveLength(4);
    expect(single).toHaveLength(1);
  });

  it("signs with the radio's key and reports the packets it hears", async () => {
    const { rt, transport } = await radio(2);
    const heard: { snr: number; rssi: number; raw: Uint8Array }[] = [];
    rt.on("heard", (p) => heard.push(p));
    // Longer than one CMD_SIGN_DATA chunk, so it goes in several.
    const data = new TextEncoder().encode("x".repeat(300));
    const sig = await rt.sign!(data, AbortSignal.timeout(5000));
    expect(verify(null, data, simulatedSigningKey(transport), sig)).toBe(true);

    simulateAdvert(transport, simulatedRepeaterKeys(transport)[1]!);
    await new Promise((r) => setTimeout(r, 300));
    expect(heard).toHaveLength(1);
    expect(heard[0]).toMatchObject({ snr: 6.5, rssi: -92 });
    expect(Buffer.from(heard[0]!.raw.subarray(2, 34)).toString("hex")).toBe(
      simulatedRepeaterKeys(transport)[1],
    );
  });

  it("refuses a wrong password and firmware older than v1.9.1", async () => {
    const { rt, nodes } = await radio();
    await expect(run(rt, nodes[0]!, { kind: "enrol" }, "wrong")).rejects.toMatchObject({ code: "timeout" });
    await expect(run(rt, nodes[0]!, { kind: "enrol" })).rejects.toMatchObject({ code: "auth" });
    const old = run(rt, nodes[2]!, { kind: "enrol" }, SIM_ADMIN_PASSWORD);
    await expect(old).rejects.toMatchObject({ code: "unsupported", message: /v1\.8\.2 is too old/ });
  });

  it("fails cleanly when the target is not a repeater it can reach", async () => {
    const { rt } = await radio(1);
    const stranger = "ab".repeat(32);
    await expect(
      rt.execute(stranger, { kind: "login", role: "admin" }, AbortSignal.timeout(10_000)),
    ).rejects.toMatchObject({ code: "timeout" });
  });
});

describe("contact policy", () => {
  /** A simulated radio that records the command codes it is sent. */
  const recording = (sent: number[], legacyContacts = false) =>
    createMeshcoreFactory({
      createConnection: (t) => {
        if (t.kind !== "simulated") throw new Error("simulated only");
        const c = new SimulatedCompanion(t, { legacyContacts });
        const send = c.sendToRadioFrame.bind(c);
        c.sendToRadioFrame = (f: Uint8Array) => {
          sent.push(f[0]!);
          return send(f);
        };
        return c;
      },
      selfInfoTimeoutMs: 1000,
    });
  const SET_OTHER_PARAMS = 38;
  const SET_AUTOADD = 58;

  it("sets the radio to add repeaters only and overwrite the oldest, once", async () => {
    const sent: number[] = [];
    const transport = { kind: "simulated" as const, seed: `policy-${process.pid}-${++n}`, repeaters: 2 };
    const first = recording(sent).create(transport);
    open.push(first);
    const info = await first.connect(AbortSignal.timeout(5000));
    expect(info.contacts).toEqual({
      max: 350,
      autoAdd: ["repeater"],
      overwriteOldest: true,
      policy: "applied",
    });
    // The auto-add bits go first, so manual-add mode never starts with nothing to add.
    expect(sent.indexOf(SET_AUTOADD)).toBeGreaterThan(-1);
    expect(sent.indexOf(SET_AUTOADD)).toBeLessThan(sent.indexOf(SET_OTHER_PARAMS));
    await first.disconnect();

    // The radio kept the settings: the next connect only reads them.
    sent.length = 0;
    const again = recording(sent).create(transport);
    open.push(again);
    expect((await again.connect(AbortSignal.timeout(5000))).contacts?.policy).toBe("applied");
    expect(sent).not.toContain(SET_AUTOADD);
    expect(sent).not.toContain(SET_OTHER_PARAMS);
  });

  it("leaves the radio alone when it is only being tested", async () => {
    const sent: number[] = [];
    const transport = { kind: "simulated" as const, seed: `probe-${process.pid}-${++n}`, repeaters: 1 };
    const info = await recording(sent).probe(transport, AbortSignal.timeout(5000));
    expect(info.contacts).toBeUndefined();
    expect(sent).not.toContain(SET_AUTOADD);
    expect(sent).not.toContain(SET_OTHER_PARAMS);
  });

  it("reports firmware without the auto-add config, and changes nothing", async () => {
    const sent: number[] = [];
    const rt = recording(sent, true).create({
      kind: "simulated",
      seed: `legacy-${process.pid}-${++n}`,
      repeaters: 1,
    });
    open.push(rt);
    const info = await rt.connect(AbortSignal.timeout(5000));
    expect(info.contacts).toEqual({
      max: 350,
      autoAdd: ["companion", "repeater", "room", "sensor"],
      policy: "unsupported",
    });
    expect(sent).not.toContain(SET_OTHER_PARAMS);
  });
});

describe("routes", () => {
  const sig = () => AbortSignal.timeout(5000);
  const login = { kind: "login", role: "guest" } as const;

  it("learns a path from a flooded reply, and follows a path it is given", async () => {
    const { rt, transport } = await radio(2);
    const key = simulatedRepeaterKeys(transport)[1]!;
    const node = { publicKey: key } as DiscoveredNode;
    expect(await rt.route!(key, sig())).toEqual({ kind: "flood" });

    await run(rt, node, login);
    expect(await rt.route!(key, sig())).toMatchObject({ kind: "direct", hashSize: 1, path: /^[0-9a-f]{2}$/ });

    // The relay moved: the stored path no longer arrives, and the radio keeps it anyway.
    setSimulatedNetwork(transport, key, { floodPath: "c3d4", working: ["c3d4"] });
    await expect(run(rt, node, login)).rejects.toMatchObject({ code: "timeout" });

    await rt.setRoute!(key, { kind: "direct", path: "c3d4", hashSize: 1 }, sig());
    expect(await rt.route!(key, sig())).toEqual({ kind: "direct", path: "c3d4", hashSize: 1 });
    await expect(run(rt, node, login)).resolves.toEqual({ role: "guest" });

    await rt.setRoute!(key, { kind: "flood" }, sig());
    expect(await rt.route!(key, sig())).toEqual({ kind: "flood" });
  });

  it("runs the radio's own CLI, stats and restart over its link, with no login", async () => {
    const own = (rt: RadioRuntime, op: Operation, ms = 5000) =>
      rt.execute(undefined, op, AbortSignal.timeout(ms));
    const cli = (command: string): Operation => ({ kind: "cli", command });
    const transport = { kind: "simulated" as const, seed: `rt-own-${process.pid}`, repeaters: 1 };
    // A radio test does not ask: it only says who answered.
    expect((await factory.probe(transport, sig())).cli).toBeUndefined();
    const rt = factory.create(transport);
    open.push(rt);
    const info = await rt.connect(sig());
    expect(info.cli).toBe(true);

    expect(await own(rt, cli("get radio"))).toBe("> 910.525,62.5,7,5");
    expect(await own(rt, { kind: "status" })).toMatchObject({
      batteryMv: 4100,
      uptimeS: expect.any(Number),
      noiseFloor: -112,
      lastRssi: -92,
      lastSnr: 6.5,
      packetsRecv: 1832,
      packetsSent: 1207,
      recvErrors: 9,
    });
    await expect(own(rt, cli("get nothing"))).rejects.toMatchObject({ code: "unsupported" });
    await expect(own(rt, { kind: "login", role: "admin" })).rejects.toThrow(/needs a target/);

    // What a line changed shows when the radio is asked again; what `connect` found out stays.
    await own(rt, cli("set name Barn"));
    await own(rt, cli("set radio 868.1,125.0,9,6"));
    await own(rt, cli("set path.hash.mode 1"));
    expect(await rt.refresh!(sig())).toEqual({
      ...info,
      name: "Barn",
      radio: { ...info.radio, freqMHz: 868.1, bwKHz: 125, sf: 9, cr: 6 },
      pathHashSize: 2,
    });

    const gone = new Promise((r) => rt.on("disconnected", r));
    expect(await own(rt, { kind: "reboot" })).toBe("sent");
    await gone;
    await expect(own(rt, cli("get radio"))).rejects.toMatchObject({ code: "unreachable" });
    const again = factory.create(transport);
    open.push(again);
    expect(await again.connect(sig())).toMatchObject({ name: "Barn", cli: true });
    expect(((await own(again, { kind: "status" })) as { uptimeS: number }).uptimeS).toBeLessThan(60);
  });

  it("fails what it asks a radio whose link closes just then, and nothing else", async () => {
    let conn!: SimulatedCompanion;
    const rt = createMeshcoreFactory({
      createConnection: (t) => {
        if (t.kind !== "simulated") throw new Error("simulated only");
        return (conn = new SimulatedCompanion(t));
      },
    }).create({ kind: "simulated", seed: `rt-${process.pid}-${++n}`, repeaters: 1 });
    open.push(rt);
    await rt.connect(sig());
    const send = conn.sendToRadioFrame.bind(conn);
    // Vitest fails the run for a rejection that nobody handles.
    conn.sendToRadioFrame = async (data) => {
      if ([1, 4, 10].includes(data[0]!)) throw new Error("serial port is closed");
      return send(data);
    };
    await expect(rt.refresh!(sig())).rejects.toThrow("serial port is closed");
    await expect(rt.discoverNodes(sig())).rejects.toThrow("serial port is closed");
    conn.emit(0x83); // a message waits
    await new Promise((r) => setTimeout(r, 50));
  });

  it("does not take a late reply of the radio's own for the next line's", async () => {
    const rt = createMeshcoreFactory({
      createConnection: (t) => {
        if (t.kind !== "simulated") throw new Error("simulated only");
        return new SimulatedCompanion(t, { delay: { "own get": 400 } });
      },
    }).create({ kind: "simulated", seed: `rt-late-${process.pid}`, repeaters: 0 });
    open.push(rt);
    await rt.connect(sig());
    const line = (command: string, ms: number) =>
      rt.execute(undefined, { kind: "cli", command }, AbortSignal.timeout(ms));
    await expect(line("get name", 200)).rejects.toThrow();
    // The late one comes first.
    const slow = line("get tx", 5000);
    expect(await slow).toBe("> 22");
    await new Promise((r) => setTimeout(r, 300));
    expect(await line("get radio", 5000)).toBe("> 910.525,62.5,7,5");
  });

  it("knows a radio whose firmware runs no commands for its link, from one too busy to answer", async () => {
    const connect = async (timing: ConstructorParameters<typeof SimulatedCompanion>[1], seed: string) => {
      const rt = createMeshcoreFactory({
        createConnection: (t) => {
          if (t.kind !== "simulated") throw new Error("simulated only");
          return new SimulatedCompanion(t, timing);
        },
      }).create({ kind: "simulated", seed: `${seed}-${process.pid}`, repeaters: 0 });
      open.push(rt);
      return { rt, info: await rt.connect(sig()) };
    };
    expect((await connect({ lose: ["own ver"] }, "rt-busy")).info.cli).toBe(true);
    const { rt, info } = await connect({ legacyCli: true }, "rt-nocli");
    expect(info.firmware).toMatch(/^v1\.14\.0/);
    expect(info.cli).toBeUndefined();
    await expect(rt.execute(undefined, { kind: "cli", command: "ver" }, sig())).rejects.toMatchObject({
      code: "unsupported",
    });
  });

  it("sets the radio's path hash size when it connects, and learns paths at that size", async () => {
    const transport = { kind: "simulated" as const, seed: `rt-hash-${process.pid}`, repeaters: 2 };
    // A radio test reads the size and changes nothing.
    const probed = await factory.probe(transport, sig());
    expect(probed.pathHashSize).toBe(1);

    const rt = factory.create(transport);
    open.push(rt);
    const info = await rt.connect(sig(), { settings: { pathHashSize: 2 } });
    expect(info).toMatchObject({ pathHashSize: 2 });
    expect(info.settingsError).toBeUndefined();
    expect((await factory.probe(transport, sig())).pathHashSize).toBe(2);

    const key = simulatedRepeaterKeys(transport)[1]!;
    await rt.discoverNodes(sig());
    await run(rt, { publicKey: key } as DiscoveredNode, login);
    const learned = await rt.route!(key, sig());
    expect(learned).toMatchObject({ kind: "direct", hashSize: 2, path: /^[0-9a-f]{4}$/ });
    // The same relay at 1-byte hashes still arrives: repeaters forward every size.
    const oneByte = {
      kind: "direct",
      hashSize: 1,
      path: (learned as { path: string }).path.slice(0, 2),
    } as const;
    await rt.setRoute!(key, oneByte, sig());
    await expect(run(rt, { publicKey: key } as DiscoveredNode, login)).resolves.toEqual({ role: "guest" });
  });

  it("reads a contact's path length with 1-, 2- and 3-byte hop hashes", () => {
    for (const route of [
      { kind: "flood" },
      { kind: "direct", path: "", hashSize: 1 },
      { kind: "direct", path: "a1b2c3", hashSize: 1 },
      { kind: "direct", path: "a1b2c3d4", hashSize: 2 },
      { kind: "direct", path: "a1b2c3d4e5f6", hashSize: 3 },
    ] as const) {
      const { pathLen, path } = encodeRoute(route);
      expect(routeOf(pathLen, path)).toEqual(route);
    }
    expect(encodeRoute({ kind: "direct", path: "a1b2c3d4", hashSize: 2 }).pathLen).toBe(0x42);
    // No hops is one route at any size; a 4-byte hash size is reserved; meshcore.js reads the
    // length as a signed byte.
    expect(routeOf(0x40, new Uint8Array(64))).toEqual({ kind: "direct", path: "", hashSize: 1 });
    expect(routeOf(0xc1, new Uint8Array(64))).toBeUndefined();
    expect(routeOf(-1, new Uint8Array(64))).toEqual({ kind: "flood" });
  });
});

describe("a radio that stops answering", () => {
  it("answers a ping while it listens, and fails it once it goes quiet", async () => {
    const { rt, transport } = await radio(1);
    const before = rt.lastHeardAt!()!;
    expect(before).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 20));
    await rt.ping!(AbortSignal.timeout(2000));
    expect(rt.lastHeardAt!()!).toBeGreaterThan(before);
    simulateRadio(transport, { mute: true });
    await expect(rt.ping!(AbortSignal.timeout(300))).rejects.toThrow();
  });

  it("says when the radio refuses a new contact, not only that it could not add it", async () => {
    const { rt, transport } = await radio(1);
    simulateRadio(transport, { contactsFull: true });
    await expect(
      rt.execute("ab".repeat(32), { kind: "enrol" }, AbortSignal.timeout(15_000), {
        secret: SIM_ADMIN_PASSWORD,
      }),
    ).rejects.toMatchObject({
      code: "unreachable",
      message: "The radio refused to add this node to its contacts. Its contact list may be full.",
    });
  });
});

describe("a send the radio does not confirm", () => {
  /** A radio that loses the listed confirmations, and the logins sent to it. */
  function counted(lose: string[]) {
    const logins: number[] = [];
    const f = createMeshcoreFactory({
      createConnection: (t) => {
        if (t.kind !== "simulated") throw new Error("simulated only");
        const c = new SimulatedCompanion(t, { lose });
        c.on("tx", (d: Uint8Array) => d[0] === Cmd.SendLogin && logins.push(Date.now()));
        return c;
      },
      selfInfoTimeoutMs: 1000,
      minReplyMs: 1500,
      maxReplyMs: 3000,
      sendConfirmMs: 500,
    });
    const transport = { kind: "simulated" as const, seed: `unconfirmed-${process.pid}-${++n}`, repeaters: 1 };
    const rt = f.create(transport);
    open.push(rt);
    return { rt, logins, transport };
  }

  it("is sent once more while the radio still answers", async () => {
    const { rt, logins } = counted(["sent"]);
    await rt.connect(AbortSignal.timeout(5000));
    const [node] = await rt.discoverNodes(AbortSignal.timeout(5000));
    await expect(
      rt.execute(node!.publicKey, { kind: "enrol" }, AbortSignal.timeout(20_000), {
        secret: SIM_ADMIN_PASSWORD,
      }),
    ).resolves.toMatchObject({ role: "admin" });
    // The admin login twice (its first send never confirmed), then the check login.
    expect(logins).toHaveLength(3);
  }, 25_000);

  it("fails at once, without sending again, when the radio has stopped answering", async () => {
    const { rt, logins, transport } = counted([]);
    await rt.connect(AbortSignal.timeout(5000));
    const [node] = await rt.discoverNodes(AbortSignal.timeout(5000));
    simulateRadio(transport, { mute: true });
    await expect(
      rt.execute(node!.publicKey, { kind: "enrol" }, AbortSignal.timeout(20_000), {
        secret: SIM_ADMIN_PASSWORD,
      }),
    ).rejects.toMatchObject({
      code: "unreachable",
      message: "The radio did not confirm it sent the request.",
    });
    expect(logins).toHaveLength(1);
  }, 25_000);
});

describe("CLI lines over the air", () => {
  /** An enrolled repeater behind a radio with the given losses and delays, and the lines sent to it. */
  async function enrolled() {
    const timing: { lose: string[]; delay: Record<string, number> } = { lose: [], delay: {} };
    const lines: string[] = [];
    const f = createMeshcoreFactory({
      createConnection: (t) => {
        if (t.kind !== "simulated") throw new Error("simulated only");
        const c = new SimulatedCompanion(t, timing);
        // Header: command, type, attempt, timestamp (4), key prefix (6).
        c.on("tx", (d: Uint8Array) => {
          if (d[0] === Cmd.SendTxtMsg) lines.push(Buffer.from(d.subarray(13)).toString());
        });
        return c;
      },
      selfInfoTimeoutMs: 1000,
      minReplyMs: 700,
      maxReplyMs: 800,
      sendConfirmMs: 400,
    });
    const rt = f.create({ kind: "simulated", seed: `air-${process.pid}-${++n}`, repeaters: 1 });
    open.push(rt);
    await rt.connect(AbortSignal.timeout(5000));
    const [node] = await rt.discoverNodes(AbortSignal.timeout(5000));
    await run(rt, node!, { kind: "enrol" }, SIM_ADMIN_PASSWORD);
    lines.length = 0;
    return { rt, node: node!, timing, lines };
  }
  const untagged = (lines: string[]) => lines.map((l) => l.replace(/^[0-9a-z]{2}\|/, ""));

  it("never repeats a line that must be sent once", async () => {
    const { rt, node, timing, lines } = await enrolled();
    // No reply, then no confirmation of the send.
    for (const lose of ["erase", "sent"]) {
      timing.lose.push(lose);
      await expect(run(rt, node, { kind: "cli", command: "erase" })).rejects.toBeTruthy();
      expect(untagged(lines.splice(0))).toEqual(["erase"]);
      timing.lose.length = 0;
    }
    timing.lose.push("sent");
    await expect(run(rt, node, { kind: "reboot" })).rejects.toMatchObject({ code: "unreachable" });
    expect(lines).toEqual(["reboot"]);
  }, 30_000);

  it("sends a line once per try when the caller does the trying", async () => {
    const { rt, node, timing, lines } = await enrolled();
    for (const lose of ["get", "sent"]) {
      timing.lose.push(lose);
      const op = { kind: "cli", command: "get name" } as const;
      await expect(
        rt.execute(node.publicKey, op, AbortSignal.timeout(15_000), { attempt: 0 }),
      ).rejects.toBeTruthy();
      expect(untagged(lines.splice(0))).toEqual(["get name"]);
    }
    // Left to itself, it tries once more.
    timing.lose.push("get");
    await expect(run(rt, node, { kind: "cli", command: "get name" })).resolves.toBe("> Hilltop");
    expect(untagged(lines)).toEqual(["get name", "get name"]);
  }, 30_000);

  it("never takes a late reply for the answer to the next line", async () => {
    const { rt, node, timing } = await enrolled();
    const ask = (command: string) =>
      rt.execute(node.publicKey, { kind: "cli", command }, AbortSignal.timeout(15_000), { attempt: 0 });
    // The name arrives after its time, while the next line waits for a reply that is lost.
    timing.delay.get = 700;
    await expect(ask("get name")).rejects.toMatchObject({ code: "timeout" });
    timing.lose.push("get");
    await expect(ask("get tx")).rejects.toMatchObject({ code: "timeout" });
    await expect(ask("get tx")).resolves.toBe("> 22");
  }, 30_000);

  it("keeps a new password out of errors and replies", async () => {
    const { rt, node, timing } = await enrolled();
    timing.lose.push("password", "password");
    const op = { kind: "cli", command: "password hunter2-NEW" } as const;
    const err = await run(rt, node, op).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/^No reply to "password/);
    expect((err as Error).message).not.toContain("hunter2");
    expect(await run(rt, node, op)).not.toContain("hunter2");
  }, 30_000);
});

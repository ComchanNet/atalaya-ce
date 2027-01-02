import type { Operation, OperationResult } from "@atalaya/protocol";
import { describe, expect, it } from "vitest";
import { cliName, FIELDS, meshcore, regionCommands, REPEATER_FIRMWARE } from "../src";
import { compareVersions, parseRegions, STEP_RETRY } from "@atalaya/driver-core";

/** Answers a planned read the way a repeater would, from a table of `get` replies. */
function answer(
  ops: Operation[],
  replies: Record<string, string | { error: string; code?: OperationResult["code"] }>,
) {
  return ops.map((op, index): OperationResult => {
    if (op.kind === "login") return { index, ok: true, data: { role: "admin" }, durationMs: 900 };
    if (op.kind !== "cli") return { index, ok: true, durationMs: 1 };
    const r = replies[op.command];
    if (r === undefined) return { index, ok: false, error: "No reply", code: "timeout", durationMs: 8000 };
    if (typeof r === "string") return { index, ok: true, data: r, durationMs: 700 };
    return { index, ok: false, error: r.error, code: r.code ?? "error", durationMs: 700 };
  });
}

const FULL: Record<string, string> = {
  ver: "v1.12.0-abc1234 (Build: 10-Nov-2025)",
  board: "RAK 4631",
  "get name": "> Hilltop",
  "get lat": "> 37.770000",
  "get lon": "> -122.420000",
  "get radio": "> 910.525,62.5,7,5",
  "get tx": "> 22",
  "get radio.rxgain": "> on",
  "get repeat": "> on",
  "get advert.interval": "> 60",
  "get flood.advert.interval": "> 12",
  "get flood.max": "> 64",
  "get af": "> 1.0",
  "get rxdelay": "> 0.0",
  "get txdelay": "> 0.5",
  "get direct.txdelay": "> 0.3",
  powersaving: "off",
  "get allow.read.only": "> off",
  // Added in v1.14: this v1.12 repeater does not know it.
  "get path.hash.mode": "??: path.hash.mode",
  region: "*^ F\n eu F\n  uk F\n af\n",
  "region default": " default scope is <null>",
};

describe("board-only settings", () => {
  const keys = (board?: string) => meshcore.configFields({ firmware: "1.19.0", board }).map((f) => f.key);

  it("describes fields as plain data, which a page can pass to the browser", () => {
    const fields = meshcore.configFields({ firmware: "1.19.0", board: "Heltec V4.3 OLED" });
    expect(JSON.parse(JSON.stringify(fields))).toEqual(fields);
  });

  it("offers the boosted RX gain on every board, the front-end gain only on a Heltec V4", () => {
    for (const board of [undefined, "RAK 4631", "Heltec V3", "Heltec V4 OLED", "Heltec V4.3 OLED"])
      expect(keys(board)).toContain("radio.rxgain");
    expect(keys()).not.toContain("radio.fem.rxgain");
    expect(keys("RAK 4631")).not.toContain("radio.fem.rxgain");
    expect(keys("Heltec V3")).not.toContain("radio.fem.rxgain");
    expect(keys("Heltec V4.3 OLED")).toContain("radio.fem.rxgain");
    expect(keys("Heltec V4 TFT")).toContain("radio.fem.rxgain");
  });

  it("asks the board on a full read, and the board's own settings once it is known", () => {
    const commands = (ops: Operation[]) => ops.flatMap((o) => (o.kind === "cli" ? [o.command] : []));
    const first = commands(meshcore.planConfigRead({ firmware: "1.19.0" }));
    expect(first.slice(0, 2)).toEqual(["ver", "board"]);
    expect(first).toContain("get radio.rxgain");
    expect(first).not.toContain("get radio.fem.rxgain");
    expect(commands(meshcore.planConfigRead({ firmware: "1.19.0", board: "Heltec V4.3 OLED" }))).toContain(
      "get radio.fem.rxgain",
    );
    // A read of a few settings does not ask the board again.
    expect(
      commands(meshcore.planConfigRead({ board: "Heltec V4.3 OLED", fields: ["radio.fem.rxgain"] })),
    ).toEqual(["ver", "get radio.fem.rxgain"]);
  });

  it("names the board, and counts a board without the hardware as unsupported", () => {
    const board = "Heltec V4 OLED";
    const ops = meshcore.planConfigRead({ firmware: "1.19.0", board });
    const read = meshcore.parseConfigRead(
      ops,
      answer(ops, {
        ...FULL,
        board,
        "get path.hash.mode": "> 0",
        "get radio.rxgain": "Error: unsupported",
        "get radio.fem.rxgain": "Error: unsupported",
      }),
      { board },
    );
    expect(read.board).toBe(board);
    expect(read.fields["radio.rxgain"]).toMatchObject({ status: "unsupported" });
    expect(read.fields["radio.fem.rxgain"]).toMatchObject({ status: "unsupported" });
    expect(read.complete).toBe(true);
  });

  it("writes the front-end gain as on or off, and reads it back", () => {
    const board = { firmware: "1.19.0", board: "Heltec V4.3 OLED" };
    const changes = meshcore.diffConfig({ "radio.fem.rxgain": false }, { "radio.fem.rxgain": true });
    const ops = meshcore.planApplyAndVerify(changes, { "radio.fem.rxgain": false }, board);
    expect(ops.flatMap((o) => (o.kind === "cli" ? [o.command] : []))).toEqual([
      "set radio.fem.rxgain on",
      "get radio.fem.rxgain",
    ]);
  });
});

describe("MeshCore config read", () => {
  it("plans a login, ver, and one get per command, never reading the guest password", () => {
    const ops = meshcore.planConfigRead();
    expect(ops[0]).toEqual({ kind: "login", role: "admin" });
    expect(ops[1]).toMatchObject({ kind: "cli", command: "ver" });
    const gets = ops.filter((o) => o.kind === "cli" && o.command.startsWith("get "));
    expect(gets.filter((o) => o.kind === "cli" && o.command === "get radio")).toHaveLength(1);
    expect(gets.some((o) => o.kind === "cli" && o.command.includes("password"))).toBe(false);
    expect(gets.every((o) => o.kind === "cli" && o.optional)).toBe(true);
  });

  it("parses every field, splitting the shared radio command", () => {
    const ops = meshcore.planConfigRead();
    const read = meshcore.parseConfigRead(ops, answer(ops, FULL));
    expect(read.complete).toBe(true);
    expect(read.firmware).toBe("1.12.0");
    expect(read.values).toMatchObject({
      name: "Hilltop",
      "radio.freq": 910.525,
      "radio.bw": 62.5,
      "radio.sf": 7,
      "radio.cr": 5,
      tx: 22,
      repeat: true,
      "allow.read.only": false,
      lon: -122.42,
    });
    expect(read.values["guest.password"]).toBeUndefined();
  });

  it("keeps a partial read: unknown settings are unsupported, lost replies time out", () => {
    const ops = meshcore.planConfigRead();
    const replies = { ...FULL, "get flood.max": "??: flood.max", "get af": "> not-a-number" } as Record<
      string,
      string
    >;
    delete replies["get txdelay"];
    const read = meshcore.parseConfigRead(ops, answer(ops, replies));
    expect(read.complete).toBe(false);
    expect(read.fields["flood.max"]?.status).toBe("unsupported");
    expect(read.fields.af?.status).toBe("error");
    expect(read.fields.txdelay?.status).toBe("timeout");
    expect(read.values.name).toBe("Hilltop");
  });

  it("re-reads only the requested fields", () => {
    const ops = meshcore.planConfigRead({ fields: ["tx", "radio.sf"] });
    expect(ops.filter((o) => o.kind === "cli").map((o) => (o.kind === "cli" ? o.command : ""))).toEqual([
      "ver",
      "get radio",
      "get tx",
    ]);
  });

  it("has a CLI name for every field across the supported firmware range", () => {
    for (const v of [REPEATER_FIRMWARE.min, "1.12.0", "1.18.0", REPEATER_FIRMWARE.knownMax, undefined])
      for (const f of FIELDS) {
        // A setting newer firmware added has no name before it.
        const known = !v || compareVersions(f.names[0]!.since, v) <= 0;
        // A board-only setting, on a board that has it.
        expect(!!cliName(f, v, f.boards ? "Heltec V4.3 OLED" : undefined), `${f.key} @ ${v}`).toBe(known);
      }
  });

  it("offers the path hash size from v1.14, as sizes the CLI takes less one", () => {
    const keys = (firmware: string) => meshcore.configFields({ firmware }).map((f) => f.key);
    expect(keys("1.13.0")).not.toContain("path.hash.mode");
    expect(keys("1.14.0")).toContain("path.hash.mode");
    const ops = meshcore.planConfigRead({ firmware: "1.17.1" });
    const read = meshcore.parseConfigRead(
      ops,
      answer(ops, { ...FULL, ver: "v1.17.1 (Build: 01-Jun-2026)", "get path.hash.mode": "> 1" }),
      { firmware: "1.17.1" },
    );
    expect(read.values["path.hash.mode"]).toBe(1);
  });
});

describe("power saving", () => {
  const ctx = { firmware: "1.19.0" };
  const changes = meshcore.diffConfig({ powersaving: false }, { powersaving: true });
  const ops = meshcore.planApplyAndVerify(changes, { powersaving: false }, ctx);
  const outcome = (replies: Parameters<typeof answer>[1]) =>
    meshcore.interpretApply(changes, ops, answer(ops, replies), ctx).outcomes.powersaving;

  it("is offered from v1.12, and read with its own command", () => {
    const keys = (firmware: string) => meshcore.configFields({ firmware }).map((f) => f.key);
    expect(keys("1.11.0")).not.toContain("powersaving");
    expect(keys("1.12.0")).toContain("powersaving");
    const read = meshcore.planConfigRead({ ...ctx, fields: ["powersaving"] });
    expect(read.map((o) => (o.kind === "cli" ? o.command : o.kind))).toEqual(["login", "ver", "powersaving"]);
    for (const [reply, value] of [
      ["on", true],
      ["off", false],
    ] as const)
      expect(meshcore.parseConfigRead(read, answer(read, { ...FULL, powersaving: reply })).values).toEqual({
        powersaving: value,
      });
  });

  it("is turned on and off with its own command, and read back", () => {
    expect(ops.map((o) => (o.kind === "cli" ? o.command : o.kind))).toEqual([
      "login",
      "powersaving on",
      "powersaving",
    ]);
    const off = meshcore.planConfigApply([{ key: "powersaving", from: true, to: false }], {}, ctx);
    expect(off[1]).toMatchObject({ command: "powersaving off" });
    // "ok" before v1.16.
    for (const reply of ["ok", "on - Immediate effect", "on - After 2 minutes"])
      expect(outcome({ "powersaving on": reply, powersaving: "on" })).toEqual({ outcome: "applied" });
  });

  it("says why when the board cannot sleep, also through an edge that took the reply for a success", () => {
    for (const reply of ["Board not supported", "Bridge not supported"])
      for (const sent of [reply, { error: reply, code: "unsupported" as const }])
        expect(outcome({ "powersaving on": sent, powersaving: "off" })).toEqual({
          outcome: "failed",
          detail: `powersaving on: ${reply}`,
        });
  });

  it("is known in CLI lines: the bare command only reads", () => {
    expect(meshcore.classifyCli("powersaving")).toBe("read");
    expect(meshcore.classifyCli("powersaving on")).toBe("write");
    expect(meshcore.cliTouches("powersaving off", ctx)).toEqual(["powersaving"]);
    expect(meshcore.cliTouches("powersaving", ctx)).toEqual([]);
  });
});

describe("MeshCore config changes", () => {
  const current = {
    name: "Hilltop",
    "radio.freq": 910.525,
    "radio.bw": 62.5,
    "radio.sf": 7,
    "radio.cr": 5,
    tx: 22,
    repeat: true,
  };

  it("diffs field by field and plans exactly one set per change", () => {
    const changes = meshcore.diffConfig(current, { ...current, tx: 20, "radio.freq": 910.5250000001 });
    expect(changes).toEqual([{ key: "tx", from: 22, to: 20 }]);
    const ops = meshcore.planConfigApply(changes, current);
    expect(ops).toEqual([
      { kind: "login", role: "admin" },
      { kind: "cli", command: "set tx 20", expect: "ok", optional: true },
    ]);
    expect(meshcore.planVerify(changes)).toEqual([
      { kind: "login", role: "admin" },
      { kind: "cli", command: "get tx", expect: "value", optional: true },
    ]);
  });

  it("writes radio parameters together, keeping the unchanged ones", () => {
    const changes = meshcore.diffConfig(current, { "radio.sf": 8 });
    const ops = meshcore.planConfigApply(changes, current);
    expect(ops[1]).toEqual({
      kind: "cli",
      command: "set radio 910.525,62.5,8,5",
      expect: "ok",
      optional: true,
    });
  });

  it("formats booleans as on/off", () => {
    const ops = meshcore.planConfigApply(meshcore.diffConfig(current, { repeat: false }), current);
    expect(ops[1]).toMatchObject({ command: "set repeat off" });
  });

  it("editing one field is one login, exactly one set and one verify get", () => {
    const changes = meshcore.diffConfig(current, { ...current, name: "Hilltop North" });
    const ops = meshcore.planApplyAndVerify(changes, current);
    expect(ops.map((o) => (o.kind === "cli" ? o.command : o.kind))).toEqual([
      "login",
      "set name Hilltop North",
      "get name",
    ]);
  });

  it("changing two radio parameters is one set radio and one get radio", () => {
    const changes = meshcore.diffConfig(current, { "radio.sf": 9, "radio.cr": 6 });
    const ops = meshcore.planApplyAndVerify(changes, current);
    expect(ops.map((o) => (o.kind === "cli" ? o.command : o.kind))).toEqual([
      "login",
      "set radio 910.525,62.5,9,6",
      "get radio",
    ]);
  });

  it("sets a write-only field without reading it back, and stores it redacted", () => {
    const changes = meshcore.diffConfig(current, { "guest.password": "visitor" });
    const ops = meshcore.planApplyAndVerify(changes, current);
    expect(ops.map((o) => (o.kind === "cli" ? o.command : o.kind))).toEqual([
      "login",
      "set guest.password visitor",
    ]);
    expect(meshcore.redact(ops[1]!)).toMatchObject({ command: "set guest.password ••••••" });
  });

  it("reports each change: applied, refused, read back differently, or not read back", () => {
    const changes = meshcore.diffConfig(current, {
      name: "North",
      tx: 30,
      repeat: false,
      "radio.sf": 9,
      "guest.password": "visitor",
    });
    const ops = meshcore.planApplyAndVerify(changes, current);
    const results = answer(ops, {
      "set name North": "OK",
      "set tx 30": { error: "Err - out of range" },
      "set repeat off": "OK",
      "set radio 910.525,62.5,9,5": "OK - reboot to apply",
      "set guest.password visitor": "OK",
      "get name": "> North",
      "get tx": "> 22",
      // `get repeat` never answers
      "get radio": "> 910.525,62.5,8,5",
    });
    const { outcomes, verified } = meshcore.interpretApply(changes, ops, results);
    expect(outcomes).toEqual({
      name: { outcome: "applied" },
      tx: { outcome: "failed", detail: "Err - out of range" },
      repeat: { outcome: "unverified", detail: "No reply" },
      "radio.sf": { outcome: "mismatch", detail: "Read back as 8." },
      "guest.password": { outcome: "applied" },
    });
    expect(verified.values).toMatchObject({ name: "North", tx: 22, "radio.sf": 8 });
  });

  describe("coordinates, which the repeater prints as 32-bit floats", () => {
    const from = { lat: 32.8245925, lon: -97.4210205 };
    const set = (to: { lat: number; lon: number }, lat: string, lon: string) => {
      const changes = meshcore.diffConfig(from, to);
      const ops = meshcore.planApplyAndVerify(changes, from);
      const replies = { "get lat": lat, "get lon": lon };
      const results = answer(ops, {
        [`set lat ${to.lat}`]: "OK",
        [`set lon ${to.lon}`]: "OK",
        ...replies,
      });
      return meshcore.interpretApply(changes, ops, results);
    };
    const reread = (lat: string, lon: string, known?: Record<string, number>) => {
      const ops = meshcore.planConfigRead({ fields: ["lat", "lon"] });
      return meshcore.parseConfigRead(ops, answer(ops, { "get lat": lat, "get lon": lon }), { known }).values;
    };

    it("takes the rounded reading of what was set as applied, and keeps what was set", () => {
      const to = { lat: 33.00007, lon: -97.22893 };
      const { outcomes, verified } = set(to, "> 33.0000686", "> -97.2289276");
      expect(outcomes).toEqual({ lat: { outcome: "applied" }, lon: { outcome: "applied" } });
      expect(verified.values).toEqual(to);
    });

    it("keeps more decimals than the repeater prints", () => {
      const to = { lat: 33.0000712345, lon: -122.419416 };
      const { outcomes, verified } = set(to, "> 33.0000724", "> -122.4194183");
      expect(outcomes).toEqual({ lat: { outcome: "applied" }, lon: { outcome: "applied" } });
      expect(verified.values).toEqual(to);
      expect(reread("> 33.0000724", "> -122.4194183", to)).toEqual(to);
    });

    it("reads the coordinate with the fewest decimals, also over a rounded one on record", () => {
      const to = { lat: 33.00007, lon: -97.22893 };
      expect(reread("> 33.0000686", "> -97.2289276")).toEqual(to);
      expect(reread("> 33.0000686", "> -97.2289276", { lat: 33.0000686, lon: -97.2289276 })).toEqual(to);
      expect(reread("> 0.0", "> 0.2999999")).toEqual({ lat: 0, lon: 0.3 });
    });

    it("still tells a coordinate that did not take, or moved", () => {
      const { outcomes } = set({ lat: 33.00007, lon: -97.22893 }, "> 33.0000801", "> -97.2289276");
      expect(outcomes.lat).toEqual({ outcome: "mismatch", detail: "Read back as 33.00008." });
      expect(outcomes.lon).toEqual({ outcome: "applied" });
      expect(reread("> 33.0000801", "> -97.2289276", { lat: 33.00007 })).toMatchObject({ lat: 33.00008 });
    });
  });

  it("marks changes the command never reached as failed", () => {
    const changes = meshcore.diffConfig(current, { name: "North", tx: 20 });
    const ops = meshcore.planApplyAndVerify(changes, current);
    const results = answer(ops, { "set name North": "OK" }).slice(0, 2);
    const { outcomes } = meshcore.interpretApply(changes, ops, results);
    expect(outcomes.name?.outcome).toBe("unverified");
    expect(outcomes.tx).toEqual({
      outcome: "failed",
      detail: "Not sent: the command stopped before this setting.",
    });
  });
});

describe("MeshCore telemetry", () => {
  it("plans status and sensor reads, and normalizes them into common metrics", () => {
    const ops = meshcore.planTelemetryCollect();
    expect(ops.map((o) => o.kind)).toEqual(["login", "status", "telemetry"]);
    const t = meshcore.normalizeTelemetry(ops, [
      { index: 0, ok: true, data: { role: "admin" }, durationMs: 1 },
      {
        index: 1,
        ok: true,
        data: { batteryMv: 3950, noiseFloor: -112, lastSnr: 7.5, floodDups: 3 },
        durationMs: 1,
      },
      {
        index: 2,
        ok: true,
        data: {
          lpp: [
            { channel: 1, type: "voltage", value: 3.95 },
            { channel: 1, type: "temperature", value: 11.5 },
          ],
        },
        durationMs: 1,
      },
    ]);
    expect(t).toMatchObject({ batteryMv: 3950, noiseFloor: -112, lastSnr: 7.5, temperatureC: 11.5 });
    expect(t.extra).toMatchObject({ floodDups: 3 });
  });
});

describe("MeshCore safety", () => {
  it("redacts passwords before anything is stored", () => {
    expect(meshcore.redact({ kind: "cli", command: "password hunter2" })).toEqual({
      kind: "cli",
      command: "password ••••••",
    });
    expect(meshcore.redact({ kind: "cli", command: "set guest.password secret" })).toMatchObject({
      command: "set guest.password ••••••",
    });
    const plain: Operation = { kind: "cli", command: "get name" };
    expect(meshcore.redact(plain)).toBe(plain);
  });

  it("redacts replies that carry a password", () => {
    const echoed = { index: 1, ok: true, data: "password now: hunter2", durationMs: 40 };
    expect(meshcore.redactResult({ kind: "cli", command: "password ••••••" }, echoed)).toMatchObject({
      data: "••••••",
    });
    const read = { index: 1, ok: true, data: "> guestpass", durationMs: 40 };
    expect(meshcore.redactResult({ kind: "cli", command: "get guest.password" }, read).data).toBe("••••••");
    const refused = { index: 1, ok: false, error: "Err - bad password hunter2", durationMs: 40 };
    expect(meshcore.redactResult({ kind: "cli", command: "password hunter2" }, refused).error).toBe("••••••");
    const plain = { index: 1, ok: true, data: "> Ridge", durationMs: 40 };
    expect(meshcore.redactResult({ kind: "cli", command: "get name" }, plain)).toBe(plain);
  });

  it.each([
    "guest.password",
    "ro.password",
    "web.password",
    "prv.key",
    "bridge.secret",
    "wifi.pwd",
    "alert.psk",
    // Older observer firmware, with one broker.
    "mqtt.password",
    "mqtt1.password",
    "mqtt6.token",
    "atalaya.key",
  ])("redacts %s, set or read back", (name) => {
    const set: Operation = { kind: "cli", command: `set ${name} hunter2 and more` };
    expect(meshcore.redact(set)).toEqual({ kind: "cli", command: `set ${name} ••••••` });
    expect(meshcore.redact({ kind: "cli", command: ` SET  ${name} hunter2` })).toMatchObject({
      command: ` SET  ${name} ••••••`,
    });
    const reply = { index: 1, ok: true, data: "> hunter2", durationMs: 40 };
    for (const command of [`get ${name}`, `set ${name} ••••••`])
      expect(meshcore.redactResult({ kind: "cli", command }, reply).data).toBe("••••••");
  });

  it("leaves the settings next to the secret ones readable", () => {
    const reply = { index: 1, ok: true, data: "> Ridge", durationMs: 40 };
    for (const name of ["wifi.ssid", "mqtt1.preset", "mqtt1.username", "atalaya.url", "alert.region"]) {
      const op: Operation = { kind: "cli", command: `set ${name} Ridge` };
      expect(meshcore.redact(op)).toBe(op);
      expect(meshcore.redactResult({ kind: "cli", command: `get ${name}` }, reply)).toBe(reply);
    }
  });

  it("knows which settings a CLI set changes", () => {
    expect(meshcore.cliTouches("set tx 20", { firmware: "1.19.0" })).toEqual(["tx"]);
    expect(meshcore.cliTouches("SET radio 869.5,250,11,5", { firmware: "1.19.0" }).sort()).toEqual([
      "radio.bw",
      "radio.cr",
      "radio.freq",
      "radio.sf",
    ]);
    expect(meshcore.cliTouches("get tx")).toEqual([]);
    expect(meshcore.cliTouches("set nonsense 1")).toEqual([]);
  });

  it("classifies CLI commands", () => {
    expect(meshcore.classifyCli("get radio")).toBe("read");
    expect(meshcore.classifyCli("ver")).toBe("read");
    expect(meshcore.classifyCli("set name Ridge")).toBe("write");
    expect(meshcore.classifyCli("advert")).toBe("write");
    expect(meshcore.classifyCli("set radio 869.5,250,11,5")).toBe("dangerous");
    expect(meshcore.classifyCli("reboot")).toBe("dangerous");
    expect(meshcore.classifyCli("set atalaya.url https://atalaya.example.org")).toBe("dangerous");
    expect(meshcore.classifyCli("get atalaya.url")).toBe("read");
  });

  it("knows the lines that change who controls a repeater, or erase it", () => {
    for (const line of [
      "password hunter2",
      " Password x",
      "password",
      `setperm ${"ab".repeat(32)} 3`,
      "SETPERM",
      "erase",
      "erase all",
      `set prv.key ${"ab".repeat(64)}`,
      "set web.password x",
      "SET atalaya.url https://atalaya.example.org",
      "set atalaya.key x",
    ])
      expect([line, meshcore.controlsNode(line)]).toEqual([line, true]);
    for (const line of [
      "start ota",
      "reboot",
      "set guest.password x",
      "set wifi.pwd x",
      "get atalaya.url",
      "get acl",
      "set radio 869.5,250,11,5",
    ])
      expect([line, meshcore.controlsNode(line)]).toEqual([line, false]);
  });

  it("repeats any step after no reply, except those that may have landed without a reply", () => {
    for (const op of [
      { kind: "login", role: "admin" },
      { kind: "status" },
      { kind: "telemetry" },
      { kind: "enrol" },
      { kind: "discover" },
      { kind: "cli", command: "get radio" },
      { kind: "cli", command: "set name Ridge" },
      { kind: "cli", command: "advert" },
    ] as const)
      expect(meshcore.repeatable(op)).toBe(true);
    for (const op of [
      { kind: "reboot" },
      { kind: "update" },
      { kind: "cli", command: "reboot" },
      { kind: "cli", command: " Erase" },
      { kind: "cli", command: "start ota" },
    ] as const)
      expect(meshcore.repeatable(op)).toBe(false);
    // 5 s apart, up to 3 more times.
    expect(STEP_RETRY).toEqual({ times: 3, delayMs: 5000 });
  });

  it("refuses repeater firmware before v1.9.1 and allows an unknown companion version", () => {
    expect(meshcore.checkFirmware("node", "1.8.2")).toMatchObject({ ok: false });
    expect(meshcore.checkFirmware("node", "1.9.1")).toMatchObject({ ok: true });
    expect(meshcore.checkFirmware("radio", "v1.10.0")).toMatchObject({ ok: false });
    expect(meshcore.checkFirmware("radio", undefined)).toMatchObject({ ok: true });
  });

  it("asks to confirm a `set` line exactly when the settings form does", () => {
    const names = new Map<string, boolean>();
    for (const f of FIELDS)
      for (const { name } of f.names) names.set(name, (names.get(name) ?? false) || f.danger === "dangerous");
    for (const [name, dangerous] of names)
      expect([name, meshcore.classifyCli(`set ${name} 1`)]).toEqual([
        name,
        dangerous ? "dangerous" : "write",
      ]);
    // What can cut a repeater off the mesh.
    for (const name of ["radio", "tx", "repeat", "flood.max"]) expect(names.get(name), name).toBe(true);
  });

  it("marks radio parameters dangerous and the guest password write-only", () => {
    const fields = meshcore.configFields();
    const radio = ["radio.freq", "radio.bw", "radio.sf", "radio.cr"];
    expect(fields.filter((f) => radio.includes(f.key)).every((f) => f.danger === "dangerous")).toBe(true);
    expect(fields.find((f) => f.key === "guest.password")?.writeOnly).toBe(true);
  });
});

describe("MeshCore region scopes", () => {
  const TREE = "*^ F\n af\n eu F\n  uk F";
  const read = (replies: Record<string, string | { error: string; code?: OperationResult["code"] }>) => {
    const ops = meshcore.planConfigRead({ fields: ["regions", "region.default"] });
    return meshcore.parseConfigRead(ops, answer(ops, replies));
  };

  it("reads the tree and the default scope, each with its own command", () => {
    const ops = meshcore.planConfigRead({ fields: ["regions", "region.default"] });
    expect(ops.map((o) => (o.kind === "cli" ? o.command : o.kind))).toEqual([
      "login",
      "ver",
      "region",
      "region default",
    ]);
    const r = read({ region: FULL.region!, "region default": " default scope is #uk" });
    expect(r.values).toMatchObject({ regions: TREE, "region.default": "uk" });
    expect(read({ region: "*^ F\n", "region default": " default scope is <null>" }).values).toMatchObject({
      regions: "*^ F",
      "region.default": "",
    });
  });

  it("will not read a list the repeater cut short, and knows firmware without them", () => {
    const long = `*^ F\n${Array.from({ length: 20 }, (_, i) => ` region-${i} F`).join("\n")}`.slice(0, 159);
    const r = read({ region: long, "region default": { error: "Err - ??" } });
    expect(r.fields.regions).toMatchObject({
      status: "error",
      detail: expect.stringMatching(/longer than one reply/),
    });
    expect(r.fields["region.default"]?.status).toBe("unsupported");
    expect(meshcore.configFields({ firmware: "1.9.1" }).some((f) => f.key === "regions")).toBe(false);
    expect(meshcore.configFields({ firmware: "1.10.0" }).find((f) => f.key === "regions")).toMatchObject({
      type: "regions",
      max: 32,
      maxLength: 30,
    });
  });

  it("plans parents before children, removals children first, then saves", () => {
    const from = parseRegions("*^ F\n af\n eu F\n  uk F\n   leeds\n  fr F");
    // af goes with nothing under it; eu goes, but uk moves to the top first; de is new under uk;
    // leeds starts allowing floods.
    const to = parseRegions("* F\n uk^ F\n  de\n  leeds F\n fr");
    expect(regionCommands(from, to)).toEqual([
      "region remove af",
      "region put fr",
      "region put uk",
      "region put de uk",
      // Flags in tree order: a put leaves a region allowing floods.
      "region denyf fr",
      "region denyf de",
      "region allowf leeds",
      "region home uk",
      "region remove eu",
      "region save",
    ]);
    expect(regionCommands(from, from)).toEqual([]);
  });

  it("moves home off a region before removing it, and sets the root's floods", () => {
    const from = parseRegions("* F\n eu^ F");
    const to = parseRegions("*^");
    expect(regionCommands(from, to)).toEqual([
      "region home *",
      "region remove eu",
      "region denyf *",
      "region save",
    ]);
  });

  it("refuses a change too big for one command", () => {
    const many = (prefix: string) =>
      parseRegions(`*^ F\n${Array.from({ length: 30 }, (_, i) => ` ${prefix}${i}`).join("\n")}`);
    expect(() => regionCommands(many("a"), many("b"))).toThrow(/more than one change can send/);
  });

  it("applies a tree change as region commands and verifies it with one read", () => {
    const current = { regions: TREE, "region.default": "" };
    const changes = meshcore.diffConfig(current, { regions: "*^ F\n af\n eu F\n  uk F\n   leeds F" });
    const ops = meshcore.planApplyAndVerify(changes, current);
    expect(ops.map((o) => (o.kind === "cli" ? o.command : o.kind))).toEqual([
      "login",
      "region put leeds uk",
      "region save",
      "region",
    ]);
    const ok = meshcore.interpretApply(
      changes,
      ops,
      answer(ops, {
        "region put leeds uk": "OK - (flood allowed)",
        "region save": "OK",
        region: "*^ F\n eu F\n  uk F\n   leeds F\n af\n",
      }),
    );
    expect(ok.outcomes.regions).toEqual({ outcome: "applied" });
    const refused = meshcore.interpretApply(
      changes,
      ops,
      answer(ops, {
        "region put leeds uk": { error: "Err - unable to put" },
        "region save": "OK",
        region: FULL.region!,
      }),
    );
    expect(refused.outcomes.regions).toEqual({
      outcome: "failed",
      detail: "region put leeds uk: Err - unable to put",
    });
  });

  it("sets the default scope only to a region in the list, and reads the tree again", () => {
    const current = { regions: TREE, "region.default": "" };
    const ops = meshcore.planApplyAndVerify([{ key: "region.default", from: "", to: "uk" }], current);
    expect(ops.map((o) => (o.kind === "cli" ? o.command : o.kind))).toEqual([
      "login",
      "region default uk",
      "region",
      "region default",
    ]);
    expect(() =>
      meshcore.planApplyAndVerify([{ key: "region.default", from: "", to: "u" }], current),
    ).toThrow(/Add "u" to the region scopes/);
    // A new region and the default naming it, in one change.
    const both = meshcore.planApplyAndVerify(
      [
        { key: "regions", from: TREE, to: "*^ F\n af\n eu F\n  uk F\n nz F" },
        { key: "region.default", from: "", to: "nz" },
      ],
      current,
    );
    expect(both.map((o) => (o.kind === "cli" ? o.command : o.kind)).slice(0, 4)).toEqual([
      "login",
      "region put nz",
      "region save",
      "region default nz",
    ]);
    // The repeater turns floods on for its default scope: one that denies them is refused, and so
    // is denying floods in, or removing, the default scope.
    expect(() =>
      meshcore.planApplyAndVerify([{ key: "region.default", from: "", to: "af" }], current),
    ).toThrow(/must allow floods/);
    const withDefault = { regions: TREE, "region.default": "uk" };
    expect(() =>
      meshcore.planApplyAndVerify(
        [{ key: "regions", from: TREE, to: "*^ F\n af\n eu F\n  uk" }],
        withDefault,
      ),
    ).toThrow(/uk is the default scope, so it must allow floods/);
    expect(() =>
      meshcore.planApplyAndVerify([{ key: "regions", from: TREE, to: "*^ F\n af\n eu F" }], withDefault),
    ).toThrow(/Choose another default scope before removing it/);
    expect(
      meshcore.planApplyAndVerify([{ key: "region.default", from: "uk", to: "" }], current)[1],
    ).toMatchObject({
      command: "region default <null>",
    });
  });

  it("classifies region commands typed in the CLI, and knows what they change", () => {
    expect(meshcore.classifyCli("region")).toBe("read");
    expect(meshcore.classifyCli("region default")).toBe("read");
    expect(meshcore.classifyCli("region list allowed")).toBe("read");
    expect(meshcore.classifyCli("region put uk eu")).toBe("write");
    expect(meshcore.classifyCli("region load")).toBe("dangerous");
    expect(meshcore.cliTouches("region denyf uk")).toEqual(["regions"]);
    expect(meshcore.cliTouches("region default uk")).toEqual(["region.default", "regions"]);
    expect(meshcore.cliTouches("region")).toEqual([]);
  });
});

describe("neighbours", () => {
  const step = (ops: ReturnType<typeof meshcore.planNeighboursCollect>) =>
    ops.find((o) => o.kind !== "login");

  it("reads the paged table on firmware v1.9.0 on, and when the firmware is not known", () => {
    expect(step(meshcore.planNeighboursCollect({ firmware: "1.17.1" }))).toEqual({
      kind: "neighbours",
      pageSize: 8,
      prefixBytes: 4,
    });
    expect(step(meshcore.planNeighboursCollect())).toMatchObject({ kind: "neighbours" });
    expect(step(meshcore.planNeighboursCollect({ firmware: "1.17.1", offset: 8 }))).toMatchObject({
      offset: 8,
    });
  });

  it("asks the CLI on older firmware, and through an edge without the paged read", () => {
    const cli = { kind: "cli", command: "neighbors", expect: "value" };
    expect(step(meshcore.planNeighboursCollect({ firmware: "v1.8.2" }))).toEqual(cli);
    expect(step(meshcore.planNeighboursCollect({ firmware: "1.17.1", paged: false }))).toEqual(cli);
  });

  it("reads the table from either kind of step", () => {
    const paged = meshcore.planNeighboursCollect();
    const data = {
      total: 1,
      offset: 0,
      rows: [{ prefix: "1ced2be4", heardSecsAgo: 60, snr: 11 }],
      complete: true,
      pages: 1,
      source: "binary",
    };
    expect(
      meshcore.normalizeNeighbours(paged, [
        { index: 0, ok: true, durationMs: 1 },
        { index: 1, ok: true, data, durationMs: 1 },
      ]),
    ).toEqual(data);
    const cli = meshcore.planNeighboursCollect({ firmware: "1.8.0" });
    expect(
      meshcore.normalizeNeighbours(cli, [
        { index: 0, ok: true, durationMs: 1 },
        { index: 1, ok: true, data: "1CED2BE4:60:44\nABCDEF31:120:-7", durationMs: 1 },
      ]),
    ).toMatchObject({ total: 2, complete: true, source: "cli", rows: [{ snr: 11 }, { snr: -1.75 }] });
    expect(meshcore.normalizeNeighbours(paged, [{ index: 1, ok: false, durationMs: 1 }])).toBeNull();
  });
});

describe("a device that runs the edge itself", () => {
  const ctx = { product: "radio", firmware: "v1.19.0-observer", board: "Heltec V4 OLED" } as const;

  it("reads its own settings without a login", () => {
    const ops = meshcore.planConfigRead(ctx);
    const lines = ops.map((o) => (o.kind === "cli" ? o.command : o.kind));
    expect(lines.slice(0, 2)).toEqual(["ver", "board"]);
    expect(lines).toEqual(expect.arrayContaining(["gps", "get tz.offset", "get radio", "get wifi.ssid"]));
    expect(lines).not.toContain("get wifi.pwd");
    expect(lines).not.toContain("get repeat");
    expect(meshcore.planTelemetryCollect(ctx)).toEqual([{ kind: "status" }]);
    // A repeater's are as before.
    expect(meshcore.planConfigRead({ firmware: "1.19.0" })[0]).toEqual({ kind: "login", role: "admin" });
    expect(meshcore.configFields({ firmware: "1.19.0" }).map((f) => f.key)).not.toContain("wifi.ssid");
  });

  it("asks for the front end only on boards that have one", () => {
    const keys = (board: string) => meshcore.configFields({ ...ctx, board }).map((f) => f.key);
    expect(keys("Heltec V4 OLED")).toContain("radio.fem.rxgain");
    expect(keys("Heltec V3")).not.toContain("radio.fem.rxgain");
  });

  it("understands the console's own words for a setting", () => {
    const ops = meshcore.planConfigRead({ ...ctx, fields: ["gps", "tz.offset", "radio.fem.rxgain"] });
    const replies: Record<string, string> = {
      ver: "v1.19.0 (Build: today)",
      gps: "> on, active, fix, 7 sats",
      "get tz.offset": "> -3.50",
      "get radio.fem.rxgain": "Error: unsupported",
    };
    const read = (over: Record<string, string> = {}) =>
      meshcore.parseConfigRead(
        ops,
        ops.map((o, index) => ({
          index,
          ok: true,
          durationMs: 1,
          data: { ...replies, ...over }[o.kind === "cli" ? o.command : ""]!,
        })),
        ctx,
      );
    expect(read()).toMatchObject({
      values: { gps: true, "tz.offset": -3.5 },
      fields: { "radio.fem.rxgain": { status: "unsupported" } },
    });
    expect(read({ gps: "Error, gps provider not found" }).fields.gps!.status).toBe("unsupported");
  });

  it("sets Wi-Fi and GPS, and hides the password", () => {
    const changes = meshcore.diffConfig(
      { gps: false, "wifi.ssid": "home" },
      { gps: true, "wifi.ssid": "barn", "wifi.pwd": "secret pass" },
      ctx,
    );
    const ops = meshcore.planApplyAndVerify(changes, { gps: false, "wifi.ssid": "home" }, ctx);
    const lines = ops.map((o) => (o.kind === "cli" ? o.command : o.kind));
    expect(lines).toEqual([
      "gps on",
      "set wifi.ssid barn",
      "set wifi.pwd secret pass",
      "gps",
      "get wifi.ssid",
    ]);
    expect(JSON.stringify(ops.map((o) => meshcore.redact(o)))).not.toContain("secret pass");
  });

  it("asks before a line that can cut the device off", () => {
    for (const line of [
      "set wifi.ssid x",
      "set wifi.pwd x",
      "set wifi.clear",
      "set radio 1,2,3,4",
      "reboot",
      "poweroff",
    ])
      expect([line, meshcore.classifyCli(line, ctx)]).toEqual([line, "dangerous"]);
    for (const line of ["gps", "memory", "get wifi.status", "ver", "ota check"])
      expect([line, meshcore.classifyCli(line, ctx)]).toEqual([line, "read"]);
    expect(meshcore.classifyCli("gps on", ctx)).toBe("write");
    expect(meshcore.cliTouches("gps on", ctx)).toEqual(["gps"]);
  });
});

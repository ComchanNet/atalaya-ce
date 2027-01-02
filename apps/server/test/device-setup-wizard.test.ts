// The steps of setting up a device, without a browser or a device.
import { FlashError } from "@atalaya/flash";
import { PortInUse } from "@atalaya/flash/web-serial";
import { FLASH_BOARDS } from "@atalaya/driver-meshcore";
import { describe, expect, it } from "vitest";
import {
  deviceNameSchema,
  deviceSettings,
  edgeTarget,
  formErrors,
  initial,
  problemFrom,
  problemText,
  reduce,
  type Found,
  type Problem,
  type Wizard,
  type WizardEvent,
} from "@/lib/device-setup";

const file = (digit: string) => ({ sha256: digit.repeat(64), size: 1_000 });
const offered = [
  { board: FLASH_BOARDS[0]!, version: "1.19.0.2", page: "", app: file("a"), merged: file("b") },
];
const now = { name: "Porch", version: "v1.19.0", board: "Heltec V4 OLED", radio: "869.618,62.5,8,5" };
const v4: Found = { chip: "ESP32-S3", canKeep: true, now };
const password = "correct-horse";
const form = { ssid: "Hilltop", password, name: "Roof V4" };

const run = (w: Wizard, ...events: WizardEvent[]) => events.reduce(reduce, w);
const settings = (found = v4) =>
  run(initial(offered), { type: "found", found }, { type: "next" }, { type: "edit", form });
const review = () => run(settings(), { type: "next" });
const installing = () => run(review(), { type: "confirm", sure: true }, { type: "start" });
const failed = (problem: Problem, ...before: WizardEvent[]) =>
  run(installing(), ...before, { type: "problem", problem });

describe("the device", () => {
  it("must have the chip of the board", () => {
    const w = run(initial(offered), { type: "found", found: { ...v4, chip: "ESP32-C3" } }, { type: "next" });
    expect(w).toMatchObject({ step: "device", found: null, problem: { kind: "wrong-board" } });
    expect(problemText(w.problem!)).toEqual({
      title: "This is not a Heltec V4",
      text: "The chip is an ESP32-C3, and a Heltec V4 has an ESP32-S3. Nothing was changed.",
      again: false,
    });
  });

  it("keeps its settings when it can, and is erased when it cannot, with the reason", () => {
    const can = run(initial(offered), { type: "found", found: v4 });
    expect(can).toMatchObject({ keep: true, mustErase: null, form: { name: "Porch", preset: "eu" } });
    expect(run(can, { type: "keep", keep: false }).keep).toBe(false);

    const small = run(initial(offered), {
      type: "found",
      found: { ...v4, canKeep: false, whyNot: "It needs 6400 KiB." },
    });
    expect(small).toMatchObject({ keep: false, mustErase: "It needs 6400 KiB." });
    expect(run(small, { type: "keep", keep: true }).keep).toBe(false);
  });

  it("can keep what is on it when nothing answers, but only if its owner says so", () => {
    const silent = run(initial(offered), { type: "found", found: { ...v4, now: null } });
    expect(silent).toMatchObject({ keep: false, mustErase: null });
    expect(run(silent, { type: "keep", keep: true }).keep).toBe(true);
  });

  it("is looked at again when another board is chosen", () => {
    const w = run(initial(offered), { type: "found", found: v4 }, { type: "board", id: "heltec-v4" });
    expect(w.found).toBeNull();
    expect(run(w, { type: "next" }).step).toBe("device");
  });

  it("fills in frequencies that are no preset", () => {
    const own = { ...v4, now: { ...now, radio: "917.375,125.0,9,6" } };
    const w = run(initial(offered), { type: "found", found: own });
    expect(w.form).toMatchObject({
      preset: "own",
      own: { freqMHz: "917.375", bwKHz: "125", sf: "9", cr: "6" },
    });
  });
});

describe("the settings", () => {
  const errors = (over: Partial<Wizard["form"]>) =>
    Object.keys(formErrors(run(settings(), { type: "edit", form: over })));

  it("are what the device can take", () => {
    expect(errors({})).toEqual([]);
    expect(errors({ password: "" })).toEqual([]); // an open network
    expect(errors({ ssid: "Café" })).toEqual(["ssid"]);
    expect(errors({ ssid: "" })).toEqual(["ssid"]);
    expect(errors({ ssid: "x".repeat(31) })).toEqual([]);
    expect(errors({ ssid: "x".repeat(32) })).toEqual(["ssid"]);
    expect(errors({ password: "x".repeat(64) })).toEqual(["password"]);
    expect(errors({ name: "x".repeat(32) })).toEqual(["name"]);
    expect(errors({ name: "é".repeat(16) })).toEqual(["name"]); // 32 bytes
    expect(errors({ name: "Roof:V4" })).toEqual(["name"]);
    expect(errors({ name: " " })).toEqual(["name"]);
  });

  it("have a frequency: a new device starts on the European one", () => {
    const fresh = settings({ ...v4, now: null });
    expect(fresh.form.preset).toBe("");
    expect(Object.keys(formErrors(fresh))).toEqual(["preset"]);
    const own = { freqMHz: "917.375", bwKHz: "62.5", sf: "7", cr: "5" };
    expect(errors({ preset: "own", own })).toEqual([]);
    expect(errors({ preset: "own", own: { ...own, sf: "13" } })).toEqual(["own"]);
    expect(errors({ preset: "own", own: { ...own, freqMHz: "9,5" } })).toEqual(["own"]);
  });

  it("have a region and a broker for an observer", () => {
    expect(errors({ observer: true })).toEqual(["region", "brokers"]);
    expect(errors({ observer: true, region: "test", services: ["comchan"] })).toEqual(["region"]);
    expect(errors({ observer: true, region: "aus", services: ["comchan"] })).toEqual([]);
    const brokerIds = ["1", "2", "3", "4", "5"];
    expect(errors({ observer: true, region: "AUS", brokerIds, services: ["comchan"] })).toEqual(["brokers"]);
  });

  it("are needed to go on", () => {
    const w = run(settings(), { type: "edit", form: { ssid: "Café" } }, { type: "next" });
    expect(w.step).toBe("settings");
    expect(run(w, { type: "edit", form: { ssid: "Cafe" } }, { type: "next" }).step).toBe("review");
  });

  it("become what the device and the server get", () => {
    const w = run(settings(), { type: "edit", form: { name: " Roof V4 ", preset: "us" } });
    expect(deviceSettings(w)).toEqual({
      name: "Roof V4",
      radio: { freqMHz: 910.525, bwKHz: 62.5, sf: 7, cr: 5 },
      wifi: { ssid: "Hilltop", password },
    });
    expect(edgeTarget(w, "new")).toEqual({ name: "Roof V4", id: "new" });
    const taken = run(w, { type: "edit", form: { edgeId: "e1" } });
    expect(edgeTarget(taken, "new")).toEqual({ edgeId: "e1" });
  });

  it("have a name of up to 31 bytes", () => {
    expect(deviceNameSchema.parse("  Café 塔 ")).toBe("Café 塔");
    expect(deviceNameSchema.safeParse("Roof\nV4").success).toBe(false);
  });
});

describe("the installation", () => {
  it("starts once the board is confirmed, each time anew", () => {
    expect(run(review(), { type: "start" }).step).toBe("review");
    expect(installing()).toMatchObject({ step: "install", phase: "writing", percent: 0 });
    const back = run(review(), { type: "confirm", sure: true }, { type: "back" }, { type: "next" });
    expect(run(back, { type: "start" }).step).toBe("review");
  });

  it("cannot be left once writing has begun", () => {
    const used: Problem = { kind: "port-in-use" };
    expect(run(installing(), { type: "back" }).step).toBe("install");
    expect(run(failed(used), { type: "back" })).toMatchObject({ step: "review", problem: null });
    expect(run(failed(used, { type: "writing" }), { type: "back" }).step).toBe("install");
  });

  it("starts over when it was not written, and only sets it up when it was", () => {
    const cut = failed(
      { kind: "unplugged", percent: 62 },
      { type: "writing" },
      { type: "percent", percent: 62 },
    );
    expect(run(cut, { type: "retry" })).toMatchObject({ phase: "writing", percent: 0, problem: null });
    const later = failed({ kind: "not-online", status: "" }, { type: "writing" }, { type: "written" });
    expect(run(later, { type: "retry" })).toMatchObject({ phase: "restarting", problem: null });
  });

  it("erases first, which has no percentage, and writes from the first one on", () => {
    const erasing = run(
      initial(offered),
      { type: "found", found: v4 },
      { type: "keep", keep: false },
      { type: "next" },
      { type: "edit", form },
      { type: "next" },
      { type: "confirm", sure: true },
      { type: "start" },
      { type: "writing" },
    );
    expect(erasing).toMatchObject({ keep: false, phase: "erasing" });
    expect(run(erasing, { type: "percent", percent: 0 })).toMatchObject({ phase: "writing", percent: 0 });
    const cut = run(
      erasing,
      { type: "percent", percent: 62 },
      { type: "problem", problem: { kind: "unplugged", percent: 62 } },
    );
    expect(run(cut, { type: "retry" })).toMatchObject({ phase: "erasing", percent: 0, problem: null });
  });

  it("lets the Wi-Fi be changed when it was not joined, and nothing else", () => {
    const wifi = failed({ kind: "no-wifi", ssid: "Hilltop" }, { type: "writing" }, { type: "written" });
    const edited = run(wifi, { type: "edit", form: { ssid: "Hilltop 2.4", name: "Other" } });
    expect(edited.form).toMatchObject({ ssid: "Hilltop 2.4", name: "Roof V4" });
    expect(run(edited, { type: "retry" }).problem).toBeNull();
    const bad = run(wifi, { type: "edit", form: { ssid: "Café" } }, { type: "retry" });
    expect(bad.problem).not.toBeNull();
    expect(run(installing(), { type: "edit", form: { ssid: "x" } }).form.ssid).toBe("Hilltop");
  });

  it("ends online, also when the radio is on another edge, which is named", () => {
    const end = (notice: Problem | null) => run(installing(), { type: "done", edgeId: "e1", notice });
    expect(end(null)).toMatchObject({ step: "done", edgeId: "e1", problem: null });
    const w = end({ kind: "elsewhere", edgeName: "Hilltop Pi" });
    expect(w.step).toBe("done");
    expect(problemText(w.problem!).text).toContain("Hilltop Pi");
    expect(run(w, { type: "reset" })).toEqual(initial(offered));
  });
});

describe("what went wrong", () => {
  const w = run(installing(), { type: "writing" }, { type: "percent", percent: 62 });
  const from = (error: unknown) => problemFrom(error, w, "https://atalaya.test");

  it("is told from the error", () => {
    expect(from(new FlashError("unplugged", ""))).toEqual({ kind: "unplugged", percent: 62 });
    const written = run(w, { type: "written" });
    expect(problemFrom(new FlashError("unplugged", ""), written, "")).toEqual({
      kind: "unplugged",
      percent: null,
    });
    expect(from(new FlashError("no-update-mode", ""))).toMatchObject({ kind: "no-answer" });
    expect(from(new FlashError("wifi", ""))).toEqual({ kind: "no-wifi", ssid: "Hilltop" });
    expect(from(new PortInUse())).toEqual({ kind: "port-in-use" });
    expect(from(new FlashError("port-dropped", ""))).toEqual({ kind: "port-dropped" });
    const cert = "connecting for 9s, a, last error: the server's certificate could not be checked";
    expect(from(new FlashError("not-online", "", cert))).toEqual({
      kind: "certificate",
      host: "atalaya.test",
    });
    expect(from(new FlashError("not-online", "", "waiting for time for 9s, a"))).toEqual({
      kind: "not-online",
      status: "waiting for time for 9s, a",
    });
    expect(from(new FlashError("setting", "", "name"))).toEqual({ kind: "setting", setting: "name" });
    expect(from(new Error("GitHub is away."))).toEqual({ kind: "failed", message: "GitHub is away." });
  });

  it("has a text for each, without the password", () => {
    const all: Problem[] = [
      { kind: "no-serial" },
      { kind: "no-https", url: "http://192.168.1.20:3000" },
      { kind: "no-answer", hint: FLASH_BOARDS[0]!.bootHint },
      { kind: "wrong-board", chip: "ESP32-C3", board: "Heltec V4", expected: "ESP32-S3" },
      { kind: "port-in-use" },
      { kind: "port-dropped" },
      { kind: "unplugged", percent: 62 },
      { kind: "unplugged", percent: null },
      { kind: "no-console" },
      { kind: "setting", setting: "wifi.pwd" },
      { kind: "no-wifi", ssid: "Hilltop" },
      { kind: "certificate", host: "atalaya.test" },
      { kind: "refused", status: "key refused for 2s, atalaya.test" },
      { kind: "not-online", status: "connecting for 9s, atalaya.test" },
      { kind: "elsewhere", edgeName: "Hilltop Pi" },
      { kind: "other-radio" },
      { kind: "observer", message: "This device does not take the region TEST." },
      { kind: "failed", message: "GitHub is away." },
    ];
    for (const p of all) {
      const { title, text } = problemText(p);
      expect(title, p.kind).toBeTruthy();
      expect(text, p.kind).toBeTruthy();
      expect(title + text).not.toContain(password);
    }
    expect(problemText({ kind: "unplugged", percent: 62 }).title).toBe("The cable came out at 62%");
    // While it was erased: there is no percentage, and it does not start either.
    const early = problemText({ kind: "unplugged", percent: 0 });
    expect(early.title).toBe("The cable came out");
    expect(early.text).toContain("will not start");
  });
});

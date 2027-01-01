import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  CONSOLE_TIMES,
  readDevice,
  readLinkStatus,
  setupLines,
  setUpDevice,
  type DeviceSettings,
} from "../src";
import { FakeConsole } from "../src/testing";

const PORT = "/dev/ttyACM0";
const key = `atl_edge_0a1b2c3d_${"k".repeat(43)}`;
const url = "https://atalaya.test";
const settings: DeviceSettings = {
  name: "Roof V4",
  radio: { freqMHz: 910.525, bwKHz: 62.5, sf: 7, cr: 5 },
  wifi: { ssid: "My net", password: "right-password" },
};

const old = { ...CONSOLE_TIMES };
beforeAll(() => {
  Object.assign(CONSOLE_TIMES, {
    replyMs: 300,
    startMs: 1_000,
    firstStartMs: 1_000,
    joinMs: 1_000,
    onlineMs: 1_000,
    restartMs: 50,
    pollMs: 20,
  });
});
afterAll(() => void Object.assign(CONSOLE_TIMES, old));

function setUp(radio: FakeConsole, over: Partial<DeviceSettings> = {}) {
  const said: string[] = [];
  const steps: string[] = [];
  const edge = vi.fn(async () => ({ url, key }));
  const done = setUpDevice(radio, PORT, { ...settings, ...over }, edge, {
    step: (s) => void steps.push(s),
    said: (t) => void said.push(t),
  });
  return { said, steps, edge, done };
}
const device = (over: object = {}) =>
  new FakeConsole({
    wifiSwitch: false,
    password: "right-password",
    status: "online for 3s, atalaya.test",
    ...over,
  });

it("sends the settings in an order that never gives an old key to a new address", () => {
  expect(setupLines(settings, { url, key }).map((l) => l.line)).toEqual([
    "set atalaya.enabled off",
    "set name Roof V4",
    "set radio 910.525,62.5,7,5",
    "set wifi.ssid My net",
    "set wifi.pwd right-password",
    `set atalaya.url ${url}`,
    `set atalaya.key ${key}`,
    "set atalaya.enabled on",
  ]);
});

describe("setting up a device", () => {
  it("gives it everything, restarts it and waits until it is online", async () => {
    const radio = device();
    const s = setUp(radio);
    await s.done;
    expect(radio.settings).toMatchObject({
      name: "Roof V4",
      "wifi.pwd": "right-password",
      "atalaya.key": key,
      "atalaya.enabled": "on",
    });
    expect(radio.restarts).toBe(1);
    expect(s.steps).toEqual(["console", "settings", "restart", "wifi", "atalaya"]);
    expect(s.edge).toHaveBeenCalledTimes(1);
  });

  it("shows what was said, without the password and the key", async () => {
    const s = setUp(device());
    await s.done;
    const text = s.said.join("\n");
    expect(text).toContain("set wifi.ssid My net");
    expect(text).toContain("set wifi.pwd ••••");
    expect(text).toContain("online for 3s");
    for (const secret of ["right-password", key, "kkkk"]) expect(text).not.toContain(secret);
  });

  it("takes a name that is not only English letters", async () => {
    const radio = device();
    const s = setUp(radio, { name: "Café 塔" });
    await s.done;
    expect(radio.settings.name).toBe("Café 塔");
    expect(s.said.join("\n")).toContain("name is now Café 塔");
    expect((await readDevice(radio, PORT))?.name).toBe("Café 塔");
  });

  it("clears the old password for an open network", async () => {
    const radio = device({ password: "" });
    radio.settings["wifi.pwd"] = "old-password";
    await setUp(radio, { wifi: { ssid: "Cafe", password: "" } }).done;
    expect(radio.settings["wifi.pwd"]).toBe("");
  });

  it("does not count the time its owner takes to choose the port again", async () => {
    const radio = device();
    const open = radio.open.bind(radio);
    radio.open = async () => {
      if (radio.restarts) await new Promise((r) => setTimeout(r, 1_500)); // longer than joinMs
      return open();
    };
    await setUp(radio).done;
  });

  it("makes no key for a device that does not answer", async () => {
    const s = setUp(Object.assign(device(), { readyAt: Infinity }));
    await expect(s.done).rejects.toMatchObject({ code: "no-console" });
    expect(s.edge).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a setting",
      device(),
      { name: "Roof:V4" },
      { code: "setting", detail: "name", message: expect.stringContaining("name") },
    ],
    ["the network", device({ password: "other" }), {}, { code: "wifi" }],
    [
      "the key",
      device({ status: "key refused for 2s, atalaya.test" }),
      {},
      { code: "refused", detail: "key refused for 2s, atalaya.test" },
    ],
    [
      "the server",
      device({ status: "connecting for 9s, atalaya.test, last error: no route" }),
      {},
      { code: "not-online", detail: expect.stringContaining("no route") },
    ],
  ])("says what is wrong: %s", async (_, radio, over, error) => {
    const s = setUp(radio, over);
    await expect(s.done).rejects.toMatchObject(error);
    await s.done.catch((e: Error) => {
      expect(e.message).not.toContain("right-password");
      expect(e.message).not.toContain(key);
    });
  });
});

it("sets up a device that still has half a line from before", async () => {
  const radio = Object.assign(device(), { line: "get na" });
  const s = setUp(radio);
  await s.done;
  expect(s.edge).toHaveBeenCalledTimes(1);
  expect(radio.settings["name"]).toBe("Roof V4");
});

it("reads the link's state", () => {
  expect(readLinkStatus("online for 3s, atalaya.test").state).toBe("online");
  expect(readLinkStatus("key refused for 1s, a").state).toBe("refused");
  expect(readLinkStatus("version refused for 1s, a, last error: too new")).toEqual({
    state: "refused",
    text: "version refused for 1s, a, last error: too new",
  });
  expect(readLinkStatus("connecting for 1s, a").state).toBe("waiting");
});

describe("looking at the device", () => {
  it("reads what MeshCore says it is", async () => {
    const radio = device();
    Object.assign(radio.settings, { name: "Old name", radio: "869.618,62.5,8,5" });
    expect(await readDevice(radio, PORT)).toEqual({
      name: "Old name",
      version: "v1.19.0.2-atalaya",
      board: "Heltec V4 OLED",
      radio: "869.618,62.5,8,5",
    });
  });
  it("reads a repeater, whose replies start with an arrow", async () => {
    const radio = device({ repeater: true });
    Object.assign(radio.settings, { name: "Hill Repeater", radio: "910.525,62.5,7,5" });
    expect(await readDevice(radio, PORT)).toEqual({
      name: "Hill Repeater",
      version: "v1.19.0.2-atalaya",
      board: "Heltec V4 OLED",
      radio: "910.525,62.5,7,5",
    });
  });
  it("is not misled by what was typed before and never ended", async () => {
    const radio = Object.assign(device(), { line: "get na" });
    Object.assign(radio.settings, { name: "Old name" });
    expect(await readDevice(radio, PORT)).toMatchObject({ name: "Old name", version: "v1.19.0.2-atalaya" });
  });
  it("is nothing for firmware without a console", async () => {
    expect(await readDevice(new FakeConsole({ wifi: false }), PORT)).toBeNull();
    expect(await readDevice(Object.assign(device(), { readyAt: Infinity }), PORT)).toBeNull();
  });
});

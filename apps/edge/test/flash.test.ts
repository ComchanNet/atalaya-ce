import { open } from "node:fs/promises";
import { controlLines } from "../src/flash/lines";
import { readFirmware, type Firmware } from "@atalaya/driver-core/firmware";
import {
  SAMPLE_LAYOUT,
  sampleDfuPackage,
  sampleEsp32App,
  sampleMerged,
} from "@atalaya/driver-core/firmware-samples";
import { createHash } from "node:crypto";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONSOLE_TIMES, joinWifi } from "../src/flash/console";
import { createInstaller, firmwareUrl } from "../src/flash";
import { NRF52_TIMES } from "../src/flash/nrf52";
import type { FlashPorts } from "../src/flash/port";
import { FakeConsole, FakeEsp32, FakeNrf52 } from "./fake-radios";

const old = { nrf: { ...NRF52_TIMES }, console: { ...CONSOLE_TIMES } };
beforeAll(() => {
  Object.assign(NRF52_TIMES, { leaveMs: 400, backMs: 800, ackMs: 60, scale: 0.002 });
  Object.assign(CONSOLE_TIMES, { replyMs: 80, startMs: 500, joinMs: 500, restartMs: 20, pollMs: 20 });
});
afterAll(() => {
  Object.assign(NRF52_TIMES, old.nrf);
  Object.assign(CONSOLE_TIMES, old.console);
});

const app = sampleEsp32App({ size: 200_000 });
const BY_ID = "/dev/serial/by-id/usb-radio-if00";

/** Installs `firmware` and says how it went. */
async function install(ports: FlashPorts, firmware: Firmware, path = "/dev/ttyACM0") {
  const percents: number[] = [];
  let written = false;
  const error = await createInstaller({ server: "wss://atalaya.test", apiKey: "k", ports })
    .write(path, firmware, {
      progress: (p) => void percents.push(p.percent ?? -1),
      writing: () => void (written = true),
    })
    .then(
      () => null,
      (err: Error) => err.message,
    );
  return { percents, written, error };
}

// At the same time: most of each is the pauses a real chip needs.
describe.concurrent("an ESP32 radio", () => {
  it.each(["own-usb", "usb-chip"] as const)("gets the program and nothing else (%s)", async (kind) => {
    const radio = new FakeEsp32(9, kind);
    // It runs the program an update over the air put in the second slot.
    radio.flash.fill(0x11, 0x9000, 0xe000);
    radio.flash.fill(0x22, 0xe000, 0x10000);
    radio.flash.fill(0x33, 0x650000, 0x660000);
    radio.flash.fill(0x44, 0xc90000, 0xca0000);
    const before = Buffer.from(radio.flash);
    const r = await install(radio, readFirmware(sampleMerged(app)), BY_ID);
    expect(r).toMatchObject({ error: null, written: true });
    expect(r.percents.at(-1)).toBe(100);
    expect(radio.flash.subarray(0x10000, 0x10000 + app.length).equals(app)).toBe(true);
    // The note of which slot to start is blank, so it starts the first.
    expect(radio.flash.subarray(0xe000, 0x10000).every((b) => b === 0xff)).toBe(true);
    for (const [from, to] of [
      [0, 0xe000],
      [0x650000, 0x1000000],
    ] as const)
      expect(radio.flash.subarray(from, to).equals(before.subarray(from, to))).toBe(true);
    expect(radio.mode).toBe("program");
    expect(radio.restarts).toBe(1);
    expect(radio.bauds).toEqual(kind === "own-usb" ? [115200] : [115200, 460800]);
  });

  it.each([
    ["firmware for another chip", new FakeEsp32(5), /for an ESP32-S3, and the radio has an ESP32-C3/],
    [
      "firmware its memory is not laid out for",
      new FakeEsp32(9, "own-usb", [
        ...SAMPLE_LAYOUT.slice(0, 2),
        { type: 0, subtype: 0x10, offset: 0x10000, size: 0x20000, label: "app0" },
      ]),
      /needs 196 KiB.*laid out for 128 KiB.*would erase the radio's settings/,
    ],
    ["memory it cannot read", new FakeEsp32(9, "own-usb", null), /no layout Atalaya can read/],
  ])("keeps what it has, given %s", async (_, radio, message) => {
    const before = Buffer.from(radio.flash);
    const r = await install(radio, readFirmware(app));
    expect(r.error).toMatch(message);
    expect(r.written).toBe(false);
    expect(radio.flash.equals(before)).toBe(true);
    expect(radio.mode).toBe("program");
  });

  it("is still told to start its other program when it was unplugged part-way", async () => {
    const radio = new FakeEsp32();
    radio.flash.fill(0x22, 0xe000, 0x10000);
    radio.unplugAfter = 100;
    const r = await install(radio, readFirmware(app));
    expect(r.error).toMatch(/unplugged|stopped/i);
    expect(r.written).toBe(true);
    expect(radio.flash.subarray(0xe000, 0x10000).every((b) => b === 0x22)).toBe(true);
    // Plugged in again, it takes the firmware.
    radio.unplugAfter = Infinity;
    expect((await install(radio, readFirmware(app))).error).toBeNull();
  });
});

describe.concurrent("an nRF52 radio", () => {
  const firmware = readFirmware(sampleDfuPackage({ size: 9_000 }));

  it("is restarted into its update mode, and takes the program there", async () => {
    const radio = new FakeNrf52();
    radio.others = [{ path: "/dev/ttyUSB0", vendorId: "10c4", productId: "ea60" }];
    const r = await install(radio, firmware, radio.normal.byId);
    expect(r).toMatchObject({ error: null, written: true });
    expect(r.percents.at(-1)).toBe(100);
    expect(radio.program?.equals(Buffer.from(firmware.app))).toBe(true);
    expect(radio.mode).toBe("program");
  });

  it("gets a lost packet again", async () => {
    const radio = new FakeNrf52();
    radio.lose = 2;
    expect((await install(radio, firmware)).error).toBeNull();
    expect(radio.program?.equals(Buffer.from(firmware.app))).toBe(true);
  });

  it("can be updated after it stopped part-way", async () => {
    const radio = new FakeNrf52();
    radio.dieAfter = 6;
    const r = await install(radio, firmware, radio.normal.byId);
    expect(r).toMatchObject({ written: true });
    expect(r.error).toMatch(/stopped answering/);
    expect(radio.program).toBeUndefined();
    expect(radio.mode).toBe("update");
    radio.dieAfter = Infinity;
    // Its own port is gone: it is found by its update mode. With two of them it could be either.
    radio.updating.serialNumber = undefined;
    radio.others = [{ path: "/dev/ttyACM7", vendorId: "239a", productId: "0029" }];
    expect((await install(radio, firmware, radio.normal.byId)).error).toMatch(/not plugged in/);
    radio.others = [];
    expect((await install(radio, firmware, radio.normal.byId)).error).toBeNull();
    expect(radio.program?.equals(Buffer.from(firmware.app))).toBe(true);
  });

  it("says so when the edge cannot see it come back", async () => {
    const radio = new FakeNrf52();
    radio.onlyOnePort = true;
    const r = await install(radio, firmware);
    expect(r).toMatchObject({ written: false });
    expect(r.error).toMatch(/needs all of \/dev/);
  });
});

describe.concurrent("observer firmware's console", () => {
  const wifi = { ssid: "My net", password: "right" };

  it("takes the network, and says where the radio is", async () => {
    const radio = new FakeConsole();
    await expect(joinWifi(radio, "/dev/ttyACM0", wifi)).resolves.toBe("192.0.2.7");
    expect(radio.settings).toEqual({ "wifi.ssid": "My net", "wifi.pwd": "right", "wifi.enabled": "1" });
    expect(radio.restarts).toBe(1);
  });

  it.each([
    ["a wrong password", new FakeConsole(), { ...wifi, password: "wr0ng-pass" }, /did not join "My net"/],
    ["firmware without Wi-Fi", new FakeConsole({ wifi: false }), wifi, /has no Wi-Fi/],
    [
      "no console",
      Object.assign(new FakeConsole(), { readyAt: Infinity }),
      wifi,
      /console on USB does not answer/,
    ],
  ])("says what is wrong: %s", async (_, radio, net, message) => {
    const error = await joinWifi(radio, "/dev/ttyACM0", net).then(
      () => "",
      (err: Error) => err.message,
    );
    expect(error).toMatch(message);
    expect(error).not.toContain(net.password);
  });
});

describe("fetching the file", () => {
  const file = { sha256: createHash("sha256").update(app).digest("hex"), size: app.length, name: "x.bin" };
  const serve = async (listener: RequestListener) => {
    const server = createServer(listener).listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/edge/v1/ws`;
    const fetched = await createInstaller({ server: url, apiKey: "the-key" })
      .fetch(file, new AbortController().signal)
      .catch((err: Error) => err.message);
    server.close();
    return fetched;
  };

  it("takes it from the server with the edge's key", async () => {
    let asked: unknown;
    const got = await serve((req, res) => {
      asked = [req.url, req.headers.authorization];
      res.end(app);
    });
    expect(asked).toEqual([`/api/edge/v1/firmware/${file.sha256}`, "Bearer the-key"]);
    expect(got).toMatchObject({ platform: "esp32", chip: "ESP32-S3" });
    expect(firmwareUrl("wss://atalaya.test/api/edge/v1/ws?x=1", "ab")).toBe(
      "https://atalaya.test/api/edge/v1/firmware/ab",
    );
  });

  it("refuses another file, a longer one, and to be sent elsewhere", async () => {
    expect(await serve((_, res) => res.end(Buffer.alloc(app.length)))).toMatch(/damaged/);
    expect(await serve((_, res) => res.end(Buffer.concat([app, app])))).toMatch(/damaged/);
    expect(await serve((_, res) => res.writeHead(404).end())).toMatch(/no longer has this/);
    expect(await serve((_, res) => res.writeHead(302, { location: "http://127.0.0.1:1/" }).end())).toMatch(
      /could not fetch/,
    );
  });
});

describe("the control lines where serialport cannot set them", () => {
  it("asks for them on the open port, and says what the system answers", async () => {
    // No serial port at all: the call itself is made and refused.
    const file = await open("/dev/null", "r+");
    const lines = controlLines(file.fd);
    await expect(lines.set({ dtr: true, rts: false })).rejects.toThrow(/ioctl/i);
    await expect(lines.set({ dtr: false, rts: true })).rejects.toThrow(/ioctl/i);
    await lines.close();
    await expect(lines.set({ dtr: false, rts: false })).rejects.toThrow(/closed/);
    await file.close();
  });
});

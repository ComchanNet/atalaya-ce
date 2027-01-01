import { open } from "node:fs/promises";
import { controlLines } from "../src/flash/lines";
import { readFirmware } from "@atalaya/driver-core/firmware";
import { sampleDfuPackage, sampleEsp32App } from "@atalaya/driver-core/firmware-samples";
import { createHash } from "node:crypto";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONSOLE_TIMES, joinWifi } from "../src/flash/console";
import { createInstaller, firmwareUrl } from "../src/flash";
import { NRF52_TIMES } from "../src/flash/nrf52";
import { FakeConsole, FakeNrf52, install } from "./fake-radios";

const old = { nrf: { ...NRF52_TIMES }, console: { ...CONSOLE_TIMES } };
beforeAll(() => {
  Object.assign(NRF52_TIMES, { leaveMs: 1_500, backMs: 3_000, ackMs: 400, scale: 0.002 });
  Object.assign(CONSOLE_TIMES, { replyMs: 600, startMs: 2_500, joinMs: 2_500, restartMs: 20, pollMs: 20 });
});
afterAll(() => {
  Object.assign(NRF52_TIMES, old.nrf);
  Object.assign(CONSOLE_TIMES, old.console);
});

const app = sampleEsp32App({ size: 200_000 });

describe.concurrent("an nRF52 radio", { timeout: 30_000 }, () => {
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

describe.concurrent("observer firmware's console", { timeout: 30_000 }, () => {
  const wifi = { ssid: "My net", password: "right" };

  it("takes the network, and says where the radio is", async () => {
    const radio = new FakeConsole();
    await expect(joinWifi(radio, "/dev/ttyACM0", wifi)).resolves.toBe("192.0.2.7");
    expect(radio.settings).toEqual({ "wifi.ssid": "My net", "wifi.pwd": "right", "wifi.enabled": "1" });
    expect(radio.restarts).toBe(1);
  });

  it("joins with firmware that has no switch for its Wi-Fi", async () => {
    const radio = new FakeConsole({ wifiSwitch: false });
    await expect(joinWifi(radio, "/dev/ttyACM0", wifi)).resolves.toBe("192.0.2.7");
    expect(radio.settings).toEqual({ "wifi.ssid": "My net", "wifi.pwd": "right" });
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

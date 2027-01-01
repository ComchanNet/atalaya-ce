import { sampleEsp32App } from "@atalaya/driver-core/firmware-samples";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CONSOLE_TIMES, readChip, setUpDevice, writeEsp32, type FlashPorts } from "../src";
import { FakeConsole, FakeEsp32, FakeSerial } from "../src/testing";
import { browserMd5, NoPortChosen, PortInUse, WEB_SERIAL_TIMES, WebSerialPorts } from "../src/web-serial";

const USB = [{ usbVendorId: 0x303a, usbProductId: 0x1001 }];
let serial: FakeSerial;
beforeEach(() => {
  serial = new FakeSerial();
  Object.assign(WEB_SERIAL_TIMES, { regainMs: 300, busyMs: 200, pollMs: 10, settleMs: 30 });
});

async function chosen(radio: FlashPorts, again: () => Promise<void> = async () => undefined) {
  const first = (serial.pick = serial.plug(radio));
  const chooseAgain = vi.fn(again);
  const ports = new WebSerialPorts(serial, USB, chooseAgain);
  await ports.choose();
  return { first, ports, chooseAgain };
}
const opens = async (ports: WebSerialPorts) => (await ports.open(ports.path, 115_200)).close();

describe("a browser's ports", () => {
  it("opens the chosen one again and again", async () => {
    const { first, ports, chooseAgain } = await chosen(new FakeConsole());
    await opens(ports);
    await opens(ports);
    expect(first.opened).toBe(3); // once to see that it can
    expect(chooseAgain).not.toHaveBeenCalled();
    expect(await ports.list()).toEqual([{ path: "usb", vendorId: "303a", productId: "1001" }]);
  });

  it("takes it when it comes back as another", async () => {
    const radio = new FakeConsole();
    const { first, ports, chooseAgain } = await chosen(radio);
    serial.unplug(first);
    const back = serial.plug(radio);
    setTimeout(() => serial.allowed.push(back), 50);
    await opens(ports);
    expect(back.opened).toBe(1);
    expect(chooseAgain).not.toHaveBeenCalled();
  });

  it("asks when it does not come back, until one is chosen", async () => {
    const radio = new FakeConsole();
    const { first, ports, chooseAgain } = await chosen(radio);
    serial.unplug(first);
    serial.pick = undefined;
    const back = serial.plug(radio);
    chooseAgain.mockImplementation(async () => {
      if (chooseAgain.mock.calls.length === 2) serial.pick = back; // the first time the list is closed
    });
    await opens(ports);
    expect(chooseAgain).toHaveBeenCalledTimes(2);
    expect(back.opened).toBeGreaterThan(0);
  });

  it("never takes another board that was there before", async () => {
    const other = serial.plug(new FakeConsole());
    serial.allowed.push(other);
    const radio = new FakeConsole();
    const { first, ports, chooseAgain } = await chosen(radio);
    serial.unplug(first);
    const back = serial.plug(radio);
    chooseAgain.mockImplementation(async () => void (serial.pick = back));
    await opens(ports);
    expect(chooseAgain).toHaveBeenCalledTimes(1);
    expect(other.opened).toBe(0);
    expect(back.opened).toBeGreaterThan(0);
  });

  it("asks when two alike appear", async () => {
    const radio = new FakeConsole();
    const { first, ports, chooseAgain } = await chosen(radio);
    serial.unplug(first);
    const [back, stranger] = [serial.plug(radio), serial.plug(new FakeConsole())];
    serial.allowed.push(stranger, back);
    chooseAgain.mockImplementation(async () => {
      expect([back.opened, stranger.opened]).toEqual([0, 0]);
      serial.pick = back;
    });
    await opens(ports);
    expect(chooseAgain).toHaveBeenCalledTimes(1);
    expect(stranger.opened).toBe(0);
  });

  it("says when another program has it, and when none is chosen", async () => {
    const ports = new WebSerialPorts(serial, USB, async () => undefined);
    await expect(ports.choose()).rejects.toBeInstanceOf(NoPortChosen);
    serial.pick = serial.plug(new FakeConsole());
    serial.pick.busy = true;
    await expect(ports.choose()).rejects.toBeInstanceOf(PortInUse);
    serial.pick.busy = false;
    await ports.choose();
  });

  it("says when the browser drops a port that is still there", async () => {
    const ports = new WebSerialPorts(serial, USB, async () => undefined);
    serial.pick = serial.plug(new FakeConsole());
    serial.pick.drops = true;
    await expect(ports.choose()).rejects.toMatchObject({ code: "port-dropped" });
    serial.pick.drops = false; // plugged in again
    await ports.choose();
  });

  it("says that another program took it after it was chosen", { timeout: 30_000 }, async () => {
    const { first, ports } = await chosen(new FakeEsp32());
    first.busy = true;
    await expect(readChip(ports, ports.path, 1_000)).rejects.toBeInstanceOf(PortInUse);
    const startMs = CONSOLE_TIMES.startMs;
    CONSOLE_TIMES.startMs = 300;
    const edge = vi.fn();
    const settings = {
      name: "Roof",
      radio: { freqMHz: 910.525, bwKHz: 62.5, sf: 7, cr: 5 },
      wifi: { ssid: "Net", password: "" },
    };
    const hooks = { step: () => undefined, said: () => undefined };
    await expect(setUpDevice(ports, ports.path, settings, edge, hooks)).rejects.toBeInstanceOf(PortInUse);
    CONSOLE_TIMES.startMs = startMs;
    expect(edge).not.toHaveBeenCalled();
    first.busy = false;
    expect((await readChip(ports, ports.path, 1_000)).chip).toBe("ESP32-S3");
  });

  it("never takes a board that was plugged in while this one was there", async () => {
    const radio = new FakeConsole();
    const { first, ports, chooseAgain } = await chosen(radio);
    const other = serial.plug(new FakeConsole());
    serial.appear(other);
    serial.unplug(first);
    const back = serial.plug(radio);
    chooseAgain.mockImplementation(async () => void (serial.pick = back));
    await opens(ports);
    expect(chooseAgain).toHaveBeenCalledTimes(1);
    expect(other.opened).toBe(0);
  });

  it("lets go of the port for good when the page is left", async () => {
    const { first, ports, chooseAgain } = await chosen(new FakeConsole());
    const port = await ports.open("usb", 115_200);
    await ports.release();
    expect(port.open).toBe(false);
    expect(first.readable).toBeNull();
    await expect(ports.open("usb", 115_200)).rejects.toThrow();
    expect(chooseAgain).not.toHaveBeenCalled();
  });

  it("is closed, and says so, once it is unplugged", async () => {
    const { first, ports } = await chosen(new FakeConsole());
    const port = await ports.open("usb", 115_200);
    expect(port.open).toBe(true);
    serial.unplug(first);
    await vi.waitFor(() => expect(port.open).toBe(false));
    await expect(port.write(Uint8Array.of(1))).rejects.toThrow();
    await port.close();
  });

  it("writes firmware", { timeout: 30_000 }, async () => {
    const radio = new FakeEsp32();
    const { ports } = await chosen(radio);
    const app = sampleEsp32App();
    await writeEsp32(
      ports,
      ports.path,
      { platform: "esp32", chip: "ESP32-S3", app, merged: false },
      { progress: () => undefined, writing: () => undefined },
      browserMd5,
    );
    expect(radio.flash.subarray(0x10000, 0x10000 + app.length).equals(app)).toBe(true);
  });
});

it("has the hash that the chip answers with", () => {
  expect(browserMd5(new TextEncoder().encode("abc"))).toBe("900150983cd24fb0d6963f7d28e17f72");
});

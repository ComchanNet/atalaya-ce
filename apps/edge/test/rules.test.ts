import { describe, expect, it } from "vitest";
import { addressAllowed, checkTransport, parseAllowedHosts, sameEndpoint } from "../src/rules";

describe("local rules", () => {
  const allowed = parseAllowedHosts("10.0.0.0/24, radio.lan ,192.168.1.7")!;

  it("matches CIDR ranges, exact IPs and host names", () => {
    expect(addressAllowed("10.0.0.42", allowed)).toBe(true);
    expect(addressAllowed("10.0.1.1", allowed)).toBe(false);
    expect(addressAllowed("192.168.1.7", allowed)).toBe(true);
    expect(addressAllowed("RADIO.lan", allowed)).toBe(true);
    expect(parseAllowedHosts("  ")).toBeNull();
  });

  it("allows any TCP host when no list is set, and checks resolved addresses otherwise", async () => {
    await expect(
      checkTransport({ kind: "tcp", host: "anything.example", port: 5000 }, null),
    ).resolves.toBeUndefined();
    await expect(
      checkTransport({ kind: "tcp", host: "10.0.0.9", port: 5000 }, allowed),
    ).resolves.toBeUndefined();
    await expect(checkTransport({ kind: "tcp", host: "8.8.8.8", port: 53 }, allowed)).rejects.toThrow(
      /ALLOWED_TCP_HOSTS/,
    );
    const resolve = async () => ["10.0.0.5"];
    await expect(
      checkTransport({ kind: "tcp", host: "inside.example", port: 5000 }, allowed, resolve),
    ).resolves.toBeUndefined();
    const outside = async () => ["10.0.0.5", "1.2.3.4"];
    await expect(
      checkTransport({ kind: "tcp", host: "mixed.example", port: 5000 }, allowed, outside),
    ).rejects.toThrow();
  });

  it("opens only character devices under /dev", async () => {
    await expect(checkTransport({ kind: "usb", path: "/dev/../etc/passwd" }, null)).rejects.toThrow(
      /under \/dev/,
    );
    await expect(checkTransport({ kind: "usb", path: "/dev/does-not-exist-123" }, null)).rejects.toThrow(
      /does not exist/,
    );
    await expect(checkTransport({ kind: "usb", path: "/dev/shm" }, null)).rejects.toThrow(
      /not a serial device/,
    );
    await expect(checkTransport({ kind: "usb", path: "/dev/null" }, null)).resolves.toBeUndefined();
  });

  it("detects two radios on the same endpoint", () => {
    expect(
      sameEndpoint({ kind: "tcp", host: "A.lan", port: 1 }, { kind: "tcp", host: "a.lan", port: 1 }),
    ).toBe(true);
    expect(sameEndpoint({ kind: "usb", path: "/dev/ttyACM0" }, { kind: "usb", path: "/dev/ttyACM1" })).toBe(
      false,
    );
  });
});

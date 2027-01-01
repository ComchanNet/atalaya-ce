import { readFileSync } from "node:fs";
import { brokerUrlError } from "@atalaya/protocol";
import { describe, expect, it } from "vitest";
import { OBSERVER_SERVICES, serviceAudience } from "../src/observer-services";

describe("known MQTT services", () => {
  it("are named once, with an address that brokers and devices take", () => {
    const names = OBSERVER_SERVICES.map((s) => s.name);
    expect(new Set(names).size).toBe(names.length);
    expect(new Set(OBSERVER_SERVICES.map((s) => s.url)).size).toBe(names.length);
    for (const s of OBSERVER_SERVICES) {
      expect(brokerUrlError(s.url), s.name).toBeNull();
      // What an MQTT slot of the firmware holds.
      expect(s.url.length, s.name).toBeLessThan(64);
      if (s.login) expect(s.auth, s.name).toBe("password");
      // A token is never sent in the clear. A password is, where the service has nothing else.
      if (s.auth === "token") expect(s.url, s.name).toMatch(/^(wss|mqtts):/);
    }
  });

  // With ATALAYA_FIRMWARE_PRESETS=<firmware>/src/helpers/MQTTPresets.h
  it.skipIf(!process.env.ATALAYA_FIRMWARE_PRESETS)("are the firmware's presets", () => {
    const source = readFileSync(process.env.ATALAYA_FIRMWARE_PRESETS!, "utf8");
    const count = Number(/MQTT_PRESET_COUNT = (\d+)/.exec(source)![1]);
    const table = /MQTT_PRESETS\[MQTT_PRESET_COUNT\] = \{(.*?)\n\};/s.exec(source)![1]!;
    const theirs = [
      ...table.matchAll(
        /^\s*\{ "([^"]+)",\s*"([^"]+)",\s*(?:"([^"]+)"|nullptr),\s*\w+,\s*MQTT_AUTH_(\w+),\s*(\w+),\s*(\d+),\s*(true|false),\s*\d+,\s*(?:"([^"]+)"|\w+),\s*(?:"([^"]+)"|nullptr)\s*\}/gm,
      ),
    ].map(([, name, url, audience, auth, topic, lifetime, retain, username, password]) => ({
      name,
      url,
      audience,
      auth: { JWT: "token", USERPASS: "password", NONE: "none" }[auth!],
      topic,
      deviceOnly: lifetime !== "0" || retain === "false",
      login: username && password ? { username, password } : undefined,
    }));
    expect(theirs).toHaveLength(count);
    const left = theirs.filter((t) => t.topic !== "MQTT_TOPIC_MESHCORE" || t.name === "mesh-chaun14");
    expect(left.map((t) => t.name)).toEqual(["meshrank", "mesh-chaun14"]);
    expect(
      OBSERVER_SERVICES.map((s) => ({
        name: s.name,
        url: s.url,
        audience: serviceAudience(s),
        auth: s.auth,
        topic: "MQTT_TOPIC_MESHCORE",
        deviceOnly: s.deviceOnly ?? false,
        login: s.login,
      })),
    ).toEqual(theirs.filter((t) => !left.includes(t)));
  });
});

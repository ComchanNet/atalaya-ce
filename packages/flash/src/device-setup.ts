// Setting up a device that runs the Atalaya edge itself, on its console: name, frequency, network, and
// the edge it is. What the lines do is in the firmware's docs/atalaya_edge.md.
import { delay } from "@atalaya/driver-core";
import type { Wifi } from "@atalaya/protocol";
import { Console, CONSOLE_TIMES, isRefusal, waitForConsole, waitForWifi } from "./console";
import { FlashError, PortInUse } from "./error";
import type { FlashPorts } from "./port";

export interface DeviceSettings {
  name: string;
  radio: { freqMHz: number; bwKHz: number; sf: number; cr: number };
  wifi: Wifi;
}
export interface DeviceEdge {
  /** The server, as the public reaches it. */
  url: string;
  key: string;
}
export interface SetupLine {
  /** What the line sets, such as "wifi.pwd". */
  setting: string;
  line: string;
  /** The part of it that is shown to nobody. */
  secret?: string;
}
/** `settings` starts with the edge being asked for. */
export type SetupStep = "console" | "settings" | "restart" | "wifi" | "atalaya";

export function setupLines(s: DeviceSettings, edge: DeviceEdge): SetupLine[] {
  const set = (setting: string, value: string, secret = false): SetupLine => ({
    setting,
    line: `set ${setting} ${value}`,
    ...(secret ? { secret: value } : {}),
  });
  return [
    // First, so that a key it may have is never sent to the new address.
    set("atalaya.enabled", "off"),
    set("name", s.name),
    set("radio", [s.radio.freqMHz, s.radio.bwKHz, s.radio.sf, s.radio.cr].join(",")),
    set("wifi.ssid", s.wifi.ssid),
    // Also when it is empty: an open network, and the password it had must go.
    set("wifi.pwd", s.wifi.password, true),
    set("atalaya.url", edge.url),
    set("atalaya.key", edge.key, true),
    set("atalaya.enabled", "on"),
  ];
}

const HIDDEN = "••••";
/** An empty secret is none: there is nothing to hide, and it is found everywhere. */
const hide = (text: string, secret: string | undefined) => (secret ? text.replaceAll(secret, HIDDEN) : text);

/** The reply to `get atalaya.status`. Refused: waiting longer does not help. */
export function readLinkStatus(reply: string): { state: "online" | "waiting" | "refused"; text: string } {
  const state = /^online\b/.test(reply)
    ? "online"
    : /^(key|version) refused\b/.test(reply)
      ? "refused"
      : "waiting";
  return { state, text: reply };
}

/**
 * Sets up a device that has just got its firmware, and waits until Atalaya has it. `edge` is asked
 * once, when the device has answered: until then there is no use for a key.
 */
export async function setUpDevice(
  ports: FlashPorts,
  path: string,
  settings: DeviceSettings,
  edge: () => Promise<DeviceEdge>,
  hooks: { step(s: SetupStep): void; said(text: string): void },
): Promise<void> {
  const console = new Console(ports, path);
  const ask = (command: string) => console.line(command).catch(() => undefined);
  /** What it logs in between is not shown: it can cut a line, and a secret in it, in two. */
  const shown = async (command: string, secret?: string) => {
    hooks.said(hide(command, secret));
    const reply = await ask(command);
    if (reply !== undefined) hooks.said(`  ${hide(reply, secret)}`);
    return reply;
  };
  /** Before a wait with a limit, which is for the device and not for its owner. */
  const opened = () =>
    console.opened().catch((error: unknown) => {
      if (error instanceof PortInUse) throw error;
      throw new FlashError("unplugged", "The device's USB port did not come back. Plug it in again.");
    });
  try {
    hooks.step("console");
    await opened();
    await waitForConsole(ask, CONSOLE_TIMES.firstStartMs);
    hooks.step("settings");
    for (const { setting, line, secret } of setupLines(settings, await edge())) {
      // Once more when its reply was lost in the log it writes: setting it twice does no harm.
      const reply = (await shown(line, secret)) ?? (await shown(line, secret));
      if (reply === undefined || isRefusal(reply))
        throw new FlashError("setting", `The device did not take its ${setting}.`, setting);
    }
    hooks.step("restart");
    hooks.said("reboot");
    await console.restart();
    await opened();
    hooks.step("wifi");
    await waitForWifi(ask, settings.wifi.ssid);
    hooks.step("atalaya");
    const until = Date.now() + CONSOLE_TIMES.onlineMs;
    let last = "";
    while (Date.now() < until) {
      const reply = await ask("get atalaya.status");
      if (reply !== undefined) {
        const { state, text } = readLinkStatus(reply);
        if (text !== last) hooks.said(text);
        last = text;
        if (state === "online") return;
        if (state === "refused")
          throw new FlashError("refused", `Atalaya does not take this device. It says: ${text}`, text);
      }
      await delay(CONSOLE_TIMES.pollMs);
    }
    throw new FlashError(
      "not-online",
      `The device is on the network, but does not reach Atalaya.${last ? ` It says: ${last}` : ""}`,
      last,
    );
  } finally {
    await console.close();
  }
}

export interface DeviceNow {
  name: string;
  version: string;
  board: string;
  /** Frequency, bandwidth, spreading factor and coding rate, as the console writes them. */
  radio: string;
}

/** What is on the device now. Null: nothing that answers on a console. */
export async function readDevice(ports: FlashPorts, path: string): Promise<DeviceNow | null> {
  const console = new Console(ports, path);
  const ask = (command: string) => console.line(command).catch(() => undefined);
  try {
    let version: string | undefined;
    // It may have restarted as its port was opened.
    for (let i = 0; i < 4 && version === undefined; i++) version = await ask("ver");
    if (version === undefined || isRefusal(version)) return null;
    const or = async (command: string) => {
      const reply = await ask(command);
      return reply === undefined || isRefusal(reply) ? "" : reply;
    };
    return {
      name: await or("get name"),
      version: version.replace(/ \(Build:.*$/, ""),
      board: await or("board"),
      radio: await or("get radio"),
    };
  } finally {
    await console.close();
  }
}

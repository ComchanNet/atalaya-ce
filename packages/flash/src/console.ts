// The text console of firmware that has no app link on USB, such as MeshCore's observer companions:
// it takes the Wi-Fi network there, and says which address it got.
import { delay } from "@atalaya/driver-core";
import type { Wifi } from "@atalaya/protocol";
import { FlashError } from "./error";
import { openSoon, type FlashPort, type FlashPorts } from "./port";

/** Waits, shortened by tests. */
export const CONSOLE_TIMES = {
  replyMs: 3_000,
  startMs: 45_000,
  /** The first start after erasing also lays out the radio's file system. */
  firstStartMs: 120_000,
  joinMs: 60_000,
  onlineMs: 120_000,
  restartMs: 3_000,
  pollMs: 2_000,
};

const typed = (command: string) => new TextEncoder().encode(`${command}\r`);
// What arrives is kept as one character per byte: a name's letters can be several, and come in parts.
const asBytes = (bytes: Uint8Array) => String.fromCharCode(...bytes);
const asText = (kept: string) => new TextDecoder().decode(Uint8Array.from(kept, (c) => c.charCodeAt(0)));

export class Console {
  #port: FlashPort | undefined;
  #text = "";
  /** It has replied since its port was opened. */
  #replied = false;

  constructor(
    private readonly ports: FlashPorts,
    private readonly path: string,
  ) {}

  /** Opens the port when it is not. In a browser that can wait for its owner. */
  async opened(): Promise<FlashPort> {
    if (this.#port?.open) return this.#port;
    const port = await openSoon(this.ports, this.path, 115_200, CONSOLE_TIMES.startMs);
    port.onData = (bytes) => {
      this.#text = (this.#text + asBytes(bytes)).slice(-4096);
    };
    this.#port = port;
    this.#replied = false;
    return port;
  }

  /** Runs a line, and resolves with the reply to it. */
  async line(command: string): Promise<string | undefined> {
    const reply = await this.#run(command);
    const first = reply !== undefined && !this.#replied;
    if (first) this.#replied = true;
    // A device keeps what was typed and never ended, also from before the port was opened. The first line
    // is added to that and refused. This has emptied it.
    return first && isRefusal(reply) ? this.#run(command) : reply;
  }

  /** The line comes back as it was typed, and then the reply, indented. */
  async #run(command: string): Promise<string | undefined> {
    const port = await this.opened();
    this.#text = "";
    const sent = typed(command);
    await port.write(sent);
    const until = Date.now() + CONSOLE_TIMES.replyMs;
    while (Date.now() < until) {
      const echo = this.#text.indexOf(asBytes(sent));
      const reply =
        echo < 0 ? null : /(?:^|[\r\n]) {2}([^\r\n]*)\r?\n/.exec(this.#text.slice(echo + sent.length - 1));
      // A repeater puts an arrow before all of its replies.
      if (reply)
        return asText(reply[1]!)
          .replace(/^(?:-> )?(?:> )?/, "")
          .trim();
      await delay(20);
    }
    return undefined;
  }

  async close() {
    await this.#port?.close();
    this.#port = undefined;
  }

  async restart() {
    const port = await this.opened();
    await port.write(typed("reboot"));
    await delay(CONSOLE_TIMES.restartMs);
    await this.close();
  }
}

/** Waits for the console of a radio that is starting. What was typed into it too early is lost, or cut. */
export async function waitForConsole(
  ask: (command: string) => Promise<string | undefined>,
  ms = CONSOLE_TIMES.startMs,
): Promise<void> {
  const started = Date.now();
  let known: string | undefined;
  while ((known = await ask("get wifi.ssid")) === undefined || /unknown command/i.test(known)) {
    if (known !== undefined)
      throw new FlashError(
        "no-wifi-firmware",
        "The firmware is installed, but it has no Wi-Fi: it is not observer firmware.",
      );
    if (Date.now() - started > ms)
      throw new FlashError(
        "no-console",
        "The firmware is installed, but its console on USB does not answer.",
      );
  }
}

export const isRefusal = (reply: string) => /^(error|err\b|unknown)/i.test(reply);

/** Waits until the radio has an address on the network. */
export async function waitForWifi(
  ask: (command: string) => Promise<string | undefined>,
  ssid: string,
): Promise<string> {
  const until = Date.now() + CONSOLE_TIMES.joinMs;
  while (Date.now() < until) {
    const ip = /^(\d{1,3}(?:\.\d{1,3}){3})$/.exec((await ask("get wifi.ip")) ?? "")?.[1];
    if (ip && ip !== "0.0.0.0") return ip;
    await delay(CONSOLE_TIMES.pollMs);
  }
  throw new FlashError(
    "wifi",
    `The firmware is installed, but the radio did not join "${ssid}". Check the name and password, and that it is a 2.4 GHz network.`,
  );
}

/** Gives the radio a Wi-Fi network over its console and restarts it. Resolves with its address there. */
export async function joinWifi(ports: FlashPorts, path: string, wifi: Wifi): Promise<string> {
  const console = new Console(ports, path);
  const ask = (command: string) => console.line(command).catch(() => undefined);
  try {
    await waitForConsole(ask);
    for (const [setting, value] of [
      ["wifi.ssid", wifi.ssid],
      ["wifi.pwd", wifi.password],
      ["wifi.enabled", "1"],
    ]) {
      const reply = await ask(`set ${setting} ${value}`);
      // Newer firmware has no such switch: its Wi-Fi is on whenever it has a network.
      if (setting === "wifi.enabled" && /unknown command/i.test(reply ?? "")) continue;
      // Not the reply itself: it can repeat what was typed.
      if (reply === undefined || isRefusal(reply))
        throw new FlashError(
          "setting",
          `The firmware is installed, but the radio did not take its ${setting}.`,
        );
    }
    await console.restart();
    return await waitForWifi(ask, wifi.ssid);
  } finally {
    await console.close();
  }
}

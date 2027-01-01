// The text console of firmware that has no app link on USB, such as MeshCore's observer companions:
// it takes the Wi-Fi network there, and says which address it got.
import { delay } from "@atalaya/driver-core";
import type { Wifi } from "@atalaya/protocol";
import { openSoon, type FlashPort, type FlashPorts } from "./port";

/** Waits, shortened by tests. */
export const CONSOLE_TIMES = {
  replyMs: 3_000,
  startMs: 45_000,
  joinMs: 60_000,
  restartMs: 3_000,
  pollMs: 2_000,
};

const typed = (command: string) => new TextEncoder().encode(`${command}\r`);

class Console {
  #port: FlashPort | undefined;
  #text = "";

  constructor(
    private readonly ports: FlashPorts,
    private readonly path: string,
  ) {}

  async #opened(): Promise<FlashPort> {
    if (this.#port?.open) return this.#port;
    const port = await openSoon(this.ports, this.path, 115_200, CONSOLE_TIMES.startMs);
    port.onData = (bytes) => {
      this.#text = (this.#text + String.fromCharCode(...bytes)).slice(-4096);
    };
    this.#port = port;
    return port;
  }

  /** Runs a line. It comes back as it was typed, and then the reply, indented. */
  async line(command: string): Promise<string | undefined> {
    const port = await this.#opened();
    this.#text = "";
    await port.write(typed(command));
    const until = Date.now() + CONSOLE_TIMES.replyMs;
    while (Date.now() < until) {
      const echo = this.#text.indexOf(`${command}\r`);
      const reply =
        echo < 0 ? null : /(?:^|[\r\n]) {2}([^\r\n]*)\r?\n/.exec(this.#text.slice(echo + command.length));
      if (reply) return reply[1]!.replace(/^> /, "").trim();
      await delay(20);
    }
    return undefined;
  }

  async close() {
    await this.#port?.close();
    this.#port = undefined;
  }

  async restart() {
    const port = await this.#opened();
    await port.write(typed("reboot"));
    await delay(CONSOLE_TIMES.restartMs);
    await this.close();
  }
}

/** Gives the radio a Wi-Fi network over its console and restarts it. Resolves with its address there. */
export async function joinWifi(ports: FlashPorts, path: string, wifi: Wifi): Promise<string> {
  const console = new Console(ports, path);
  const ask = (command: string) => console.line(command).catch(() => undefined);
  try {
    const started = Date.now();
    let known: string | undefined;
    // What was typed into a console that was only just starting is lost, or cut.
    while ((known = await ask("get wifi.ssid")) === undefined || /unknown command/i.test(known)) {
      if (known !== undefined)
        throw new Error("The firmware is installed, but it has no Wi-Fi: it is not observer firmware.");
      if (Date.now() - started > CONSOLE_TIMES.startMs)
        throw new Error("The firmware is installed, but its console on USB does not answer.");
    }
    for (const [setting, value] of [
      ["wifi.ssid", wifi.ssid],
      ["wifi.pwd", wifi.password],
      ["wifi.enabled", "1"],
    ]) {
      const reply = await ask(`set ${setting} ${value}`);
      // Newer firmware has no such switch: its Wi-Fi is on whenever it has a network.
      if (setting === "wifi.enabled" && /unknown command/i.test(reply ?? "")) continue;
      // Not the reply itself: it can repeat what was typed.
      if (reply === undefined || /^(error|err\b|unknown)/i.test(reply))
        throw new Error(`The firmware is installed, but the radio did not take its ${setting}.`);
    }
    await console.restart();
    const until = Date.now() + CONSOLE_TIMES.joinMs;
    while (Date.now() < until) {
      const ip = /^(\d{1,3}(?:\.\d{1,3}){3})$/.exec((await ask("get wifi.ip")) ?? "")?.[1];
      if (ip && ip !== "0.0.0.0") return ip;
      await delay(CONSOLE_TIMES.pollMs);
    }
    throw new Error(
      `The firmware is installed, but the radio did not join "${wifi.ssid}". Check the name and password, and that it is a 2.4 GHz network.`,
    );
  } finally {
    await console.close();
  }
}

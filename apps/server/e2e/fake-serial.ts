// A Heltec V4 on the computer's USB, as a page sees it through `navigator.serial`: its chip's loader and
// memory, and the console of its firmware. Its port goes and comes back as another when it restarts.
import { randomBytes } from "node:crypto";
import { FakeConsole, FakeEsp32 } from "@atalaya/flash/testing";
import type { FlashPort } from "@atalaya/flash";
import type { Page } from "@playwright/test";

const SETTINGS_AT = 0xc90000;
const SETTINGS_BYTES = 0x1000;
/** The loader's command for it, the third byte of its packet. */
const ERASE_FLASH = 0xd0;

export interface Connected {
  apiKey: string;
  name: string;
  publicKey: string;
}

export class FakeV4 {
  readonly esp = new FakeEsp32();
  readonly console: FakeConsole;
  publicKey = randomBytes(32).toString("hex");
  /** The keys it was given. */
  readonly keys: string[] = [];
  /** How often it was put in its update mode. */
  updates = 0;
  /** While set, nothing is written. */
  hold: Promise<void> | undefined;
  /** While set, it is not done erasing. */
  holdErase: Promise<void> | undefined;
  /** Told by the page's side. */
  onData: (bytes: number[]) => void = () => undefined;
  onGone: (comesBack: boolean) => void = () => undefined;
  #loader: FlashPort | undefined;
  #program: FlashPort | undefined;
  #lines = { dtr: false, rts: false };

  /** `online`: it has joined the network, and has a key. It says so each time. */
  constructor(
    password: string,
    private readonly online: (c: Connected) => void,
    private readonly offline: () => void = () => undefined,
    settings: Record<string, string> = { name: "Porch", radio: "869.618,62.5,8,5" },
  ) {
    this.console = new FakeConsole({
      wifiSwitch: false,
      password,
      status: "online for 3s, atalaya.test",
    });
    Object.assign(this.console.settings, settings);
    // Its settings, as far as erasing it is concerned.
    randomBytes(SETTINGS_BYTES).copy(this.esp.flash, SETTINGS_AT);
  }

  settingsInMemory = () =>
    Buffer.from(this.esp.flash.subarray(SETTINGS_AT, SETTINGS_AT + SETTINGS_BYTES)).toString("hex");

  async open(baud: number) {
    this.#loader = await this.esp.open("", baud);
    this.#program = await this.console.open();
    for (const p of [this.#loader, this.#program]) p.onData = (b) => this.onData([...b]);
  }

  async write(bytes: number[]) {
    await this.hold;
    const data = Uint8Array.from(bytes);
    if (this.esp.mode === "loader") {
      if (data[2] === ERASE_FLASH) await this.holdErase;
      await this.#loader!.write(data);
      if (!this.#loader!.open) this.onGone(false);
      return;
    }
    const { restarts } = this.console;
    await this.#program!.write(data);
    if (this.console.restarts !== restarts) this.#restarted();
  }

  async signals(change: { dtr?: boolean; rts?: boolean }) {
    this.#lines = { ...this.#lines, ...change };
    const { mode, restarts } = this.esp;
    await this.#loader!.signals(this.#lines);
    if (mode === "program" && this.esp.mode !== "program") this.updates++;
    if (restarts !== this.esp.restarts) {
      this.console.joined = false;
      this.#restarted();
    }
  }

  #restarted() {
    this.offline();
    const { settings } = this.console;
    if (this.esp.flash.subarray(SETTINGS_AT, SETTINGS_AT + SETTINGS_BYTES).every((b) => b === 0xff)) {
      for (const name of Object.keys(settings)) delete settings[name];
      this.publicKey = randomBytes(32).toString("hex");
      randomBytes(SETTINGS_BYTES).copy(this.esp.flash, SETTINGS_AT);
    }
    this.console.readyAt = Date.now() + 600;
    this.onGone(true);
    const apiKey = settings["atalaya.key"];
    if (this.console.joined && apiKey && settings["atalaya.enabled"] === "on") {
      this.keys.push(apiKey);
      this.online({ apiKey, name: settings.name ?? "", publicKey: this.publicKey });
    }
  }
}

/** Puts a V4 behind the page's `navigator.serial`, from its next navigation on. */
export async function fakeSerial(page: Page) {
  let v4: FakeV4 | undefined;
  const tell = (what: "data" | "gone" | "back", arg?: unknown) =>
    void page
      .evaluate(([w, a]) => (window as unknown as Shim).fromV4[w](a as never), [what, arg] as const)
      .catch(() => undefined);
  await page.exposeFunction("toV4", (what: "open" | "write" | "signals", arg: never) => v4![what](arg));
  await page.addInitScript(() => {
    const toV4 = (window as unknown as { toV4: (what: string, arg: unknown) => Promise<void> }).toV4;
    class Port extends EventTarget {
      readable: ReadableStream<Uint8Array> | null = null;
      writable: WritableStream<Uint8Array> | null = null;
      incoming: ReadableStreamDefaultController<Uint8Array> | undefined;
      lost = false;
      getInfo() {
        return { usbVendorId: 0x303a, usbProductId: 0x1001 };
      }
      async open({ baudRate }: { baudRate: number }) {
        if (this.lost) throw new DOMException("The device has been lost.", "NetworkError");
        if (this.readable) throw new DOMException("The port is already open.", "InvalidStateError");
        await toV4("open", baudRate);
        this.readable = new ReadableStream({ start: (c) => void (this.incoming = c) });
        this.writable = new WritableStream({ write: (b) => toV4("write", [...b]) });
      }
      async setSignals(s: { dataTerminalReady?: boolean; requestToSend?: boolean }) {
        if (!this.readable) throw new DOMException("The port is closed.", "InvalidStateError");
        const change: { dtr?: boolean; rts?: boolean } = {};
        if (s.dataTerminalReady !== undefined) change.dtr = s.dataTerminalReady;
        if (s.requestToSend !== undefined) change.rts = s.requestToSend;
        await toV4("signals", change);
      }
      async close() {
        this.readable = this.writable = null;
      }
      lose() {
        this.lost = true;
        if (this.readable)
          this.incoming?.error(new DOMException("The device has been lost.", "NetworkError"));
        this.readable = this.writable = null;
      }
    }
    let plugged: Port | undefined = new Port();
    let allowed: Port[] = [];
    const serial = Object.assign(new EventTarget(), {
      getPorts: async () => [...allowed],
      requestPort: async () => {
        if (!plugged) throw new DOMException("No port selected by the user.", "NotFoundError");
        allowed = [plugged];
        return plugged;
      },
    });
    Object.defineProperty(navigator, "serial", { value: serial });
    Object.assign(window, {
      fromV4: {
        data: (bytes: number[]) => {
          if (plugged?.readable) plugged.incoming?.enqueue(Uint8Array.from(bytes));
        },
        gone: () => {
          const gone = plugged;
          plugged = undefined;
          allowed = [];
          gone?.lose();
          const event = new Event("disconnect");
          Object.defineProperty(event, "target", { value: gone });
          serial.dispatchEvent(event);
        },
        back: () => {
          plugged = new Port();
          allowed = [plugged];
          serial.dispatchEvent(new Event("connect"));
        },
      },
    });
  });
  return {
    plug(next: FakeV4) {
      v4 = next;
      next.onData = (bytes) => tell("data", bytes);
      next.onGone = (comesBack) => {
        tell("gone");
        if (comesBack) setTimeout(() => tell("back"), 300);
      };
    },
    /** After the cable came out. */
    plugInAgain() {
      v4!.esp.mode = "program";
      v4!.esp.unplugAfter = Infinity;
      tell("back");
    },
  };
}
interface Shim {
  fromV4: Record<"data" | "gone" | "back", (arg: never) => void>;
}

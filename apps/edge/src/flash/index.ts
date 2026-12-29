// Installs firmware on a radio attached over USB: fetches the file from the server, checks it, and
// writes it the way the radio's chip takes it.
import { readFirmware, type Firmware } from "@atalaya/driver-core/firmware";
import { EDGE_FIRMWARE_PATH, type FlashProgress, type Operation, type Wifi } from "@atalaya/protocol";
import { createHash } from "node:crypto";
import { joinWifi } from "./console";
import { writeEsp32 } from "./esp32";
import { writeNrf52 } from "./nrf52";
import { serialPorts, type FlashPorts } from "./port";

export type FirmwareRef = Extract<Operation, { kind: "flash" }>["file"];

export interface WriteHooks {
  progress(p: FlashProgress): void;
  /** Called right before the first change to the radio: from here on it must not be stopped. */
  writing(): void;
}

export interface Installer {
  fetch(file: FirmwareRef, signal: AbortSignal): Promise<Firmware>;
  /** Writes the firmware. The port must be free, and the radio restarts at the end. */
  write(path: string, firmware: Firmware, hooks: WriteHooks): Promise<void>;
  /** Gives the radio a Wi-Fi network over its console. Resolves with its address. */
  join(path: string, wifi: Wifi): Promise<string>;
}

/** Where the server keeps a file for its edges. */
export function firmwareUrl(server: string, sha256: string): string {
  const url = new URL(server);
  url.protocol = url.protocol === "ws:" || url.protocol === "http:" ? "http:" : "https:";
  url.pathname = `${EDGE_FIRMWARE_PATH}/${sha256}`;
  url.search = "";
  return url.toString();
}

const FETCH_TIMEOUT_MS = 120_000;

export function createInstaller(opts: {
  /** The server's URL, as the gateway connection has it. */
  server: string;
  apiKey: string;
  ports?: FlashPorts;
}): Installer {
  const ports = opts.ports ?? serialPorts;
  return {
    async fetch(file, signal) {
      const res = await fetch(firmwareUrl(opts.server, file.sha256), {
        headers: { authorization: `Bearer ${opts.apiKey}` },
        // The key goes to the server and nowhere it may point to.
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
      }).catch((err: Error) => {
        throw new Error(`The edge could not fetch the firmware from the server: ${err.message}`);
      });
      if (!res.ok || !res.body) {
        await res.body?.cancel();
        throw new Error(
          res.status === 404
            ? "The server no longer has this firmware file. Choose it again."
            : `The edge could not fetch the firmware from the server (HTTP ${res.status}).`,
        );
      }
      const parts: Uint8Array[] = [];
      let size = 0;
      for await (const part of res.body) {
        size += part.length;
        if (size > file.size) break;
        parts.push(part);
      }
      const bytes = Buffer.concat(parts);
      if (size !== file.size || createHash("sha256").update(bytes).digest("hex") !== file.sha256)
        throw new Error("The firmware arrived damaged. Try again.");
      return readFirmware(bytes);
    },
    write: (path, firmware, hooks) =>
      firmware.platform === "esp32"
        ? writeEsp32(ports, path, firmware, hooks)
        : writeNrf52(ports, path, firmware, hooks),
    join: (path, wifi) => joinWifi(ports, path, wifi),
  };
}

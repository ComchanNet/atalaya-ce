/** What went wrong, for a page that explains it at more length than the message does. */
export type FlashErrorCode =
  | "no-update-mode"
  | "wrong-chip"
  | "no-layout"
  | "too-large"
  | "unplugged"
  /** The browser takes the port for lost, although it is there. */
  | "port-dropped"
  | "no-console"
  | "no-wifi-firmware"
  | "setting"
  | "wifi"
  | "refused"
  | "not-online";

/** The message never holds a password or a key. */
export class FlashError extends Error {
  constructor(
    readonly code: FlashErrorCode,
    message: string,
    /** The setting that was not taken, or what the device said of its link. */
    readonly detail?: string,
  ) {
    super(message);
    this.name = "FlashError";
  }
}

/** The port is there and does not open. */
export class PortInUse extends Error {
  constructor() {
    super("Another tab or program is using this port, or this computer does not let the browser use it.");
    this.name = "PortInUse";
  }
}

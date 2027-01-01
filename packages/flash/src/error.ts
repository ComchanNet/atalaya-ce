/** What went wrong, for a page that explains it at more length than the message does. */
export type FlashErrorCode =
  | "no-update-mode"
  | "wrong-chip"
  | "no-layout"
  | "too-large"
  | "unplugged"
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

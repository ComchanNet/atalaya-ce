import type { RadioContacts } from "@atalaya/protocol";

const NAMES: Record<string, string> = {
  companion: "companions",
  repeater: "repeaters",
  room: "room servers",
  sensor: "sensors",
};

/**
 * One line on what a radio does with its contact list, and whether it follows Atalaya's policy
 * (repeaters only; when full, replace the oldest). `ok` is false when it does not.
 */
export function describeContacts(c: RadioContacts): { ok: boolean; text: string } {
  const adds =
    c.autoAdd.length === 0
      ? "adds no contacts by itself"
      : c.autoAdd.length >= 4
        ? "adds every node it hears"
        : `adds ${list(c.autoAdd.map((t) => NAMES[t] ?? t))} only`;
  const full =
    c.overwriteOldest === undefined
      ? ""
      : c.overwriteOldest
        ? ", and replaces the oldest when full"
        : ", and ignores new ones when full";
  const size = c.max ? ` (up to ${c.max})` : "";
  const what = `Contacts: ${adds}${full}${size}.`;
  if (c.policy === "applied") return { ok: true, text: what };
  if (c.policy === "device") return { ok: true, text: `${what} Set on the device.` };
  if (c.policy === "unsupported")
    return {
      ok: false,
      text: `${what} This firmware cannot be limited to repeaters; update it to let the edge do so.`,
    };
  return {
    ok: false,
    text: `${what} The edge could not set repeaters only${c.error ? `: ${c.error}` : "."}`,
  };
}

function list(items: string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

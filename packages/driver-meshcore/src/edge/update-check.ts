// What an observer companion that fetches its own firmware answers to `ota check` and `ota update`.
import type { FirmwareUpdate } from "@atalaya/protocol";

const plain = (reply: string) => reply.replace(/^\[[^\]]*\] /, "").trim();
const withoutErr = (reply: string) => reply.replace(/^(ERR|Error)(: |, )/i, "");

/**
 * Reads a reply to `ota check`. "running": it still looks, or is busy: ask again soon. Null: this
 * firmware does not fetch its own updates.
 */
export function parseUpdateCheck(reply: string, now: number): FirmwareUpdate | "running" | null {
  const text = plain(reply);
  if (/^OTA check /.test(text) || /retry check later/.test(text)) return "running";
  if (/unknown command/i.test(text) || /not (supported on this build|available)/.test(text)) return null;
  // "update available: v1.19.0.1 (a1b2c3d) -> v1.19.0.2 (5acfdd7) (1 behind) [partition change: cable flash]"
  const newer = /^update available: .*?-> (\S+)(.*)$/.exec(text);
  if (newer)
    return {
      version: newer[1]!.slice(0, 64),
      ...(newer[2]!.includes("cable flash") ? { cable: true } : {}),
      checkedAt: now,
    };
  if (/^up to date/.test(text)) return { checkedAt: now };
  return { checkError: withoutErr(text).slice(0, 200) || "It gave no answer." };
}

/** Why `ota update` did not start, or null when it did. */
export function updateRefusal(reply: string): string | null {
  const text = plain(reply);
  return /^(Updating to |Beginning update)/.test(text) ? null : withoutErr(text) || "It gave no answer.";
}

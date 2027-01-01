// The names of MeshCore's firmware files: which board, which kind of firmware and which version. Pure,
// and shared by the server and the browser.

export type FirmwareSource = "official" | "observer" | "upload";
export type FirmwareStage = "release" | "beta" | "alpha";

export interface FirmwareFileName {
  /** As the file has it, such as "Heltec_v3". Observer builds of a board in variants count apart. */
  board: string;
  /** `usb`: Atalaya can talk to it over the cable. `observer`: only over Wi-Fi. `other`: not at all. */
  role: "usb" | "observer" | "other";
  version: string;
}

const NAME =
  /^(.+?)_(companion_radio_usb|companion_observer_[a-z]+)-(v\d[\w.]*(?:-(?:alpha|beta|dev|rc|atalaya)[\w.]*)?)-([0-9a-f]{6,12})(-merged)?\.(bin|zip)$/;
/** Firmware for something else than an app: a repeater, or a companion on another link. */
const OTHER =
  /(?:^|[_-])(?:repeater|room_server|sensor|kiss_modem|terminal_chat|companion_radio_(?:ble|wifi|eth\w*))(?:[_-]|$)/i;

/** Reads a release's file name. Null: somebody's own name for it. */
export function parseFirmwareName(file: string): FirmwareFileName | null {
  if (OTHER.test(file)) return { board: "", role: "other", version: "" };
  const m = NAME.exec(file);
  if (!m) return null;
  const observer = m[2] !== "companion_radio_usb";
  return {
    board: m[1]! + (m[2] === "companion_observer_web" ? " + web client" : ""),
    role: observer ? "observer" : "usb",
    version: m[3]!,
  };
}

/** A board's name for people. */
export const boardLabel = (board: string) => board.replaceAll("_", " ");

/** A name without case, punctuation and the words that only some name a board with. "V4.3" is a "v4". */
const bare = (name: string) =>
  name
    .toLowerCase()
    .replace(/(v\d+)\.\d+/g, "$1 ")
    .replace(/\b(oled|seeed|elecrow|web client)\b/g, "")
    .replace(/[^a-z0-9]/g, "");
const pairs = (text: string) =>
  Array.from({ length: Math.max(0, text.length - 1) }, (_, i) => text.slice(i, i + 2));

/** How alike two bare names are, 0 to 1: the share of letter pairs they have in common. */
function alike(a: string, b: string): number {
  if (a === b) return 1;
  if (b.length >= 5 && a.includes(b)) return 0.95;
  const [x, y] = [pairs(a), pairs(b)];
  if (!x.length || !y.length) return 0;
  const rest = [...y];
  for (const p of x) {
    const i = rest.indexOf(p);
    if (i >= 0) rest.splice(i, 1);
  }
  return (2 * (y.length - rest.length)) / (x.length + y.length);
}

/**
 * The boards a radio may be, going by the model it reports, best first. Only a suggestion: several
 * boards report the same model, and its owner has to say which one it is.
 */
export function suggestBoards(model: string | undefined, boards: string[]): string[] {
  const name = bare(model ?? "");
  const numbers = name.match(/\d+/g) ?? [];
  // An "M7" is no "M1", however alike the rest is.
  const sameNumbers = (board: string) => {
    const has: string[] = board.match(/\d+/g) ?? [];
    return numbers.every((n) => has.includes(n));
  };
  return boards
    .map((board) => ({ board, text: bare(board) }))
    .filter((b) => sameNumbers(b.text))
    .map((b) => ({ board: b.board, score: alike(name, b.text) }))
    .filter((b) => b.score >= 0.6)
    .sort((a, b) => b.score - a.score || a.board.length - b.board.length)
    .slice(0, 6)
    .map((b) => b.board);
}

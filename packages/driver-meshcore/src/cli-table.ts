// The repeater CLI, versioned. Each setting maps to a `get <name>` / `set <name> <value>` pair, and
// the name may change between firmware releases: `names` lists each name with the first version
// that uses it, and the newest entry not newer than the repeater's firmware wins.
//
// Written for repeater firmware v1.9.1 to v1.19.0. A setting the repeater does not know is shown
// as unsupported instead of failing the read. Repeater v1.18 moved radio settings into an internal
// settings table: re-check these names against real hardware for each new release.
import type { ConfigFieldDescriptor, ConfigValue, ConfigValues } from "@atalaya/driver-core";
import {
  compareVersions,
  flattenRegions,
  formatRegions,
  parseRegions,
  parseVersion,
} from "@atalaya/driver-core";
import {
  defaultScopeFromReply,
  MAX_REGION_NAME,
  MAX_REGIONS,
  regionCommands,
  regionsFromReply,
} from "./regions";

export const REPEATER_FIRMWARE = { min: "1.9.1", knownMax: "1.19.0" } as const;
export const COMPANION_FIRMWARE = { min: "1.11.0", knownMax: "1.19.0" } as const;

/** ACL permission value for an admin client (`setperm <public key> 3`). */
export const ACL_ADMIN = 3;

export interface CliName {
  since: string;
  name: string;
}

export interface FieldSpec extends ConfigFieldDescriptor {
  /** The `get`/`set` name, by firmware version (oldest first). */
  names: CliName[];
  /** For settings that share one command: the position in its comma-separated value. */
  part?: number;
  parse(raw: string): ConfigValue;
  format(value: ConfigValue): string;
  /** Reads with this command instead of `get <name>`. */
  read?: string;
  /**
   * For values the repeater prints less exactly than it keeps them: whether it would print both the
   * same. A value known to be there is then kept over the rounded one a read gives.
   */
  same?(a: ConfigValue, b: ConfigValue): boolean;
  /** `parse` gets the reply as it came, not trimmed: to tell a reply cut short. */
  raw?: boolean;
  /**
   * Writes with these commands instead of `set <name> <value>`. `values` are the repeater's
   * values with this change's new ones.
   */
  write?(from: ConfigValue | undefined, to: ConfigValue, values: ConfigValues): string[];
  /** The commands `write` sends, to tell which change a command carried. */
  writes?: RegExp;
  /** Fields a change to this one can change too, read again to verify it. */
  alsoRead?: string[];
  /**
   * Only on these boards, matched against the repeater's `board` reply (e.g. "Heltec V4.3 OLED").
   * Not read or offered until the board is known.
   */
  boards?: RegExp;
}

/**
 * The default scope must be a region in the list that allows floods: the repeater turns floods on
 * for the region it is set to. Checked against the values a change leaves.
 */
function checkDefaultScope(values: ConfigValues, what: "regions" | "default") {
  const name = String(values["region.default"] ?? "");
  if (!name || values.regions === undefined) return;
  const region = flattenRegions(parseRegions(String(values.regions))).find((r) => r.name === name);
  if (!region)
    throw new Error(
      what === "default"
        ? `Add "${name}" to the region scopes before making it the default.`
        : `${name} is the default scope. Choose another default scope before removing it.`,
    );
  if (!region.floods) throw new Error(`${name} is the default scope, so it must allow floods (F).`);
}

/** A reply that is a value, but one Atalaya cannot use: its message is shown as it is. */
export class ReadError extends Error {}

const since = (name: string, version: string = REPEATER_FIRMWARE.min): CliName[] => [
  { since: version, name },
];

export const num =
  (opts: { min?: number; max?: number; integer?: boolean } = {}) =>
  (raw: string): number => {
    const n = Number(raw.trim());
    if (!Number.isFinite(n)) throw new Error(`not a number: "${raw}"`);
    if (opts.integer && !Number.isInteger(n)) throw new Error(`not a whole number: "${raw}"`);
    return n;
  };

/**
 * Whether the repeater prints two coordinates the same. It keeps and advertises them as doubles, but
 * `get lat` prints a 32-bit float cut after 7 decimals: 33.00007 reads back as 33.0000686. That is
 * under a meter off, and the margin is for the cut (under 5 cm).
 */
const sameCoordinate = (a: ConfigValue, b: ConfigValue): boolean =>
  Math.abs(Math.fround(Number(a)) - Math.fround(Number(b))) < 4e-7;

/** The coordinate with the fewest decimals that the repeater prints this way: most likely the one set. */
const coordinate = (raw: string): number => {
  const n = num()(raw);
  for (let decimals = 0; decimals <= 6; decimals++) {
    const short = Number(n.toFixed(decimals));
    if (sameCoordinate(short, n)) return short;
  }
  return n;
};

export const bool = (raw: string): boolean => {
  const v = raw.trim().toLowerCase();
  if (["on", "true", "1", "yes"].includes(v)) return true;
  if (["off", "false", "0", "no"].includes(v)) return false;
  throw new Error(`not on/off: "${raw}"`);
};

export const text = (raw: string): string => raw.trim();
export const fmtNumber = (v: ConfigValue) => String(Number(v));
export const fmtBool = (v: ConfigValue) => (v === true || v === "true" ? "on" : "off");
export const fmtText = (v: ConfigValue) =>
  String(v)
    .replace(/[\r\n]+/g, " ")
    .trim();

const BANDWIDTHS = ["7.8", "10.4", "15.6", "20.8", "31.25", "41.7", "62.5", "125", "250", "500"];

export const FIELDS: FieldSpec[] = [
  // Identity
  {
    key: "name",
    group: "Identity",
    label: "Name",
    type: "text",
    maxLength: 31,
    danger: "safe",
    names: since("name"),
    parse: text,
    format: fmtText,
  },
  {
    key: "lat",
    group: "Identity",
    label: "Latitude",
    type: "number",
    min: -90,
    max: 90,
    step: 0.000001,
    danger: "safe",
    names: since("lat"),
    parse: coordinate,
    same: sameCoordinate,
    format: fmtNumber,
  },
  {
    key: "lon",
    group: "Identity",
    label: "Longitude",
    type: "number",
    min: -180,
    max: 180,
    step: 0.000001,
    danger: "safe",
    names: since("lon"),
    parse: coordinate,
    same: sameCoordinate,
    format: fmtNumber,
  },
  // Radio: one `radio` command carries frequency, bandwidth, spreading factor and coding rate.
  {
    key: "radio.freq",
    group: "Radio",
    label: "Frequency",
    unit: "MHz",
    type: "number",
    min: 150,
    max: 960,
    step: 0.001,
    danger: "dangerous",
    needsReboot: true,
    help: "Every node on the mesh must use the same radio settings.",
    names: since("radio"),
    part: 0,
    parse: num(),
    format: fmtNumber,
  },
  {
    key: "radio.bw",
    group: "Radio",
    label: "Bandwidth",
    unit: "kHz",
    type: "select",
    options: BANDWIDTHS.map((b) => ({ value: b, label: b })),
    danger: "dangerous",
    needsReboot: true,
    names: since("radio"),
    part: 1,
    parse: num(),
    format: fmtNumber,
  },
  {
    key: "radio.sf",
    group: "Radio",
    label: "Spreading factor",
    type: "number",
    min: 5,
    max: 12,
    step: 1,
    danger: "dangerous",
    needsReboot: true,
    names: since("radio"),
    part: 2,
    parse: num({ integer: true }),
    format: fmtNumber,
  },
  {
    key: "radio.cr",
    group: "Radio",
    label: "Coding rate",
    type: "number",
    min: 5,
    max: 8,
    step: 1,
    danger: "dangerous",
    needsReboot: true,
    names: since("radio"),
    part: 3,
    parse: num({ integer: true }),
    format: fmtNumber,
  },
  {
    key: "tx",
    group: "Radio",
    label: "TX power",
    unit: "dBm",
    type: "number",
    min: 1,
    max: 30,
    step: 1,
    danger: "dangerous",
    help: "The highest value depends on the hardware.",
    names: since("tx"),
    parse: num(),
    format: fmtNumber,
  },
  {
    key: "radio.rxgain",
    group: "Radio",
    label: "Boosted RX gain",
    type: "boolean",
    danger: "caution",
    help: "The LoRa chip's boosted receive gain: hears weaker signals for a little more power. A radio that cannot boost answers that it is unsupported.",
    names: since("radio.rxgain"),
    parse: bool,
    format: fmtBool,
  },
  {
    key: "radio.fem.rxgain",
    group: "Radio",
    label: "Front-end RX gain (LNA)",
    type: "boolean",
    danger: "caution",
    help: "The low-noise amplifier in the board's RF front end. It helps weak signals, but near strong ones it can make reception worse. On Heltec V4 boards whose front end can switch it (V4.3).",
    names: since("radio.fem.rxgain"),
    boards: /^Heltec V4\b/i,
    parse: bool,
    format: fmtBool,
  },
  // Routing & adverts
  {
    key: "repeat",
    group: "Routing & adverts",
    label: "Repeat packets",
    type: "boolean",
    danger: "dangerous",
    help: "Off turns the repeater into a listen-only node.",
    names: since("repeat"),
    parse: bool,
    format: fmtBool,
  },
  {
    key: "advert.interval",
    group: "Routing & adverts",
    label: "Zero-hop advert",
    unit: "min",
    type: "number",
    min: 0,
    max: 240,
    step: 1,
    danger: "safe",
    help: "0 turns it off.",
    names: since("advert.interval"),
    parse: num(),
    format: fmtNumber,
  },
  {
    key: "flood.advert.interval",
    group: "Routing & adverts",
    label: "Flood advert",
    unit: "h",
    type: "number",
    min: 0,
    max: 48,
    step: 1,
    danger: "safe",
    help: "0 turns it off.",
    names: since("flood.advert.interval"),
    parse: num(),
    format: fmtNumber,
  },
  {
    key: "flood.max",
    group: "Routing & adverts",
    label: "Flood max hops",
    type: "number",
    min: 0,
    max: 64,
    step: 1,
    danger: "dangerous",
    names: since("flood.max"),
    parse: num({ integer: true }),
    format: fmtNumber,
  },
  {
    key: "path.hash.mode",
    group: "Routing & adverts",
    label: "Path hash size",
    type: "select",
    // The CLI takes the mode: the hash size less one.
    options: [
      { value: "0", label: "1-byte" },
      { value: "1", label: "2-byte" },
      { value: "2", label: "3-byte" },
    ],
    danger: "caution",
    help:
      "The size of each hop's hash in floods this repeater starts, such as its adverts. It forwards " +
      "every size. Repeaters on v1.13 and older drop 2- and 3-byte paths.",
    names: since("path.hash.mode", "1.14.0"),
    parse: num({ integer: true }),
    format: fmtNumber,
  },
  {
    key: "af",
    group: "Routing & adverts",
    label: "Airtime factor",
    type: "number",
    min: 0,
    max: 9,
    step: 0.1,
    danger: "caution",
    names: since("af"),
    parse: num(),
    format: fmtNumber,
  },
  // Timing
  {
    key: "rxdelay",
    group: "Timing",
    label: "RX delay base",
    type: "number",
    min: 0,
    max: 20,
    step: 0.1,
    danger: "caution",
    names: since("rxdelay"),
    parse: num(),
    format: fmtNumber,
  },
  {
    key: "txdelay",
    group: "Timing",
    label: "TX delay factor",
    type: "number",
    min: 0,
    max: 2,
    step: 0.1,
    danger: "caution",
    names: since("txdelay"),
    parse: num(),
    format: fmtNumber,
  },
  {
    key: "direct.txdelay",
    group: "Timing",
    label: "Direct TX delay factor",
    type: "number",
    min: 0,
    max: 2,
    step: 0.1,
    danger: "caution",
    names: since("direct.txdelay"),
    parse: num(),
    format: fmtNumber,
  },
  // Power
  {
    key: "powersaving",
    group: "Power",
    label: "Power saving",
    type: "boolean",
    danger: "caution",
    help:
      "Sleeps whenever there is nothing to send, and wakes when a packet arrives. ESP32 boards start " +
      "2 minutes after a boot. Not for bridges, or boards that cannot sleep.",
    names: since("powersaving", "1.12.0"),
    // Its own command, not a `get`/`set` pair.
    read: "powersaving",
    parse: bool,
    format: fmtBool,
    write: (_from, to) => [`powersaving ${fmtBool(to)}`],
    writes: /^powersaving\s+(on|off)\b/i,
  },
  // Access
  {
    key: "allow.read.only",
    group: "Access",
    label: "Allow read-only logins",
    type: "boolean",
    danger: "caution",
    help: "Lets anyone log in with a blank password to read status.",
    names: since("allow.read.only"),
    parse: bool,
    format: fmtBool,
  },
  {
    key: "regions",
    group: "Regions",
    label: "Region scopes",
    type: "regions",
    max: MAX_REGIONS,
    maxLength: MAX_REGION_NAME,
    danger: "caution",
    help:
      "Floods scoped to a region this repeater allows are repeated; others are dropped. The root * " +
      "stands for floods with no scope. The tree is for reading: a region's parent changes nothing " +
      "on the air.",
    names: since("region", "1.10.0"),
    read: "region",
    raw: true,
    parse: (raw) => {
      try {
        return formatRegions(regionsFromReply(raw));
      } catch (err) {
        throw new ReadError((err as Error).message);
      }
    },
    format: fmtText,
    write: (from, to, values) => {
      if (from === undefined) throw new Error("Read the region scopes before changing them.");
      checkDefaultScope(values, "regions");
      return regionCommands(parseRegions(String(from)), parseRegions(String(to)));
    },
    writes: /^region\s+(put|remove|allowf|denyf|home\s+\S|save)\b/i,
  },
  {
    key: "region.default",
    group: "Regions",
    label: "Default scope",
    type: "text",
    allowEmpty: true,
    optionsFrom: "regions",
    maxLength: MAX_REGION_NAME,
    danger: "caution",
    help:
      "The scope of floods this repeater starts itself, such as its adverts. It must allow floods. " +
      "None leaves them unscoped.",
    names: since("region default", "1.10.0"),
    read: "region default",
    parse: defaultScopeFromReply,
    format: fmtText,
    write: (_from, to, values) => {
      // The repeater takes the last region whose name starts with this, and adds one when none
      // does: name a region in the list.
      checkDefaultScope(values, "default");
      return [`region default ${String(to) || "<null>"}`];
    },
    writes: /^region\s+default\s+\S/i,
    alsoRead: ["regions"],
  },
  {
    key: "guest.password",
    group: "Access",
    label: "Guest password",
    type: "text",
    maxLength: 15,
    danger: "caution",
    writeOnly: true,
    help: "Atalaya never reads or stores it; it can only be set.",
    names: since("guest.password"),
    parse: text,
    format: fmtText,
  },
];

export const FIELD_BY_KEY = new Map(FIELDS.map((f) => [f.key, f]));

/** The CLI name of a field for the given firmware (the newest name when the firmware is unknown). */
export function cliName(field: FieldSpec, firmware?: string | null, board?: string | null): string | null {
  if (!fitsBoard(field, board)) return null;
  const v = parseVersion(firmware);
  const usable = v ? field.names.filter((n) => compareVersions(n.since, v) <= 0) : field.names;
  return usable.at(-1)?.name ?? null;
}

/** Whether a field exists on this board. A board-only field needs the board known. */
export function fitsBoard(field: FieldSpec, board?: string | null): boolean {
  return !field.boards || (!!board && field.boards.test(board.trim()));
}

/** The board's name from a `board` reply, e.g. "Heltec V4.3 OLED". */
export function boardFromReply(reply: string): string | undefined {
  const name = stripReplyPrefix(reply).split(/\r?\n/)[0]!.trim().slice(0, 64);
  return name && classifyReply(name) === "ok" ? name : undefined;
}

/** The repeater answers `get` with "> value". Strips that prefix. */
export function stripReplyPrefix(reply: string): string {
  return reply.replace(/^\s*>\s?/, "").trim();
}

export type ReplyKind = "ok" | "unsupported" | "error";

/** Classifies a CLI reply. Unknown commands and settings are `unsupported`, not errors. */
export function classifyReply(reply: string): ReplyKind {
  const r = stripReplyPrefix(reply);
  if (/^\?\?|^unknown|unknown (command|config|param)/i.test(r)) return "unsupported";
  // A board without the hardware for a setting, e.g. "Error: unsupported".
  if (/^(err|error)\b[\s:-]*(not\s+)?(unsupported|supported)\b/i.test(r)) return "unsupported";
  if (/^(err|error)[\s:,-]*gps (provider|toggle) not found\b/i.test(r)) return "unsupported";
  // What `powersaving on` answers there, from v1.16.
  if (/^(board|bridge) not supported\b/i.test(r)) return "unsupported";
  if (/^(err|error)\b/i.test(r)) return "error";
  return "ok";
}

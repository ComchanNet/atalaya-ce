// The settings of a companion radio managed as the radio and not as a node on the mesh: one that runs
// the edge itself, or one attached to an edge on a computer. Its console has a repeater's radio settings and some of its own. Written for the
// companion observer firmware, v1.19.0.
import type { ConfigValue } from "@atalaya/driver-core";
import { COMPANION_FIRMWARE, FIELDS, fmtBool, fmtNumber, fmtText, num, bool, text } from "./cli-table";
import type { FieldSpec } from "./cli-table";

const names = (name: string) => [{ since: COMPANION_FIRMWARE.min, name }];

/** A setting the repeater has too, under the same command. */
function shared(key: string, over: Partial<FieldSpec> = {}): FieldSpec {
  const f = FIELDS.find((x) => x.key === key);
  if (!f) throw new Error(`companion-table: no field ${key}`);
  return { ...f, names: names(f.names.at(-1)!.name), ...over };
}

export const COMPANION_FIELDS: FieldSpec[] = [
  shared("name", { group: "Device" }),
  {
    key: "tz.offset",
    group: "Device",
    label: "Time zone",
    unit: "h",
    type: "number",
    min: -12,
    max: 14,
    step: 0.25,
    danger: "safe",
    help: "Hours from UTC, for the clock on its display.",
    names: names("tz.offset"),
    parse: num(),
    format: fmtNumber,
  },
  {
    key: "gps",
    group: "Device",
    label: "GPS",
    type: "boolean",
    danger: "safe",
    // Its own command, not a `get`/`set` pair. It answers "> on, active, fix, …".
    names: names("gps"),
    read: "gps",
    parse: (raw) => bool(raw.split(",")[0]!),
    format: fmtBool,
    write: (_from: ConfigValue | undefined, to: ConfigValue) => [`gps ${fmtBool(to)}`],
    writes: /^gps\s+(on|off)$/i,
  },
  shared("radio.freq"),
  shared("radio.bw"),
  shared("radio.sf"),
  shared("radio.cr"),
  shared("tx"),
  shared("radio.rxgain"),
  shared("radio.fem.rxgain"),
  shared("af", { group: "Radio" }),
  {
    key: "int.thresh",
    group: "Radio",
    label: "Interference threshold",
    unit: "dB",
    type: "number",
    min: 0,
    max: 255,
    step: 1,
    danger: "caution",
    help: "Waits to send while the noise is this far above the usual. 0 turns it off.",
    names: names("int.thresh"),
    parse: num({ integer: true }),
    format: fmtNumber,
  },
  {
    key: "cad",
    group: "Radio",
    label: "Listen before sending (CAD)",
    type: "boolean",
    danger: "caution",
    help: "Checks for another LoRa transmission first, and waits for it to end.",
    names: names("cad"),
    parse: bool,
    format: fmtBool,
  },
  shared("path.hash.mode", {
    group: "Radio",
    help: "The size of each hop's hash in floods this radio starts. Repeaters on v1.13 and older drop 2- and 3-byte paths.",
  }),
  {
    key: "wifi.ssid",
    group: "Wi-Fi",
    label: "Network",
    type: "text",
    maxLength: 31,
    danger: "dangerous",
    needsReboot: true,
    help: "A device that runs the edge itself reaches Atalaya over this network.",
    names: names("wifi.ssid"),
    parse: text,
    format: fmtText,
  },
  {
    key: "wifi.pwd",
    group: "Wi-Fi",
    label: "Password",
    type: "text",
    maxLength: 63,
    danger: "dangerous",
    needsReboot: true,
    writeOnly: true,
    names: names("wifi.pwd"),
    parse: text,
    format: fmtText,
  },
];

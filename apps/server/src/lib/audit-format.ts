// Audit events in words, and as CSV. Pure, so the wording and the escaping are testable.
import { batteryLabel, type BatteryType } from "@/lib/battery";
import { isoInZone } from "@/lib/time-zone";

export interface AuditLike {
  id: number;
  occurredAt: Date;
  actorKind: string;
  actorUserId: string | null;
  action: string;
  commandId: string | null;
  details: Record<string, unknown>;
  ip: string | null;
}

const str = (v: unknown) => (v === null || v === undefined || v === "" ? "—" : String(v));

const actionLabel: Record<string, string> = {
  "cli.command": "CLI command sent",
  "cli.finished": "CLI reply",
  "config.change_requested": "Settings change requested",
  "config.change_finished": "Settings change finished",
  "grant.created": "Access shared",
  "grant.changed": "Access changed",
  "grant.removed": "Access removed",
  "repeater.added": "Repeater added",
  "repeater.removed": "Repeater removed",
  "repeater.enrol": "Radio enrolled again",
  "repeater.advert": "Advert sent",
  "repeater.reboot": "Reboot sent",
  "repeater.property_changed": "Property changed",
  "repeater.battery_changed": "Battery type changed",
  "repeater.route_test": "Path tested",
  "repeater.route_added": "Path added",
  "repeater.route_chosen": "Path chosen for the next command",
  "repeater.route_forgotten": "Path forgotten",
  "radio.settings_changed": "Radio settings changed",
  "radio.observer_changed": "Observer changed",
  "radio.connection_changed": "Radio connection changed",
  "radio.attached": "Device radio attached",
  "radio.reboot": "Device restart sent",
  "radio.update": "Firmware update sent",
  "radio.firmware_install": "Firmware install sent",
  "radio.moved": "Radio moved to its own edge",
  "broker.created": "MQTT broker added",
  "broker.changed": "MQTT broker changed",
  "broker.removed": "MQTT broker removed",
};

/** A route key ("flood", or hash size and hops, e.g. "1:a17f") as hops: "A1 → 7F". */
export function routeWords(key: unknown): string {
  if (key === "flood") return "Flood";
  const m = typeof key === "string" ? /^([123]):([0-9a-f]*)$/.exec(key) : null;
  if (!m) return str(key);
  const hops = m[2]!.match(new RegExp(`.{${Number(m[1]) * 2}}`, "g")) ?? [];
  return hops.length ? hops.join(" → ").toUpperCase() : "Direct, no relay";
}

export const labelOf = (action: string) => actionLabel[action] ?? action;

/** Who did it, by name where known. */
export function actorOf(e: AuditLike, names: Map<string, string>): string {
  if (e.actorKind === "system") return "Atalaya";
  if (e.actorKind === "edge") return "Edge";
  return (e.actorUserId && names.get(e.actorUserId)) || "Someone";
}

function changes(list: unknown, withOutcome: boolean): string {
  if (!Array.isArray(list)) return "";
  return (list as { key?: unknown; from?: unknown; to?: unknown; outcome?: unknown }[])
    .map(
      (c) =>
        `${str(c.key)} ${str(c.from)} → ${str(c.to)}${withOutcome && c.outcome ? ` (${String(c.outcome)})` : ""}`,
    )
    .join(", ");
}

/** One line on what happened. */
export function summaryOf(e: AuditLike, names: Map<string, string>): string {
  const d = e.details ?? {};
  const who = (v: unknown) => (typeof v === "string" && names.get(v)) || "someone";
  switch (e.action) {
    case "cli.command":
      return `${str(d.command)}${d.classification === "dangerous" ? " · dangerous, confirmed" : ""}`;
    case "cli.finished": {
      const head = `${str(d.command)} · ${str(d.status)}`;
      const body = typeof d.error === "string" ? d.error : typeof d.reply === "string" ? d.reply : "";
      return body ? `${head}: ${body}` : head;
    }
    case "config.change_requested":
      return changes(d.changes, false);
    case "config.change_finished":
      return `${str(d.status)}: ${changes(d.outcomes, true)}`;
    case "grant.created":
    case "grant.changed":
      return `${who(d.userId)} as ${str(d.role)}${d.previousRole ? ` (was ${String(d.previousRole)})` : ""}`;
    case "grant.removed":
      return `${who(d.userId)} (${str(d.role)})`;
    case "repeater.added":
      return str(d.name);
    case "repeater.route_added":
    case "repeater.route_chosen":
    case "repeater.route_forgotten":
      return routeWords(d.route);
    case "radio.update":
      return `${str(d.from)} → ${str(d.to)}`;
    case "radio.firmware_install":
      return `${str(d.file)}${d.source === "upload" ? " · uploaded" : ""}`;
    case "radio.settings_changed":
      return d.pathHashSize ? `Path hash size ${Number(d.pathHashSize)}-byte` : "";
    case "radio.observer_changed":
      return d.region
        ? `Region ${str(d.region)}, ${Number(d.brokers)} ${Number(d.brokers) === 1 ? "broker" : "brokers"}`
        : "Observer off";
    case "broker.created":
    case "broker.changed":
    case "broker.removed":
      return `${str(d.name)} · ${str(d.url)}${d.passwordChanged ? " · new password" : ""}`;
    case "repeater.battery_changed":
      return batteryLabel[d.battery as BatteryType] ?? str(d.battery);
    case "repeater.property_changed":
      return d.propertyId ? "Placed in a property" : "Taken out of its property";
    default:
      return Object.keys(d).length ? JSON.stringify(d) : "";
  }
}

/** A CSV cell: quoted, and kept from being read as a formula by spreadsheet apps. */
export function csvCell(value: unknown): string {
  let s = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const CSV_HEADER = [
  "id",
  "time",
  "actor",
  "actor_kind",
  "action",
  "summary",
  "command_id",
  "ip",
  "details",
];

/** One event as a CSV row, its time on the given zone's clock with the offset. */
export function csvRow(e: AuditLike, names: Map<string, string>, timeZone = "UTC"): string {
  return [
    e.id,
    isoInZone(e.occurredAt, timeZone),
    actorOf(e, names),
    e.actorKind,
    e.action,
    summaryOf(e, names),
    e.commandId,
    e.ip,
    JSON.stringify(e.details ?? {}),
  ]
    .map(csvCell)
    .join(",");
}

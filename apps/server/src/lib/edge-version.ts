// What to tell the owner of an edge that is not of the server's version. Pure. The protocol version
// and the edge revision decide, not the release: most releases change nothing in the edge.
import {
  MIN_PROTOCOL_VERSION,
  NEIGHBOURS_PROTOCOL_VERSION,
  OBSERVER_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  RECEIVED_PROTOCOL_VERSION,
} from "@atalaya/protocol";

export type EdgeVersion =
  /** Too old for this server, which refuses it. */
  | { state: "refused" }
  /** Newer than this server, which refuses it. */
  | { state: "newer" }
  /** Works, without what `missing` says. */
  | { state: "outdated"; missing: string[] };

/** What an edge older than a protocol version does wrong or cannot do, most serious first. */
const MISSING: [version: number, text: string][] = [
  [RECEIVED_PROTOCOL_VERSION, "It can send erase and start ota to a repeater more than once."],
  [
    RECEIVED_PROTOCOL_VERSION,
    "When a repeater does not answer a CLI line that sets a password, the password can stay in the edge's log or its outbox file.",
  ],
  [RECEIVED_PROTOCOL_VERSION, "It can lose results it sends as its connection drops."],
  [
    NEIGHBOURS_PROTOCOL_VERSION,
    "It reads only as many of a repeater's neighbors as fit in one reply, so the list may be cut short.",
  ],
  [OBSERVER_PROTOCOL_VERSION, "It cannot publish to MQTT brokers."],
];

/**
 * What an edge older than a revision does wrong or cannot do: a line or more for each EDGE_REVISION
 * from 2 on, such as `[2, "It can …"]`.
 */
export const REVISIONS: [revision: number, text: string][] = [
  [2, "It cannot show or change the settings of a radio attached to it, even one whose firmware lets it."],
  [3, "It cannot install firmware on a radio attached to it."],
];

/**
 * Null when the edge lacks nothing worth an upgrade, or has never said its version. An edge in a
 * device's firmware sends the lowest version that has what it uses, and has no revisions, so only a
 * version the server refuses says anything about it.
 */
export function edgeVersion(
  edge: { protocolVersion: number | null; edgeRevision: number | null; device: unknown },
  revisions = REVISIONS,
): EdgeVersion | null {
  const protocol = edge.protocolVersion;
  if (protocol === null) return null;
  if (protocol > PROTOCOL_VERSION) return { state: "newer" };
  if (protocol < MIN_PROTOCOL_VERSION) return { state: "refused" };
  if (edge.device) return null;
  const revision = edge.edgeRevision ?? 1;
  const missing = [...revisions.filter(([r]) => revision < r), ...MISSING.filter(([v]) => protocol < v)].map(
    ([, text]) => text,
  );
  return missing.length ? { state: "outdated", missing } : null;
}

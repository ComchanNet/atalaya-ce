// What to tell the owner of an edge whose protocol is not the server's. Pure.
import {
  MIN_PROTOCOL_VERSION,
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
  [OBSERVER_PROTOCOL_VERSION, "It cannot publish to MQTT brokers."],
];

/** Null when the edge is up to date, or has never said its version. */
export function edgeVersion(protocol: number | null): EdgeVersion | null {
  if (protocol === null || protocol === PROTOCOL_VERSION) return null;
  if (protocol > PROTOCOL_VERSION) return { state: "newer" };
  if (protocol < MIN_PROTOCOL_VERSION) return { state: "refused" };
  return { state: "outdated", missing: MISSING.filter(([v]) => protocol < v).map(([, text]) => text) };
}

/**
 * 2: MeshCore driver (enrol, credential.set, credential.status, optional operations).
 * 3: MQTT observers (`observer` in radio.sync, observer.status).
 * 4: `reportNodes` in radio.sync: observer-only radios stop reporting the nodes they hear.
 * 5: the `neighbours` operation reads a repeater's neighbor table in pages.
 * 6: the server confirms the messages it must not miss (`received`), so the edge can keep them.
 */
export const PROTOCOL_VERSION = 6;
/** The oldest version the server accepts. */
export const MIN_PROTOCOL_VERSION = 2;
/** The first version whose edges can enroll repeaters. */
export const ENROL_PROTOCOL_VERSION = 2;
/** The first version whose edges can run MQTT observers. */
export const OBSERVER_PROTOCOL_VERSION = 3;
/** The first version whose edges honor `reportNodes`. */
export const REPORT_NODES_PROTOCOL_VERSION = 4;
/** The first version whose edges run the paged `neighbours` operation. Older ones get the CLI. */
export const NEIGHBOURS_PROTOCOL_VERSION = 5;
/** The first version whose edges wait for `received`. */
export const RECEIVED_PROTOCOL_VERSION = 6;
/**
 * Counts the edge changes worth an upgrade that the protocol version does not show, such as a fix
 * inside the edge. The server tells the owner of an edge with a lower one to upgrade it, and never
 * refuses an edge for it. Raise it only for such a change, not for every build, and say what the
 * change is in `REVISIONS` (apps/server/src/lib/edge-version.ts). Edges from before it are 1.
 */
export const EDGE_REVISION = 1;
export const EDGE_WS_PATH = "/api/edge/v1/ws";
export const MAX_FRAME_BYTES = 64 * 1024;
export const HEARTBEAT_INTERVAL_MS = 25_000;
export const RADIO_TEST_TIMEOUT_MS = 20_000;

/** WebSocket close codes the server uses. The edge decides whether to retry from these. */
export const CloseCode = {
  /** Server restarting: reconnect soon (another replica will take the edge). */
  ServiceRestart: 1012,
  /** A newer connection with the same key replaced this one. */
  Replaced: 4000,
  /** The key was revoked or rotated. Do not retry with this key. */
  Revoked: 4001,
  /** A message failed validation. */
  ProtocolError: 4400,
  /** The edge sent messages faster than the server accepts. Reconnect after a pause. */
  TooManyMessages: 4429,
  /** The edge speaks a protocol version the server no longer supports. */
  UnsupportedVersion: 4426,
} as const;

export const EDGE_KEY_PATTERN = /^atl_edge_([0-9a-f]{8})_([A-Za-z0-9_-]{43})$/;

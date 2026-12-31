/**
 * 2: MeshCore driver (enrol, credential.set, credential.status, optional operations).
 * 3: MQTT observers (`observer` in radio.sync, observer.status).
 * 4: `reportNodes` in radio.sync: observer-only radios stop reporting the nodes they hear.
 * 5: the `neighbours` operation reads a repeater's neighbor table in pages.
 * 6: the server confirms the messages it must not miss (`received`), so the edge can keep them.
 * 7: edges that run on the radio itself (`device` in hello, the `onboard` transport). Nothing
 *    changed for the others, which lack nothing for being on 6.
 */
export const PROTOCOL_VERSION = 7;
/**
 * What an edge on a computer says it speaks: the lowest version that has what it uses. Edges are often
 * upgraded before their server, by themselves, and a server refuses a version it does not know. Raise it
 * only when such an edge needs something new of the server; what it can do itself is EDGE_REVISION.
 */
export const COMPUTER_EDGE_PROTOCOL_VERSION = 6;
/**
 * The oldest version the server accepts. Devices with an edge in their firmware send the lowest
 * version that has what they use, and are seldom updated: keep this at 7 or below for as long as a
 * supported firmware sends 7.
 */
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
/** The first version whose edges can run on the radio itself. */
export const FIRMWARE_EDGE_PROTOCOL_VERSION = 7;
/** Features a device can list in its `hello` that the server acts on. */
export const DEVICE_FEATURES = {
  /** Commands to other nodes, and reports of the nodes it hears. */
  nodes: "nodes",
  /** The `update` operation: it installs newer firmware that it found itself. */
  update: "update",
} as const;
/**
 * Counts the edge changes worth an upgrade that the protocol version does not show, such as a fix
 * inside the edge. The server tells the owner of an edge with a lower one to upgrade it, and never
 * refuses an edge for it. Raise it only for such a change, not for every build, and say what the
 * change is in `REVISIONS` (apps/server/src/lib/edge-version.ts). Edges from before it are 1.
 * 2: runs commands on the radio itself, for its settings, status, CLI and restart.
 * 3: installs firmware on a radio on USB (`flash`), and asks one on Wi-Fi that fetches its own whether
 *    there is newer firmware.
 */
export const EDGE_REVISION = 3;
/** The first revision that runs the `flash` operation. */
export const FLASH_EDGE_REVISION = 3;
/** Where an edge fetches a firmware file it is to install, by the file's SHA-256, with its key. */
export const EDGE_FIRMWARE_PATH = "/api/edge/v1/firmware";
/** The port a MeshCore radio takes connections on over Wi-Fi. */
export const MESHCORE_TCP_PORT = 5000;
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

// Edge WebSocket gateway. Runs in the custom server process (not in Next.js) and owns the sockets
// of the edges connected to this replica. Other replicas reach those edges through Redis.
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { commands, discoveredNodes, edges, radios, repeaters, type Database } from "@atalaya/db";
import { REDACTED } from "@atalaya/driver-core";
import type { OperationResult, ProtocolError } from "@atalaya/protocol";
import {
  CloseCode,
  decodeFromEdge,
  CONFIRMED,
  DEVICE_FEATURES,
  type EdgeDevice,
  type FirmwareUpdate,
  ENROL_PROTOCOL_VERSION,
  encode,
  HEARTBEAT_INTERVAL_MS,
  MAX_FRAME_BYTES,
  MIN_PROTOCOL_VERSION,
  OBSERVER_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  RECEIVED_PROTOCOL_VERSION,
  type DiscoveredNode,
  type Message,
  type MessageType,
  type Operation,
  type Payload,
  type RadioInfo,
  type RadioObserver,
  type RadioSettings,
  type SyncedRadio,
  type TransportConfig,
} from "@atalaya/protocol";
import { SpanKind } from "@opentelemetry/api";
import { and, asc, eq, inArray, isNotNull, lt, ne, sql } from "drizzle-orm";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import { WebSocket, WebSocketServer } from "ws";
import {
  channels,
  keys,
  PRESENCE_TTL_S,
  publishUserEvent,
  type ControlMessage,
  type InstanceMessage,
  type UserEvent,
} from "./bus";
import { definitions } from "../drivers";
import { forgetTrace, instruments, observe, traceOf, withSpan } from "../observability";
import { unseal, type SealKey } from "../secrets";
import { observersForEdge } from "../services/brokers";
import type { SealedCommand } from "../services/edges";
import { onDeviceHello, radioProblem, transportProblem } from "../services/device-radio";
import { holdApplyLock } from "../services/config";
import { onTrustReport } from "../services/repeaters";
import { onDeviceRadioConnected } from "../services/radio-device";
import { settleCommand, unsettledCommands } from "../services/settle";
import { edgeConnected, edgeDisconnected, radioLinkChanged } from "../notifications/alerts";
import { emit } from "../notifications/queue";
import { pendingRoute, recordCommandRoute } from "../services/routes";
import { edgeOfKey } from "./keys";

export const RADIO_TEST_DEADLINE_MS = 30_000;
const HELLO_TIMEOUT_MS = 10_000;
/** How long a command made while its edge connects may wait for the message that brings its secret. */
const SECRET_WAIT_MS = 3_000;
const MAX_HANDSHAKE_FAILURES = 20; // per IP per minute
const SWEEP_INTERVAL_MS = 5_000;
/** An edge that has said nothing for this long, and that no replica holds, is offline. */
const EDGE_LOST_MS = (PRESENCE_TTL_S + 30) * 1000;
/** The server gave up on a command it had sent. Its result is still taken if it comes. */
const NO_RESULT = "No result from the edge in time";
/** Kinds whose result matters however late: it says what the repeater holds now. */
const TAKEN_LATE = ["config.read", "config.apply", "enrol", "cli"] as const;

export interface GatewayDeps {
  db: Database;
  redis: Redis;
  /** A dedicated connection in subscriber mode. */
  subscriber: Redis;
  logger: Logger;
  instanceId?: string;
  /** Opens repeater passwords sealed by the web code (see secrets.ts). */
  sealKey?: SealKey;
}

/** A token bucket: `burst` at once, refilled at `perSecond`. */
interface Bucket {
  tokens: number;
  refilledAt: number;
  burst: number;
  perSecond: number;
}
const bucket = (burst: number, perSecond: number): Bucket => ({
  tokens: burst,
  refilledAt: Date.now(),
  burst,
  perSecond,
});

interface Connection {
  ws: WebSocket;
  edgeId: string;
  ownerId: string;
  connId: string;
  ip: string;
  alive: boolean;
  ready: boolean;
  protocolVersion: number;
  /** What it said about itself, if it runs on a radio. */
  device: EdgeDevice | null;
  frames: Bucket;
  /** Nodes reported, in messages of up to 500. */
  nodes: Bucket;
  nodesRefused: boolean;
  /**
   * Commands sent on this connection and not finished. One made while the edge connects is also among
   * those that waited for it, and must not go out again: without its secret it would be given up.
   */
  sent: Set<string>;
  /**
   * The edge's messages, handled one at a time in the order sent. A later message must not land
   * before an earlier one: a radio's "connected" status overwritten by the sync ack's "connecting"
   * left it shown as connecting while it was connected.
   */
  inbox: Promise<void>;
}

/** Frames an edge may send in a burst, and per second after that. Real edges send a few a second. */
export const MESSAGE_BURST = 300;
export const MESSAGES_PER_SECOND = 100;
/**
 * Nodes an edge may report at once, and per minute after that. A radio lists its contacts, a few
 * hundred at most, each time it connects, and one node per advert it hears.
 */
export const NODE_BURST = 20_000;
export const NODES_PER_MINUTE = 5_000;
/** Heard nodes kept for one radio. */
export const MAX_NODES_PER_RADIO = 1_000;

export interface Gateway {
  instanceId: string;
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void>;
  connectedEdges(): string[];
  close(): Promise<void>;
}

// Refresh the TTL only if this connection still owns the edge.
const REFRESH_IF_OWNER = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("expire", KEYS[1], ARGV[2]) else return 0 end`;
const DELETE_IF_OWNER = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;

/** server.ts has already reduced X-Forwarded-For to the trusted client address (client-ip.ts). */
function clientIp(req: IncomingMessage): string {
  const fwd = req.headers["x-forwarded-for"];
  const first = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(",")[0]?.trim();
  return first || req.socket.remoteAddress || "unknown";
}

function rejectUpgrade(socket: Duplex, status: number, text: string): void {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/** Why a device cannot take a command, by what it said it can do. Null: it can. */
function refusedByDevice(device: EdgeDevice, request: Payload<"cmd.request">): string | null {
  const { operations, target } = request;
  if (
    (target || operations.some((o) => o.kind === "discover")) &&
    !device.features.includes(DEVICE_FEATURES.nodes)
  )
    return "This device cannot reach other nodes for Atalaya. Its firmware may be too old, or its owner has turned that off (atalaya.nodes).";
  if (
    operations.length > device.maxOperations ||
    Buffer.byteLength(encode("cmd.request", request)) > device.maxFrameBytes
  )
    return "This device cannot take a command this large.";
  return null;
}

export function createGateway(deps: GatewayDeps): Gateway {
  const { db, redis, subscriber } = deps;
  const instanceId = deps.instanceId ?? randomUUID();
  const log = deps.logger.child({ component: "gateway", instanceId });
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false });
  const conns = new Map<string, Connection>();
  /** Disconnects still being written to Postgres and Redis. */
  const detaching = new Set<Promise<void>>();
  const ownerValue = (c: Connection) => `${instanceId}:${c.connId}`;

  const send = <T extends MessageType>(c: Connection, type: T, payload: Payload<T>, replyTo?: string) => {
    if (c.ws.readyState === WebSocket.OPEN) c.ws.send(encode(type, payload, replyTo));
  };
  const notify = (c: Connection, event: UserEvent) =>
    publishUserEvent(redis, c.ownerId, event).catch((err: Error) =>
      log.warn({ err: err.message }, "event publish failed"),
    );

  // ---- authentication -------------------------------------------------------------------

  async function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const ip = clientIp(req);
    try {
      const failures = Number(await redis.get(keys.handshakeFailures(ip))) || 0;
      if (failures >= MAX_HANDSHAKE_FAILURES) return rejectUpgrade(socket, 429, "Too Many Requests");
      const edge = await edgeOfKey(db, req.headers.authorization);
      if (!edge) {
        await redis
          .multi()
          .incr(keys.handshakeFailures(ip))
          .expire(keys.handshakeFailures(ip), 60, "NX")
          .exec();
        log.info({ ip }, "edge handshake rejected");
        return rejectUpgrade(socket, 401, "Unauthorized");
      }
      wss.handleUpgrade(req, socket, head, (ws) => void attach(ws, edge.id, edge.ownerId, ip));
    } catch (err) {
      log.error({ err: (err as Error).message }, "edge handshake failed");
      rejectUpgrade(socket, 503, "Service Unavailable");
    }
  }

  // ---- connection lifecycle -------------------------------------------------------------

  async function attach(ws: WebSocket, edgeId: string, ownerId: string, ip: string) {
    const c: Connection = {
      ws,
      edgeId,
      ownerId,
      connId: randomUUID(),
      ip,
      alive: true,
      ready: false,
      protocolVersion: 0,
      device: null,
      frames: bucket(MESSAGE_BURST, MESSAGES_PER_SECOND),
      nodes: bucket(NODE_BURST, NODES_PER_MINUTE / 60),
      nodesRefused: false,
      sent: new Set(),
      inbox: Promise.resolve(),
    };
    // Listeners first, so no frame is missed while presence is being recorded.
    const helloTimer = setTimeout(() => {
      if (!c.ready) ws.close(CloseCode.ProtocolError, "hello expected");
    }, HELLO_TIMEOUT_MS);
    ws.on("pong", () => (c.alive = true));
    ws.on("message", (data, isBinary) => {
      c.alive = true;
      if (!take(c.frames)) {
        if (ws.readyState === WebSocket.OPEN) {
          log.warn({ edgeId }, "edge sent too many messages; closing");
          ws.close(CloseCode.TooManyMessages, "too many messages");
        }
        return;
      }
      if (isBinary) return void ws.close(CloseCode.ProtocolError, "binary frames are not supported");
      let msg: Message;
      try {
        msg = decodeFromEdge(data as Buffer);
      } catch (err) {
        log.warn({ edgeId, err: (err as Error).message }, "protocol error");
        return void ws.close(CloseCode.ProtocolError, (err as ProtocolError).message.slice(0, 120));
      }
      c.inbox = c.inbox.then(() =>
        handleMessage(c, msg)
          .then(() => {
            // Not after a failure: the edge sends it again on its next connection.
            if (CONFIRMED.includes(msg.type) && c.protocolVersion >= RECEIVED_PROTOCOL_VERSION)
              send(c, "received", { id: msg.id });
          })
          .catch((err: Error) =>
            log.error({ edgeId, type: msg.type, err: err.message }, "message handling failed"),
          ),
      );
    });
    ws.on("close", (code) => {
      clearTimeout(helloTimer);
      const leaving = detach(c, code)
        .catch((err: Error) => log.error({ edgeId, err: err.message }, "could not record the disconnect"))
        .finally(() => detaching.delete(leaving));
      detaching.add(leaving);
    });
    ws.on("error", (err) => log.warn({ edgeId, err: err.message }, "socket error"));

    const previous = conns.get(edgeId);
    conns.set(edgeId, c);
    // One socket per key: the newest wins, here and on other replicas.
    if (previous) previous.ws.close(CloseCode.Replaced, "replaced by a newer connection");
    await redis.set(keys.edgeOwner(edgeId), ownerValue(c), "EX", PRESENCE_TTL_S);
    if (ws.readyState !== WebSocket.OPEN) {
      // Closed while presence was being written: undo it.
      await redis.eval(DELETE_IF_OWNER, 1, keys.edgeOwner(edgeId), ownerValue(c)).catch(() => 0);
      return;
    }
    await redis.publish(
      channels.control,
      JSON.stringify({
        type: "kick",
        edgeId,
        reason: "replaced",
        keep: ownerValue(c),
      } satisfies ControlMessage),
    );
    log.info({ edgeId, ip, connId: c.connId }, "edge connected");
  }

  async function detach(c: Connection, code: number) {
    if (conns.get(c.edgeId) === c) conns.delete(c.edgeId);
    const released = await redis
      .eval(DELETE_IF_OWNER, 1, keys.edgeOwner(c.edgeId), ownerValue(c))
      .catch(() => 0);
    log.info({ edgeId: c.edgeId, code, connId: c.connId }, "edge disconnected");
    if (released === 1) {
      // No newer connection took over: the edge is offline and so are its radio links.
      await db.update(edges).set({ status: "offline", lastSeenAt: new Date() }).where(eq(edges.id, c.edgeId));
      await edgeGone(c.edgeId, c.ownerId, new Date());
    }
  }

  /** After the edge is marked offline: its radios are unreachable, and its owner may want to know. */
  async function edgeGone(edgeId: string, ownerId: string, at: Date) {
    await db
      .update(radios)
      .set({ linkStatus: "disconnected", linkError: null, linkChangedAt: new Date() })
      .where(and(eq(radios.edgeId, edgeId), ne(radios.linkStatus, "disconnected")));
    void publishUserEvent(redis, ownerId, { kind: "edge", id: edgeId }).catch(() => undefined);
    void edgeDisconnected({ db, redis, logger: log }, edgeId, at).catch((err: Error) =>
      log.warn({ edgeId, err: err.message }, "could not schedule the offline check"),
    );
  }

  /**
   * Edges whose replica went away without saying so (a crash) stay "online" in the database, which
   * is what the alerts read. The replica holding an edge refreshes both its key and `last_seen_at`.
   */
  async function markLostEdges() {
    const before = new Date(Date.now() - EDGE_LOST_MS);
    const stale = await db
      .select({ id: edges.id })
      .from(edges)
      .where(and(eq(edges.status, "online"), lt(edges.lastSeenAt, before)));
    if (!stale.length) return;
    const owners = await redis.mget(stale.map((e) => keys.edgeOwner(e.id)));
    const lost = stale.filter((_, i) => !owners[i]).map((e) => e.id);
    if (!lost.length) return;
    // Checked again in the update: the edge may just have come back, or another replica been here.
    const marked = await db
      .update(edges)
      .set({ status: "offline" })
      .where(and(inArray(edges.id, lost), eq(edges.status, "online"), lt(edges.lastSeenAt, before)))
      .returning({ id: edges.id, ownerId: edges.ownerId, lastSeenAt: edges.lastSeenAt });
    for (const e of marked) {
      log.warn({ edgeId: e.id }, "edge lost without a disconnect; marked offline");
      await edgeGone(e.id, e.ownerId, e.lastSeenAt ?? new Date());
    }
  }

  // ---- messages from the edge -----------------------------------------------------------

  function take(b: Bucket, n = 1): boolean {
    const now = Date.now();
    b.tokens = Math.min(b.burst, b.tokens + ((now - b.refilledAt) / 1000) * b.perSecond);
    b.refilledAt = now;
    if (b.tokens < n) return false;
    b.tokens -= n;
    return true;
  }

  const changed = { id: commands.id, repeaterId: commands.repeaterId };
  function commandChanged(c: Connection, rows: { id: string; repeaterId: string | null }[]) {
    for (const r of rows) void notify(c, { kind: "command", ...r, edgeId: c.edgeId });
  }

  async function handleMessage(c: Connection, msg: Message) {
    if (msg.type === "ping") return send(c, "pong", {}, msg.id);
    if (msg.type === "pong") return;
    if (msg.type === "hello") {
      // One hello per connection: each one re-sends the radio set and replays pending commands.
      if (c.ready) return void c.ws.close(CloseCode.ProtocolError, "hello already received");
      return onHello(c, msg.payload);
    }
    if (!c.ready) return void c.ws.close(CloseCode.ProtocolError, "hello expected");

    switch (msg.type) {
      case "edge.inventory":
        await db.update(edges).set({ inventory: msg.payload.serialPorts }).where(eq(edges.id, c.edgeId));
        return void notify(c, { kind: "edge", id: c.edgeId });
      case "radio.test.result":
        return onTestResult(c, msg.payload);
      case "radio.sync.ack":
        return onSyncAck(c, msg.payload);
      case "radio.status":
        return onRadioStatus(c, msg.payload);
      case "cmd.ack":
        return commandChanged(
          c,
          await db
            .update(commands)
            .set({ status: "acked", ackedAt: new Date() })
            .where(
              and(
                eq(commands.id, msg.payload.commandId),
                eq(commands.edgeId, c.edgeId),
                inArray(commands.status, ["queued", "sent"]),
              ),
            )
            .returning(changed),
        );
      case "cmd.progress": {
        const [progress] = await redactResults(c, msg.payload.commandId, [msg.payload.result]);
        const { index } = msg.payload.result;
        // One entry per step the command has, however often the edge reports it.
        const others = sql`(
          SELECT coalesce(jsonb_agg(p), '[]'::jsonb)
          FROM jsonb_array_elements(coalesce(${commands.result}->'progress', '[]'::jsonb)) p
          WHERE (p->>'index')::int <> ${index}
        )`;
        const updated = await db
          .update(commands)
          .set({
            result: sql`jsonb_set(coalesce(${commands.result}, '{}'::jsonb), '{progress}', ${others} || ${JSON.stringify([progress])}::jsonb)`,
          })
          .where(
            and(
              eq(commands.id, msg.payload.commandId),
              eq(commands.edgeId, c.edgeId),
              inArray(commands.status, ["sent", "acked"]),
              sql`jsonb_array_length(${commands.operations}) > ${index}`,
            ),
          )
          .returning(changed);
        return commandChanged(c, updated);
      }
      case "cmd.result":
        c.sent.delete(msg.payload.commandId);
        return onCommandResult(c, msg.payload);
      case "node.discovered":
        return upsertNodes(c, msg.payload.radioId, msg.payload.nodes);
      case "node.advert":
        return upsertNodes(c, msg.payload.radioId, [msg.payload.node]);
      case "credential.status":
        return onTrustReport(db, redis, c.edgeId, msg.payload);
      case "observer.status": {
        const updated = await db
          .update(radios)
          .set({ observerStatus: msg.payload.brokers })
          .where(and(eq(radios.id, msg.payload.radioId), eq(radios.edgeId, c.edgeId)))
          .returning({ id: radios.id });
        if (updated.length) void notify(c, { kind: "radio", id: msg.payload.radioId, edgeId: c.edgeId });
        return;
      }
    }
  }

  async function onHello(c: Connection, hello: Payload<"hello">) {
    if (hello.protocolVersion < MIN_PROTOCOL_VERSION || hello.protocolVersion > PROTOCOL_VERSION) {
      log.warn({ edgeId: c.edgeId, version: hello.protocolVersion }, "unsupported protocol version");
      c.ws.close(
        CloseCode.UnsupportedVersion,
        `protocol ${hello.protocolVersion} unsupported; upgrade the ${hello.protocolVersion > PROTOCOL_VERSION ? "server" : "edge"}`,
      );
      // The edge seldom tries again: its page says why it stays offline.
      await db
        .update(edges)
        .set({
          agentVersion: hello.agentVersion,
          protocolVersion: hello.protocolVersion,
          edgeRevision: hello.edgeRevision ?? null,
          device: hello.device ?? null,
        })
        .where(eq(edges.id, c.edgeId));
      return void notify(c, { kind: "edge", id: c.edgeId });
    }
    const [edge] = await db
      .update(edges)
      .set({
        status: "online",
        agentVersion: hello.agentVersion,
        protocolVersion: hello.protocolVersion,
        // Cleared when an older edge takes the key over.
        edgeRevision: hello.edgeRevision ?? null,
        device: hello.device ?? null,
        inventory: hello.serialPorts,
        lastSeenAt: new Date(),
      })
      .where(eq(edges.id, c.edgeId))
      .returning();
    if (!edge) return void c.ws.close(CloseCode.Revoked, "unknown edge");
    c.protocolVersion = hello.protocolVersion;
    c.device = hello.device ?? null;
    // Before the first sync, so that it has the radio in it.
    if (hello.device) {
      const radio = await onDeviceHello(db, edge, hello.device);
      if (radio?.state !== "attached")
        log.info({ edgeId: c.edgeId, state: radio?.state }, "device's radio not attached");
    }
    c.ready = true;
    void edgeConnected({ db, redis, logger: log }, c.edgeId).catch((err: Error) =>
      log.warn({ edgeId: c.edgeId, err: err.message }, "could not clear the offline alert"),
    );
    send(c, "welcome", {
      edgeId: c.edgeId,
      heartbeatMs: HEARTBEAT_INTERVAL_MS,
      maxFrameBytes: MAX_FRAME_BYTES,
    });
    await sendSync(c);
    await replayCommands(c);
    void notify(c, { kind: "edge", id: c.edgeId });
  }

  async function onTestResult(c: Connection, r: Payload<"radio.test.result">) {
    const [radio] = await db
      .select()
      .from(radios)
      .where(
        and(
          eq(radios.id, r.radioId),
          eq(radios.edgeId, c.edgeId),
          eq(radios.lastTestId, r.testId),
          eq(radios.status, "testing"),
        ),
      )
      .limit(1);
    if (!radio) return; // stale, timed out or not this edge's radio
    const now = new Date();
    if (!r.ok) {
      await db
        .update(radios)
        .set({ status: "test_failed", lastTestError: `${r.step}: ${r.error}`, lastTestedAt: now })
        .where(eq(radios.id, radio.id));
    } else {
      const { publicKey } = r.info;
      // A radio whose identity is already known must keep it: its repeaters trust that key.
      let error: string | null = null;
      if (radio.selfPublicKey && radio.selfPublicKey !== publicKey) {
        error =
          "This is a different radio (its public key changed). Repeaters trust the original radio's key.";
      } else {
        const [dupe] = await db
          .select({ name: radios.name })
          .from(radios)
          .where(
            and(
              eq(radios.ownerId, radio.ownerId),
              eq(radios.technology, radio.technology),
              eq(radios.selfPublicKey, publicKey),
              ne(radios.id, radio.id),
            ),
          )
          .limit(1);
        if (dupe) error = `This radio is already registered as "${dupe.name}".`;
      }
      await db
        .update(radios)
        .set(
          error
            ? { status: "test_failed", lastTestError: error, selfInfo: r.info, lastTestedAt: now }
            : {
                status: "tested",
                lastTestError: null,
                selfPublicKey: publicKey,
                selfInfo: r.info,
                lastTestedAt: now,
              },
        )
        .where(eq(radios.id, radio.id));
    }
    void notify(c, { kind: "radio", id: radio.id, edgeId: c.edgeId });
  }

  async function onSyncAck(c: Connection, ack: Payload<"radio.sync.ack">) {
    await db
      .update(edges)
      .set({ radioSetAppliedVersion: sql`least(${ack.version}, ${edges.radioSetVersion})` })
      .where(eq(edges.id, c.edgeId));
    for (const r of ack.radios) await setLink(c, r.radioId, r.state, r.error);
    void notify(c, { kind: "edge", id: c.edgeId });
  }

  async function onRadioStatus(c: Connection, s: Payload<"radio.status">) {
    await setLink(c, s.radioId, s.state, s.error);
    // On connect the edge reports the radio afresh, with its contact settings. Keep it if it is
    // the radio that was tested.
    if (s.state === "connected" && s.info)
      await db
        .update(radios)
        .set({ selfInfo: s.info })
        .where(
          and(
            eq(radios.id, s.radioId),
            eq(radios.edgeId, c.edgeId),
            eq(radios.selfPublicKey, s.info.publicKey),
          ),
        );
    void notify(c, { kind: "radio", id: s.radioId, edgeId: c.edgeId });
    if (s.info?.update?.version) void tellOfUpdate(c, s.radioId, s.info.update);
    if (s.state === "connected" && (c.device || s.info?.cli))
      void onDeviceRadioConnected(db, redis, s.radioId).catch((err: Error) =>
        log.warn({ radioId: s.radioId, err: err.message }, "could not read the radio's settings"),
      );
  }

  /** The device found newer firmware. It says so on each connection; its owner hears once. */
  async function tellOfUpdate(c: Connection, radioId: string, { version, cable }: FirmwareUpdate) {
    try {
      const [radio] = await db
        .select({ name: radios.name, selfInfo: radios.selfInfo })
        .from(radios)
        .where(and(eq(radios.id, radioId), eq(radios.edgeId, c.edgeId)));
      if (!radio) return;
      const firmware = (radio.selfInfo as RadioInfo | null)?.firmware;
      await emit(
        redis,
        {
          event: "radio.update_available",
          resource: { type: "radio", id: radioId },
          details: {
            radioName: radio.name,
            edgeId: c.edgeId,
            version: version!,
            cable: !!cable,
            ...(firmware ? { firmware } : {}),
          },
          dedupKey: `radio.update_available:radio:${radioId}:${version}`,
        },
        log,
      );
    } catch (err) {
      log.warn({ radioId, err: (err as Error).message }, "could not tell of newer firmware");
    }
  }

  async function setLink(
    c: Connection,
    radioId: string,
    state: Payload<"radio.status">["state"],
    error?: string,
  ) {
    const now = new Date();
    await db
      .update(radios)
      .set({
        linkStatus: state,
        linkError: error ?? null,
        linkChangedAt: now,
        ...(state === "connected" ? { lastConnectedAt: now } : {}),
      })
      .where(and(eq(radios.id, radioId), eq(radios.edgeId, c.edgeId)));
    void radioLinkChanged({ db, redis, logger: log }, radioId, state === "connected", now).catch(
      (err: Error) => log.warn({ radioId, err: err.message }, "could not track the radio's link"),
    );
  }

  /** Hides secrets in replies (a password read back or echoed) before anything is stored. */
  async function redactResults(c: Connection, commandId: string, results: OperationResult[]) {
    const [cmd] = await db
      .select({ operations: commands.operations, technology: radios.technology })
      .from(commands)
      .innerJoin(radios, eq(radios.id, commands.radioId))
      .where(and(eq(commands.id, commandId), eq(commands.edgeId, c.edgeId)))
      .limit(1);
    if (!cmd) return results;
    const driver = definitions.get(cmd.technology);
    const ops = (cmd.operations ?? []) as Parameters<typeof driver.redactResult>[0][];
    return results.map((r) => driver.redactResult(ops[r.index], r));
  }

  /** A command's own error repeats that of the step that failed it, so it is redacted like it. */
  function shownError(r: Payload<"cmd.result">, redacted: OperationResult[]): string | null {
    if (r.error === undefined) return null;
    const step = r.results.findIndex((x) => !x.ok && x.error === r.error);
    return (step < 0 ? r.error : redacted[step]!.error) ?? null;
  }

  /** Counts finished commands and how long they took, from queued to finished. */
  async function recordFinished(ids: string[]) {
    if (!ids.length) return;
    const rows = await db
      .select({
        kind: commands.kind,
        status: commands.status,
        queuedAt: commands.queuedAt,
        completedAt: commands.completedAt,
      })
      .from(commands)
      .where(inArray(commands.id, ids));
    for (const r of rows) {
      const attrs = { kind: r.kind, status: r.status };
      instruments.commandsCompleted.add(1, attrs);
      if (r.completedAt)
        instruments.commandDuration.record(r.completedAt.getTime() - r.queuedAt.getTime(), attrs);
    }
  }

  async function onCommandResult(c: Connection, r: Payload<"cmd.result">) {
    await withSpan(
      "command.result",
      { "atalaya.command_id": r.commandId, "atalaya.edge_id": c.edgeId, "atalaya.command_status": r.status },
      () => handleCommandResult(c, r),
      { parent: await traceOf(redis, r.commandId), kind: SpanKind.CONSUMER },
    );
    await forgetTrace(redis, r.commandId);
  }

  async function handleCommandResult(c: Connection, r: Payload<"cmd.result">) {
    const results = await redactResults(c, r.commandId, r.results);
    // Results are accepted only for commands issued to this edge.
    const updated = await db
      .update(commands)
      .set({
        status: r.status,
        completedAt: new Date(),
        result: sql`coalesce(${commands.result}, '{}'::jsonb) || ${JSON.stringify({ results })}::jsonb`,
        error: shownError(r, results),
      })
      .where(
        and(
          eq(commands.id, r.commandId),
          eq(commands.edgeId, c.edgeId),
          inArray(commands.status, ["queued", "sent", "acked"]),
        ),
      )
      .returning(changed);
    if (!updated.length && !(await takeLate(c, r, results))) return;
    commandChanged(
      c,
      updated.length ? updated : await db.select(changed).from(commands).where(eq(commands.id, r.commandId)),
    );
    // Numbers and the route: neither may keep the follow-up from running.
    if (updated.length)
      await recordFinished([r.commandId]).catch((err: Error) =>
        log.warn({ commandId: r.commandId, err: err.message }, "could not count the command"),
      );
    await recordCommandRoute(db, redis, r).catch((err: Error) =>
      log.error({ commandId: r.commandId, err: err.message }, "could not record the route"),
    );
    await settle(r.commandId);
  }

  /**
   * A result for a command this server had given up on, such as one kept in the edge's outbox while
   * the link was down. It replaces the timeout, once. Returns whether it was taken.
   */
  async function takeLate(c: Connection, r: Payload<"cmd.result">, results: OperationResult[]) {
    const taken = await db
      .update(commands)
      .set({
        status: r.status,
        completedAt: new Date(),
        settledAt: null,
        result: sql`coalesce(${commands.result}, '{}'::jsonb) || ${JSON.stringify({ results, late: true })}::jsonb`,
        error: shownError(r, results),
      })
      .where(
        and(
          eq(commands.id, r.commandId),
          eq(commands.edgeId, c.edgeId),
          eq(commands.status, "timeout"),
          eq(commands.error, NO_RESULT),
          inArray(commands.kind, [...TAKEN_LATE]),
        ),
      )
      .returning({ id: commands.id });
    if (taken.length) log.info({ commandId: r.commandId, status: r.status }, "took a late result");
    return taken.length > 0;
  }

  /** Runs a finished command's follow-up. A failure is logged; the sweeper tries again. */
  async function settle(commandId: string) {
    await settleCommand(db, redis, commandId).catch((err: Error) =>
      log.error({ commandId, err: err.message }, "a command's follow-up failed; it will be tried again"),
    );
  }

  async function upsertNodes(c: Connection, radioId: string, reported: DiscoveredNode[]) {
    // One statement cannot write the same row twice: the last word on a node counts.
    const nodes = [...new Map(reported.map((n) => [n.publicKey, n])).values()];
    if (!take(c.nodes, nodes.length)) {
      if (!c.nodesRefused) log.warn({ edgeId: c.edgeId }, "edge reports too many nodes; ignoring some");
      c.nodesRefused = true;
      return;
    }
    const [radio] = await db
      .select({ id: radios.id })
      .from(radios)
      .where(and(eq(radios.id, radioId), eq(radios.edgeId, c.edgeId)))
      .limit(1);
    if (!radio || nodes.length === 0) return;
    await db
      .insert(discoveredNodes)
      .values(
        nodes.map((n) => ({
          radioId,
          publicKey: n.publicKey,
          name: n.name,
          nodeType: n.type,
          lastAdvertAt: n.lastAdvertAt ? new Date(n.lastAdvertAt) : null,
          details: { lat: n.lat, lon: n.lon, rssi: n.rssi, snr: n.snr },
          updatedAt: new Date(),
        })),
      )
      .onConflictDoUpdate({
        target: [discoveredNodes.radioId, discoveredNodes.publicKey],
        set: {
          name: sql`excluded.name`,
          nodeType: sql`excluded.node_type`,
          lastAdvertAt: sql`coalesce(excluded.last_advert_at, ${discoveredNodes.lastAdvertAt})`,
          details: sql`excluded.details`,
          updatedAt: sql`excluded.updated_at`,
        },
      });
    // Past the most a radio may have, those heard longest ago go; never one that was added.
    await db.execute(sql`
      DELETE FROM ${discoveredNodes} WHERE radio_id = ${radioId} AND public_key IN (
        SELECT d.public_key FROM ${discoveredNodes} d
        WHERE d.radio_id = ${radioId} AND NOT EXISTS (
          SELECT 1 FROM ${repeaters} r WHERE r.radio_id = d.radio_id AND r.public_key = d.public_key
        )
        ORDER BY d.last_advert_at DESC NULLS LAST, d.updated_at DESC
        OFFSET ${MAX_NODES_PER_RADIO}
      )`);
    // An advert is the repeater's own word that it is alive.
    const managed: string[] = [];
    for (const n of nodes.filter((x) => x.lastAdvertAt)) {
      const heard = await db
        .update(repeaters)
        .set({ lastSeenAt: sql`greatest(${repeaters.lastSeenAt}, ${new Date(n.lastAdvertAt!)})` })
        .where(and(eq(repeaters.radioId, radioId), eq(repeaters.publicKey, n.publicKey)))
        .returning({ id: repeaters.id });
      managed.push(...heard.map((h) => h.id));
    }
    void notify(c, { kind: "heard", id: radioId, edgeId: c.edgeId, repeaterIds: managed });
  }

  // ---- messages to the edge -------------------------------------------------------------

  async function sendSync(c: Connection) {
    const [edge] = await db
      .select({ version: edges.radioSetVersion })
      .from(edges)
      .where(eq(edges.id, c.edgeId));
    const active = await db
      .select({
        id: radios.id,
        technology: radios.technology,
        transport: radios.transportConfig,
        publicKey: radios.selfPublicKey,
        settings: radios.settings,
      })
      .from(radios)
      .where(and(eq(radios.edgeId, c.edgeId), eq(radios.status, "active"), isNotNull(radios.selfPublicKey)));
    // Observers only for edges that know them; an older edge would ignore them anyway.
    const observers =
      c.protocolVersion >= OBSERVER_PROTOCOL_VERSION
        ? await observersForEdge(db, deps.sealKey, c.edgeId, c.device)
        : new Map<string, RadioObserver>();
    // A radio the edge cannot use stays out: an older edge refuses a transport it does not know.
    const usable: typeof active = [];
    for (const r of active) {
      const problem = radioProblem(c.device, {
        transport: (r.transport as TransportConfig).kind,
        publicKey: r.publicKey,
      });
      if (problem) await setLink(c, r.id, "error", problem);
      else usable.push(r);
    }
    const set: SyncedRadio[] = usable.map((r) => ({
      radioId: r.id,
      technology: r.technology,
      transport: r.transport as TransportConfig,
      publicKey: r.publicKey!,
      ...(Object.keys(r.settings).length ? { settings: r.settings as RadioSettings } : {}),
      ...(observers.has(r.id) ? { observer: observers.get(r.id)! } : {}),
    }));
    send(c, "radio.sync", { version: edge?.version ?? 0, radios: set });
  }

  async function failCommand(c: Connection, commandId: string, error: string) {
    commandChanged(
      c,
      await db
        .update(commands)
        .set({ status: "failed", completedAt: new Date(), error })
        .where(and(eq(commands.id, commandId), inArray(commands.status, ["queued", "sent", "acked"])))
        .returning(changed),
    );
    await settle(commandId);
  }

  /** `waited`: it is among the commands that waited for the edge, and may be on its way by itself too. */
  async function sendCommand(c: Connection, commandId: string, sealed?: SealedCommand, waited = false) {
    const [cmd] = await db
      .select()
      .from(commands)
      .where(
        and(
          eq(commands.id, commandId),
          eq(commands.edgeId, c.edgeId),
          inArray(commands.status, ["queued", "sent", "acked"]),
        ),
      )
      .limit(1);
    if (!cmd || !cmd.radioId) return;
    // Before anything is sent, a password above all: what is there now may be another device.
    const [radio] = await db
      .select({ transport: radios.transport, publicKey: radios.selfPublicKey })
      .from(radios)
      .where(eq(radios.id, cmd.radioId));
    if (c.sent.has(cmd.id)) return;
    const problem = radio && radioProblem(c.device, radio);
    if (problem) return failCommand(c, cmd.id, problem);
    const operations = sealed?.operations ?? (cmd.operations as Operation[]);
    if (cmd.attempts > 0 && !(await holdApplyLock(redis, cmd)))
      return failCommand(c, cmd.id, "Another settings change started in the meantime.");
    // A stored command with a redacted secret can only run with its sealed original.
    const redacted = !sealed?.operations && JSON.stringify(operations).includes(REDACTED);
    if (waited && cmd.status === "queued" && (redacted || cmd.kind === "enrol")) {
      // Just made: its secret comes with a message of its own. Given up below if that never arrives.
      const giveUp = () => {
        if (conns.get(c.edgeId) !== c) return;
        sendCommand(c, cmd.id).catch((err: Error) =>
          log.error(
            { commandId: cmd.id, err: err.message },
            "could not give up a command without its secret",
          ),
        );
      };
      return void setTimeout(giveUp, SECRET_WAIT_MS).unref();
    }
    if (redacted)
      return failCommand(c, cmd.id, "This command carried a secret and cannot be re-sent. Run it again.");
    if (cmd.kind === "enrol" && !sealed?.secret && cmd.status === "queued")
      return failCommand(c, cmd.id, "The admin password did not reach the edge. Enter it again.");
    // A route waiting for the next command: chosen after commands got no reply, or by someone.
    const route = cmd.repeaterId && cmd.targetPublicKey ? await pendingRoute(db, cmd.repeaterId) : undefined;
    // Again: it may have gone out while the route was looked up. Nothing is awaited from here to sending.
    if (c.sent.has(cmd.id)) return;
    const request: Payload<"cmd.request"> = {
      commandId: cmd.id,
      radioId: cmd.radioId,
      ...(cmd.targetPublicKey
        ? { target: { publicKey: cmd.targetPublicKey, ...(route ? { route } : {}) } }
        : {}),
      operations,
      priority: cmd.priority,
      timeoutMs: cmd.timeoutMs,
    };
    const refused = c.device && refusedByDevice(c.device, request);
    if (refused) return failCommand(c, cmd.id, refused);
    if (sealed?.secret) {
      if (c.protocolVersion < ENROL_PROTOCOL_VERSION)
        return failCommand(
          c,
          cmd.id,
          "This edge runs an older release that cannot enroll repeaters. Update it.",
        );
      // Just before the command, in memory on both ends; never stored or logged.
      send(c, "credential.set", { commandId: cmd.id, secret: sealed.secret });
    }
    c.sent.add(cmd.id);
    send(c, "cmd.request", request);
    await db
      .update(commands)
      .set({
        status: sql`case when ${commands.status} = 'queued' then 'sent'::command_status else ${commands.status} end`,
        sentAt: new Date(),
        attempts: sql`${commands.attempts} + 1`,
      })
      .where(eq(commands.id, cmd.id));
    commandChanged(c, [cmd]);
  }

  async function replayCommands(c: Connection) {
    const pending = await db
      .select({ id: commands.id })
      .from(commands)
      .where(
        and(
          eq(commands.edgeId, c.edgeId),
          inArray(commands.status, ["queued", "sent", "acked"]),
          sql`${commands.queuedAt} + make_interval(secs => ${commands.timeoutMs} / 1000.0) > now()`,
        ),
      )
      .orderBy(asc(commands.queuedAt));
    for (const { id } of pending) await sendCommand(c, id, undefined, true);
    if (pending.length) log.info({ edgeId: c.edgeId, count: pending.length }, "replayed pending commands");
  }

  async function sendRadioTest(c: Connection, radioId: string) {
    const [radio] = await db
      .select()
      .from(radios)
      .where(and(eq(radios.id, radioId), eq(radios.edgeId, c.edgeId), eq(radios.status, "testing")))
      .limit(1);
    if (!radio?.lastTestId) return;
    // The edge has changed since it was asked to: it may not even know the transport.
    if (transportProblem(c.device, radio.transport)) return;
    send(c, "radio.test", {
      testId: radio.lastTestId,
      radioId: radio.id,
      technology: radio.technology,
      transport: radio.transportConfig as TransportConfig,
    });
  }

  // ---- Redis: work for this replica and broadcasts ---------------------------------------

  const onBusMessage = (channel: string, raw: string) => {
    let msg: InstanceMessage | ControlMessage;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (channel === channels.control && msg.type === "kick") {
      const c = conns.get(msg.edgeId);
      if (!c || (msg.keep && msg.keep === ownerValue(c))) return;
      if (msg.reason === "replaced")
        return void c.ws.close(CloseCode.Replaced, "replaced by a newer connection");
      send(c, "edge.revoke", { reason: msg.reason });
      c.ws.close(CloseCode.Revoked, `key ${msg.reason}`);
      log.info({ edgeId: msg.edgeId, reason: msg.reason }, "edge kicked");
      return;
    }
    if (channel !== channels.instance(instanceId)) return;
    const run = async () => {
      if (msg.type === "command") {
        const [cmd] = await db
          .select({ edgeId: commands.edgeId })
          .from(commands)
          .where(eq(commands.id, msg.commandId));
        const c = cmd && conns.get(cmd.edgeId);
        let sealed: SealedCommand | undefined;
        if (msg.sealed) {
          if (!deps.sealKey) throw new Error("a sealed command arrived but this replica has no seal key");
          sealed = JSON.parse(unseal(deps.sealKey, msg.sealed, msg.commandId)) as SealedCommand;
        }
        if (c?.ready)
          await withSpan(
            "command.deliver",
            { "atalaya.command_id": msg.commandId, "atalaya.edge_id": c.edgeId },
            () => sendCommand(c, msg.commandId, sealed),
            { parent: await traceOf(redis, msg.commandId), kind: SpanKind.PRODUCER },
          );
      } else if (msg.type === "radio.test") {
        const [radio] = await db
          .select({ edgeId: radios.edgeId })
          .from(radios)
          .where(eq(radios.id, msg.radioId));
        const c = radio && conns.get(radio.edgeId);
        if (c?.ready) await sendRadioTest(c, msg.radioId);
      } else if (msg.type === "radio.sync") {
        const c = conns.get(msg.edgeId);
        if (c?.ready) await sendSync(c);
      }
    };
    run().catch((err: Error) =>
      // The type and ids only: a command message carries the sealed (encrypted) operations.
      log.error(
        { err: err.message, type: msg.type, ...("commandId" in msg ? { commandId: msg.commandId } : {}) },
        "bus message failed",
      ),
    );
  };
  subscriber.on("message", onBusMessage);
  const subscribed = subscriber.subscribe(channels.instance(instanceId), channels.control);

  // ---- timers -----------------------------------------------------------------------------

  const heartbeat = setInterval(() => {
    const ids: string[] = [];
    for (const c of conns.values()) {
      if (!c.alive) {
        c.ws.terminate();
        continue;
      }
      c.alive = false;
      c.ws.ping();
      ids.push(c.edgeId);
      redis
        .eval(REFRESH_IF_OWNER, 1, keys.edgeOwner(c.edgeId), ownerValue(c), String(PRESENCE_TTL_S))
        .then((ok) => {
          if (ok !== 1) c.ws.close(CloseCode.Replaced, "replaced by a newer connection");
        })
        .catch(() => undefined);
    }
    if (ids.length) {
      db.update(edges)
        .set({ lastSeenAt: new Date() })
        .where(inArray(edges.id, ids))
        .catch(() => undefined);
    }
  }, HEARTBEAT_INTERVAL_MS);

  const finished = {
    id: commands.id,
    edgeId: commands.edgeId,
    repeaterId: commands.repeaterId,
    requestedBy: commands.requestedBy,
  };

  async function sweepCommands() {
    const timedOut = [
      ...(await db
        .update(commands)
        .set({ status: "timeout", completedAt: new Date(), error: NO_RESULT })
        .where(
          and(
            inArray(commands.status, ["sent", "acked"]),
            sql`${commands.sentAt} + make_interval(secs => ${commands.timeoutMs} / 1000.0 + 10) < now()`,
          ),
        )
        .returning(finished)),
      // Never sent: the edge stayed away past the deadline, and a reconnect no longer replays it.
      ...(await db
        .update(commands)
        .set({
          status: "timeout",
          completedAt: new Date(),
          error: "The edge was offline, so this was not sent.",
        })
        .where(
          and(
            eq(commands.status, "queued"),
            sql`${commands.queuedAt} + make_interval(secs => ${commands.timeoutMs} / 1000.0 + 10) < now()`,
          ),
        )
        .returning(finished)),
    ];
    await recordFinished(timedOut.map((t) => t.id)).catch((err: Error) =>
      log.warn({ err: err.message }, "could not count the expired commands"),
    );
    // One at a time, and each on its own: a failure must not leave the others half done.
    for (const t of timedOut) {
      void forgetTrace(redis, t.id);
      if (t.requestedBy)
        void publishUserEvent(redis, t.requestedBy, {
          kind: "command",
          id: t.id,
          edgeId: t.edgeId,
          repeaterId: t.repeaterId,
        }).catch(() => undefined);
      await settle(t.id);
    }
    // Follow-ups that failed, or were cut short when a replica stopped.
    for (const id of await unsettledCommands(db)) await settle(id);
  }

  // Every replica sweeps; the updates are idempotent.
  let sweeping = false;
  const sweeper = setInterval(() => {
    if (sweeping) return;
    sweeping = true;
    const part = (name: string, work: () => Promise<void>) =>
      work().catch((err: Error) => log.warn({ err: err.message, part: name }, "sweep failed"));
    void Promise.all([
      part("commands", sweepCommands),
      part("edges", markLostEdges),
      part("radio tests", sweepTests),
    ]).finally(() => (sweeping = false));
  }, SWEEP_INTERVAL_MS);

  async function sweepTests() {
    const staleTests = await db
      .update(radios)
      .set({ status: "test_failed", lastTestError: "timeout: The edge did not answer the test in time" })
      .where(
        and(
          eq(radios.status, "testing"),
          lt(radios.lastTestedAt, new Date(Date.now() - RADIO_TEST_DEADLINE_MS)),
        ),
      )
      .returning({ id: radios.id, ownerId: radios.ownerId, edgeId: radios.edgeId });
    for (const t of staleTests)
      await publishUserEvent(redis, t.ownerId, { kind: "radio", id: t.id, edgeId: t.edgeId });
  }
  heartbeat.unref();
  sweeper.unref();

  observe("atalaya.edges.connected", "Edges connected to this replica", async () => conns.size);

  void subscribed.then(() => log.info("edge gateway ready"));

  return {
    instanceId,
    handleUpgrade,
    connectedEdges: () => [...conns.keys()],
    async close() {
      clearInterval(heartbeat);
      clearInterval(sweeper);
      subscriber.off("message", onBusMessage);
      await subscriber.unsubscribe(channels.instance(instanceId), channels.control).catch(() => undefined);
      // Tell edges to reconnect; the load balancer sends them to another replica.
      const closing = [...conns.values()].map(
        (c) =>
          new Promise<void>((resolve) => {
            c.ws.once("close", () => resolve());
            c.ws.close(CloseCode.ServiceRestart, "server restarting");
            setTimeout(() => {
              c.ws.terminate();
              resolve();
            }, 2000).unref();
          }),
      );
      await Promise.all(closing);
      // Presence is released before the caller closes Postgres and Redis.
      await Promise.all(detaching);
      wss.close();
    },
  };
}

// Edge WebSocket gateway. Runs in the custom server process (not in Next.js) and owns the sockets
// of the edges connected to this replica. Other replicas reach those edges through Redis.
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { commands, discoveredNodes, edges, radios, type Database } from "@atalaya/db";
import type { ProtocolError } from "@atalaya/protocol";
import {
  CloseCode,
  decodeFromEdge,
  encode,
  HEARTBEAT_INTERVAL_MS,
  MAX_FRAME_BYTES,
  MIN_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  type DiscoveredNode,
  type Message,
  type MessageType,
  type Operation,
  type Payload,
  type SyncedRadio,
  type TransportConfig,
} from "@atalaya/protocol";
import { and, asc, eq, inArray, isNotNull, isNull, lt, ne, sql } from "drizzle-orm";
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
import { edgeKeyMatches, parseEdgeKey } from "./keys";

export const RADIO_TEST_DEADLINE_MS = 30_000;
const HELLO_TIMEOUT_MS = 10_000;
const MAX_HANDSHAKE_FAILURES = 20; // per IP per minute
const SWEEP_INTERVAL_MS = 5_000;

export interface GatewayDeps {
  db: Database;
  redis: Redis;
  /** A dedicated connection in subscriber mode. */
  subscriber: Redis;
  logger: Logger;
  instanceId?: string;
}

interface Connection {
  ws: WebSocket;
  edgeId: string;
  ownerId: string;
  connId: string;
  ip: string;
  alive: boolean;
  ready: boolean;
}

export interface Gateway {
  instanceId: string;
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void>;
  connectedEdges(): string[];
  close(): Promise<void>;
}

// Refresh the TTL only if this connection still owns the edge.
const REFRESH_IF_OWNER = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("expire", KEYS[1], ARGV[2]) else return 0 end`;
const DELETE_IF_OWNER = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;

function clientIp(req: IncomingMessage): string {
  const fwd = req.headers["x-forwarded-for"];
  const first = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(",")[0]?.trim();
  return first || req.socket.remoteAddress || "unknown";
}

function rejectUpgrade(socket: Duplex, status: number, text: string): void {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

export function createGateway(deps: GatewayDeps): Gateway {
  const { db, redis, subscriber } = deps;
  const instanceId = deps.instanceId ?? randomUUID();
  const log = deps.logger.child({ component: "gateway", instanceId });
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false });
  const conns = new Map<string, Connection>();
  const ownerValue = (c: Connection) => `${instanceId}:${c.connId}`;

  const send = <T extends MessageType>(c: Connection, type: T, payload: Payload<T>, replyTo?: string) => {
    if (c.ws.readyState === WebSocket.OPEN) c.ws.send(encode(type, payload, replyTo));
  };
  const notify = (c: Connection, event: UserEvent) =>
    publishUserEvent(redis, c.ownerId, event).catch((err: Error) =>
      log.warn({ err: err.message }, "event publish failed"),
    );

  // ---- authentication -------------------------------------------------------------------

  async function authenticate(header: string | undefined) {
    const key = header?.startsWith("Bearer ") ? header.slice(7).trim() : undefined;
    const parsed = key ? parseEdgeKey(key) : null;
    if (!key || !parsed) return null;
    const [edge] = await db
      .select({ id: edges.id, ownerId: edges.ownerId, keyHash: edges.keyHash })
      .from(edges)
      .where(and(eq(edges.keyPrefix, parsed.prefix), isNull(edges.revokedAt)))
      .limit(1);
    return edge && edgeKeyMatches(key, edge.keyHash) ? edge : null;
  }

  async function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const ip = clientIp(req);
    try {
      const failures = Number(await redis.get(keys.handshakeFailures(ip))) || 0;
      if (failures >= MAX_HANDSHAKE_FAILURES) return rejectUpgrade(socket, 429, "Too Many Requests");
      const edge = await authenticate(req.headers.authorization);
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
    const c: Connection = { ws, edgeId, ownerId, connId: randomUUID(), ip, alive: true, ready: false };
    // Listeners first, so no frame is missed while presence is being recorded.
    const helloTimer = setTimeout(() => {
      if (!c.ready) ws.close(CloseCode.ProtocolError, "hello expected");
    }, HELLO_TIMEOUT_MS);
    ws.on("pong", () => (c.alive = true));
    ws.on("message", (data, isBinary) => {
      c.alive = true;
      if (isBinary) return void ws.close(CloseCode.ProtocolError, "binary frames are not supported");
      let msg: Message;
      try {
        msg = decodeFromEdge(data as Buffer);
      } catch (err) {
        log.warn({ edgeId, err: (err as Error).message }, "protocol error");
        return void ws.close(CloseCode.ProtocolError, (err as ProtocolError).message.slice(0, 120));
      }
      handleMessage(c, msg).catch((err: Error) =>
        log.error({ edgeId, type: msg.type, err: err.message }, "message handling failed"),
      );
    });
    ws.on("close", (code) => {
      clearTimeout(helloTimer);
      void detach(c, code);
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
      await db
        .update(radios)
        .set({ linkStatus: "disconnected", linkError: null, linkChangedAt: new Date() })
        .where(and(eq(radios.edgeId, c.edgeId), ne(radios.linkStatus, "disconnected")));
      void notify(c, { kind: "edge", id: c.edgeId });
    }
  }

  // ---- messages from the edge -----------------------------------------------------------

  async function handleMessage(c: Connection, msg: Message) {
    if (msg.type === "ping") return send(c, "pong", {}, msg.id);
    if (msg.type === "pong") return;
    if (msg.type === "hello") return onHello(c, msg.payload);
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
        await db
          .update(commands)
          .set({ status: "acked", ackedAt: new Date() })
          .where(
            and(
              eq(commands.id, msg.payload.commandId),
              eq(commands.edgeId, c.edgeId),
              inArray(commands.status, ["queued", "sent"]),
            ),
          );
        return void notify(c, { kind: "command", id: msg.payload.commandId, edgeId: c.edgeId });
      case "cmd.progress":
        await db
          .update(commands)
          .set({
            result: sql`jsonb_set(coalesce(${commands.result}, '{}'::jsonb), '{progress}', coalesce(${commands.result}->'progress', '[]'::jsonb) || ${JSON.stringify([msg.payload.result])}::jsonb)`,
          })
          .where(
            and(
              eq(commands.id, msg.payload.commandId),
              eq(commands.edgeId, c.edgeId),
              inArray(commands.status, ["sent", "acked"]),
            ),
          );
        return void notify(c, { kind: "command", id: msg.payload.commandId, edgeId: c.edgeId });
      case "cmd.result":
        return onCommandResult(c, msg.payload);
      case "node.discovered":
        return upsertNodes(c, msg.payload.radioId, msg.payload.nodes);
      case "node.advert":
        return upsertNodes(c, msg.payload.radioId, [msg.payload.node]);
    }
  }

  async function onHello(c: Connection, hello: Payload<"hello">) {
    if (hello.protocolVersion < MIN_PROTOCOL_VERSION || hello.protocolVersion > PROTOCOL_VERSION) {
      log.warn({ edgeId: c.edgeId, version: hello.protocolVersion }, "unsupported protocol version");
      return void c.ws.close(
        CloseCode.UnsupportedVersion,
        `protocol ${hello.protocolVersion} unsupported; upgrade the edge`,
      );
    }
    await db
      .update(edges)
      .set({
        status: "online",
        agentVersion: hello.agentVersion,
        protocolVersion: hello.protocolVersion,
        inventory: hello.serialPorts,
        lastSeenAt: new Date(),
      })
      .where(eq(edges.id, c.edgeId));
    c.ready = true;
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
    void notify(c, { kind: "radio", id: s.radioId, edgeId: c.edgeId });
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
  }

  async function onCommandResult(c: Connection, r: Payload<"cmd.result">) {
    // Results are accepted only for commands issued to this edge.
    await db
      .update(commands)
      .set({
        status: r.status,
        completedAt: new Date(),
        result: sql`coalesce(${commands.result}, '{}'::jsonb) || ${JSON.stringify({ results: r.results })}::jsonb`,
        error: r.error ?? null,
      })
      .where(
        and(
          eq(commands.id, r.commandId),
          eq(commands.edgeId, c.edgeId),
          inArray(commands.status, ["queued", "sent", "acked"]),
        ),
      );
    void notify(c, { kind: "command", id: r.commandId, edgeId: c.edgeId });
  }

  async function upsertNodes(c: Connection, radioId: string, nodes: DiscoveredNode[]) {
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
    void notify(c, { kind: "radio", id: radioId, edgeId: c.edgeId });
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
      })
      .from(radios)
      .where(and(eq(radios.edgeId, c.edgeId), eq(radios.status, "active"), isNotNull(radios.selfPublicKey)));
    const set: SyncedRadio[] = active.map((r) => ({
      radioId: r.id,
      technology: r.technology,
      transport: r.transport as TransportConfig,
      publicKey: r.publicKey!,
    }));
    send(c, "radio.sync", { version: edge?.version ?? 0, radios: set });
  }

  async function sendCommand(c: Connection, commandId: string) {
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
    send(c, "cmd.request", {
      commandId: cmd.id,
      radioId: cmd.radioId,
      ...(cmd.targetPublicKey ? { target: { publicKey: cmd.targetPublicKey } } : {}),
      operations: cmd.operations as Operation[],
      priority: cmd.priority,
      timeoutMs: cmd.timeoutMs,
    });
    await db
      .update(commands)
      .set({
        status: sql`case when ${commands.status} = 'queued' then 'sent'::command_status else ${commands.status} end`,
        sentAt: new Date(),
        attempts: sql`${commands.attempts} + 1`,
      })
      .where(eq(commands.id, cmd.id));
    void notify(c, { kind: "command", id: cmd.id, edgeId: c.edgeId });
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
    for (const { id } of pending) await sendCommand(c, id);
    if (pending.length) log.info({ edgeId: c.edgeId, count: pending.length }, "replayed pending commands");
  }

  async function sendRadioTest(c: Connection, radioId: string) {
    const [radio] = await db
      .select()
      .from(radios)
      .where(and(eq(radios.id, radioId), eq(radios.edgeId, c.edgeId), eq(radios.status, "testing")))
      .limit(1);
    if (!radio?.lastTestId) return;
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
        if (c?.ready) await sendCommand(c, msg.commandId);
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
    run().catch((err: Error) => log.error({ err: err.message, msg }, "bus message failed"));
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

  // Every replica sweeps; the updates are idempotent.
  const sweeper = setInterval(() => {
    void (async () => {
      const timedOut = await db
        .update(commands)
        .set({ status: "timeout", completedAt: new Date(), error: "No result from the edge in time" })
        .where(
          and(
            inArray(commands.status, ["sent", "acked"]),
            sql`${commands.sentAt} + make_interval(secs => ${commands.timeoutMs} / 1000.0 + 10) < now()`,
          ),
        )
        .returning({ id: commands.id, edgeId: commands.edgeId, requestedBy: commands.requestedBy });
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
      for (const t of timedOut) {
        if (t.requestedBy)
          await publishUserEvent(redis, t.requestedBy, { kind: "command", id: t.id, edgeId: t.edgeId });
      }
    })().catch((err: Error) => log.warn({ err: err.message }, "sweep failed"));
  }, SWEEP_INTERVAL_MS);
  heartbeat.unref();
  sweeper.unref();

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
      // Let detach() release presence before the caller closes Postgres and Redis.
      await new Promise((r) => setTimeout(r, 50));
      wss.close();
    },
  };
}

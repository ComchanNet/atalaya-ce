// The edge's single WebSocket to the server: hello/welcome, heartbeats, reconnects with backoff,
// and close codes that say whether to retry.
import {
  CloseCode,
  COMPUTER_EDGE_PROTOCOL_VERSION,
  decodeFromServer,
  encode,
  type Message,
  type MessageType,
  type Payload,
  type ServerToEdgeType,
} from "@atalaya/protocol";
import type { Logger } from "pino";
import WebSocket from "ws";
import { backoffDelay } from "./backoff";

export type ConnectionState = "connecting" | "ready" | "stopped" | "revoked" | "unsupported";

export interface ConnectionOptions {
  url: string;
  apiKey: string;
  agentVersion: string;
  logger: Logger;
  hello: () => Promise<Payload<"hello">>;
  onReady: (welcome: Payload<"welcome">) => void;
  onMessage: (msg: Message<ServerToEdgeType>) => void;
  /** The socket closed, whoever closed it. */
  onClosed?: () => void;
}

const REPLACED_RETRY_MS = 5 * 60_000;
const UNAUTHORIZED_RETRY_MS = 10 * 60_000;
/** The server has to be upgraded, or this edge, which restarts it. */
const UNSUPPORTED_RETRY_MS = 60 * 60_000;

export class ServerConnection {
  state: ConnectionState = "connecting";
  #ws: WebSocket | undefined;
  #attempt = 0;
  #timer: NodeJS.Timeout | undefined;
  #heartbeat: NodeJS.Timeout | undefined;
  #lastHeard = 0;
  #nextDelay: number | undefined;

  constructor(private readonly opts: ConnectionOptions) {}

  start(): void {
    this.#connect();
  }

  /** Sends a frame if the server link is ready. Returns false otherwise. */
  sendFrame(frame: string): boolean {
    if (this.state !== "ready" || this.#ws?.readyState !== WebSocket.OPEN) return false;
    this.#ws.send(frame);
    return true;
  }

  send<T extends MessageType>(type: T, payload: Payload<T>): boolean {
    return this.sendFrame(encode(type, payload));
  }

  /** Stops for good (revoked key or shutdown). */
  stop(state: "stopped" | "revoked" = "stopped"): Promise<void> {
    this.state = state;
    clearTimeout(this.#timer);
    clearInterval(this.#heartbeat);
    const ws = this.#ws;
    if (!ws || ws.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise((resolve) => {
      ws.once("close", () => resolve());
      ws.close(1001, "edge stopping");
      setTimeout(() => {
        ws.terminate();
        resolve();
      }, 3000).unref();
    });
  }

  #connect(): void {
    if (this.#stopped()) return;
    const { url, apiKey, agentVersion, logger } = this.opts;
    this.state = "connecting";
    this.#nextDelay = undefined;
    const ws = new WebSocket(url, {
      headers: { authorization: `Bearer ${apiKey}`, "user-agent": `atalaya-edge/${agentVersion}` },
      handshakeTimeout: 15_000,
      maxPayload: 1024 * 1024,
    });
    this.#ws = ws;

    ws.on("open", async () => {
      this.#lastHeard = Date.now();
      ws.send(encode("hello", await this.opts.hello()));
    });
    ws.on("message", (data) => {
      this.#lastHeard = Date.now();
      let msg: Message<ServerToEdgeType>;
      try {
        msg = decodeFromServer(data as Buffer);
      } catch (err) {
        logger.warn({ err: (err as Error).message }, "ignored an invalid message from the server");
        return;
      }
      if (msg.type === "welcome") {
        this.state = "ready";
        this.#attempt = 0;
        logger.info({ edgeId: msg.payload.edgeId }, "connected to server");
        this.#startHeartbeat(msg.payload.heartbeatMs);
        this.opts.onReady(msg.payload);
        return;
      }
      if (msg.type === "ping") return void ws.send(encode("pong", {}));
      if (msg.type === "pong") return;
      this.opts.onMessage(msg);
    });
    ws.on("unexpected-response", (_req, res) => {
      const status = res.statusCode ?? 0;
      if (status === 401 || status === 403) {
        logger.error(
          { status },
          "the server rejected the API key (revoked or rotated?). Will retry in 10 minutes.",
        );
        this.#nextDelay = UNAUTHORIZED_RETRY_MS;
      } else if (status === 429) {
        logger.warn("too many failed handshakes from this address; backing off");
        this.#nextDelay = 60_000;
      } else {
        logger.warn({ status }, "connection refused");
      }
      ws.terminate();
    });
    ws.on("error", (err) => logger.warn({ err: err.message }, "connection error"));
    ws.on("close", (code, reasonBuf) => {
      clearInterval(this.#heartbeat);
      this.opts.onClosed?.();
      const reason = reasonBuf.toString();
      if (code === CloseCode.Revoked) {
        this.state = "revoked";
        logger.error({ reason }, "this edge's key was revoked or rotated. Stopping; restart with a new key.");
        return;
      }
      if (code === CloseCode.UnsupportedVersion) {
        if (this.#stopped()) return;
        // Kept until the next try, so that the health check says it.
        this.state = "unsupported";
        logger.error(
          { reason, protocol: COMPUTER_EDGE_PROTOCOL_VERSION },
          "the server and this edge are of versions that do not work together. Upgrade the older one: Connected radios says which. Retrying in an hour.",
        );
        this.#timer = setTimeout(() => this.#connect(), UNSUPPORTED_RETRY_MS);
        return;
      }
      if (code === CloseCode.Replaced) {
        logger.warn(
          "another edge connected with this key. Two edges must not share a key. Retrying in 5 minutes.",
        );
        this.#nextDelay = REPLACED_RETRY_MS;
      }
      if (this.#stopped()) return;
      this.state = "connecting";
      const wait =
        this.#nextDelay ??
        (code === CloseCode.ServiceRestart ? backoffDelay(0) : backoffDelay(this.#attempt++));
      logger.info({ code, reason, retryInMs: wait }, "disconnected from server; will retry");
      this.#timer = setTimeout(() => this.#connect(), wait);
    });
  }

  #startHeartbeat(intervalMs: number) {
    clearInterval(this.#heartbeat);
    this.#heartbeat = setInterval(() => {
      const ws = this.#ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      if (Date.now() - this.#lastHeard > intervalMs * 2 + 10_000) {
        this.opts.logger.warn("server stopped answering; reconnecting");
        ws.terminate();
        return;
      }
      ws.send(encode("ping", {}));
    }, intervalMs);
    this.#heartbeat.unref();
  }

  #stopped(): boolean {
    return this.state === "stopped" || this.state === "revoked";
  }
}

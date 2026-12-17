import { EventEmitter } from "node:events";
import WebSocket from "ws";
import type { Logger } from "pino";
import { backoffDelay } from "./backoff";

export interface GatewayClientOptions {
  url: string;
  apiKey: string;
  agentVersion: string;
  logger: Logger;
}

/**
 * Keeps one WebSocket open to the server, reconnecting with backoff. The message protocol
 * (hello/welcome, radio sync, commands) is added in milestone 1.
 */
export class GatewayClient extends EventEmitter {
  #ws: WebSocket | undefined;
  #attempt = 0;
  #timer: NodeJS.Timeout | undefined;
  #stopped = false;

  constructor(private readonly opts: GatewayClientOptions) {
    super();
  }

  start(): void {
    this.#connect();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    clearTimeout(this.#timer);
    const ws = this.#ws;
    if (!ws || ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      ws.once("close", () => resolve());
      ws.close(1001, "edge shutting down");
      setTimeout(() => {
        ws.terminate();
        resolve();
      }, 3000).unref();
    });
  }

  #connect(): void {
    const { url, apiKey, agentVersion, logger } = this.opts;
    logger.debug({ url, attempt: this.#attempt }, "connecting to server");
    const ws = new WebSocket(url, {
      headers: { authorization: `Bearer ${apiKey}`, "user-agent": `atalaya-edge/${agentVersion}` },
      handshakeTimeout: 15_000,
      maxPayload: 1024 * 1024,
    });
    this.#ws = ws;

    ws.on("open", () => {
      this.#attempt = 0;
      logger.info({ url }, "connected to server");
      this.emit("open");
    });
    ws.on("unexpected-response", (_req, res) => {
      const status = res.statusCode ?? 0;
      const reason =
        status === 401 || status === 403
          ? "the server rejected the API key"
          : status === 503
            ? "the server does not accept edge connections yet"
            : `unexpected HTTP ${status}`;
      logger.warn({ status }, `connection refused: ${reason}`);
      ws.terminate();
    });
    ws.on("error", (err) => logger.warn({ err: err.message }, "connection error"));
    ws.on("close", (code) => {
      this.emit("close", code);
      if (this.#stopped) return;
      const delay = backoffDelay(this.#attempt++);
      logger.info({ code, retryInMs: delay }, "disconnected; will retry");
      this.#timer = setTimeout(() => this.#connect(), delay);
    });
  }
}

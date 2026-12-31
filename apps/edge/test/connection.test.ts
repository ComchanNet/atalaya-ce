import type { AddressInfo } from "node:net";
import {
  CloseCode,
  COMPUTER_EDGE_PROTOCOL_VERSION,
  encode,
  PROTOCOL_VERSION,
  RECEIVED_PROTOCOL_VERSION,
} from "@atalaya/protocol";
import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { ServerConnection } from "../src/connection";

afterEach(() => vi.restoreAllMocks());

describe("an edge and a server of versions that do not work together", () => {
  it("says no newer protocol than an edge on a computer uses", () => {
    expect(COMPUTER_EDGE_PROTOCOL_VERSION).toBe(RECEIVED_PROTOCOL_VERSION);
    expect(COMPUTER_EDGE_PROTOCOL_VERSION).toBeLessThanOrEqual(PROTOCOL_VERSION);
  });

  it("is refused, tries again in an hour, and connects once the server is upgraded", async () => {
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    let upgraded = false;
    server.on("connection", (ws) =>
      ws.on("message", () =>
        upgraded
          ? ws.send(
              encode("welcome", { edgeId: crypto.randomUUID(), heartbeatMs: 25_000, maxFrameBytes: 65_536 }),
            )
          : ws.close(CloseCode.UnsupportedVersion, "unsupported"),
      ),
    );
    await new Promise((r) => server.once("listening", r));
    // The hour, cut short.
    const real = globalThis.setTimeout;
    let retry: (() => void) | undefined;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      if (ms !== 3_600_000) return real(fn, ms);
      retry = fn;
      return real(() => undefined, 0);
    }) as typeof setTimeout);
    const connection = new ServerConnection({
      url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
      apiKey: "key",
      agentVersion: "test",
      logger: pino({ level: "silent" }),
      hello: async () => ({
        protocolVersion: COMPUTER_EDGE_PROTOCOL_VERSION,
        agentVersion: "test",
        technologies: ["meshcore"],
        serialPorts: [],
        radioSetVersion: 0,
      }),
      onReady: () => undefined,
      onMessage: () => undefined,
    });
    connection.start();
    await vi.waitFor(() => expect(retry).toBeDefined(), 5_000);
    // The health check fails meanwhile.
    expect(connection.state).toBe("unsupported");
    upgraded = true;
    retry!();
    await vi.waitFor(() => expect(connection.state).toBe("ready"), 5_000);
    await connection.stop();
    server.close();
  });
});

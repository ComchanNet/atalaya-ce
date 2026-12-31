// The edge that runs on a computer, in this process: its real code, for tests against a gateway.
import { EDGE_REVISION, encode, COMPUTER_EDGE_PROTOCOL_VERSION } from "@atalaya/protocol";
import pino from "pino";
import { ServerConnection } from "../../edge/src/connection";
import { RadioManager, type Send } from "../../edge/src/radio/manager";

const log = pino({ level: "silent" });

/** The edge agent's wiring from apps/edge/src/main.ts, minus serial ports and the outbox. */
export function startDockerEdge(url: string, apiKey: string) {
  const holder: { conn?: ServerConnection } = {};
  const send: Send = (type, payload) => void holder.conn?.sendFrame(encode(type, payload));
  const mgr = new RadioManager({ allowedHosts: null, logger: log, send });
  let chain: Promise<unknown> = Promise.resolve();
  const conn = new ServerConnection({
    url,
    apiKey,
    agentVersion: "test",
    logger: log,
    hello: async () => ({
      protocolVersion: COMPUTER_EDGE_PROTOCOL_VERSION,
      agentVersion: "test",
      technologies: ["meshcore"],
      serialPorts: [],
      radioSetVersion: mgr.version,
      edgeRevision: EDGE_REVISION,
    }),
    onReady: () => mgr.reportAll(),
    onMessage: (msg) => {
      chain = chain.then(async () => {
        if (msg.type === "radio.sync") send("radio.sync.ack", await mgr.applySync(msg.payload));
        else if (msg.type === "credential.set") mgr.setCredential(msg.payload.commandId, msg.payload.secret);
        else if (msg.type === "radio.test")
          void mgr.test(msg.payload).then((r) => send("radio.test.result", r));
        else if (msg.type === "cmd.request") mgr.command(msg.payload);
        else if (msg.type === "edge.revoke") await conn.stop("revoked");
      });
    },
  });
  holder.conn = conn;
  conn.start();
  return {
    conn,
    mgr,
    async stop() {
      await conn.stop();
      await mgr.stop();
    },
  };
}

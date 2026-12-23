import { createServer, type Server } from "node:http";
import type { RadioHealth } from "./radio/manager";

/**
 * The edge is healthy while its key is accepted and no radio has been down for longer than
 * `graceMs` (0: radios never fail it). A radio that is down but still in its grace period only
 * shows in the report: the edge keeps reconnecting it by itself.
 */
export function edgeHealth(o: { server: string; radios: RadioHealth[]; graceMs: number; now?: number }): {
  ok: boolean;
  server: string;
  radios: (RadioHealth & { downFor?: number })[];
  failing?: string[];
} {
  const now = o.now ?? Date.now();
  const radios: (RadioHealth & { downFor?: number })[] = o.radios.map((r) =>
    r.state === "connected" ? r : { ...r, downFor: now - (r.downSince ?? r.since) },
  );
  const failing =
    o.graceMs > 0
      ? radios.filter((r) => r.downFor !== undefined && r.downFor > o.graceMs).map((r) => r.radioId)
      : [];
  const serverOk = o.server !== "revoked" && o.server !== "unsupported";
  return {
    ok: serverOk && failing.length === 0,
    server: o.server,
    radios,
    ...(failing.length ? { failing } : {}),
  };
}

/** Local-only health endpoint for the image's HEALTHCHECK. */
export function startHealthServer(
  port: number,
  status: () => { ok: boolean; [k: string]: unknown },
): Server | undefined {
  if (!port) return undefined;
  const server = createServer((req, res) => {
    if (req.url !== "/healthz") return void res.writeHead(404).end();
    const body = status();
    res.writeHead(body.ok ? 200 : 503, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  server.listen(port, "127.0.0.1");
  server.unref();
  return server;
}

import { createServer, type Server } from "node:http";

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

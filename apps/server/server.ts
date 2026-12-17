// Custom Node server: Next.js for pages and APIs, plus (from milestone 1) the edge WebSocket
// gateway on /api/edge/v1/ws. ATALAYA_ROLE selects web, worker or both.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { runMigrations } from "@atalaya/db/migrate";
import next from "next";
import { env } from "./src/env";
import { auth } from "./src/server/auth/auth";
import { bootstrapAdmin } from "./src/server/auth/bootstrap";
import { db } from "./src/server/db";
import { checkHealth } from "./src/server/health";
import { logger } from "./src/server/logger";
import { redis } from "./src/server/redis";

const EDGE_WS_PATH = "/api/edge/v1/ws";

async function main() {
  // In development, read apps/server/.env (production gets its environment from the container).
  if (process.env.NODE_ENV !== "production") {
    try {
      process.loadEnvFile(fileURLToPath(new URL(".env", import.meta.url)));
    } catch {
      // No .env file: rely on the shell environment.
    }
  }
  const e = env();
  const dev = e.NODE_ENV !== "production";
  const log = logger.child({ role: e.ATALAYA_ROLE });

  if (e.ATALAYA_MIGRATE_ON_START) {
    const folder =
      e.ATALAYA_MIGRATIONS_DIR ?? fileURLToPath(new URL("../../packages/db/drizzle", import.meta.url));
    await runMigrations(e.DATABASE_URL, folder);
    log.info("database migrations applied");
  }

  await bootstrapAdmin({
    db: db(),
    auth: auth(),
    logger: log,
    email: e.ATALAYA_ADMIN_EMAIL,
    password: e.ATALAYA_ADMIN_PASSWORD,
  });

  let handle: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | undefined;
  let upgradeNext: ReturnType<ReturnType<typeof next>["getUpgradeHandler"]> | undefined;

  if (e.ATALAYA_ROLE !== "worker") {
    const app = next({ dev, dir: fileURLToPath(new URL(".", import.meta.url)).replace(/dist\/?$/, "") });
    await app.prepare();
    handle = app.getRequestHandler();
    upgradeNext = app.getUpgradeHandler();
  }
  if (e.ATALAYA_ROLE !== "web") {
    log.info("worker role enabled (no queues are defined until milestone 3)");
  }

  const server = createServer((req, res) => {
    if (handle) return void handle(req, res);
    // Worker-only processes still answer health checks.
    if (req.url?.startsWith("/api/health")) {
      void checkHealth().then((h) => {
        res.writeHead(h.ok ? 200 : 503, { "content-type": "application/json" });
        res.end(JSON.stringify(h));
      });
      return;
    }
    res.writeHead(404).end();
  });

  server.on("upgrade", (req, socket, head) => {
    if (req.url?.startsWith(EDGE_WS_PATH)) {
      // The edge gateway arrives in milestone 1.
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      return;
    }
    if (upgradeNext) return void upgradeNext(req, socket, head);
    socket.destroy();
  });

  server.listen(e.PORT, () =>
    log.info({ port: e.PORT, url: e.ATALAYA_PUBLIC_URL }, "atalaya server listening"),
  );

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info({ signal }, "shutting down");
    const force = setTimeout(() => process.exit(1), 15_000);
    force.unref();
    server.close(async () => {
      await Promise.allSettled([db().$client.end(), redis().quit()]);
      process.exit(0);
    });
    server.closeIdleConnections();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((err: unknown) => {
  logger.fatal(
    { err: err instanceof Error ? { message: err.message, stack: err.stack } : err },
    "startup failed",
  );
  process.exit(1);
});

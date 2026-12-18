// Custom Node server: Next.js for pages and APIs, plus (from milestone 1) the edge WebSocket
// gateway on /api/edge/v1/ws. ATALAYA_ROLE selects web, worker or both.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { runMigrations } from "@atalaya/db/migrate";
import { EDGE_WS_PATH } from "@atalaya/protocol";
import next from "next";
import { env } from "./src/env";
import { auth } from "./src/server/auth/auth";
import { bootstrapAdmin } from "./src/server/auth/bootstrap";
import { db } from "./src/server/db";
import { createGateway, type Gateway } from "./src/server/gateway/gateway";
import { startMailWorker } from "./src/server/jobs/mail";
import { startAuditWorker } from "./src/server/jobs/audit";
import { startTelemetryWorker } from "./src/server/jobs/telemetry";
import { deliver } from "./src/server/mail";
import { sealKeyFrom } from "./src/server/secrets";
import { checkHealth } from "./src/server/health";
import { logger } from "./src/server/logger";
import { redis } from "./src/server/redis";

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

  // The edge gateway runs wherever web traffic is served.
  let gateway: Gateway | undefined;
  if (e.ATALAYA_ROLE !== "worker") {
    gateway = createGateway({
      db: db(),
      redis: redis(),
      subscriber: redis().duplicate(),
      logger: log,
      sealKey: sealKeyFrom(e.BETTER_AUTH_SECRET),
    });
    log.info({ instanceId: gateway.instanceId }, "edge gateway enabled");
    if (e.ATALAYA_DEV_RADIOS) log.warn("ATALAYA_DEV_RADIOS is on: users can add simulated radios");
  }

  let handle: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | undefined;
  let upgradeNext: ReturnType<ReturnType<typeof next>["getUpgradeHandler"]> | undefined;

  if (e.ATALAYA_ROLE !== "worker") {
    const app = next({ dev, dir: fileURLToPath(new URL(".", import.meta.url)).replace(/dist\/?$/, "") });
    await app.prepare();
    handle = app.getRequestHandler();
    upgradeNext = app.getUpgradeHandler();
  }
  let mailWorker: ReturnType<typeof startMailWorker> | undefined;
  let telemetryWorker: ReturnType<typeof startTelemetryWorker> | undefined;
  let auditWorker: ReturnType<typeof startAuditWorker> | undefined;
  if (e.ATALAYA_ROLE !== "web") {
    mailWorker = startMailWorker({
      connection: redis().duplicate({ maxRetriesPerRequest: null }),
      logger: log,
      deliver,
    });
    telemetryWorker = startTelemetryWorker({
      connection: redis().duplicate({ maxRetriesPerRequest: null }),
      db: db(),
      redis: redis(),
      logger: log,
    });
    auditWorker = startAuditWorker({
      connection: redis().duplicate({ maxRetriesPerRequest: null }),
      db: db(),
      redis: redis(),
      logger: log,
    });
    log.info("worker role enabled: mail queue, telemetry schedule, audit chain check");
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
    if (new URL(req.url ?? "/", "http://x").pathname === EDGE_WS_PATH) {
      if (gateway) return void gateway.handleUpgrade(req, socket, head);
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
    server.close();
    server.closeIdleConnections();
    void (async () => {
      // Close edge sockets first (code 1012) so edges move to another replica.
      await gateway?.close().catch(() => undefined);
      await mailWorker?.close().catch(() => undefined);
      await telemetryWorker?.close().catch(() => undefined);
      await auditWorker?.close().catch(() => undefined);
      await Promise.allSettled([db().$client.end(), redis().quit()]);
      process.exit(0);
    })();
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

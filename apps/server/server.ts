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
import { markEmail, startNotificationWorker } from "./src/server/jobs/notifications";
import { startPushWorker } from "./src/server/jobs/push";
import { pushEnabled, pushSender } from "./src/server/push";
import { unsubscribeKeyFrom } from "./src/server/notifications/unsubscribe";
import { startAuditWorker } from "./src/server/jobs/audit";
import { startTelemetryWorker } from "./src/server/jobs/telemetry";
import { startNeighboursWorker } from "./src/server/jobs/neighbours";
import { deliver } from "./src/server/mail";
import { sealKeyFrom } from "./src/server/secrets";
import { settleClientIp, undeclaredProxy } from "./src/server/client-ip";
import { checkHealth } from "./src/server/health";
import { logger } from "./src/server/logger";
import { areaOf, instruments, observe, resetInstruments, tracer } from "./src/server/observability";
import { startObservability } from "./src/server/observability-sdk";
import { redis } from "./src/server/redis";
import { context, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { Queue, type ConnectionOptions } from "bullmq";
import { sql } from "drizzle-orm";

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
  const stopObservability = startObservability({
    endpoint: e.OTEL_EXPORTER_OTLP_ENDPOINT,
    version: process.env.ATALAYA_VERSION ?? "dev",
    role: e.ATALAYA_ROLE,
  });
  if (stopObservability) {
    resetInstruments();
    log.info("OpenTelemetry export enabled");
  }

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
    const app = next({
      dev,
      dir: fileURLToPath(new URL(".", import.meta.url)).replace(/dist\/?$/, ""),
      // Next asks itself for the page an action redirects to, on port 3000 unless told otherwise.
      port: e.PORT,
    });
    await app.prepare();
    handle = app.getRequestHandler();
    upgradeNext = app.getUpgradeHandler();
  }
  let mailWorker: ReturnType<typeof startMailWorker> | undefined;
  let notificationWorker: ReturnType<typeof startNotificationWorker> | undefined;
  let pushWorker: ReturnType<typeof startPushWorker> | undefined;
  let telemetryWorker: ReturnType<typeof startTelemetryWorker> | undefined;
  let neighboursWorker: ReturnType<typeof startNeighboursWorker> | undefined;
  let auditWorker: ReturnType<typeof startAuditWorker> | undefined;
  if (e.ATALAYA_ROLE !== "web") {
    mailWorker = startMailWorker({
      connection: redis().duplicate({ maxRetriesPerRequest: null }),
      logger: log,
      deliver,
      markNotification: (id, status) => markEmail(db(), id, status),
    });
    notificationWorker = startNotificationWorker({
      connection: redis().duplicate({ maxRetriesPerRequest: null }),
      db: db(),
      redis: redis(),
      logger: log,
      publicUrl: e.ATALAYA_PUBLIC_URL,
      unsubscribeKey: unsubscribeKeyFrom(e.BETTER_AUTH_SECRET),
      pushEnabled: pushEnabled(),
      keep: {
        commands: e.ATALAYA_KEEP_COMMANDS_DAYS,
        telemetryCommands: e.ATALAYA_KEEP_TELEMETRY_COMMANDS_DAYS,
        notifications: e.ATALAYA_KEEP_NOTIFICATIONS_DAYS,
      },
    });
    pushWorker = startPushWorker({
      connection: redis().duplicate({ maxRetriesPerRequest: null }),
      db: db(),
      sender: pushSender(),
      logger: log,
    });
    log.info({ push: pushSender().kind }, pushEnabled() ? "push notifications on" : "push notifications off");
    telemetryWorker = startTelemetryWorker({
      connection: redis().duplicate({ maxRetriesPerRequest: null }),
      db: db(),
      redis: redis(),
      logger: log,
    });
    neighboursWorker = startNeighboursWorker({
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
    const queues = ["mail", "notifications", "push", "telemetry", "neighbours", "audit"].map(
      (name) => new Queue(name, { connection: redis() as unknown as ConnectionOptions }),
    );
    observe("atalaya.queue.jobs", "Jobs in each queue, by state", async () => {
      const out: [number, Record<string, string>][] = [];
      for (const q of queues) {
        const counts = await q.getJobCounts("waiting", "active", "delayed", "failed");
        for (const [state, n] of Object.entries(counts)) out.push([n, { queue: q.name, state }]);
      }
      return out;
    });
    observe(
      "atalaya.notifications.unreachable_open",
      "Repeaters someone has been told stopped answering, and that have not answered since",
      async () => {
        const r = await db().execute<{ n: number }>(
          sql`SELECT count(DISTINCT resource_id)::int AS n FROM user_alert_states WHERE condition = 'repeater.unreachable'`,
        );
        return r.rows[0]?.n ?? 0;
      },
    );
    log.info(
      "worker role enabled: mail and notification queues, telemetry and neighbors schedules, audit chain check",
    );
  }

  let warned = false;
  const settle = (req: IncomingMessage) => {
    if (!warned && undeclaredProxy(req, e.ATALAYA_TRUSTED_PROXIES)) {
      warned = true;
      log.warn(
        { proxy: req.socket.remoteAddress },
        "requests come through a proxy, but ATALAYA_TRUSTED_PROXIES is 0: everyone shares its address in rate limits and the audit log. Set it to the number of proxies in front",
      );
    }
    settleClientIp(req, e.ATALAYA_TRUSTED_PROXIES);
  };
  const server = createServer((req, res) => {
    settle(req);
    // Health checks every few seconds would drown the traces.
    if (handle && req.url?.startsWith("/api/health")) return void handle(req, res);
    if (handle) {
      const h = handle;
      const started = performance.now();
      const area = areaOf(req.url);
      const span = tracer.startSpan(`${req.method} ${area}`, {
        kind: SpanKind.SERVER,
        attributes: { "http.request.method": req.method ?? "", "url.path": (req.url ?? "/").split("?")[0] },
      });
      res.once("finish", () => {
        span.setAttribute("http.response.status_code", res.statusCode);
        if (res.statusCode >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
        span.end();
        instruments.httpDuration.record(performance.now() - started, {
          method: req.method ?? "",
          area,
          status: `${Math.floor(res.statusCode / 100)}xx`,
        });
      });
      return void context.with(trace.setSpan(context.active(), span), () => h(req, res));
    }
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
    settle(req);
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
      await notificationWorker?.close().catch(() => undefined);
      await pushWorker?.close().catch(() => undefined);
      await mailWorker?.close().catch(() => undefined);
      await telemetryWorker?.close().catch(() => undefined);
      await neighboursWorker?.close().catch(() => undefined);
      await auditWorker?.close().catch(() => undefined);
      await stopObservability?.().catch(() => undefined);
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

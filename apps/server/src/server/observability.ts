// OpenTelemetry: traces and metrics, exported over OTLP when OTEL_EXPORTER_OTLP_ENDPOINT is set.
// Without it nothing is registered and every call below is a no-op.
//
// A command's trace runs from the request that issued it, through the replica that holds the edge,
// to whichever replica receives the result: the issuing span's context is kept in Redis under the
// command id until the command finishes.
import {
  context,
  metrics,
  propagation,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type Span,
} from "@opentelemetry/api";
import type { Redis } from "ioredis";

export const tracer = trace.getTracer("atalaya");
function createInstruments() {
  const meter = metrics.getMeter("atalaya");
  return {
    commandsIssued: meter.createCounter("atalaya.commands.issued", {
      description: "Commands sent towards an edge, by kind and origin",
    }),
    commandsCompleted: meter.createCounter("atalaya.commands.completed", {
      description: "Commands finished, by kind and status (succeeded, failed, timeout, …)",
    }),
    commandDuration: meter.createHistogram("atalaya.commands.duration", {
      description: "From queued to finished, by kind and status",
      unit: "ms",
    }),
    telemetrySamples: meter.createCounter("atalaya.telemetry.samples", {
      description: "Telemetry samples recorded, by outcome",
    }),
    httpDuration: meter.createHistogram("atalaya.http.server.duration", {
      description: "HTTP requests served, by method, area and status class",
      unit: "ms",
    }),
    notificationsEmitted: meter.createCounter("atalaya.notifications.emitted", {
      description: "Notifications queued for sending, by event",
    }),
    notificationsDelivered: meter.createCounter("atalaya.notifications.delivered", {
      description: "Notifications finished on a channel, by channel and status (sent, held, failed, …)",
    }),
    pushTokensPruned: meter.createCounter("atalaya.push.tokens_pruned", {
      description: "Push devices forgotten because Firebase said their token is dead",
    }),
    sweepDuration: meter.createHistogram("atalaya.notifications.sweep.duration", {
      description: "How long the sweep for repeaters that stopped answering took",
      unit: "ms",
    }),
  };
}

// Created on first use: the metrics API has no proxy, so instruments made before the SDK starts
// would stay no-ops.
let created: ReturnType<typeof createInstruments> | undefined;
const lazy = <K extends keyof ReturnType<typeof createInstruments>>(k: K) =>
  (created ??= createInstruments())[k];
export const instruments = {
  get commandsIssued() {
    return lazy("commandsIssued");
  },
  get commandsCompleted() {
    return lazy("commandsCompleted");
  },
  get commandDuration() {
    return lazy("commandDuration");
  },
  get telemetrySamples() {
    return lazy("telemetrySamples");
  },
  get httpDuration() {
    return lazy("httpDuration");
  },
  get notificationsEmitted() {
    return lazy("notificationsEmitted");
  },
  get notificationsDelivered() {
    return lazy("notificationsDelivered");
  },
  get pushTokensPruned() {
    return lazy("pushTokensPruned");
  },
  get sweepDuration() {
    return lazy("sweepDuration");
  },
};

/** Forgets instruments made so far, so the next use binds to a newly started SDK. */
export function resetInstruments() {
  created = undefined;
}

/** Gauges read when metrics are collected: connected edges on this replica, queue depths. */
export function observe(
  name: string,
  description: string,
  read: () => Promise<number | [number, Attributes][]>,
) {
  metrics
    .getMeter("atalaya")
    .createObservableGauge(name, { description })
    .addCallback(async (result) => {
      const v = await read().catch(() => null);
      if (v === null) return;
      if (typeof v === "number") result.observe(v);
      else for (const [n, attrs] of v) result.observe(n, attrs);
    });
}

/** Runs `fn` in a span that records errors and ends when `fn` settles. */
export async function withSpan<T>(
  name: string,
  attributes: Attributes,
  fn: (span: Span) => Promise<T>,
  opts: { parent?: Context; kind?: SpanKind } = {},
): Promise<T> {
  return tracer.startActiveSpan(
    name,
    { attributes, kind: opts.kind ?? SpanKind.INTERNAL },
    opts.parent ?? context.active(),
    async (span) => {
      try {
        return await fn(span);
      } catch (err) {
        span.recordException(err as Error);
        span.setStatus({ code: SpanStatusCode.ERROR, message: (err as Error).message });
        throw err;
      } finally {
        span.end();
      }
    },
  );
}

const traceKey = (commandId: string) => `atalaya:trace:${commandId}`;

/** Keeps the active trace context for a command, so its delivery and result join the same trace. */
export async function rememberTrace(redis: Redis, commandId: string, ttlMs: number): Promise<void> {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  if (!carrier.traceparent) return;
  await redis.set(traceKey(commandId), JSON.stringify(carrier), "PX", ttlMs + 60_000).catch(() => undefined);
}

/** The trace context a command was issued in, if it was traced. */
export async function traceOf(redis: Redis, commandId: string): Promise<Context | undefined> {
  const raw = await redis.get(traceKey(commandId)).catch(() => null);
  if (!raw) return undefined;
  return propagation.extract(context.active(), JSON.parse(raw) as Record<string, string>);
}

export async function forgetTrace(redis: Redis, commandId: string): Promise<void> {
  await redis.del(traceKey(commandId)).catch(() => undefined);
}

/** A low-cardinality name for a path: its first segment (`/repeaters/…` → `repeaters`). */
export function areaOf(url: string | undefined): string {
  const path = (url ?? "/").split("?")[0]!;
  if (path.startsWith("/_next/")) return "_next";
  if (path.startsWith("/api/")) return `api/${path.split("/")[2] ?? ""}`;
  return path.split("/")[1] || "home";
}

// A command's trace crosses replicas through Redis, and metrics reach the exporter.
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { trace, type ProxyTracerProvider } from "@opentelemetry/api";
import type { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  areaOf,
  forgetTrace,
  instruments,
  rememberTrace,
  resetInstruments,
  traceOf,
  withSpan,
} from "@/server/observability";

const spans = new InMemorySpanExporter();
const metricsOut = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
const reader = new PeriodicExportingMetricReader({ exporter: metricsOut, exportIntervalMillis: 60_000 });
let sdk: NodeSDK;

// Enough of Redis for the trace hand-off.
const store = new Map<string, string>();
const redis = {
  set: async (k: string, v: string) => void store.set(k, v),
  get: async (k: string) => store.get(k) ?? null,
  del: async (k: string) => void store.delete(k),
} as unknown as Redis;

beforeAll(() => {
  sdk = new NodeSDK({
    spanProcessors: [new SimpleSpanProcessor(spans)],
    metricReaders: [reader],
    instrumentations: [],
  });
  sdk.start();
  resetInstruments();
});
afterAll(() => sdk.shutdown());

/** Span export is asynchronous: flush before reading. */
const flush = () =>
  (trace.getTracerProvider() as ProxyTracerProvider).getDelegate() as unknown as {
    forceFlush(): Promise<void>;
  };

describe("observability", () => {
  it("puts a command's delivery and result in the trace that issued it", async () => {
    await withSpan("command.issue", { "atalaya.command_kind": "cli" }, () =>
      rememberTrace(redis, "cmd-1", 60_000),
    );
    // Later, on another replica: only the command id is known.
    await withSpan("command.result", {}, async () => undefined, { parent: await traceOf(redis, "cmd-1") });
    await forgetTrace(redis, "cmd-1");
    expect(await traceOf(redis, "cmd-1")).toBeUndefined();

    await flush().forceFlush();
    const [issue, result] = spans.getFinishedSpans();
    expect(issue!.name).toBe("command.issue");
    expect(result!.spanContext().traceId).toBe(issue!.spanContext().traceId);
    expect(result!.parentSpanContext?.spanId).toBe(issue!.spanContext().spanId);
  });

  it("records a failure on the span and passes the error on", async () => {
    await expect(withSpan("boom", {}, () => Promise.reject(new Error("no")))).rejects.toThrow("no");
    await flush().forceFlush();
    const boom = spans.getFinishedSpans().find((s) => s.name === "boom")!;
    expect(boom.status).toMatchObject({ code: 2, message: "no" });
  });

  it("exports command metrics", async () => {
    instruments.commandsCompleted.add(1, { kind: "cli", status: "succeeded" });
    instruments.commandDuration.record(420, { kind: "cli", status: "succeeded" });
    await reader.forceFlush();
    const names = metricsOut
      .getMetrics()
      .flatMap((r) => r.scopeMetrics.flatMap((s) => s.metrics.map((m) => m.descriptor.name)));
    expect(names).toEqual(
      expect.arrayContaining(["atalaya.commands.completed", "atalaya.commands.duration"]),
    );
  });

  it("names request areas without ids, so metrics stay small", () => {
    expect(areaOf("/repeaters/84c4a6f6-5a4f?tab=cli")).toBe("repeaters");
    expect(areaOf("/api/repeaters/x/activity.csv")).toBe("api/repeaters");
    expect(areaOf("/_next/static/chunks/a.js")).toBe("_next");
    expect(areaOf("/")).toBe("home");
  });
});

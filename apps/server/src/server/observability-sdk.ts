// Starts the OpenTelemetry SDK. Imported only by server.ts, before anything that creates spans.
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from "@opentelemetry/semantic-conventions";

/**
 * Starts exporting when an OTLP endpoint is configured (OTEL_EXPORTER_OTLP_ENDPOINT, and the
 * other standard OTEL_* variables). Returns a shutdown function, or undefined when disabled.
 */
export function startObservability(opts: {
  endpoint: string | undefined;
  version: string;
  role: string;
}): (() => Promise<void>) | undefined {
  if (!opts.endpoint) return undefined;
  const sdk = new NodeSDK({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: process.env.OTEL_SERVICE_NAME ?? "atalaya-server",
      [ATTR_SERVICE_VERSION]: opts.version,
      "atalaya.role": opts.role,
    }),
    traceExporter: new OTLPTraceExporter(),
    metricReaders: [
      new PeriodicExportingMetricReader({ exporter: new OTLPMetricExporter(), exportIntervalMillis: 30_000 }),
    ],
    // Spans come from Atalaya's own code and Next.js; no automatic library instrumentation.
    instrumentations: [],
  });
  sdk.start();
  return () => sdk.shutdown();
}

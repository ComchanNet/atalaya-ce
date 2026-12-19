import { EDGE_KEY_PATTERN, EDGE_WS_PATH } from "@atalaya/protocol";
import { z } from "zod";

const schema = z.object({
  ATALAYA_API_KEY: z
    .string()
    .regex(EDGE_KEY_PATTERN, "ATALAYA_API_KEY must be an edge key (atl_edge_…) from the Atalaya UI"),
  ATALAYA_URL: z
    .url()
    .refine((u) => /^(https|wss?|http):/.test(u), "ATALAYA_URL must be an http(s) or ws(s) URL"),
  ATALAYA_ALLOWED_TCP_HOSTS: z.string().optional(),
  /** Limits which MQTT brokers observers may publish to. Unset allows any. */
  ATALAYA_ALLOWED_MQTT_HOSTS: z.string().optional(),
  ATALAYA_DATA_DIR: z.string().default("/data"),
  ATALAYA_ALLOW_INSECURE: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => v === "true"),
  /** Local health endpoint on 127.0.0.1, for the image's HEALTHCHECK. 0 disables it. */
  ATALAYA_HEALTH_PORT: z.coerce.number().int().min(0).max(65535).default(9721),
  /**
   * Seconds a radio may stay unable to connect before the health check fails, so Docker (or
   * Swarm) can restart the edge. 0 keeps radios out of the health check.
   */
  ATALAYA_HEALTH_RADIO_GRACE: z.coerce.number().int().min(0).default(600),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
});

export type EdgeConfig = z.infer<typeof schema> & { wsUrl: string };

/** Turns the server's base URL into the gateway URL, refusing plain text unless explicitly allowed. */
export function gatewayUrl(base: string, allowInsecure: boolean): string {
  const url = new URL(base);
  if (url.protocol === "http:" || url.protocol === "ws:") {
    if (!allowInsecure)
      throw new Error("ATALAYA_URL must use https (set ATALAYA_ALLOW_INSECURE=true for local development)");
    url.protocol = "ws:";
  } else {
    url.protocol = "wss:";
  }
  url.pathname = EDGE_WS_PATH;
  url.search = "";
  return url.toString();
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): EdgeConfig {
  const parsed = schema.safeParse(Object.fromEntries(Object.entries(env).filter(([, v]) => v !== "")));
  if (!parsed.success) {
    throw new Error(
      `Invalid environment:\n${parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n")}`,
    );
  }
  return { ...parsed.data, wsUrl: gatewayUrl(parsed.data.ATALAYA_URL, parsed.data.ATALAYA_ALLOW_INSECURE) };
}

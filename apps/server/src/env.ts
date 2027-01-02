import { z } from "zod";
import { isTileUrl } from "./lib/map-tiles";
import { KEEP_DAYS } from "./server/services/retention";

const bool = z
  .enum(["true", "false", "1", "0"])
  .optional()
  .transform((v) => v === "true" || v === "1");

const schema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  /** The release this image was built as. The image sets it. */
  ATALAYA_VERSION: z.string().default("dev"),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.url(),
  REDIS_URL: z.url(),
  ATALAYA_PUBLIC_URL: z.url(),
  BETTER_AUTH_SECRET: z.string().min(32, "BETTER_AUTH_SECRET must be at least 32 characters"),
  ATALAYA_ROLE: z.enum(["all", "web", "worker"]).default("all"),
  ATALAYA_AUTH_STRATEGIES: z.string().default("password"),
  ATALAYA_ADMIN_PASSWORD: z
    .string()
    .min(12, "ATALAYA_ADMIN_PASSWORD must be at least 12 characters")
    .optional(),
  ATALAYA_ADMIN_EMAIL: z.email().default("admin@atalaya.invalid"),
  ATALAYA_MIGRATE_ON_START: bool.default(true),
  ATALAYA_MIGRATIONS_DIR: z.string().optional(),
  /** Lets users add simulated radios. For development and demos; they touch no device or network. */
  ATALAYA_DEV_RADIOS: bool,
  /**
   * How many proxies (load balancers, ingress) sit in front of the server and append to
   * X-Forwarded-For. 0 ignores the header and uses the connection's address.
   */
  ATALAYA_TRUSTED_PROXIES: z.coerce.number().int().min(0).max(5).default(0),
  /** Image name shown in the snippets for starting an edge. */
  ATALAYA_EDGE_IMAGE: z.string().default("ghcr.io/comchannet/atalaya-edge:latest"),
  // How many days finished commands, those of scheduled telemetry and neighbor reads, and
  // notifications (with the record of emails) are kept: services/retention.ts.
  ATALAYA_KEEP_COMMANDS_DAYS: z.coerce.number().int().min(1).default(KEEP_DAYS.commands),
  ATALAYA_KEEP_TELEMETRY_COMMANDS_DAYS: z.coerce.number().int().min(1).default(KEEP_DAYS.telemetryCommands),
  ATALAYA_KEEP_NOTIFICATIONS_DAYS: z.coerce.number().int().min(1).default(KEEP_DAYS.notifications),
  POSTAL_URL: z.string().optional(),
  POSTAL_API_KEY: z.string().optional(),
  MAIL_FROM: z.string().optional(),
  // Push notifications through Firebase Cloud Messaging. Push is on only when all of these are set.
  /** The service account's JSON key, raw or base64. Secret. Or give a file with the _FILE form. */
  FIREBASE_SERVICE_ACCOUNT: z.string().optional(),
  FIREBASE_SERVICE_ACCOUNT_FILE: z.string().optional(),
  FIREBASE_PROJECT_ID: z.string().optional(),
  /** The web app's public config, given to browsers. */
  FIREBASE_WEB_API_KEY: z.string().optional(),
  FIREBASE_MESSAGING_SENDER_ID: z.string().optional(),
  FIREBASE_APP_ID: z.string().optional(),
  /** The public Web Push certificate key from the Firebase console. */
  FIREBASE_VAPID_KEY: z.string().optional(),
  /**
   * Where browsers load the images of the neighbor map and the location picker from: an address with
   * {z}, {x} and {y}, or `none` for a plain neighbor map and no picker. Unset: OpenStreetMap.
   * Browsers see it, so a key in it is public.
   */
  MAP_TILE_URL: z
    .string()
    .refine((v) => v === "none" || isTileUrl(v), "must be an http(s) address with {z}, {x} and {y}, or none")
    .optional(),
  /** The credit shown on the map (HTML). Unset: OpenStreetMap contributors. */
  MAP_TILE_ATTRIBUTION: z.string().optional(),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().optional(),
});

export type Env = z.infer<typeof schema>;

let cached: Env | undefined;

/** Parsed lazily so `next build` can import modules without a runtime environment. */
export function env(): Env {
  if (cached) return cached;
  // Empty variables count as unset (compose passes `VAR: ${VAR:-}` through as "").
  const raw = Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== ""));
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid environment:\n${problems}`);
  }
  cached = parsed.data;
  return cached;
}

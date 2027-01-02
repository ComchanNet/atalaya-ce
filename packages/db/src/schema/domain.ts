// Atalaya's own tables: edges, radios, properties, repeaters, sharing, config, commands,
// audit and telemetry. Repeater passwords are deliberately absent: they are never stored.
import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  customType,
  index,
  inet,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  unique,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { users } from "./auth";

const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });

/** How a radio reaches a node: the protocol's `Route`. */
export type StoredRoute = { kind: "flood" } | { kind: "direct"; path: string; hashSize: number };

const createdAt = () => timestamp({ withTimezone: true }).notNull().defaultNow();
const tstz = () => timestamp({ withTimezone: true });

export const technology = pgEnum("technology", ["meshcore"]);
export const brokerAuth = pgEnum("broker_auth", ["none", "password", "token"]);
export const edgeStatus = pgEnum("edge_status", ["never_connected", "online", "offline"]);
export const radioTransport = pgEnum("radio_transport", ["usb", "tcp", "simulated", "onboard"]);
export const radioStatus = pgEnum("radio_status", [
  "draft",
  "testing",
  "test_failed",
  "tested",
  "active",
  "error",
  "disabled",
]);
export const radioLinkStatus = pgEnum("radio_link_status", [
  "connecting",
  "connected",
  "disconnected",
  "error",
]);
export const commandPriority = pgEnum("command_priority", ["interactive", "apply", "read", "telemetry"]);
export const resourceType = pgEnum("resource_type", ["property", "repeater"]);
export const grantRole = pgEnum("grant_role", ["admin", "editor", "viewer"]);
export const emailKind = pgEnum("email_kind", [
  "account_setup",
  "password_reset",
  "share_notice",
  "notification",
]);
/**
 * Where a notification stands on one channel. `none`: the user has that channel off. `held`: kept
 * back by quiet hours or a rate limit, to go out later in a summary (push) or digest (email).
 */
export const notificationChannelStatus = pgEnum("notification_channel_status", [
  "none",
  "queued",
  "sent",
  "logged",
  "failed",
  "skipped",
  "held",
]);
export const emailStatus = pgEnum("email_status", ["sent", "failed", "logged"]);
export const snapshotSource = pgEnum("snapshot_source", ["read", "apply", "verify", "drift"]);
export const changeSetStatus = pgEnum("change_set_status", [
  "pending",
  "applying",
  "applied",
  "partial",
  "failed",
  "conflict",
]);
export const commandKind = pgEnum("command_kind", [
  "config.read",
  "config.apply",
  "cli",
  "telemetry",
  "discover",
  "enrol",
  "reboot",
  "neighbours",
]);
export const commandStatus = pgEnum("command_status", [
  "queued",
  "sent",
  "acked",
  "succeeded",
  "failed",
  "timeout",
  "cancelled",
]);
export const commandOrigin = pgEnum("command_origin", ["user", "scheduler", "system"]);
/** What a repeater runs on: its charge is estimated from the voltage with this type's curve. */
export const batteryType = pgEnum("battery_type", ["li_ion", "lifepo4", "none"]);
export const actorKind = pgEnum("actor_kind", ["user", "system", "edge"]);
export const telemetryOutcome = pgEnum("telemetry_outcome", [
  "ok",
  "timeout",
  "edge_offline",
  "radio_offline",
  "error",
]);

export const edges = pgTable(
  "edges",
  {
    id: uuid().primaryKey().defaultRandom(),
    ownerId: text()
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    name: text().notNull(),
    keyPrefix: text().notNull().unique(),
    keyHash: text().notNull(),
    status: edgeStatus().notNull().default("never_connected"),
    agentVersion: text(),
    protocolVersion: integer(),
    /** Which edge-only changes its build has (EDGE_REVISION). Null: it did not say. */
    edgeRevision: integer(),
    /** For an edge that runs on a radio: the protocol's EdgeDevice, as it last said. Null: any other. */
    device: jsonb().$type<Record<string, unknown>>(),
    /** Its owner removed the device's own radio, so the server does not attach it again by itself. */
    deviceRadioRemovedAt: tstz(),
    inventory: jsonb().$type<unknown[]>().notNull().default([]),
    radioSetVersion: integer().notNull().default(0),
    radioSetAppliedVersion: integer().notNull().default(0),
    lastSeenAt: tstz(),
    revokedAt: tstz(),
    createdAt: createdAt(),
  },
  (t) => [index().on(t.ownerId)],
);

export const radios = pgTable(
  "radios",
  {
    id: uuid().primaryKey().defaultRandom(),
    edgeId: uuid()
      .notNull()
      .references(() => edges.id, { onDelete: "restrict" }),
    ownerId: text()
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    name: text().notNull(),
    technology: technology().notNull(),
    transport: radioTransport().notNull(),
    transportConfig: jsonb().$type<Record<string, unknown>>().notNull(),
    status: radioStatus().notNull().default("draft"),
    selfPublicKey: text(),
    selfInfo: jsonb().$type<Record<string, unknown>>(),
    /** Settings the edge sets on the radio whenever it connects: the protocol's RadioSettings. */
    settings: jsonb().$type<{ pathHashSize?: number }>().notNull().default({}),
    lastTestId: uuid(),
    lastTestedAt: tstz(),
    lastTestError: text(),
    confirmedBy: text().references(() => users.id, { onDelete: "set null" }),
    confirmedAt: tstz(),
    lastConnectedAt: tstz(),
    // Live link state reported by the edge (radio.status); separate from the lifecycle status.
    linkStatus: radioLinkStatus().notNull().default("disconnected"),
    linkError: text(),
    linkChangedAt: tstz(),
    /** The region (IATA code) this radio reports as an MQTT observer; null: it is no observer. */
    observerRegion: text(),
    /** How each of its observer brokers is doing, as the edge last reported. */
    observerStatus: jsonb()
      .$type<{ brokerId: string; state: string; error?: string; published?: number }[]>()
      .notNull()
      .default([]),
    // For a radio managed as itself (services/radio-device.ts). Only the latest is kept.
    /** Its settings as last read, by the command that read them. */
    deviceConfig: jsonb().$type<{ id: string; at: string; config: unknown }>(),
    /** The last change of its settings, asked for or finished. */
    deviceChange: jsonb().$type<{
      id: string;
      status: "applying" | "applied" | "partial" | "failed";
      at: string;
      /** While applying: when another change may start whatever became of this one. */
      until?: string;
      requestedBy: string;
      changes: unknown[];
    }>(),
    /** What it last said of itself: battery, noise, packets. */
    deviceStatus: jsonb().$type<{ at: string; values: Record<string, unknown> }>(),
    createdAt: createdAt(),
  },
  (t) => [index().on(t.edgeId), unique().on(t.ownerId, t.technology, t.selfPublicKey)],
);

/**
 * MQTT brokers a user's radios can publish to as observers. A password is stored sealed (AES-256-GCM,
 * keyed from the server's auth secret and bound to the broker's id) and only ever sent to edges.
 */
export const mqttBrokers = pgTable(
  "mqtt_brokers",
  {
    id: uuid().primaryKey().defaultRandom(),
    ownerId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text().notNull(),
    url: text().notNull(),
    auth: brokerAuth().notNull().default("none"),
    username: text(),
    passwordSealed: text(),
    /** The token's `aud` claim, for token auth. */
    tokenAudience: text(),
    createdAt: createdAt(),
    updatedAt: tstz().notNull().defaultNow(),
  },
  (t) => [index().on(t.ownerId)],
);

/** The brokers each observer radio publishes to. */
export const radioObserverBrokers = pgTable(
  "radio_observer_brokers",
  {
    radioId: uuid()
      .notNull()
      .references(() => radios.id, { onDelete: "cascade" }),
    brokerId: uuid()
      .notNull()
      .references(() => mqttBrokers.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.radioId, t.brokerId] }), index().on(t.brokerId)],
);

export const properties = pgTable(
  "properties",
  {
    id: uuid().primaryKey().defaultRandom(),
    ownerId: text()
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    name: text().notNull(),
    description: text(),
    location: text(),
    createdAt: createdAt(),
  },
  (t) => [index().on(t.ownerId)],
);

export const repeaters = pgTable(
  "repeaters",
  {
    id: uuid().primaryKey().defaultRandom(),
    ownerId: text()
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    propertyId: uuid().references(() => properties.id, { onDelete: "set null" }),
    // Fixed at creation: the repeater's trust is tied to this radio's identity.
    radioId: uuid()
      .notNull()
      .references(() => radios.id, { onDelete: "restrict" }),
    technology: technology().notNull(),
    publicKey: text().notNull(),
    name: text().notNull(),
    firmwareVersion: text(),
    /** The board as the repeater names itself (its `board` reply), from the last full read. */
    board: text(),
    trustStatus: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    telemetryEnabled: boolean().notNull().default(true),
    telemetryIntervalMin: integer().notNull().default(60),
    /** Read the repeater's neighbor table once a day. */
    neighboursEnabled: boolean().notNull().default(true),
    battery: batteryType().notNull().default("li_ion"),
    currentSnapshotId: uuid().references((): AnyPgColumn => configSnapshots.id, { onDelete: "set null" }),
    // pending | untrusted | unsupported | reading | ready | partial | read_failed
    status: text().notNull().default("pending"),
    /** Why the repeater is in its status, in words for the owner (e.g. the enrollment error). */
    statusDetail: text(),
    lastSeenAt: tstz(),
    /**
     * The last time the repeater answered a request through its radio. Unlike lastSeenAt, a heard
     * advert does not move it: a repeater that adverts but does not answer is still unreachable.
     */
    lastReplyAt: tstz(),
    createdAt: createdAt(),
    // How the radio reaches the repeater. See repeater_routes for every route it has used.
    /** The route the radio held after the last command, as the edge read it. */
    route: jsonb().$type<StoredRoute>(),
    routeReportedAt: tstz(),
    /** A route to set on the radio with the next command, and who chose it ("failures" or "user"). */
    routeNext: jsonb().$type<StoredRoute>(),
    routeNextReason: text(),
    /** Commands in a row that got no reply. */
    routeFailStreak: integer().notNull().default(0),
    /** Routes tried and left since the last command that got a reply, by route key. */
    routeTried: jsonb().$type<string[]>().notNull().default([]),
  },
  (t) => [
    index().on(t.radioId),
    index().on(t.propertyId),
    index().on(t.lastReplyAt),
    unique().on(t.ownerId, t.technology, t.publicKey),
  ],
);

/**
 * Every route a repeater's radio has used or learned, with how commands along it went. Flood is
 * one row too ("flood"); a direct path's key is its hash size and hops, e.g. "1:a1b2".
 */
export const repeaterRoutes = pgTable(
  "repeater_routes",
  {
    id: uuid().primaryKey().defaultRandom(),
    repeaterId: uuid()
      .notNull()
      .references(() => repeaters.id, { onDelete: "cascade" }),
    routeKey: text().notNull(),
    route: jsonb().$type<StoredRoute>().notNull(),
    /** learned: the radio stored it after a flooded reply. added: someone entered it. */
    source: text().notNull(),
    successes: integer().notNull().default(0),
    failures: integer().notNull().default(0),
    /** Sum of the successful commands' durations, for an average. */
    replyMsTotal: bigint({ mode: "number" }).notNull().default(0),
    lastSuccessAt: tstz(),
    lastFailureAt: tstz(),
    createdAt: createdAt(),
  },
  (t) => [unique().on(t.repeaterId, t.routeKey)],
);

export const grants = pgTable(
  "grants",
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    resourceType: resourceType().notNull(),
    resourceId: uuid().notNull(),
    role: grantRole().notNull(),
    grantedBy: text().references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [unique().on(t.userId, t.resourceType, t.resourceId), index().on(t.resourceType, t.resourceId)],
);

export const emailDeliveries = pgTable(
  "email_deliveries",
  {
    id: uuid().primaryKey().defaultRandom(),
    kind: emailKind().notNull(),
    toEmail: text().notNull(),
    postalMessageId: text(),
    postalToken: text(),
    status: emailStatus().notNull(),
    error: text(),
    createdAt: createdAt(),
  },
  (t) => [index().on(t.toEmail)],
);

/**
 * A user's choice of channels for one notification event (see the server's catalog). A missing
 * row means the event's defaults; rows are written only when the user changes something.
 */
export const notificationPreferences = pgTable(
  "notification_preferences",
  {
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    event: text().notNull(),
    email: boolean().notNull(),
    push: boolean().notNull(),
    /** `repeater.unreachable` only: hours without an answer before it is sent. Null: the default. */
    thresholdHours: integer(),
    updatedAt: tstz().notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.event] })],
);

/** A repeater or edge one user hears nothing about, whatever their preferences. */
export const notificationMutes = pgTable(
  "notification_mutes",
  {
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** `repeater` or `edge`. Muting an edge covers its radios too. */
    resourceType: text().notNull(),
    resourceId: text().notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.resourceType, t.resourceId] })],
);

/** A user's notification settings that are not per event. */
export const notificationSettings = pgTable("notification_settings", {
  userId: text()
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  /** Quiet hours, in minutes after midnight on `quietZone`'s clock. Both null: none. */
  quietStart: integer(),
  quietEnd: integer(),
  /** The zone quiet hours were set in: the user's own, or their browser's when theirs is automatic. */
  quietZone: text(),
  /** The newest notification the user has seen in the list; later ones are unread. */
  seenAt: tstz(),
  updatedAt: tstz().notNull().defaultNow(),
});

/**
 * Conditions that are announced once when they start and once when they end (an edge offline, a
 * low battery). Kept in Postgres so a lost Redis or a restart does not announce one twice.
 */
export const alertStates = pgTable(
  "alert_states",
  {
    resourceType: text().notNull(),
    resourceId: text().notNull(),
    condition: text().notNull(),
    active: boolean().notNull(),
    startedAt: tstz().notNull(),
    clearedAt: tstz(),
  },
  (t) => [primaryKey({ columns: [t.resourceType, t.resourceId, t.condition] })],
);

/**
 * Conditions whose threshold each user sets (a repeater quiet for longer than they chose). A row
 * means the user was told; it is deleted when the condition ends, and they hear that too.
 */
export const userAlertStates = pgTable(
  "user_alert_states",
  {
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    resourceType: text().notNull(),
    resourceId: text().notNull(),
    condition: text().notNull(),
    /** When the condition began, such as the repeater's last answer. */
    startedAt: tstz().notNull(),
    notifiedAt: tstz().notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.resourceType, t.resourceId, t.condition] }),
    index().on(t.resourceType, t.resourceId, t.condition),
  ],
);

/**
 * A browser or Home Screen app that gets a user's push notifications, by its Firebase Cloud
 * Messaging token. The token is never logged or audited; the label and id are.
 */
export const pushDevices = pgTable(
  "push_devices",
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    token: text().notNull().unique(),
    /** Such as "Chrome on Linux". */
    label: text().notNull(),
    userAgent: text(),
    createdAt: createdAt(),
    /** When the browser last confirmed its token (weekly at most). */
    lastSeenAt: tstz().notNull().defaultNow(),
    lastSentAt: tstz(),
    lastError: text(),
    /** Failed sends in a row; at 5 the device is disabled. */
    failures: integer().notNull().default(0),
    disabledAt: tstz(),
  },
  (t) => [index().on(t.userId)],
);

/** One notification to one user, with where it stands on each channel. */
export const notifications = pgTable(
  "notifications",
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    event: text().notNull(),
    resourceType: text(),
    resourceId: text(),
    title: text().notNull(),
    body: text().notNull(),
    /** A path inside the app, such as /repeaters/<id>. */
    link: text(),
    /** One notification per user per occurrence: a retried job finds its rows already there. */
    dedupKey: text().notNull(),
    emailStatus: notificationChannelStatus().notNull().default("none"),
    pushStatus: notificationChannelStatus().notNull().default("none"),
    createdAt: createdAt(),
  },
  (t) => [unique().on(t.userId, t.dedupKey), index().on(t.createdAt), index().on(t.userId, t.createdAt)],
);

export const configSnapshots = pgTable(
  "config_snapshots",
  {
    id: uuid().primaryKey().defaultRandom(),
    repeaterId: uuid()
      .notNull()
      .references((): AnyPgColumn => repeaters.id, { onDelete: "cascade" }),
    technology: technology().notNull(),
    config: jsonb().$type<Record<string, unknown>>().notNull(),
    source: snapshotSource().notNull(),
    capturedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    commandId: uuid(),
  },
  (t) => [index().on(t.repeaterId, t.capturedAt)],
);

export const configChangeSets = pgTable(
  "config_change_sets",
  {
    id: uuid().primaryKey().defaultRandom(),
    repeaterId: uuid()
      .notNull()
      .references(() => repeaters.id, { onDelete: "cascade" }),
    requestedBy: text().references(() => users.id, { onDelete: "set null" }),
    baseSnapshotId: uuid().references(() => configSnapshots.id, { onDelete: "set null" }),
    changes: jsonb().$type<unknown[]>().notNull(),
    status: changeSetStatus().notNull().default("pending"),
    createdAt: createdAt(),
    completedAt: tstz(),
  },
  (t) => [index().on(t.repeaterId, t.createdAt)],
);

export const commands = pgTable(
  "commands",
  {
    id: uuid().primaryKey().defaultRandom(),
    repeaterId: uuid().references(() => repeaters.id, { onDelete: "set null" }),
    edgeId: uuid()
      .notNull()
      .references(() => edges.id, { onDelete: "cascade" }),
    radioId: uuid().references(() => radios.id, { onDelete: "set null" }),
    changeSetId: uuid().references(() => configChangeSets.id, { onDelete: "set null" }),
    /** The node the operations address; null for radio-level commands such as `discover`. */
    targetPublicKey: text(),
    kind: commandKind().notNull(),
    // Redacted by the technology driver before it is stored: never holds a password.
    operations: jsonb().$type<unknown[]>().notNull(),
    status: commandStatus().notNull().default("queued"),
    requestedBy: text().references(() => users.id, { onDelete: "set null" }),
    origin: commandOrigin().notNull(),
    priority: commandPriority().notNull().default("read"),
    timeoutMs: integer().notNull().default(60_000),
    attempts: integer().notNull().default(0),
    queuedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    sentAt: tstz(),
    ackedAt: tstz(),
    completedAt: tstz(),
    /** When what follows the outcome (snapshot, change set, sample) had run. See settle.ts. */
    settledAt: tstz(),
    result: jsonb(),
    error: text(),
  },
  (t) => [
    index().on(t.edgeId, t.status),
    index().on(t.repeaterId, t.queuedAt),
    // The sweeper looks for these every few seconds, among far more finished commands.
    index("commands_open_idx")
      .on(t.queuedAt)
      .where(sql`${t.status} in ('queued', 'sent', 'acked')`),
    index("commands_unsettled_idx")
      .on(t.completedAt)
      .where(sql`${t.settledAt} is null`),
  ],
);

// Append-only and hash-chained. A trigger in migration 0001 rejects UPDATE and DELETE.
export const auditEvents = pgTable(
  "audit_events",
  {
    id: bigserial({ mode: "number" }).primaryKey(),
    occurredAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    actorUserId: text(),
    actorKind: actorKind().notNull(),
    action: text().notNull(),
    resourceType: text(),
    resourceId: text(),
    commandId: uuid(),
    details: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    ip: inet(),
    userAgent: text(),
    prevHash: bytea(),
    hash: bytea().notNull(),
  },
  (t) => [index().on(t.resourceType, t.resourceId), index().on(t.actorUserId)],
);

// TimescaleDB hypertable (migration 0001). The primary key includes the time column, as required.
export const telemetrySamples = pgTable(
  "telemetry_samples",
  {
    repeaterId: uuid().notNull(),
    collectedAt: timestamp({ withTimezone: true }).notNull(),
    outcome: telemetryOutcome().notNull(),
    batteryMv: integer(),
    noiseFloor: integer(),
    lastRssi: integer(),
    lastSnr: real(),
    uptimeS: integer(),
    txAirtimeS: integer(),
    rxAirtimeS: integer(),
    packetsRecv: integer(),
    packetsSent: integer(),
    txQueueLen: integer(),
    errEvents: integer(),
    /** Board temperature, from the node's sensor telemetry when it reports one. */
    temperatureC: real(),
    extra: jsonb().$type<Record<string, unknown>>(),
  },
  (t) => [primaryKey({ columns: [t.repeaterId, t.collectedAt] })],
);

// Contacts a radio has heard (node.discovered / node.advert), offered as "available to add".
export const discoveredNodes = pgTable(
  "discovered_nodes",
  {
    radioId: uuid()
      .notNull()
      .references(() => radios.id, { onDelete: "cascade" }),
    publicKey: text().notNull(),
    name: text().notNull(),
    nodeType: text().notNull(),
    lastAdvertAt: tstz(),
    details: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.radioId, t.publicKey] })],
);

/** One neighbor in a snapshot: its key prefix, when the repeater last heard it, and the SNR (dB). */
export interface StoredNeighbour {
  prefix: string;
  heardAt: string;
  snr: number;
}

/**
 * A repeater's neighbor table as read once. A read that stopped part-way is `complete = false` until
 * a follow-up reads the rest into the same row. A read that could not run, or got no reply, is a row
 * with that outcome and no neighbors, so gaps are explicit.
 */
export const neighbourSnapshots = pgTable(
  "neighbour_snapshots",
  {
    repeaterId: uuid()
      .notNull()
      .references(() => repeaters.id, { onDelete: "cascade" }),
    collectedAt: timestamp({ withTimezone: true }).notNull(),
    neighbours: jsonb().$type<StoredNeighbour[]>().notNull(),
    outcome: telemetryOutcome().notNull().default("ok"),
    complete: boolean().notNull().default(true),
    /** How many neighbors the repeater said it has. */
    total: integer(),
    /** `binary`: the paged request; `cli`: older firmware, one reply's worth. */
    source: text(),
    /** The last command that read into this snapshot. */
    commandId: uuid(),
    error: text(),
  },
  (t) => [primaryKey({ columns: [t.repeaterId, t.collectedAt] })],
);

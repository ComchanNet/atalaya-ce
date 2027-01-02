# Atalaya — Implementation Plan

> **Historical.** This plan was written before the work and is not kept up to date: parts of it,
> such as the audit log's database permissions, differ from what was built. For how Atalaya works now, read the
> [README](../README.md) and the [operations guide](operations.md).

Atalaya is a hosted service that helps LoRa mesh operators maintain their equipment. It keeps repeater configuration under control and records telemetry over time. MeshCore is supported first. The design keeps every technology-specific concern behind a driver interface, so other mesh stacks (for example Meshtastic) can be added later without touching the core.

**Deliverables:** two Docker images.

| Image | Purpose |
|---|---|
| `atalaya/server` | Next.js UI, REST/Server Action APIs, the edge WebSocket gateway, and background workers (scheduler, command dispatcher). Horizontally scalable; Postgres is the source of truth, and Redis carries cache, pub/sub and job queues. |
| `atalaya/edge` | A small Node.js agent that users run next to one or more MeshCore companion radios (USB serial or TCP). It authenticates with an API key and keeps an outbound WebSocket to the server, so it works behind NAT and firewalls. Radios are added in the UI, then pushed to the edge to be tested and confirmed. |

---

## 1. Architecture overview

```
                         ┌───────────────────────── Hosted ─────────────────────────┐
 Browser ──HTTPS──▶  LB  │  atalaya/server  (N replicas)                            │
 (RSC, Server Actions,   │  ┌──────────────┐  ┌──────────────┐  ┌───────────────┐   │
  SSE live updates)      │  │ Next.js app  │  │ Edge WS      │  │ Workers       │   │
                         │  │ UI + API     │  │ gateway      │  │ (BullMQ)      │   │
                         │  └──────┬───────┘  └──────┬───────┘  └──────┬────────┘   │
                         │         └────────┬────────┴──────────┬──────┘            │
                         │            ┌─────▼─────┐       ┌─────▼─────┐             │
                         │            │PostgreSQL │       │  Redis    │             │
                         │            │(truth,    │       │(cache,    │             │
                         │            │ audit,    │       │ pub/sub,  │             │
                         │            │ telemetry)│       │ queues,   │             │
                         │            └───────────┘       │ presence) │             │
                         │                                └───────────┘             │
                         └──────────────────────────────────────▲───────────────────┘
                                                                │ WSS (outbound from edge)
                         ┌──────────── Operator site ───────────┴───────┐
                         │  atalaya/edge ──USB/TCP──▶ MeshCore companion │
                         │  (1 queue/radio)          radios (1..n)      │
                         │                                 │  LoRa      │
                         │                    repeaters ◀──┴──▶ repeaters│
                         └──────────────────────────────────────────────┘
```

Key facts that shape the design (from MeshCore.js):

- The edge connects to a **companion radio** (`NodeJSSerialConnection` for USB, `TCPConnection` for Wi-Fi/TCP firmware). Repeaters are **remote nodes reached over LoRa** through that radio. They appear as contacts (`AdvType.Repeater`) keyed by a 32-byte public key.
- Remote operations go through `login(pubKey, password)`, then `getStatus`, `getTelemetry` (Cayenne LPP), `getNeighbours`, and CLI commands sent with `sendTextMessage(pubKey, text, TxtTypes.CliData)`. Replies come back as contact messages from that public key.
- Radio airtime is scarce and the companion matches requests to responses one at a time. **Each radio needs a strict serial command queue**, generous timeouts (10–30 s for multi-hop), and spread-out scheduled work.
- `serialport` is a native module, so the edge image must be glibc-based and multi-arch (amd64 and arm64 for Raspberry Pi).

---

## 2. Technology choices

| Concern | Choice | Rationale |
|---|---|---|
| Runtime | Node.js 24 LTS, TypeScript (strict) | One language for server, edge and shared packages |
| Monorepo | pnpm workspaces + Turborepo | Shared protocol/driver packages, cached builds |
| Web framework | Next.js 16 App Router, React 19, RSC | Server Components for data-heavy pages; Server Actions for mutations |
| UI | Tailwind CSS v4 + shadcn/ui (Radix), lucide icons | Accessible primitives you own; consistent design tokens |
| Forms | react-hook-form + zod (shared schemas) | Same schema validates client, Server Action and driver |
| Charts | shadcn/ui charts (Recharts); uPlot for dense time series | Fast rendering of long telemetry windows |
| CLI console | xterm.js | Real terminal UX for the admin CLI |
| ORM / migrations | Drizzle ORM + drizzle-kit | Typed SQL, good Postgres feature coverage, plain SQL migrations for TimescaleDB setup |
| Database | PostgreSQL 17+ with TimescaleDB | Relational truth, JSONB for driver-specific config, append-only audit, hypertables and continuous aggregates for telemetry |
| Cache / bus | Redis 7+ (or Valkey) | Cache, pub/sub fan-out between replicas, BullMQ queues, edge presence |
| Jobs | BullMQ (job schedulers for hourly telemetry, email sending) | Distributed, deduplicated, retries, works across replicas |
| Email | Postal via `@atech/postal`, behind a `Mailer` interface; React Email templates | Self-hosted delivery. The library is untyped CommonJS (v1.0.0), so a small typed wrapper isolates it. A log adapter prints emails and links in local development |
| Auth | Better Auth (Drizzle adapter): username or email + password, sign-up disabled, `username` and `admin` plugins; OAuth/OIDC addable later as strategies | Self-hosted, session cookies, good Next.js integration |
| Edge WebSocket | `ws` on a custom Node server | App Router route handlers cannot upgrade to WebSocket |
| Browser live updates | Server-Sent Events from a route handler, fed by Redis pub/sub | One-way, proxy-friendly, no custom client protocol |
| Validation | zod 4 | Shared between UI, API, protocol and drivers |
| Logging / tracing | pino (JSON) + OpenTelemetry (`instrumentation.ts`) | Structured logs, traces across web → Redis → edge |
| Testing | Vitest, Testing Library, Playwright, Testcontainers (Postgres, Redis) | Unit, integration and end-to-end with a simulated radio |

---

## 3. Repository layout

```
atalaya/
├─ apps/
│  ├─ server/                 # Next.js app + custom server (UI, API, WS gateway, workers)
│  │  ├─ src/app/             # App Router routes
│  │  ├─ src/server/          # server-only: dal/, services/, gateway/, workers/, auth/
│  │  ├─ src/components/      # UI components (shadcn/ui in components/ui)
│  │  ├─ server.ts            # custom HTTP server: Next handler + WS upgrade + workers
│  │  └─ Dockerfile
│  └─ edge/                   # edge agent
│     ├─ src/                 # main.ts, ws-client.ts, radio/, queue.ts, outbox.ts
│     └─ Dockerfile
├─ packages/
│  ├─ protocol/               # zod schemas + types for the edge⇄server WS protocol (versioned)
│  ├─ driver-core/            # technology-neutral interfaces, operation types, field descriptors
│  ├─ driver-meshcore/        # MeshCore implementation (definition + edge runtime)
│  ├─ db/                     # Drizzle schema, migrations, seed
│  ├─ auth-policy/            # role/capability matrix, pure functions, heavily unit-tested
│  ├─ mailer/                 # Mailer interface, Postal adapter, log adapter, React Email templates
│  └─ config/                 # shared tsconfig, eslint, prettier
├─ docker/compose.yaml        # local dev: timescaledb, redis, server, edge (simulated radio)
├─ .github/workflows/         # CI: lint, typecheck, test, build and push multi-arch images
└─ docs/
```

---

## 4. Technology driver interface (extensibility)

Each technology is split into two halves. The **definition** is pure, has no I/O, and is safe to import on the server. The **edge runtime** does the I/O and runs only on the edge. The server never talks to a radio. It only plans operations, and the edge only executes them.

```ts
// packages/driver-core
export type TechnologyId = 'meshcore' /* | 'meshtastic' | ... */;

export interface TechnologyDefinition<TConfig = unknown, TTelemetry = unknown> {
  id: TechnologyId;
  displayName: string;
  transportSchema: z.ZodType<TransportConfig>;  // fields for the Add radio form (usb path, tcp host/port)
  capabilities: {
    cli: boolean; remoteConfig: boolean; telemetry: boolean;
    neighbours: boolean; reboot: boolean;
  };

  // Configuration model
  configSchema: z.ZodType<TConfig>;
  configFields: ConfigFieldDescriptor[];   // drives the generated config form (group, label, unit,
                                            // input type, min/max, help text, danger level, needsReboot)

  // Planning (pure)
  planConfigRead(): Operation[];                              // full read when a repeater is added
  parseConfigRead(results: OperationResult[]): TConfig;
  diffConfig(current: TConfig, desired: TConfig): ConfigChange[];   // field-level changes only
  planConfigApply(changes: ConfigChange[]): Operation[];      // only the commands for changed fields
  planVerify(changes: ConfigChange[]): Operation[];           // re-read only what changed

  // Telemetry
  planTelemetryCollect(): Operation[];
  normalizeTelemetry(results: OperationResult[]): NormalizedTelemetry<TTelemetry>;

  // Safety
  redact(op: Operation): Operation;     // hide secrets before audit/logging
  classifyCli(command: string): 'read' | 'write' | 'dangerous';
}

export interface EdgeRuntime {
  probe(transport: TransportConfig): Promise<RadioInfo>;     // test a radio, then close the link
  connect(transport: TransportConfig): Promise<RadioInfo>;   // one runtime instance per radio
  disconnect(): Promise<void>;
  discoverNodes(): Promise<DiscoveredNode[]>;                // contacts of type repeater
  execute(target: NodeRef, op: Operation, signal: AbortSignal): Promise<OperationResult>;
  on(event: 'advert' | 'disconnected' | 'nodeDiscovered', cb: (e: unknown) => void): void;
}

export type Operation =
  | { kind: 'login'; role: 'guest' | 'admin' }
  | { kind: 'cli'; command: string; expect?: 'ok' | 'value' }
  | { kind: 'status' } | { kind: 'telemetry' } | { kind: 'neighbours'; count?: number }
  | { kind: 'reboot' };
```

A `DriverRegistry` on each side maps `TechnologyId` to its implementation. Repeaters, config snapshots and telemetry rows all carry a `technology` column. Common metrics go in typed columns and technology-specific data goes in JSONB, so a new driver needs no schema changes in the core tables.

The edge runs a `RadioManager` that holds one `EdgeRuntime` instance and one command queue per radio, so an edge can serve several radios of different technologies. It also lists the serial ports it can see, which the UI offers when someone adds a USB radio.

### 4.1 MeshCore driver specifics

- **Edge runtime:** wraps `@liamcottle/meshcore.js`. `NodeJSSerialConnection(path)` for USB, `TCPConnection(host, port)` for TCP. On connect it calls `getSelfInfo`, `syncDeviceTime` and `getContacts`, and reports repeaters (`AdvType.Repeater`) as discovered nodes. It also sets the radio's contact policy, which the radio keeps in flash: add repeaters only (manual-add mode with the repeater auto-add bit), and when the list is full replace the oldest contact. It writes only what differs, reads it back, and reports the result with the radio's info; firmware without the auto-add config is left alone. It also sets the settings the server keeps for the radio (`radio.sync` carries them): today the path hash size, written with `CMD_SET_PATH_HASH_MODE` (61, the size less one) and read back from `DEVICE_INFO` (byte 81, firmware v1.14 and protocol v10 on). A radio test does not change the radio.
- **Login session cache:** one login per repeater per session window, always with a blank password, which the repeater answers with the enrolled radio's saved admin rights (repeater v1.9.1 and later). Re-login on auth failure.
- **Routes:** a companion keeps one path per contact and sends direct along it, or floods when it has none. It learns the path from the reply to a flood and never gives it up by itself, so after the mesh changes it keeps sending along a path that no longer arrives. Around each command to a node the edge reads the contact's path (`CMD_GET_CONTACT_BY_KEY`, or the contact list on firmware without it) and reports the route the command started on and the one the radio holds after it. When the server asks for a route, the edge sets it first: `CMD_RESET_PATH` for flood, or the radio's own contact record with only the path changed (`CMD_ADD_UPDATE_CONTACT`). Path lengths carry the hop hash size (1 to 3 bytes) in their top two bits; a path with no hops is kept at size 1, whatever its bits say. See 9.6.
- **CLI correlation:** send with `TxtTypes.CliData`. Wait for the next `CliData` contact message whose `pubKeyPrefix` matches, and allow only one outstanding CLI command per repeater. A timeout produces `timeout`, never a guessed success.
- **Config fields (initial set):** name; radio (freq, bw, sf, cr); tx power; lat/lon; advert interval; flood advert interval; flood max; repeat on/off; airtime factor; rx/tx/direct tx delay; guest password; allow read-only; path hash size; power saving; region scopes and default scope. Each maps to a `get <key>` / `set <key> <value>` pair, except the region fields, which are read with `region` and `region default` and changed with `region` commands (see 9.3), and power saving (v1.12 on), which is read with `powersaving` and changed with `powersaving on` or `off`. **Pin the supported firmware versions and generate this mapping from a versioned table**, because the repeater CLI changes between releases. Read the firmware version (`ver`) during onboarding. Supported: repeater v1.9.1 and later, companion v1.11.0 and later (latest recommended); onboarding refuses older firmware with an upgrade message. A setting the repeater's version lacks shows as unsupported instead of failing. Repeater v1.18 moved radio settings into an internal settings table, so check the command names from that version on.
- **Danger levels:** radio parameter changes (freq, bw, sf, cr) can strand a repeater off-mesh once it reboots. Mark these `dangerous`: they need typed confirmation in the UI and are Admin-only.
- **Telemetry collected:** `getStatus` (battery mV, noise floor, last RSSI/SNR, tx queue, packets sent/received, flood/direct counters, airtime, uptime, error events, dupes) plus `getTelemetry` (LPP sensors such as voltage and temperature). Neighbors are optional, on a slower cadence such as daily.

---

## 5. Edge ⇄ server protocol

Transport: `wss://<host>/api/edge/v1/ws`. The edge sends `Authorization: Bearer atl_edge_<key>`. Every message is a JSON envelope validated by zod on both ends (`packages/protocol`).

```ts
{ v: 1, type: string, id: string /* uuid */, ts: number, payload: unknown, replyTo?: string }
```

| Direction | Type | Purpose |
|---|---|---|
| edge → server | `hello` | agent and protocol version, edge revision, supported technologies, serial ports it can see, version of the radio set it is running |
| server → edge | `welcome` | edge id, heartbeat interval, limits, feature flags |
| both | `ping` / `pong` | app-level heartbeat every 25 s (plus WS ping frames) |
| edge → server | `edge.inventory` | serial ports currently visible (path, by-id name, USB vendor/product), sent on connect and on change |
| server → edge | `radio.test` | `{testId, technology, transport}`; the edge opens a temporary link and does not keep it |
| edge → server | `radio.test.result` | success with radio self-info (public key, name, firmware, radio params, battery), or the error and the step that failed |
| server → edge | `radio.sync` | full set of confirmed radios + version, each with the settings to set on it (path hash size) and, for an observer, its region and brokers (§9.7); the edge connects new, reconnects changed, closes removed |
| edge → server | `radio.sync.ack` | version applied + the state of each radio |
| edge → server | `radio.status` | one radio connected / disconnected / error, with `radioId` |
| server → edge | `credential.set` | `{publicKey, password}` for a one-time enrollment; held in memory only by the server, discarded by the edge after use |
| edge → server | `credential.status` | per repeater: whether it trusts this radio as admin or guest, or the last failure; never a password |
| server → edge | `cmd.request` | `{commandId, radioId, target: {publicKey, route?}, operations: Operation[], timeoutMs}`; never a password; logins use a blank password, which the repeater's access list answers with admin rights. `route` (flood, or a direct path) is set on the radio before the operations |
| edge → server | `cmd.ack` | accepted into that radio's queue (position) |
| edge → server | `cmd.progress` | per-operation result as it completes |
| edge → server | `cmd.result` | final status `succeeded / failed / timeout / cancelled` + results; for a command to a node, the route the radio held before and after it |
| server → edge | `cmd.cancel` | cancel a queued command |
| edge → server | `node.discovered`, `node.advert` | contacts and adverts seen by a radio, with `radioId` |
| edge → server | `observer.status` | per observer broker of a radio: connecting, connected (with packets sent) or error; never a password |
| server → edge | `edge.revoke` | key revoked; edge disconnects and stops retrying |
| server → edge | `received` | the server handled the `cmd.result`, `radio.test.result` or `credential.status` with this id (protocol 6); until then the edge keeps it, and sends it again on its next connection |

Rules:

- **Idempotency:** `commandId` is the idempotency key. The edge remembers recently completed ids and returns the cached result if a command is resent.
- **Delivery:** commands are persisted in Postgres *before* dispatch. On (re)connect the server replays `queued` and `sent` commands that haven't timed out. The edge persists results the server has not confirmed to a small outbox file on a volume and delivers it on reconnect, at most 50 frames a second.
- **Back-pressure:** the server caps in-flight commands per radio. The edge runs one serial queue per radio, so radios work in parallel, each with priorities: interactive CLI > config apply > config read > telemetry.
- **Versioning:** `hello` advertises the protocol version. The server supports N and N-1 and rejects older versions with a clear upgrade message shown in the UI. Version 3 added observers; the server sends observer settings only to edges on 3 or later.
- **Limits:** maximum frame size of 64 KiB, per-key connection limit (one active socket per key, where a newer connection replaces an older one), and rate limiting on handshake failures.

---

## 6. Multi-instance routing (Redis)

- **Presence:** when a server replica accepts an edge socket, it sets `edge:{edgeId}:owner = {instanceId}` with a 60 s TTL, refreshed by heartbeat, and marks the edge online in Postgres (`last_seen_at`).
- **Dispatch:** any replica that needs to send a command writes the `commands` row and then publishes to `instance:{instanceId}:cmd`. If no owner is present, the command stays `queued` and is replayed on connect.
- **Results:** the owning replica updates Postgres and publishes to `repeater:{id}:events` and `user:{id}:events`. Browser SSE handlers on any replica subscribe to those channels.
- **Revocation and kicks:** publish `instance:{id}:control` to close a socket immediately.
- **Locks:** a Redis lock per repeater (`lock:repeater:{id}:config`) prevents two concurrent config applies.
- **Cache:** effective-permission cache `perm:{userId}:{resourceId}` (TTL 60 s, deleted on grant changes) and latest telemetry per repeater for dashboards.

---

## 7. Data model (PostgreSQL)

```
users(id, username, email, name, role ('site_admin'|'user'), must_change_password,
      disabled_at, created_by, created_at)          -- Better Auth user + username/admin plugins
sessions, accounts, verifications                  -- Better Auth: one accounts row per sign-in strategy

edges(id, owner_id → users, name, key_prefix, key_hash, created_at, last_seen_at,
      status, agent_version, protocol_version, inventory jsonb /* serial ports seen */,
      radio_set_version int, radio_set_applied_version int, revoked_at)

radios(id, edge_id → edges, owner_id → users, name, technology,
       transport ('usb'|'tcp'|'simulated'), transport_config jsonb /* path | host, port */,
       status ('draft'|'testing'|'test_failed'|'tested'|'active'|'error'|'disabled'),
       self_public_key NULL, self_info jsonb /* name, firmware, radio params, path hash size */,
       settings jsonb /* set on the radio at each connect: { pathHashSize? } */,
       observer_region NULL /* IATA code; null: no observer */, observer_status jsonb /* per broker, as the edge reports */,
       last_test_id NULL, last_tested_at, last_test_error,
       confirmed_by → users NULL, confirmed_at, last_connected_at, created_at,
       UNIQUE(owner_id, technology, self_public_key))

properties(id, owner_id → users, name, description, location, created_at)

repeaters(id, owner_id → users, property_id → properties NULL, radio_id → radios /* fixed at creation */,
          technology, public_key, name, firmware_version,
          trust_status jsonb /* per role: trusted_at, failed_at, last_error; reported by the edge */,
          telemetry_enabled bool default true, telemetry_interval_min int default 60,
          current_snapshot_id → config_snapshots, status, last_seen_at,
          route jsonb NULL /* as the radio holds it, after the last command */, route_reported_at,
          route_next jsonb NULL /* set with the next command */, route_next_reason ('failures'|'user'),
          route_fail_streak int, route_tried jsonb /* route keys left since the last reply */,
          UNIQUE(owner_id, technology, public_key))

repeater_routes(id, repeater_id → repeaters, route_key /* 'flood' or '<hash size>:<hops hex>' */, route jsonb,
                source ('flood'|'learned'|'added'), successes, failures, reply_ms_total,
                last_success_at, last_failure_at, created_at, UNIQUE(repeater_id, route_key))

grants(id, user_id → users, resource_type ('property'|'repeater'), resource_id,
       role ('admin'|'editor'|'viewer'), granted_by → users, created_at,
       UNIQUE(user_id, resource_type, resource_id))
email_deliveries(id, kind ('account_setup'|'password_reset'|'share_notice'), to_email, postal_message_id, postal_token,
                 status, error, created_at)

config_snapshots(id, repeater_id, technology, config jsonb, source ('read'|'apply'|'verify'|'drift'),
                 captured_at, command_id NULL)
config_change_sets(id, repeater_id, requested_by, base_snapshot_id, changes jsonb,
                   status ('pending'|'applying'|'applied'|'partial'|'failed'|'conflict'), created_at, completed_at)

commands(id, repeater_id NULL, edge_id, radio_id, change_set_id NULL, kind ('config.read'|'config.apply'|'enrol'|
         'cli'|'telemetry'|'discover'|'reboot'), operations jsonb /* redacted */, status,
         requested_by NULL, origin ('user'|'scheduler'|'system'), attempts,
         queued_at, sent_at, acked_at, completed_at, result jsonb, error)

audit_events(id bigserial, occurred_at, actor_user_id NULL, actor_kind, action, resource_type,
             resource_id, command_id NULL, details jsonb, ip inet, user_agent,
             prev_hash bytea, hash bytea)            -- append-only, hash-chained

telemetry_samples(repeater_id, collected_at, outcome ('ok'|'timeout'|'edge_offline'|'radio_offline'|'error'),
                  battery_mv, noise_floor, last_rssi, last_snr, uptime_s, tx_airtime_s, rx_airtime_s,
                  packets_recv, packets_sent, tx_queue_len, err_events, extra jsonb,
                  PRIMARY KEY (repeater_id, collected_at))   -- TimescaleDB hypertable
telemetry_daily                                             -- continuous aggregate (min/max/avg per day)

neighbour_snapshots(repeater_id, collected_at, neighbours jsonb)
```

Notes:

- **Radios:** a radio belongs to one edge, and an edge can have any number of radios. Only `active` radios are in the set pushed to the edge. `radio_set_version` goes up on every confirmed change, and `radio_set_applied_version` records what the edge last acknowledged, so the UI can show a pending sync. A companion's own public key is unique per owner, so the same radio cannot be registered twice.
- **Users:** accounts are created only by site admins. `role` separates site admins (who manage accounts) from everyone else, and is unrelated to the per-resource Admin/Editor/Viewer roles. Each sign-in strategy a user has is a row in Better Auth's `accounts` table, so strategies can be added later without changing `users`.
- **Repeaters stay on their radio:** `radio_id` is set when a repeater is added and never changes, because the repeater's trust is tied to that radio's identity. To reach it through another radio, remove it and add it again.
- **Repeater passwords:** the admin password is stored by neither the server nor the edge. It is used once to enroll the radio with the repeater (§9.2a); from then on the repeater's access list holds the trust. The guest password is an ordinary config setting, hidden from Viewers with the rest of the config and redacted in logs and audit entries. The server keeps only `trust_status`, as the edge reports it.
- **MQTT brokers:** `mqtt_brokers(id, owner_id → users, name, url, auth ('none'|'password'|'token'), username, password_sealed, token_audience)` and `radio_observer_brokers(radio_id, broker_id)`. A broker belongs to one user. Its password is sealed with AES-256-GCM under a key derived (HKDF) from `BETTER_AUTH_SECRET`, separate from the relay key, and bound to the broker's id; the UI only learns that one is set. Changing `BETTER_AUTH_SECRET` means entering broker passwords again.
- **Edge API keys:** formatted as `atl_edge_<prefix>_<secret>` with 256 bits of entropy. Only a SHA-256 hash and the display prefix are stored. A key is shown once at creation, and users can rotate or revoke it.
- **Audit immutability:** a trigger rejects `UPDATE` and `DELETE` on `audit_events`. Each row hashes `prev_hash || canonical(row)`, so a change made around the app is detectable. The app and its migrations use one database user, which owns the table: a separate one with `INSERT, SELECT` only was planned, and dropped because each server migrates on start and self-hosters would have two users to keep. So the log guards against mistakes and against changes by someone who does not rebuild the chain, not against whoever holds the database password; the operations guide says so. A verification job checks the chain nightly. Implementation notes (milestone 6): every field is hashed, `null` when absent, with details normalized through JSON and the address as Postgres prints it, so a row verifies from its stored form; rows written before that left absent fields out, and the verifier accepts those forms too. The nightly job (BullMQ scheduler at 03:17 UTC, one run at a time across replicas) walks the whole chain, since a run that resumed from the last good row would miss an older row changed since. It then checks that the newest row of the last intact chain is still there, or a chain cut short would pass. The result is kept in Redis and shown to site admins.
- **Telemetry (TimescaleDB):** `telemetry_samples` is a hypertable on `collected_at` with 30-day chunks. The continuous aggregate `telemetry_daily` holds min, max and average per metric per repeater per day and serves charts longer than 30 days. Chunks older than 30 days are compressed (segmented by `repeater_id`). A retention policy drops raw rows after 13 months; the daily aggregate is kept. Drizzle migrations set these up in raw SQL (`create_hypertable`, `add_continuous_aggregate_policy`, `add_compression_policy`, `add_retention_policy`).

---

## 8. Access control

Roles, from highest to lowest: **Owner** (implicit: `owner_id` on the property or repeater), **Admin**, **Editor**, **Viewer**.

**Effective role** for a user on a repeater = `owner` if they own it; otherwise the highest of (grant on the repeater, grant on its property). Grants never reduce access that ownership gives.

| Capability | Owner | Admin | Editor | Viewer |
|---|:-:|:-:|:-:|:-:|
| View telemetry and status | ✓ | ✓ | ✓ | ✓ |
| View configuration | ✓ | ✓ | ✓ | – |
| Edit configuration (non-dangerous fields) | ✓ | ✓ | ✓ | – |
| Edit dangerous fields (radio params), reboot | ✓ | ✓ | – | – |
| Use CLI console | ✓ | ✓ | – | – |
| View audit / command history | ✓ | ✓ | own actions + config history | – |
| Manage grants (admin, editor, viewer) | ✓ | ✓ (within scope) | – | – |
| Remove or downgrade the owner | – | – | – | – |
| Transfer ownership, delete repeater or property, manage edges, radios and API keys, enroll repeaters with their password | ✓ | – | – | – |

Rules:

- Owner access is not a grant row, so it can't be revoked through the grants API. That enforces "Admin cannot remove the owner" structurally.
- An Admin on a **property** can manage grants on the property and on every repeater in it. An Admin on a **repeater** can manage grants only on that repeater.
- A repeater belongs to at most one property, and the property must have the same owner.
- All checks live in one **data access layer** (`src/server/dal`) built on pure functions in `packages/auth-policy`, e.g. `can(role, 'config:write', {dangerous})`. Pages, Server Actions, route handlers and the CLI endpoint all call the DAL. Nothing checks permissions ad hoc. `proxy.ts` (Next 16's middleware) only gates "is signed in".
- Every grant change writes an `audit_events` row.
- Sharing: a grant names an existing account, found by username or email. There is no sign-up, so an address without an account is refused with a note to ask a site admin. The grantee gets a notice by email through Postal (BullMQ job with retries, recorded in `email_deliveries`).
- Only the edge's owner can add, test, confirm, change or remove that edge's radios, and enroll repeaters.
- Implementation notes (milestone 3): capabilities live in `packages/auth-policy` (`CAPABILITIES`, `can`, `effectiveRole`, `checkGrantChange`) and `src/server/dal` is the only caller. Sending an advert counts with re-reading settings (Editor and up). Editors' history shows their own commands plus settings reads and applies. A user with no role on a resource gets "not found", so its existence is not revealed; a role without the capability gets "forbidden". Grants have no foreign key to their resource, so deleting a property or repeater deletes its grants in the same transaction. Repeater commands always run on the owner's radio, whoever asks.

### 8.1 Sign-in and site administration
- **Embedded sign-in, no sign-up:** `/sign-in` is an app page with a username-or-email and password form. There is no sign-up page or endpoint; Better Auth runs with sign-up disabled.
- **Bootstrap admin:** on first start, if there are no users, the server creates the site admin `admin`. Its password comes from `ATALAYA_ADMIN_PASSWORD`, or is generated and printed once to the server log. The first login must replace it. A Postgres advisory lock makes sure only one replica runs this.
- **User manager:** site admins get `/admin/users` to list, create, disable and delete accounts, reset passwords, and grant or remove site admin. A new user gets a one-time set-password link by email through Postal, or a temporary password that must be changed at first login. The last site admin cannot be removed or demoted. The bootstrap admin creates the operator's own account here.
- **Site admin is not resource access:** it allows managing accounts only. Edges, radios and repeaters still need ownership or a grant.
- **Pluggable strategies:** each sign-in method is an `AuthStrategy` entry (id, label, kind `credentials` | `redirect`, Better Auth plugin), enabled via `ATALAYA_AUTH_STRATEGIES` (default `password`). The sign-in page renders a form or button per enabled strategy. A user can hold several strategies as `accounts` rows. Adding OAuth/OIDC later (Better Auth `genericOAuth` or social providers) is a new entry plus its settings. External sign-in only links to accounts a site admin already created, matched on a verified email, so the no-sign-up rule holds.

---

## 9. Core flows

### 9.1 Edge onboarding
1. The user creates an edge in the UI and receives the API key once, with a ready-to-copy `docker run` / compose snippet. The edge needs only the key and the server URL, because radios are added later in the UI.
2. The edge starts, opens the WSS connection and sends `hello` with the serial ports it can see. The server verifies the key hash, binds the socket, marks the edge online, and sends `radio.sync` with any radios already confirmed.
3. Each connected radio reports the repeater contacts it knows with `node.discovered`. The UI shows them as "available to add".

### 9.1a Adding a radio (test, then confirm)
1. The owner opens an edge and chooses **Add radio**, then picks the technology, a name and the transport. For USB the form lists the serial ports the edge reported, preferring stable `/dev/serial/by-id/...` paths. For TCP it asks for host and port.
2. Saving creates the radio as `draft`. **Test** sends `radio.test` to the edge and sets the status to `testing`.
3. The edge checks the settings against its local rules, opens a temporary link with `probe()`, reads the radio's self-info (for MeshCore `getSelfInfo`, `deviceQuery` and battery), then closes the link. It refuses a port that another active radio is using.
4. The UI shows the result live: public key, name, firmware, frequency and radio parameters, and battery. On failure it shows the step that failed, such as port not found, permission denied, no response or unsupported firmware. A public key already registered to another radio is flagged.
5. The owner **confirms**. The radio becomes `active`, `radio_set_version` goes up, and the server sends `radio.sync`. The edge connects the radio for good, starts its queue, reports `radio.status`, and acknowledges the version.
6. The edge keeps the set in memory only. The server sends the whole set right after every welcome, so after a restart the edge connects its radios once it reaches the server; it stores nothing about them.
7. Changing a radio's transport goes through the same test and confirm steps, and the running link stays up until the new settings are confirmed. The test must report the same radio public key, because the radio's repeaters trust that identity. A disabled or removed radio drops out of the next `radio.sync`. Its repeaters show as unreachable until it is enabled again; a radio can be removed only after its repeaters are removed, because repeaters cannot move to another radio.

### 9.2 Adding a repeater (initial config read)
1. The owner picks a discovered node (or pastes a public key), picks the radio that reaches it and optionally a property, and enters the admin password, which the edge uses once to enroll its radio with the repeater (§9.2a). The chosen radio is permanent for that repeater.
2. The server creates the repeater, then enqueues a `config.read` command from `planConfigRead()`: login(admin), `ver`, then all `get` commands.
3. The edge executes it serially and streams progress. The server runs `parseConfigRead`, stores a `config_snapshots(source='read')` row and sets it as `current_snapshot_id`.
4. The UI shows progress live over SSE. Partial reads are stored with per-field status (unknown fields are grayed out with a "re-read" action).
5. The hourly telemetry schedule is registered.

### 9.2a Repeater credentials (trust held on the radios)
1. The owner enters the repeater's admin password once: when adding the repeater, or later if the repeater stops trusting the radio. The server relays it in one `credential.set` message and holds it only in memory; it is never written to the database, logs, job queues or traces. If the edge is offline the request fails instead of being queued.
2. The edge runs an `enrol` command: it logs in with the password, has the repeater record the companion radio's public key as a trusted admin client in its access list (MeshCore repeater ACL, e.g. `setperm <companion-key> <permissions>`), then drops the password from memory. Nothing is written to the edge's volume.
3. Later logins use a blank password. From repeater v1.9.1, a blank-password login from a radio in the access list gets that radio's saved rights, so an enrolled radio logs in as admin and Atalaya never needs the guest password. The edge must not log in with a non-empty guest password: through v1.18 that resets the radio's role to guest. The admin password is never sent again.
4. The edge reports `credential.status`. If the repeater forgets the radio (factory reset, full access list, firmware change), it is marked untrusted and the UI asks the owner to enroll it again.
5. The CLI `password` command is relayed like `credential.set` and redacted before anything is stored or logged.
6. Implementation notes (milestone 2): between replicas the password crosses Redis sealed with AES-256-GCM, under a key derived from `BETTER_AUTH_SECRET` and bound to the command id. The gateway sends `credential.set` just before `cmd.request`, only to edges on protocol v2 or later; the edge keeps it for at most two minutes while it waits for its command, then until that command ends (its timeout is five minutes), and passes it only to the `enrol` operation. A stored command whose operations were redacted is never replayed. The enroll check refuses repeater firmware older than v1.9.1.

### 9.3 Editing configuration (minimal commands)
1. The config form is generated from `configFields` and pre-filled from the current snapshot. Dirty-field tracking is client-side.
2. On submit, a Server Action validates with `configSchema`, checks permissions (including danger level) and calls `diffConfig(current, desired)`. **Only changed fields become `ConfigChange`s.**
3. **Optimistic concurrency:** the change set records `base_snapshot_id`. If the current snapshot has moved on and touches the same fields, the result is `conflict` and the user is asked to review.
4. A per-repeater Redis lock is taken. `planConfigApply(changes)` emits only the matching `set` commands, followed by `planVerify(changes)` to re-read just those fields.
5. Results produce a new snapshot (`source='apply'`, with verified values). The change set becomes `applied`, `partial` (some fields failed) or `failed`. The UI shows per-field outcomes and flags fields that need a reboot.
6. Optional drift detection: a daily `config.read` writes a `drift` snapshot if values differ from what Atalaya last applied, and the UI shows a banner.
- Implementation notes (milestone 4): apply and verify run as one `config.apply` command (one login, the `set`s, then the `get`s); each `set` is optional so one refused setting does not stop the others. Per-field outcomes are `applied`, `failed`, `unverified` (set, but not read back) and `mismatch` (read back as something else). Applying needs the edge online, so a change is never queued for later. The lock is `atalaya:lock:repeater:<id>`, held for the command timeout plus a margin and released by compare-and-delete when the result arrives; reads, reboots and enrollment refuse while it is held. Write-only fields (guest password) travel sealed and are stored as `••••••` in commands and change sets. Each change writes `config.change_requested` (user) and `config.change_finished` (system) audit events.
- **Region scopes** (MeshCore v1.10 on) are one field holding the repeater's region tree as text, one region per line, indented one space under its parent, `^` after the home region and ` F` where floods are allowed: the shape the `region` command prints, with the root `*` (floods with no scope) first. It is read with `region` and stored in canonical order (siblings by name). A change becomes the fewest `region` commands that turn the old tree into the new one (puts, moves, `allowf`/`denyf`, `home`, removals deepest first, then `region save`); the firmware keeps changes in memory until saved. The tree is for reading: a region's parent changes nothing on the air. The firmware cuts the `region` reply at 159 characters, so a longer list is reported as unreadable and left to the CLI; a change sends at most 80 commands. The default scope (`region default`) is a separate field that must name a listed region that allows floods; the firmware saves it at once. Commands an apply sends set its timeout (12 s each, 3 to 10 minutes), and the Redis lock with it. Device Settings edits the tree as an outline: rows indented under their parent, a flood switch and a home choice per row, add inside, remove (with what is inside), and move in or out a level.

### 9.4 CLI console (Admin and Owner only)
- An xterm.js terminal. Each line is POSTed and the DAL authorizes it. `classifyCli` flags dangerous commands such as `set radio`, `password` and `reboot`, which need confirmation.
- The command is queued with top priority, and the response streams back over SSE.
- Every command and response is written to `commands` and `audit_events`, with secrets redacted (e.g. `password ****`).
- When a CLI `set` changes a modeled config field, the repeater is marked "config may be stale" and a targeted re-read is queued.
- Implementation notes (milestone 6): the console follows the design (a log of lines and replies with quick commands, not xterm.js), and each line is a Server Action rather than a POST plus SSE stream: the reply arrives through the existing per-user event stream, which re-renders the page. A line is one printable line of at most 160 characters; users get 30 lines a minute. Dangerous lines come back unsent until the repeater's name is typed, as for dangerous settings. Replies that can carry a secret (`password …`, `get`/`set guest.password`) are replaced by `••••••` in the gateway before the result is stored. Each line writes `cli.command` (user) and `cli.finished` (system, with the redacted reply). A successful `set` of a modeled setting sets the repeater to "reading" and re-reads only those settings. The Activity tab shows the repeater's audit trail (Owner and Admin: everything; Editor: their own actions and settings history), with CSV export that quotes cells and defuses spreadsheet formulas. Site admins see chain integrity and account events only; resource events stay with the people who have access.

### 9.5 Hourly telemetry
- There is a BullMQ job scheduler per repeater (`telemetry:{repeaterId}`, every `telemetry_interval_min`, default 60). Each repeater gets a **deterministic offset** within the hour, derived from a hash of its id, so one edge's repeaters don't all hit the radio at once.
- Each job: check whether the repeater's radio is connected. If it is, enqueue a `telemetry` command (login(guest), status, telemetry). If it isn't, write a sample with `outcome='edge_offline'` (or `radio_offline` when only the radio is down) so gaps are explicit.
- Results are normalized by the driver into `telemetry_samples`. The latest values are cached in Redis and published for live dashboards.
- Alerting on top of this can come later: low battery, high noise floor, missed N samples.
- Implementation notes (milestone 5): schedulers are BullMQ `every` + `offset` (offset = first four bytes of SHA-256 of the repeater id, modulo the interval). Each worker-role replica reconciles them at start and every five minutes, and leaves an unchanged scheduler untouched, so a restart adds no run; iteration job ids are deterministic, so replicas never run one twice. A collection is skipped while the previous one is still in flight. Scheduled commands have `origin='scheduler'` and no requester, and are left out of the repeater's command history. Temperature from the node's LPP sensors has its own column. `telemetry_daily` is real-time (`materialized_only = false`) so the year view reaches today. Health: online within two intervals, stale within a day, offline after that; battery charge is estimated from a single-cell lithium curve, low below 20 %. Latest values come from a `DISTINCT ON` query over the last week rather than a Redis cache for now.

### 9.5a Daily neighbors
- Each trusted repeater's neighbor table is read once a day (`neighbours:{repeaterId}` in its own `neighbours` queue) and kept in `neighbour_snapshots`. The edge reads it in pages with the binary `REQ_TYPE_GET_NEIGHBOURS` request, retrying each page itself; a read that stops part-way is resumed by a follow-up from the first row not read, into the same snapshot.

### 9.6 Routes to a repeater
- Every route a repeater's radio uses or learns is kept with its record: commands that reached the repeater (anything answered, a refusal included) and commands that got no reply. Flood is a route too. A path the radio learns from a flooded reply is added as soon as the edge reports it.
- After 2 commands in a row get no reply, the next command carries another route: the known path with the best success rate ((successes + 1) / (attempts + 2)) not yet tried since the last reply, the one that worked last on a tie. A path that has only failed is skipped; one never tried is a candidate. When no path is left, the next command floods, and the cycle starts over with every path.
- The route is spent once the edge set it (or could not). A failure of the radio itself (it did not confirm a send) says nothing about the route and is not counted.
- The repeater page's Paths tab shows the radio's current path (hops by hash, named when exactly one known node fits), a waiting switch and why, the run of failures, and every known path with its record. Editors can test now (a status check), flood next time, use a path for the next command, keep the current one, add a path by hand, and forget a path. Each is audited.
- **Hash sizes.** Each hop of a path is a relay's hash of 1, 2 or 3 bytes. A radio's path hash size sets the size in floods it starts, so the size of the paths it learns from their replies; repeaters forward every size, and firmware v1.13 and older drops 2- and 3-byte packets. The owner chooses it on the edge page, and the server keeps it on the radio row; changing it bumps the radio set, so the edge reconnects and sets it. A repeater's own size (`path.hash.mode`, v1.14 on) is one of its Device Settings. Paths of different sizes through the same relays are different routes, each with its own record; the Paths tab shows each path's size.

### 9.7 MQTT observers
- A radio can publish everything it hears to MQTT brokers, for services such as CoreScope that map the mesh. The format is MeshCore's packet-capture observer format, as `meshcore-mqtt-broker` expects it: topics `meshcore/{IATA}/{PUBLIC KEY}/packets`, `/raw` and `/status`; packet messages carry every value as a string (route `F`/`D`/`T`, packet type, SNR, RSSI, raw hex, the packet hash as 16 hex digits of SHA-256 over the payload type and payload); status is retained, `online` on connect and `offline` as the last will and on stop.
- Brokers are a shared list per user (**Settings → MQTT brokers**); each radio opts in on its edge page with a region (three-letter IATA code or `TEST`) and up to 8 brokers. Changing a radio's observer bumps the radio set without reconnecting the radio; changing or removing a broker bumps the set of every edge whose radios use it.
- Known services are the observer firmware's presets (`packages/driver-meshcore/src/observer-services.ts`, compared with the firmware's `MQTTPresets.h` in tests). That includes the logins the firmware publishes for services whose observers all share one; they are no secret. Choosing one creates an ordinary broker, or reuses the user's own with the same address, so nothing else knows of them. A device recognizes the address and audience of its own preset and uses that, with its certificate.
- Logins: none, username and password, or a MeshCore auth token (`v1_{PUBLIC KEY}` as username; an Ed25519 JWT signed on the radio with `CMD_SIGN_START/DATA/FINISH`, valid for an hour, with the broker's `aud` when set). The edge mints a token for every connection, as a job in the radio's queue so it never interleaves with a command; the private key never leaves the radio. Some firmware forks answer `SIGN_START` and then nothing, and stop answering for a while; a radio that does is not asked to sign again on that firmware, and its token brokers show why.
- The radio pushes every packet it hears (`PUSH_LOG_RX_DATA`, 0x88, with SNR and RSSI). The edge keeps one MQTT client per broker with its own backoff (2 s doubling to 5 min), queues up to 200 messages while one is down, and reports each broker's state in `observer.status`. While the radio is disconnected its observer is stopped, so brokers see it offline.
- The gateway unseals broker passwords only when it builds `radio.sync`; a password it cannot open (another secret) leaves that broker out. Creating, changing and removing brokers and changing a radio's observer are audited; the audit never holds a password.

---

## 10. UI (Next.js App Router)

Routes (`app/`):

```
(auth)/sign-in, set-password/[token], reset-password   embedded sign-in; no sign-up
(app)/                         dashboard: fleet health, offline edges, low-battery repeaters, recent activity
(app)/properties               list + create
(app)/properties/[id]          repeaters in property, aggregate health, sharing
(app)/repeaters/[id]           overview (status + sparkline cards, location map)
(app)/repeaters/[id]/telemetry charts with range picker (24h / 7d / 30d / 1y, rollups for long ranges)
(app)/repeaters/[id]/config    generated form, diff preview, apply progress, snapshot history and compare
(app)/repeaters/[id]/paths     current path, known paths and their record; use, add, forget, test
(app)/repeaters/[id]/console   CLI (admin)
(app)/repeaters/[id]/history   command and audit log, filterable, CSV export
(app)/repeaters/[id]/sharing   grants and invitations
(app)/edges                    edges, status, API key create/rotate/revoke, deploy snippet
(app)/edges/[id]               radios on the edge: add, test, confirm, disable, path hash size, observer (region, brokers, state), sync state; serial port inventory
(app)/settings                 profile, password, sessions
(app)/settings/brokers         MQTT brokers for observers: add, change (password write-only), remove
(app)/admin/users              site admin user manager: create, disable, delete, reset password, grant site admin
api/edge/v1/ws                 (custom server upgrade, not a route handler)
api/events                     SSE stream (per-user subscriptions)
api/health, api/ready          liveness/readiness
api/v1/...                     REST for integrations (token-scoped, same DAL)
```

Practices:

- Server Components fetch through the DAL. Client Components are limited to interactive islands (forms, charts, terminal, live badges).
- Mutations use Server Actions with zod validation (`next-safe-action`) and return typed results. Pages use `revalidateTag` / `updateTag` for cache invalidation after mutations.
- `loading.tsx` / `error.tsx` / `not-found.tsx` for each segment, plus Suspense streaming for slow panels such as long telemetry ranges.
- Anything importing secrets or the DB is marked with `import 'server-only'`. Env vars are validated at boot with zod (`@t3-oss/env-nextjs`).
- Accessibility targets WCAG 2.2 AA. The UI uses the light theme from the Atalaya design. Each user chooses, in account settings, a theme (light, dark, or match the device; built on the same design tokens, since field operators often work at night) and units (metric or imperial). Measurements are stored in metric and converted for display; today that is temperature (°C or °F). Layouts are responsive for phone use at a site.
- Security: strict CSP with nonces, secure/HttpOnly/SameSite cookies, CSRF protection (built into Server Actions; explicit for REST), and rate limiting through Redis on auth and CLI endpoints.

---

## 11. Server process and image (`atalaya/server`)

`server.ts` is a custom Node HTTP server that:
1. creates the Next request handler (`next({ dev: false })`) and serves all HTTP,
2. handles `upgrade` on `/api/edge/v1/ws` with `ws` (`noServer: true`): key auth, connection registry, Redis subscription for that instance,
3. optionally starts BullMQ workers in-process (`ATALAYA_WORKERS=true`), and
4. shuts down gracefully on SIGTERM: stops accepting connections, sends a close code that tells edges to reconnect to another replica, drains jobs, then closes Postgres and Redis.

All roles run from the same image and are chosen by env: `ATALAYA_ROLE=all|web|worker`. That lets small installs run one container and large ones scale web and gateway separately from workers. Migrations run as a one-off command (`node dist/migrate.js`) from a compose `depends_on` job or a Kubernetes init container, never on every boot.

Dockerfile (multi-stage): `node:24-bookworm-slim` → `pnpm fetch` → `turbo prune server --docker` → build (`next build` with `output: 'standalone'` for traced deps, plus esbuild for `server.ts`) → minimal runtime stage. The image runs as non-root, includes a `HEALTHCHECK` on `/api/health`, uses `tini` as PID 1, has a read-only root filesystem where possible, and carries OCI labels.

Key env: `DATABASE_URL` (PostgreSQL with the TimescaleDB extension), `REDIS_URL`, `ATALAYA_PUBLIC_URL`, `BETTER_AUTH_SECRET`, `ATALAYA_ROLE`, `POSTAL_URL`, `POSTAL_API_KEY`, `MAIL_FROM` (an address on a domain verified in Postal), `OTEL_EXPORTER_OTLP_ENDPOINT`, `LOG_LEVEL`, `ATALAYA_TRUSTED_PROXIES` (proxy hops in front; 0 ignores `X-Forwarded-For`). Optional: `ATALAYA_ADMIN_PASSWORD` (bootstrap admin's first password; generated and logged once if unset), `ATALAYA_AUTH_STRATEGIES` (default `password`). Neither the server nor the edge stores repeater passwords.

Load balancer requirements: WebSocket upgrade support and an idle timeout of at least 60 s. No sticky sessions are needed (see §6).

---

## 12. Edge client and image (`atalaya/edge`)

Behavior:
- Validate env, open the WSS connection, then connect each radio in the set the server sends. The server link and every radio link reconnect independently with exponential backoff plus jitter (max 60 s). A lost radio is reported as `radio.status` for that radio only; the others keep working.
- **Radio manager:** applies `radio.sync` by comparing it with the running set. It connects new radios, reconnects changed ones, closes removed ones, then acknowledges the version. The set is not saved: the server sends it on every connect.
- **Radio tests:** `radio.test` runs `probe()` on a temporary link with a 20 s limit, and never touches a port that a running radio uses.
- **Radio queues:** one serial priority queue per radio, with per-operation timeouts and `AbortSignal` cancellation. Radios run in parallel.
- **Local rules:** the edge opens only character devices under `/dev`, and, if `ATALAYA_ALLOWED_TCP_HOSTS` is set, only those TCP hosts or ranges. If `ATALAYA_ALLOWED_MQTT_HOSTS` is set, observers connect only to those brokers. This keeps a compromised account from using the edge to probe the operator's network.
- **Observers:** a radio with an observer in its set publishes what it hears to its brokers while it is connected (§9.7). Broker passwords arrive in `radio.sync` and are held in memory only; logs redact them.
- Outbox: results that can't be delivered wait in the outbox (size-capped at 1 MB, the oldest half dropped when full) and are flushed on reconnect. With a writable data directory it is `/data/outbox.jsonl`, which also survives a restart; without one it is in memory. A refreshed contact list is reported as one `node.discovered`, never one message per contact: a full list is hundreds of nodes, past the gateway's burst limit.
- No inbound ports. Structured JSON logs. A local `/healthz` on `127.0.0.1` for Docker `HEALTHCHECK`.
- **No stored passwords:** a password from `credential.set` is used for one enrollment and dropped from memory when it ends, at its timeout at the latest. A login without a reply is tried again, so it can go over the air up to 8 times. The edge stores nothing but its optional outbox.

Env:

| Variable | Example | Notes |
|---|---|---|
| `ATALAYA_API_KEY` | `atl_edge_…` | required; associates the edge with the user's account |
| `ATALAYA_URL` | `wss://atalaya.example.com` | required |
| `ATALAYA_ALLOWED_TCP_HOSTS` | `10.0.0.0/24,radio.lan` | optional; limits which TCP radios the UI can add |
| `ATALAYA_ALLOWED_MQTT_HOSTS` | `mqtt.example.org,10.0.0.0/24` | optional; limits which brokers observers may publish to |
| `ATALAYA_DATA_DIR` | `/data` | default `/data`; optional. Holds only the outbox. When it is not writable (no volume under `--read-only`) the outbox is kept in memory |
| `LOG_LEVEL` | `info` | |

Radios are not set in the environment. They are added, tested and confirmed in the UI (§9.1a) and pushed to the edge.

Image: `node:24-bookworm-slim` (glibc for `serialport` prebuilds), multi-arch `linux/amd64` and `linux/arm64` (plus `arm/v7` if Pi 3 support is wanted), non-root user in the `dialout` group. No declared volume: mounting one at `/data` is optional.

```bash
# Fixed radios: pass each serial device
docker run -d --name atalaya-edge --restart unless-stopped \
  --device /dev/ttyACM0 --device /dev/ttyUSB0 --group-add dialout \
  -e ATALAYA_API_KEY=atl_edge_xxx -e ATALAYA_URL=wss://atalaya.example.com \
  ghcr.io/comchannet/atalaya-edge:latest

# Radios plugged in later: expose /dev and allow USB serial device classes
docker run -d --name atalaya-edge --restart unless-stopped \
  -v /dev:/dev --device-cgroup-rule='c 166:* rmw' --device-cgroup-rule='c 188:* rmw' \
  --group-add dialout \
  -e ATALAYA_API_KEY=atl_edge_xxx -e ATALAYA_URL=wss://atalaya.example.com \
  ghcr.io/comchannet/atalaya-edge:latest
```

Add `-v atalaya-edge:/data` to keep undelivered results through a restart of the edge. A container sees only the devices passed when it starts. The second form lets the UI add USB radios plugged in later without restarting the container. Device majors 166 (`ttyACM`) and 188 (`ttyUSB`) cover common USB serial radios. TCP radios need neither form.

When the server runs with `ATALAYA_DEV_RADIOS=true`, the Add radio form also offers a `simulated` transport: a fake MeshCore radio with scripted repeaters, used for local development, CI and end-to-end tests.

---

## 13. Quality, operations and security

- **Testing:**
  - Unit tests: auth-policy matrix (exhaustive), driver diff/plan/parse, protocol schemas, redaction.
  - Integration tests (Testcontainers): DAL and permissions against real Postgres, Redis routing across two in-process server instances, BullMQ scheduling.
  - End-to-end (Playwright + compose with the simulated edge): onboard edge → add repeater → edit config (asserting the minimal command set) → telemetry chart → share as viewer (config hidden) → CLI denied for editor.
  - Contract tests that pin the MeshCore CLI mapping, recorded from real radios: full runs on repeater v1.17.1, v1.18.0 and v1.19.0, and basic checks on v1.9.1 and v1.12.0, including a blank-password login after enrollment.
- **CI/CD (GitHub Actions):** lint (ESLint + Prettier), typecheck, test, `next build`, multi-arch images (amd64 and arm64, each built natively on its own runner, smoke-tested on that architecture, then joined into one image), SBOM and SLSA provenance, Trivy scan (a published build fails on fixable HIGH or CRITICAL findings), keyless cosign signing, and a GitHub release for a `vYY.MM.CC` tag. Images go to GHCR as `atalaya-server` and `atalaya-edge`, versioned `YY.MM.CC` (two-digit year, two-digit month, and the commit's number that month on `main`, from `scripts/version.sh`). Every commit to `main` is published, tagged `YY.MM.CC`, `YY.MM` (the newest that month), `latest` and `sha-…`. Renovate keeps dependencies current.
- **Observability:** OpenTelemetry over OTLP/HTTP, on when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. A command's spans (`command.issue` in the Server Action, `command.deliver` on the replica holding the edge, `command.result` wherever the result lands) share one trace: its context is kept in Redis under the command id. The edge has no tracing and logs the command id instead. Metrics: edges connected per replica, commands issued and completed, command duration, telemetry samples by outcome, queue depth by state, HTTP duration. See `docs/operations.md`.
- **Backups:** Postgres PITR (WAL archiving), or nightly `pg_dump` with TimescaleDB's pre- and post-restore steps on small installs. Redis is treated as rebuildable: job schedulers are re-registered from Postgres at boot. `docs/operations.md` has the procedures.
- **Retention:** keep audit events indefinitely (configurable). Keep raw telemetry for 13 months (TimescaleDB retention policy) and daily aggregates indefinitely.
- **Threat model items:** stolen edge key (revoke, scoped to the owner's repeaters, handshake and per-connection message limits); malicious edge sending forged results (results accepted only for commands issued to that edge; node ids scoped to the owner); privilege escalation through grants (policy tests); secret leakage (redaction tests, log redaction); spoofed client addresses (only `ATALAYA_TRUSTED_PROXIES` hops of `X-Forwarded-For` are believed). The v1.0 review and its findings are in `docs/security-review.md`.

---

## 14. Milestones

| # | Milestone | Scope | Exit criteria |
|---|---|---|---|
| 0 | Foundations | Monorepo, tooling, CI, compose (TimescaleDB Postgres + Redis), Drizzle schema v1, embedded sign-in with bootstrap admin, user manager and pluggable auth strategies, app shell, both Dockerfiles building | `docker compose up` logs the admin password; the admin creates a user who signs in to an empty dashboard; images build in CI for amd64 and arm64 |
| 1 | Edge connectivity | Protocol package, WS gateway on custom server, API keys (create/rotate/revoke), Redis presence and dispatch, radio sync and test messages, edge agent with simulated radios, outbox, reconnects | Simulated edge connects through either of 2 server replicas; a command round-trips; revocation kicks within 1 s |
| 2 | MeshCore driver + onboarding | `driver-core` interfaces, MeshCore edge runtime (USB + TCP), radios added, tested and confirmed in the UI, several radios per edge, discovery, one-time enrollment so repeaters trust the radio, versioned CLI mapping for repeater v1.9.1 to v1.19.0, add repeater → full config read → snapshot | One edge runs a USB and a TCP radio added from the UI, and a real repeater on each shows its config |
| 3 | Properties and permissions | Properties CRUD, grants, sharing with existing accounts, Postal notices, DAL plus policy package, sharing UI, permission audit events | Policy matrix tests pass; viewer, editor and admin end-to-end checks pass; owner cannot be removed |
| 4 | Configuration management | Generated config form, diff, minimal apply, verify, conflict detection, per-repeater lock, snapshot history and compare, danger confirmations | Editing one field sends exactly one `set` (+ one verify `get`); history shows who changed what |
| 5 | Telemetry | Job schedulers with jitter, collection, normalization, charts, offline gaps, hypertable with continuous aggregate, compression and retention policies, dashboard health cards | 7 days of hourly data render with gaps marked; scheduler survives replica restarts with no duplicate jobs |
| 6 | CLI and audit | xterm console, CLI classification and confirmations, audit viewer, CSV export, hash-chain verifier | Every CLI line is auditable with redaction; editors are blocked server-side |
| 7 | Hardening and release | OTel, rate limits, CSP, backup docs, operator docs (edge install for Pi), load test (500 edges, 5k repeaters), security review | First release images signed and published |

---

## 15. Decisions made

| Decision | Choice | Where it shows |
|---|---|---|
| Repeater passwords | The admin password is stored by neither the server nor the edge. It is used once to enroll the companion radio in the repeater's access list. Later logins use a blank password, which an enrolled radio turns into admin rights on repeater v1.9.1 and later (checked in the firmware source; on hardware a guest-password login also kept admin, which holds only from v1.19) | §7 notes, §5 `credential.set`, §9.2a, §12 |
| Supported firmware | Repeater v1.9.1+; companion v1.11.0+, latest recommended. Config settings come from a per-version table; a setting a version lacks shows as unsupported. Full tests on v1.17.1, v1.18.0, v1.19.0; basic checks on v1.9.1 and v1.12.0. The table's setting names, especially those renamed from v1.18, and `setperm` still need checking on real repeaters | §4.1, §13 contract tests, milestone 2 |
| Moving repeaters between radios | Not supported. A repeater stays on the radio it was added with; to change, remove it and add it again | §7 notes, §9.1a |
| Who manages radios | Only the edge's owner | §8, §9.1a |
| Sign-in | Embedded sign-in page, no sign-up. Bootstrap admin created at first start; site admins create accounts in a user manager. Pluggable strategies so OAuth/OIDC can be added later | §8.1, §10, milestone 0 |
| Telemetry storage | TimescaleDB is available in the target Postgres | §7 hypertable, continuous aggregate, compression and retention |
| Email delivery | Postal via `@atech/postal`, behind a `Mailer` interface | §2, §8 sharing, §8.1 account emails, §11 env |
| Load target | 500 edges and 5,000 repeaters on two replicas. Met: all 500 edges online in 1.6 s, and telemetry for all 5,000 repeaters at once in 29 s with no errors (`docs/load-test.md`) | §13, milestone 7 |
| Publishing | Versions are `YY.MM.CC`, and every commit to `main` that passes CI is published. A GitHub release is a deliberate `vYY.MM.CC` tag on a published commit | §13 CI/CD, milestone 7 |

## 16. Open decisions

- **Where to publish.** The repository is [ComchanNet/atalaya-ce](https://github.com/ComchanNet/atalaya-ce), and the images are `ghcr.io/comchannet/atalaya-server` and `ghcr.io/comchannet/atalaya-edge`. The repository is public, so the images can be pulled without signing in, and attestations and the free arm64 runners are available to it. Remaining for the first release: let CI publish from `main`, check that both GHCR packages show as public (an organization's settings can make new packages private), then push a `vYY.MM.CC` tag for that version.

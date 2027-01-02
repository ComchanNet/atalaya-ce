# Operating Atalaya

How to run the server in production: what it needs, how to configure it, how to back it up and
upgrade it, and how to watch it. For edges, see the [Raspberry Pi guide](edge-raspberry-pi.md).
The [security review](security-review.md) explains the controls this guide relies on.

## What runs

| Part                             | Image or service                                             | Holds state?                                                    |
| -------------------------------- | ------------------------------------------------------------ | --------------------------------------------------------------- |
| Server                           | `ghcr.io/comchannet/atalaya-server`                          | No. Any replica can be replaced at any time.                    |
| PostgreSQL 17 with TimescaleDB 2 | `timescale/timescaledb:2.32.3-pg17`, or a managed equivalent | **Yes.** It is the record of everything, so back it up.         |
| Redis 7                          | `redis:7.4.12-alpine`, or a managed equivalent               | Working state only, rebuilt after a loss (see [Redis](#redis)). |
| Edges                            | `ghcr.io/comchannet/atalaya-edge`, next to the radios        | No. An optional volume keeps only undelivered results.          |

A server replica has one of three roles, set with `ATALAYA_ROLE`:

- `web` serves the UI, the APIs and the edge WebSocket gateway.
- `worker` runs the queues: telemetry collection, the daily neighbor reads, mail, and the nightly audit-chain check.
- `all`, the default, does both, which suits a single host.

For more than one host, run two or more `web` replicas behind the load balancer and one or two
`worker` replicas. Queue jobs run once, whichever worker takes them.

### Sizing

The [load test](load-test.md) held 500 edges and 5,000 repeaters with two `all` replicas, using
about one core and under 300 MiB each, while PostgreSQL used two to three cores at peak. As a starting
point:

| Scale                            | Server                                    | PostgreSQL                   | Redis   |
| -------------------------------- | ----------------------------------------- | ---------------------------- | ------- |
| Up to 50 edges                   | 1 replica, 1 vCPU, 512 MiB                | 1 vCPU, 1 GiB, 20 GiB SSD    | 256 MiB |
| Up to 500 edges, 5,000 repeaters | 2 web + 1 worker, 1 vCPU and 512 MiB each | 2–4 vCPU, 4 GiB, 100 GiB SSD | 512 MiB |

Telemetry grows by about 1 KiB per sample before compression. At 5,000 repeaters collected hourly
that is about 120 MB a day. Chunks older than 30 days are compressed.

## Configuration

The server reads its environment at start and refuses to start if a value is invalid, naming the
variable.

| Variable                                    | Required | Default                                  | Meaning                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------- | -------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                              | yes      |                                          | `postgres://user:password@host:5432/atalaya`. The user must be able to create the `timescaledb` extension on first start, or a DBA creates it beforehand.                                                                                                                                                                       |
| `REDIS_URL`                                 | yes      |                                          | `redis://` or `rediss://:password@host:6379`                                                                                                                                                                                                                                                                                    |
| `ATALAYA_PUBLIC_URL`                        | yes      |                                          | The URL users open, such as `https://atalaya.example.org`. It sets cookie security, HSTS and the allowed origin.                                                                                                                                                                                                                |
| `BETTER_AUTH_SECRET`                        | yes      |                                          | At least 32 random characters (`openssl rand -base64 48`). It signs sessions and seals repeater passwords in transit. The same value goes on every replica; keep a copy with your backups.                                                                                                                                      |
| `ATALAYA_ROLE`                              |          | `all`                                    | `all`, `web` or `worker`                                                                                                                                                                                                                                                                                                        |
| `ATALAYA_TRUSTED_PROXIES`                   |          | `0`                                      | How many proxies append to `X-Forwarded-For` in front of the server. Set `1` behind one load balancer; leave `0` when clients connect directly. A wrong value either lets clients choose their own address (too high) or puts every user behind the proxy's address (too low), which matters for rate limits and the audit log. |
| `ATALAYA_ADMIN_PASSWORD`                    |          | generated                                | The first admin's password. If unset, one is generated and logged once (`initialPassword`) when the database has no users.                                                                                                                                                                                                      |
| `ATALAYA_ADMIN_EMAIL`                       |          | `admin@atalaya.invalid`                  | The first admin's email                                                                                                                                                                                                                                                                                                         |
| `ATALAYA_MIGRATE_ON_START`                  |          | `true`                                   | Apply database migrations at start. Replicas starting together take turns under an advisory lock.                                                                                                                                                                                                                               |
| `ATALAYA_EDGE_IMAGE`                        |          | `ghcr.io/comchannet/atalaya-edge:latest` | The image shown in the snippets for starting an edge. Set it to your registry's image.                                                                                                                                                                                                                                          |
| `ATALAYA_DEV_RADIOS`                        |          | `false`                                  | Lets users add simulated radios. Leave it off in production.                                                                                                                                                                                                                                                                    |
| `POSTAL_URL`, `POSTAL_API_KEY`, `MAIL_FROM` |          |                                          | Mail through [Postal](https://docs.postalserver.io). Without them, emails are written to the log.                                                                                                                                                                                                                               |
| `FIREBASE_*`                                |          |                                          | Push notifications. See [Push notifications](#push-notifications).                                                                                                                                                                                                                                                              |
| `MAP_TILE_URL`                              |          | OpenStreetMap                            | Where browsers load the images of the neighbor map and **Set on a map** from, or `none`. See [Map images](#map-images).                                                                                                                                                                                                         |
| `MAP_TILE_ATTRIBUTION`                      |          | © OpenStreetMap contributors             | The credit on the map, as HTML                                                                                                                                                                                                                                                                                                  |
| `LOG_LEVEL`                                 |          | `info`                                   | `fatal` … `trace`                                                                                                                                                                                                                                                                                                               |
| `ATALAYA_KEEP_COMMANDS_DAYS`                |          | `365`                                    | How many days finished commands are kept. See [What is kept](#what-is-kept).                                                                                                                                                                                                                                                    |
| `ATALAYA_KEEP_TELEMETRY_COMMANDS_DAYS`      |          | `7`                                      | The same for the commands of scheduled telemetry and neighbor reads, whose readings are kept.                                                                                                                                                                                                                                   |
| `ATALAYA_KEEP_NOTIFICATIONS_DAYS`           |          | `90`                                     | The same for notifications and the record of emails sent.                                                                                                                                                                                                                                                                       |
| `OTEL_EXPORTER_OTLP_ENDPOINT`               |          |                                          | Turns on OpenTelemetry export (see [Observability](#observability)).                                                                                                                                                                                                                                                            |
| `PORT`                                      |          | `3000`                                   |                                                                                                                                                                                                                                                                                                                                 |

### Map images

The map on a repeater's **Neighbors** page, and **Set on a map** under its Device Settings, show
OpenStreetMap. Each viewer's browser loads the images from `tile.openstreetmap.org`, and only while one
of those maps is open. OpenStreetMap so learns the viewer's IP address, your site's address and which
area is shown, which is around the repeater. It is not sent names, pins, links, the chosen coordinates
or the page's address. The map under Telemetry is drawn without images and asks no one.

Its servers run on donations under a [usage policy](https://operations.osmfoundation.org/policies/tiles/).
To use another provider, or your own tile server, set `MAP_TILE_URL` to its address, such as
`https://tiles.example.org/{z}/{x}/{y}.png`, and `MAP_TILE_ATTRIBUTION` to the credit it asks for.
Browsers see the address, so restrict any key in it to your site. The Content Security Policy allows
images from that host only. `MAP_TILE_URL=none` turns the images off: the neighbor map then
shows its pins and links on a plain background, and **Set on a map** is not offered; coordinates can
still be typed.

**Set on a map** opens where the viewer's device is when the repeater has no coordinates. Browsers ask first,
and tell it only to sites on HTTPS (or `localhost`). The server is not told until the change is saved.

### Push notifications

Push is optional and goes through Firebase Cloud Messaging. It is on only when all six settings
are set; otherwise Settings → Notifications shows email only.

1. In the [Firebase console](https://console.firebase.google.com), create a project (or use one),
   and add a **Web app** to it. Its config gives `FIREBASE_PROJECT_ID`, `FIREBASE_WEB_API_KEY`
   (`apiKey`), `FIREBASE_MESSAGING_SENDER_ID` and `FIREBASE_APP_ID`. These are public: browsers get
   them.
2. Under Project settings → Cloud Messaging → Web Push certificates, generate a key pair. The
   public key is `FIREBASE_VAPID_KEY`.
3. In Google Cloud IAM for the project, create a service account with the **Firebase Cloud
   Messaging API Admin** role and a JSON key. Give the JSON, raw or base64, as
   `FIREBASE_SERVICE_ACCOUNT`, or mount it as a file and give its path as
   `FIREBASE_SERVICE_ACCOUNT_FILE`. It is a secret and is never logged.

What reaches Google: each push holds a title, a short message (the resource's name and what
happened) and a path in Atalaya. Never settings, keys, positions or command output.

A push device not seen for 60 days is forgotten.

Each person turns push on per browser. On iPhone and iPad, push works only after adding Atalaya to
the Home Screen (iOS 16.4 or later). A device whose token is no longer valid is removed at the next
send; one that fails five notifications in a row is stopped until turned on again from it.

### What is kept

A nightly clean-up at 03:30 UTC removes old records:

| Record                                             | Kept for                                                                                |
| -------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Commands of scheduled telemetry and neighbor reads | 7 days (`ATALAYA_KEEP_TELEMETRY_COMMANDS_DAYS`)                                         |
| Other finished commands, the CLI log included      | 365 days (`ATALAYA_KEEP_COMMANDS_DAYS`), or for good if settings history refers to them |
| Notifications and the record of emails sent        | 90 days (`ATALAYA_KEEP_NOTIFICATIONS_DAYS`)                                             |
| Telemetry samples                                  | 13 months, removed by TimescaleDB; the daily summary behind the one-year chart stays    |
| Settings snapshots and changes                     | As long as the repeater                                                                 |
| Audit log                                          | For good: removing entries would break its chain. Plan for it to grow                   |

The first night after an upgrade can remove many commands. PostgreSQL uses the freed space again; it
does not shrink the file.

If the one-year chart lacks days that the shorter ones have, summarize them again. It reads every
sample, so run it at a quiet time:

```sql
CALL refresh_continuous_aggregate('telemetry_daily', now() - INTERVAL '380 days', now() - INTERVAL '1 hour');
```

### Load balancer

- Terminate TLS at the load balancer and forward plain HTTP to port 3000.
- Pass WebSocket upgrades on `/api/edge/v1/ws`, and allow idle connections of at least 60
  seconds. Edges and the server ping every 25 seconds.
- `/api/events` is a server-sent event stream: turn off response buffering for it.
- `/api/edge/v1/firmware/…` serves edges the firmware file they are to install, up to 8 MB, and
  `/api/radios/…/firmware` takes uploads of that size.
- Atalaya itself connects to `api.github.com` and `github.com` when someone looks for firmware to install
  on a radio (GitHub redirects downloads to `release-assets.githubusercontent.com`). Without that, uploading a
  file still works.
- Sticky sessions are not needed. Any replica can serve any request, and commands reach an edge
  through Redis whichever replica holds its connection.
- Health check: `GET /api/health` returns 200 when PostgreSQL and Redis answer, and 503
  otherwise.
- Set `ATALAYA_TRUSTED_PROXIES=1`, and make sure the load balancer _appends_ the client's address
  to `X-Forwarded-For`, which most do. If it is still 0 when a proxy on a private address sends that
  header, the server logs a warning, once.

### Running the container

Run the images read-only, with no capabilities:

```bash
docker run -d --name atalaya --restart unless-stopped \
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  --env-file /etc/atalaya/server.env -p 3000:3000 \
  ghcr.io/comchannet/atalaya-server:26.12.13
```

The image runs as uid 1000 with tini as PID 1. [`deploy/compose.yaml`](../deploy/compose.yaml) is a
complete single-host example with the same settings, HTTPS through Caddy and backups (see
[its guide](../deploy/README.md)). On
Kubernetes, use `readOnlyRootFilesystem: true`, `runAsNonRoot: true`, `allowPrivilegeEscalation:
false`, `capabilities: {drop: [ALL]}` and an `emptyDir` at `/tmp`.

### Verifying images

Release images are published from [ComchanNet/atalaya-ce](https://github.com/ComchanNet/atalaya-ce).
They are signed with Sigstore keyless signing from its CI workflow on `main`, and carry an SBOM
and SLSA provenance:

```bash
cosign verify ghcr.io/comchannet/atalaya-server:26.12.13 \
  --certificate-identity-regexp '^https://github\.com/ComchanNet/atalaya-ce/\.github/workflows/ci\.yml@refs/heads/main$' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
gh attestation verify oci://ghcr.io/comchannet/atalaya-server:26.12.13 --repo ComchanNet/atalaya-ce
```

Every image is one multi-arch image for `linux/amd64` and `linux/arm64`: Docker pulls the right
one for the host. CI builds each architecture natively and runs a smoke test on it (the server
against a real database, the edge's serial support) before publishing. `cosign verify` checks the
multi-arch image and each architecture's image.

Versions are `YY.MM.CC`: the year, the month, and the commit's number that month on `main`.
Every commit to `main` that passes CI is published. Tags:

| Tag            | Points to                         | Use it for                                |
| -------------- | --------------------------------- | ----------------------------------------- |
| `26.12.13`     | One build; never moves            | Production: pin it and upgrade on purpose |
| `26.12`        | The newest build of December 2026 | Taking fixes within a month               |
| `latest`       | The newest build, not a release   | Trying Atalaya, and test installs         |
| `sha-<commit>` | The build of that commit          | Matching an image to the source           |

GitHub releases (`v26.12.13`) mark versions worth announcing; their notes list the changes. Each
edge's version is shown next to it under **Connected radios**. For a running server, read the
image label: `docker inspect --format '{{index .Config.Labels "org.opencontainers.image.version"}}' atalaya`.

## Backups

### PostgreSQL

PostgreSQL holds everything that matters: accounts, edges and their key hashes, radios, repeaters,
settings snapshots, commands, telemetry and the audit log.

- **Point-in-time recovery (recommended).** Use continuous WAL archiving with
  [pgBackRest](https://pgbackrest.org) or [WAL-G](https://github.com/wal-g/wal-g), or the PITR
  your managed database offers. Take a full backup weekly, keep WAL for at least 14 days, and
  store backups off the host.
- **Nightly dumps (smaller installs).** TimescaleDB needs its pre- and post-restore steps:

  ```bash
  pg_dump -Fc -d "$DATABASE_URL" -f atalaya-$(date +%F).dump
  ```

  To restore into an empty database:

  ```bash
  psql -d atalaya -c "CREATE EXTENSION IF NOT EXISTS timescaledb; SELECT timescaledb_pre_restore();"
  pg_restore -Fc -d atalaya --no-owner atalaya-2026-12-17.dump
  psql -d atalaya -c "SELECT timescaledb_post_restore();"
  ```

  Restore with the same TimescaleDB version the dump was taken with, then upgrade.

- **Test a restore** at least every quarter. Start a server against the restored database and
  open **Settings → Audit log → Check now**. An intact chain shows that no entry in the restored
  log was changed, or removed from the middle. It cannot show that the newest entries are there.
- **After restoring over a running installation**, the check reports a missing entry when the backup
  is older than the last check: those entries are gone. Once you have noted that, start over from
  the restored log with `redis-cli DEL atalaya:audit:chain`.
- **Keep `BETTER_AUTH_SECRET` with the backup**, but stored separately from it. Without the secret
  the data restores, but every user must sign in again, and MQTT broker passwords must be entered
  again (they are stored encrypted under a key derived from it).

### What the audit log proves

Every entry carries the hash of the one before. The nightly check walks the whole chain and then
looks for the newest entry of the last intact check, so it reports entries that were changed,
inserted or removed, the newest ones included once a check has seen them.

It is no proof against someone with the database password. The hashes have no key, and the server's
database user owns the table, so that person can turn off the trigger that keeps it append-only and
rebuild the chain. To notice that, send the server's log somewhere they cannot write: each check
logs `"audit chain verified"` with `lastId` and `lastHash`, and that entry must always have that hash.
An entry is written just after most changes, not in one transaction with them, so a crash in between
can leave a change without its entry.

### Redis

Redis holds only working state. All of it is rebuilt or harmlessly lost when Redis is replaced:

| In Redis                               | After a loss                                                         |
| -------------------------------------- | -------------------------------------------------------------------- |
| Which replica holds each edge          | Rebuilt as edges reconnect, within a minute                          |
| Telemetry schedules                    | Rebuilt from the database by the worker at start and every 5 minutes |
| Queued mail                            | Lost; resend setup links from **Users** if needed                    |
| Sessions (cached), rate-limit counters | Users may need to sign in again; counters restart                    |
| Last audit-chain check                 | Shown as "not yet checked"; entries removed since it go unnoticed    |

Redis persistence (`appendonly yes`) shortens recovery, but Redis needs no backup. Restart the
servers after replacing Redis, so every replica resubscribes.

### Edges

An edge needs no volume. The server sends it the list of radios each time it connects, and keeps
everything else. A volume at `/data` is optional: it holds the outbox, the results the edge could not
deliver while the server was out of reach, so they also survive a restart or upgrade of the edge.
Without one they wait in memory. Losing it loses only those results; the server sends again any
command still within its time limit. With simulated radios (`ATALAYA_DEV_RADIOS`), `/data/simulator`
also holds what their repeaters remember: settings and access lists. It never holds passwords of real
repeaters or which radios to use.

### Setting up a device in the browser

**Connected radios**, **Set up a device** installs the Atalaya edge firmware on a board plugged into the
user's computer. The browser writes it; the server hands out the firmware, and makes the API key once the
firmware is on the board. What it needs:

- **https**, with a certificate from a public authority. Browsers give only secure pages access to USB, and
  the device checks the certificate. `ATALAYA_PUBLIC_URL` is the address written to the device, so it must be one the device can
  reach from its Wi-Fi.
- **A browser with Web Serial**, on a computer: Chrome, Edge and others made from Chromium, or Firefox 151 or
  later, which asks the user to approve an add-on for the site first. Safari has none. The page says so when
  the browser cannot do it. The Snap package of Firefox, which Ubuntu installs, has no access to serial
  ports: use another browser or Mozilla's own package there.
- **The `Permissions-Policy` header as Atalaya sends it.** It has `serial=(self)`; a proxy that replaces it
  must allow the same.
- **GitHub**, from the server: the firmware comes from the releases there. Browsers never connect to it.

On Linux the user must be allowed to open the port, mostly by being in the `dialout` group. Only one program
can use it at a time: an edge on the same computer that has the radio must be stopped first.
After esptool or PlatformIO has used the port, Chrome can lose it right after opening it: unplug the board and
plug it in again.

If it stops half way the board may not start, and this is not permanent: plug it in and install again. If the
page gets no answer from it, hold its **BOOT** button while you plug it in and connect once more. An edge is made,
or its key replaced, only after the firmware is written, so an installation that fails while writing leaves
nothing behind in Atalaya.

## Upgrades

1. Read the release notes. They say when a release has a migration, and whether edges must be
   upgraded too.
2. Back up the database, or check that PITR is current.
3. Roll the server replicas one at a time. On SIGTERM a replica stops accepting work, closes its
   edge connections with "service restart" so the edges move to another replica within seconds,
   finishes its queue jobs, and exits within 15 seconds. Allow a grace period of at least 20
   seconds.
4. Migrations run on the first new replica to start. From 1.0 on, a release's migrations keep
   working with the previous release's code, so old and new replicas can run side by side during
   the roll. A release that cannot do this says so and needs a short stop instead.
5. Upgrade edges afterwards. The server accepts edges from protocol version 2 up to its own, and
   refuses others; a refused edge tries again every hour, or when it is restarted. **Connected radios** marks
   edges that are out of date or refused, and an edge's page says what it lacks. An edge that is not
   marked can stay as it is, though its release may be older. To upgrade an edge, pull the image and
   re-create the container (see the [Raspberry Pi guide](edge-raspberry-pi.md#upgrading)); a plain
   `docker restart` keeps the old image. An edge in a MeshCore device's firmware is never marked out of
   date; to upgrade it, install newer firmware on the device.

Rolling back: start the previous image. If the release had a migration, restore the database from
just before the upgrade first.

## Observability

### Logs

Both images write JSON lines (pino) to stdout. Passwords, cookies and authorization headers are
redacted. Useful fields are `edgeId`, `commandId`, `repeaterId`, `instanceId` (the replica) and
`err`. Level 50 or above is an error.

### Health

- Server: `GET /api/health`, which reports PostgreSQL and Redis.
- Edge: `http://127.0.0.1:9721/healthz` inside the container, used by the image's HEALTHCHECK.

### Traces and metrics

Set `OTEL_EXPORTER_OTLP_ENDPOINT` (for example `http://otel-collector:4318`) to export OTLP over
HTTP every 30 seconds. The standard `OTEL_*` variables (`OTEL_SERVICE_NAME`,
`OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_TRACES_SAMPLER`, …) apply. With no endpoint set, nothing is
collected.

Traces cover each HTTP request (apart from health checks), Next.js rendering, and each command
end to end. `command.issue` (in the request that asked for it), `command.deliver` (on the
replica holding the edge) and `command.result` share one trace, even across replicas, and carry
`atalaya.command_id`. Notifications add `notification.fanout` (who is told) and
`notification.push` (each push attempt).

| Metric                                   | Type               | Labels                     | Watch for                                                                  |
| ---------------------------------------- | ------------------ | -------------------------- | -------------------------------------------------------------------------- |
| `atalaya.edges.connected`                | gauge, per replica |                            | A sudden drop: a network or load-balancer problem                          |
| `atalaya.commands.issued`                | counter            | `kind`, `origin`           |                                                                            |
| `atalaya.commands.completed`             | counter            | `kind`, `status`           | A rising share of `timeout` or `failed`                                    |
| `atalaya.commands.duration`              | histogram (ms)     | `kind`, `status`           | p95 of `telemetry` well above the usual few seconds: radios are overloaded |
| `atalaya.telemetry.samples`              | counter            | `outcome`                  | `edge_offline`, `radio_offline` or `timeout` growing                       |
| `atalaya.queue.jobs`                     | gauge              | `queue`, `state`           | `waiting` growing steadily, or any `failed`                                |
| `atalaya.http.server.duration`           | histogram (ms)     | `method`, `area`, `status` | 5xx responses, slow pages                                                  |
| `atalaya.notifications.emitted`          | counter            | `event`                    |                                                                            |
| `atalaya.notifications.delivered`        | counter            | `channel`, `status`        | `failed` growing; on `push`, check the Firebase settings                   |
| `atalaya.notifications.unreachable_open` | gauge              |                            | Repeaters someone was told stopped answering, not answered since           |
| `atalaya.notifications.sweep.duration`   | histogram (ms)     |                            | Several seconds: the sweep's query needs looking at                        |
| `atalaya.push.tokens_pruned`             | counter            |                            |                                                                            |

`docker compose --profile otel` starts an OpenTelemetry Collector that logs what it receives,
for checking the export. In production, point the endpoint at your collector or vendor.

### Alerts worth having

- `/api/health` failing on any replica for 2 minutes.
- `atalaya.queue.jobs{state="failed"}` above zero.
- The nightly audit-chain check reporting a break. The server logs it at level 50 with
  `"audit chain check failed"`, and **Settings → Audit log** shows it.
- Disk usage on PostgreSQL above 80 %.
- A log line `"push could not be sent"` (level 50): Firebase refused the server's credentials or
  project. No one's devices are blamed for it.

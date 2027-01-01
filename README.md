# Atalaya

Configuration management and telemetry history for LoRa mesh repeaters, starting with MeshCore.

It ships as two images:

- **server** (`apps/server`): Next.js UI and APIs, the edge WebSocket gateway and background workers.
- **edge** (`apps/edge`): runs next to your companion radios (USB or TCP) and connects them to the server.

Source: [github.com/ComchanNet/atalaya-ce](https://github.com/ComchanNet/atalaya-ce). Images:
`ghcr.io/comchannet/atalaya-server` and `ghcr.io/comchannet/atalaya-edge`.

## Run it locally

```bash
git clone https://github.com/ComchanNet/atalaya-ce.git atalaya
cd atalaya
docker compose -f docker/compose.yaml up --build
```

On first start the server creates an `admin` account and logs its password once
(look for `initialPassword` in the server log). Open http://localhost:3000, sign in, and choose a new
password. Then create your own account under **Users**. Without Postal settings, setup emails are
written to the server log.

### Connect an edge

Under **Connected radios** in the account menu, create an edge and copy its key; it is shown once. Run the edge next to your radios
with the `docker run` command or the Docker Compose file the page shows, or locally with this
repository's compose file:

```bash
ATALAYA_EDGE_KEY=atl_edge_... docker compose -f docker/compose.yaml --profile edge up -d edge
```

Once the edge is online, add radios on its page. The edge tests each radio and shows what answered;
confirm it to keep it connected. One edge can run several radios.

- **USB**: a MeshCore companion radio with USB serial firmware (v1.11.0 or later). Pass the device into
  the container and add the `dialout` group (see the commented `devices:` lines in
  `docker/compose.yaml`). Prefer the stable `/dev/serial/by-id/...` path.
- **TCP**: a companion radio with Wi-Fi firmware, by host and port (MeshCore's default is 5000).

  A radio attached either way whose firmware takes CLI commands from the app (companion protocol 14 or
  later) also shows its own status, settings, CLI and a restart on the edge's page.

  A radio on USB can also get new firmware from there: a MeshCore or MeshCore observer release, or a file
  you upload, for ESP32 and nRF52 boards. The edge needs all of `/dev` for nRF52 boards, as in the
  `docker run` line that the page gives you: they come back as another USB device while they are updated.

- **On a MeshCore device**: companion firmware with the Atalaya edge built in needs no computer next to
  it. For a Heltec V4, plug it into your computer and press **Set up a device**: your browser installs the
  firmware and sets it up. On a device that has the firmware already, pick **On a MeshCore device** when you
  create the edge, and type the lines it shows on the device's console. The radio attaches itself, and the edge's page has the device's own status, settings,
  CLI and restart. If you had it on another edge, the page offers to move it, with its repeaters.
- **Simulated**: the compose stack enables simulated radios (`ATALAYA_DEV_RADIOS`), so you can try
  everything without hardware. Their repeaters' admin password is `password`; the third one runs
  firmware that is too old, on purpose.

### Add a repeater

Under **Equipment**, press **+**, pick the radio and a repeater it has heard (or paste the repeater's
public key), and enter the repeater's admin password. Repeater firmware v1.9.1 or later is needed.
The edge logs in once with the password and adds the radio to the repeater's access list as an
admin; from then on the radio logs in with a blank password. Atalaya then reads every setting into a
snapshot. If the repeater is reset and forgets the radio, the repeater shows **Needs login** and asks
for the password again.

To try two server replicas, add `--profile replicas` (the second one listens on port 3001) and set
`ATALAYA_EDGE_SERVER=server-2` to connect the edge through it.

### Changing settings

A repeater's **Device Settings** is a form built from the driver's field list, in tabs. Edit any values
in any of them, then **Save changes** to review them all. Only changed fields are sent: one `set` command each over
LoRa, then one `get` each to check the repeater took it. Each field is reported as applied, failed,
not read back, or read back differently. Radio parameters (frequency, bandwidth, spreading factor,
coding rate) can strand a repeater off the mesh after a reboot, so they are Admin-only and need the
repeater's name typed to confirm. If someone else changed the same field since you opened the form,
nothing is sent and the clash is shown. One change runs at a time per repeater, and the **History**
tab shows who changed what and compares any two snapshots.

### Telemetry

Every trusted repeater is collected hourly (its `telemetry_interval_min`) through its owner's radio:
status counters plus the node's sensors. Each repeater gets a fixed offset within the hour so one
radio's repeaters are not all asked at once. When the edge or radio is down, a sample saying so is
written instead, so the charts show gaps for what they are. The **Telemetry** tab charts 24 hours, 7
or 30 days from raw samples, and a year from the daily continuous aggregate; the repeater list and
property pages show online, stale or offline and the estimated battery charge. The schedule lives in
Redis (BullMQ job schedulers): every worker-role replica reconciles it with the database at start
and every five minutes, and each run happens once whichever replica picks it up.

### CLI and audit

Owners and Admins of a repeater get a **CLI** tab: one line at a time, sent through the owner's
radio after a blank-password admin login. Editors and Viewers are refused by the server, not just
hidden from the tab. Dangerous lines (`reboot`, `password`, `set radio`, `set tx`, `setperm`, …) are
sent only after the repeater's name is typed. `password`, `setperm`, `erase`, and `set` of `prv.key`,
`web.password` or `atalaya.*` are for the owner alone, because taking an Admin's access away would not undo them. Each line is audited when it is
sent and when it finishes; passwords are replaced by `••••••` in the stored line, the stored reply
and the audit entry. A `set` of a setting Atalaya tracks is read back from the repeater afterwards.

The **Activity** tab lists the repeater's audit trail (Editors see their own actions and the
settings history) with filters and CSV export. Site admins get **Settings → Audit log**, which checks
the whole hash chain every night and on demand, and lists account events.

### MQTT observers

A companion radio can also be an observer: it publishes every packet it hears to MQTT brokers, in
the format MeshCore's packet-capture observers use, so services such as
CoreScope can map the mesh, for example through
[meshcore-mqtt-broker](https://github.com/Dhovin/meshcore-mqtt-broker). On the edge's page give each
radio a region (a three-letter airport code, or `TEST`) and pick a known service: the presets of the
MeshCore observer firmware. Add your own brokers once under **Settings → MQTT brokers**, then tick the
ones each radio publishes to. The edge publishes to
`meshcore/<REGION>/<RADIO KEY>/packets`, `…/raw` and a retained `…/status` (online, or offline as the
last will), and the page shows each broker's state.

A broker takes no login, a username and password, or a MeshCore auth token. A token is signed on the
radio by its own key (the key never leaves it) and minted afresh for each connection, so nothing is
stored. A broker password is stored encrypted (AES-256-GCM, keyed from `BETTER_AUTH_SECRET` and
bound to the broker), never shown again, and sent only to the edges of radios that use it, which hold
it in memory. Set `ATALAYA_ALLOWED_MQTT_HOSTS` on an edge to limit the brokers it may reach.

### Properties and sharing

Under **Settings → Properties**, group repeaters into properties (a site, a customer). Share a whole
property from its page, or a single repeater from its **Sharing** tab, with an existing account by
username or email; a site admin creates accounts. Roles:

| Role   | Can                                                                                                                                                                                                 |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Viewer | See status and telemetry                                                                                                                                                                            |
| Editor | Also see and re-read settings, change safe settings, send an advert                                                                                                                                 |
| Admin  | Also change settings that can cut a repeater off (radio parameters, TX power, repeating, flood hops), reboot, use the CLI except the lines only the owner can send, see all history, manage sharing |
| Owner  | Everything, including enrolling, moving, removing and deleting; never a grant                                                                                                                       |

A repeater's role is the higher of its own grant and its property's. **Access Sharing** lists what
you have shared and what is shared with you. New grantees get an email notice, sent by the worker
through a BullMQ queue with retries.

### Appearance and units

Each user picks Light, Dark or Match system under **Settings → Profile & account**. The choice is
saved with the account, so it follows them to every device, and the server applies it before the
page is sent, so it never flashes. Sign-in pages follow the device.

The same page sets **Units**: Metric or Imperial. Temperatures are stored in °C and shown in °F to
anyone who picks Imperial, in charts, axes and latest readings alike. Radio and electrical values
(dBm, dB, volts) are the same in both. New and existing accounts start on Metric. **Dates and
numbers** are written the way the browser asks for, or in a format picked there.

The edge needs no volume: the server sends it its radios each time it connects. An optional `/data`
volume holds the outbox of results not yet delivered and, for simulated radios, what their repeaters
remember. Repeater admin
passwords are never stored on the edge or the server: the server relays one sealed for its command
(AES-256-GCM, keyed from `BETTER_AUTH_SECRET`), and the edge keeps it in memory until the enrollment
ends, five minutes at most. A login that gets no reply is sent again, up to 8 times, since a wrong
password and a lost packet look the same. If the edge is offline, adding fails instead of queueing
the password.

## Run it in production

- [Docker Compose example](deploy/README.md): the server, TimescaleDB and Redis on one host from the
  published images, with optional HTTPS (Caddy), an edge on the same host, and backups.
- [Operations guide](docs/operations.md): configuration, load balancer, backups, upgrades and
  observability.
- [Running an edge on a Raspberry Pi](docs/edge-raspberry-pi.md).
- [Security review](docs/security-review.md) and [load test results](docs/load-test.md).
- [Changelog](CHANGELOG.md).
- [Reporting a security problem](SECURITY.md).

Every commit to `main` publishes images to GHCR, versioned `YY.MM.CC` (year, month, and the
commit's number that month: `scripts/version.sh`), for `linux/amd64` and `linux/arm64`, signed
with cosign and shipped with an SBOM and provenance. CI builds each
architecture on a native runner (`ubuntu-24.04-arm` for arm64; set the repository variable
`ARM64_RUNNER` to use another) and smoke-tests it there. To run the same smoke test locally:

```bash
docker/smoke-test.sh server atalaya-server:dev
docker/smoke-test.sh edge atalaya-edge:dev
```

## Develop

Requires Node.js 22.12+ (24 recommended), pnpm 10 and Docker.

```bash
pnpm install
docker compose -f docker/compose.yaml up -d postgres redis
cp .env.example apps/server/.env   # then set BETTER_AUTH_SECRET
pnpm dev                            # http://localhost:3000
```

| Command                                      | What it does                                                         |
| -------------------------------------------- | -------------------------------------------------------------------- |
| `pnpm lint` / `pnpm typecheck` / `pnpm test` | Checks across the workspace (tests use Testcontainers)               |
| `pnpm build`                                 | Builds every package                                                 |
| `pnpm e2e`                                   | The built app in a browser, with a simulated radio (build first)     |
| `pnpm db:generate`                           | Writes a migration after a schema change in `packages/db/src/schema` |

[Contributing](CONTRIBUTING.md) says how to send a change. Two documents from before the first release
explain why things are the way they are, and are not kept up to date: the
[implementation plan](docs/implementation-plan.md) and the
[notifications plan](docs/notifications-plan.md).

## Layout

```
apps/server      Next.js app, custom server (server.ts), edge gateway, auth, user manager
apps/edge        Edge client: server link, radio manager, outbox
packages/protocol  Edge ↔ server WebSocket messages (zod schemas, codec)
packages/auth-policy      Roles and capabilities (pure, matrix-tested); used by the server's DAL
packages/driver-core      Technology driver interfaces: definitions (server) and runtimes (edge)
packages/driver-meshcore  MeshCore: CLI table per firmware version, planning and parsing (server);
                          USB, TCP and simulated radio runtimes (edge, from ./edge)
packages/db      Drizzle schema, migrations (TimescaleDB), audit log helper
packages/mailer  Postal and log mailers, email templates
docker/          Compose stack for development, smoke test, collector config
deploy/          Compose example for running the published images
```

## License

Copyright 2026 ComchanNet. Licensed under the [Apache License 2.0](LICENSE).

You may use, change and redistribute Atalaya, including in your own projects. If you distribute it
or a derivative, include the license, keep the copyright notices and the credit in
[NOTICE](NOTICE), and mark the files you changed.

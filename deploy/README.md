# Running Atalaya with Docker Compose

[`compose.yaml`](compose.yaml) runs Atalaya on one host from the published images. It runs the
server, TimescaleDB and Redis, with optional HTTPS through Caddy and an optional edge. Every
setting is described in the [operations guide](../docs/operations.md).

For development from source, use [`docker/compose.yaml`](../docker/compose.yaml) instead.

## 1. Configure

```bash
cd deploy
cp .env.example .env
chmod 600 .env
mkdir -p backups
```

Fill in `.env`:

| Variable                 | What to put                                                             |
| ------------------------ | ----------------------------------------------------------------------- |
| `BETTER_AUTH_SECRET`     | `openssl rand -base64 48`                                               |
| `POSTGRES_PASSWORD`      | `openssl rand -hex 24`                                                  |
| `REDIS_PASSWORD`         | `openssl rand -hex 24`                                                  |
| `ATALAYA_VERSION`        | The [release](https://github.com/ComchanNet/atalaya-ce/releases) to run |
| `ATALAYA_PUBLIC_URL`     | The address users open                                                  |
| `ATALAYA_ADMIN_PASSWORD` | Optional: the first admin's password. Leave empty to have one generated |

Compose refuses to start while a required value is missing, and names it.

### On a Raspberry Pi

At its first start, the database sizes itself to the host's memory. For that it needs the kernel's
memory cgroup, which Raspberry Pi OS turns off by default. Without it, the database crashes once,
restarts, and then runs with PostgreSQL's small default settings. Check before you start:

```bash
grep -w memory /sys/fs/cgroup/cgroup.controllers
```

If that prints nothing, turn it on and reboot. `cmdline.txt` must stay a single line:

```bash
sudo sed -i '1 s/$/ cgroup_enable=memory/' /boot/firmware/cmdline.txt
sudo reboot
```

If the database first started without it, turn it on as above, then have the database size itself
again. Your data is kept:

```bash
docker compose exec -u postgres postgres bash /docker-entrypoint-initdb.d/001_timescaledb_tune.sh
docker compose restart postgres
```

## 2. Start

On a private network, the server alone listens on `127.0.0.1:3000`:

```bash
docker compose up -d
```

To reach it from other machines, set `ATALAYA_HTTP_BIND=0.0.0.0:3000`, or use HTTPS (below).

On the internet, put Caddy in front. It gets and renews the certificate itself. Point a DNS
record at the host, open ports 80 and 443, and set these in `.env`:

```ini
ATALAYA_DOMAIN=atalaya.example.org
ATALAYA_PUBLIC_URL=https://atalaya.example.org
```

With `ATALAYA_DOMAIN` set, the server takes each client's address from Caddy. For another proxy, leave
the domain out and set `ATALAYA_TRUSTED_PROXIES=1`. Otherwise everyone shares the proxy's address, and
one person's failed sign-ins lock everyone out for a minute; the server logs a warning when it
notices.

Then start it with the `https` profile:

```bash
docker compose --profile https up -d
```

## 3. Sign in

If you left `ATALAYA_ADMIN_PASSWORD` empty, read the generated password:

```bash
docker compose logs server | grep initialPassword
```

Sign in as `admin`. You are asked to choose a new password, and the logged one stops working. Then
create your own account under **Users**, in the account menu at the top right.

## 4. Connect radios

Usually edges run next to the radios, on other machines: see the
[Raspberry Pi guide](../docs/edge-raspberry-pi.md). To run one on this host:

1. Open **Connected radios** in the account menu, choose **Create edge**, and copy its key into
   `.env` as `ATALAYA_EDGE_KEY`.
2. Start it:

   ```bash
   docker compose --profile edge up -d edge
   ```

3. Choose **Add a radio** on the edge's page. A USB radio appears under `/dev/serial/by-id/`.

## Everyday tasks

| Task                  | Command                                                               |
| --------------------- | --------------------------------------------------------------------- |
| See what is running   | `docker compose ps`                                                   |
| Follow the server log | `docker compose logs -f server`                                       |
| Back up the database  | `docker compose run --rm backup` writes `backups/atalaya-<date>.dump` |
| Upgrade               | See [Upgrading](#upgrading)                                           |
| Stop                  | `docker compose down` (data stays in the volumes)                     |

`pg_dump` warns about "circular foreign-key constraints" in TimescaleDB's own tables. That is
expected, and the restore below handles it. Copy the `backups/` folder off the host, and keep a
copy of `.env` (stored separately).

The `backup` service writes files as uid 1000. If your user has another id, set
`ATALAYA_BACKUP_USER=$(id -u):$(id -g)` in `.env`.

## Upgrading

Atalaya changes version only when you change `ATALAYA_VERSION`. Read the
[changelog](../CHANGELOG.md) first, back up, set the new version in `.env`, then:

```bash
docker compose pull
docker compose up -d
```

The server applies database migrations when it starts. TimescaleDB, Redis and Caddy have fixed
versions in `compose.yaml`; they change when you take a newer copy of that file. If you do, compare it
with yours and look for new required settings: Compose names any that are missing.

If your `.env` is from before `REDIS_PASSWORD` and `ATALAYA_VERSION`, add both. If it sets
`ATALAYA_SERVER_IMAGE` or `ATALAYA_EDGE_IMAGE` to a `:latest` image, remove those lines, or they keep
deciding what runs.

## Restoring a backup

This replaces the database with the dump. Stop the server first:

```bash
docker compose stop server
docker compose exec -T postgres psql -U atalaya -d postgres \
  -c "DROP DATABASE atalaya" -c "CREATE DATABASE atalaya"
docker compose run --rm -T backup "
  psql -d atalaya -c 'CREATE EXTENSION IF NOT EXISTS timescaledb' -c 'SELECT timescaledb_pre_restore()' &&
  pg_restore -d atalaya --no-owner /backups/atalaya-2026-12-17-0300.dump &&
  psql -d atalaya -c 'SELECT timescaledb_post_restore()'"
docker compose start server
```

Restore with the same image version the dump was taken with. Then open **Settings → Audit log →
Check now** to confirm the restore is complete. PITR for larger installs and what to monitor are
covered in the [operations guide](../docs/operations.md#backups).

Add `--profile https` or `--profile edge` to `up`, `pull` and `down` when you use them.

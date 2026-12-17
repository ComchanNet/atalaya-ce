# Atalaya

Configuration management and telemetry history for LoRa mesh repeaters, starting with MeshCore.
The plan lives in [docs/implementation-plan.md](docs/implementation-plan.md).

It ships as two images:

- **server** (`apps/server`): Next.js UI and APIs, the edge WebSocket gateway and background workers.
- **edge** (`apps/edge`): runs next to your companion radios (USB or TCP) and connects them to the server.

## Run it locally

```bash
docker compose -f docker/compose.yaml up --build
```

On first start the server creates an `admin` account and logs its password once
(look for `initialPassword` in the server log). Open http://localhost:3000, sign in, and choose a new
password. Then create your own account under **Users**. Without Postal settings, setup emails are
written to the server log.

### Connect an edge

Under **Edges**, create an edge and copy its key; it is shown once. Run the edge next to your radios
with the `docker run` command the page shows, or locally with compose:

```bash
ATALAYA_EDGE_KEY=atl_edge_... docker compose -f docker/compose.yaml --profile edge up -d edge
```

Once the edge is online, add radios on its page. The edge tests each radio and shows what answered;
confirm it to keep it connected. The compose stack enables simulated radios (`ATALAYA_DEV_RADIOS`), so
you can try this without hardware. USB and TCP MeshCore radios arrive in milestone 2.

To try two server replicas, add `--profile replicas` (the second one listens on port 3001) and set
`ATALAYA_EDGE_SERVER=server-2` to connect the edge through it.

The edge's `/data` volume holds only its outbox and the list of confirmed radios. Repeater admin
passwords are never stored on the edge or the server.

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
| `pnpm db:generate`                           | Writes a migration after a schema change in `packages/db/src/schema` |

## Layout

```
apps/server      Next.js app, custom server (server.ts), edge gateway, auth, user manager
apps/edge        Edge client: server link, radio manager, simulated radio, outbox
packages/protocol  Edge ↔ server WebSocket messages (zod schemas, codec)
packages/db      Drizzle schema, migrations (TimescaleDB), audit log helper
packages/mailer  Postal and log mailers, email templates
docker/          Compose stack for local use
```

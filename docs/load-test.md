# Load test

The v1 target (plan §14) is 500 edges and 5,000 repeaters on a small deployment. The harness is
[`apps/server/scripts/loadtest.mjs`](../apps/server/scripts/loadtest.mjs).

## How it works

- `seed` writes 500 edges (each with a hashed key), one active radio per edge and 10 repeaters per
  radio straight into the database. They are owned by a `loadtest` user that has no password and
  cannot sign in. The edge keys go to a file with mode 0600.
- `run` opens one WebSocket per key, alternating between the replicas, and speaks the real edge
  protocol: hello, the radio sync and its acknowledgement, heartbeats, and `cmd.ack` and
  `cmd.result` for every command. Each fake radio works through one command at a time, taking
  about `--op-ms` (default 250 ms, randomised ±50 %) per operation, as a real companion radio does.
- With `--burst` it asks for telemetry from all 5,000 repeaters at the same moment. Each
  collection is a login, a status and a telemetry operation. This is the worst case: normally each
  repeater is collected at its own fixed offset within its interval. The script waits until every
  repeater has a new sample.
- It reports connect times, command times measured by the server (`queued_at` to
  `completed_at`, and `queued_at` to `sent_at` for delivery), sample outcomes, the
  `/api/health` response time during the run, and peak CPU and memory per container from
  `docker stats`.
- `cleanup` removes the user and everything it owns, and the telemetry schedulers.

```bash
cd apps/server
node scripts/loadtest.mjs seed --keys /tmp/loadtest-keys.json
node scripts/loadtest.mjs run --keys /tmp/loadtest-keys.json --burst --settle 20 --hold 240
node scripts/loadtest.mjs cleanup
```

It needs `DATABASE_URL` and `REDIS_URL` for the stack under test (the defaults suit
`docker/compose.yaml`). Never point it at production: it writes directly to the database.

## Results, 17 December 2026

The run used the compose stack on one workstation (8 cores, 30 GiB): two server replicas
(`ATALAYA_ROLE=all`), TimescaleDB, Redis, and the OpenTelemetry Collector with export enabled. The
load generator ran on the same machine.

| Measure                         | Result                                                        |
| ------------------------------- | ------------------------------------------------------------- |
| Edges connected                 | 500 of 500 in 1.6 s (waves of 50)                             |
| WebSocket upgrade               | p50 75 ms, p95 174 ms, p99 196 ms                             |
| Upgrade to `welcome`            | p50 95 ms, p95 202 ms, p99 223 ms                             |
| Online and linked after 20 s    | 500 edges, 500 radios                                         |
| Telemetry burst                 | 5,000 repeaters, all sampled in 28.8 s (about 174 per second) |
| Commands                        | 5,045 succeeded, 0 failed or timed out                        |
| Queued to sent (server to edge) | p50 43 ms, p99 86 ms                                          |
| Queued to finished              | p50 4.1 s, p95 7.5 s, p99 8.0 s                               |
| Protocol and connection errors  | 0                                                             |
| `/api/health` during the run    | p50 8 ms, p95 48 ms, p99 157 ms                               |

The 45 commands beyond 5,000 were collections the regular schedule started during the run.

Most of the time from queued to finished is spent waiting at the radio. Ten repeaters share each
radio and take about 750 ms each, so the last one in a burst waits about 7.5 s. The server's own
share, from queued to sent, stayed under 90 ms.

| Container          | Peak CPU | Mean CPU | Peak memory |
| ------------------ | -------- | -------- | ----------- |
| server (replica 1) | 123 %    | 60 %     | 278 MiB     |
| server (replica 2) | 117 %    | 57 %     | 295 MiB     |
| postgres           | 263 %    | 110 %    | 297 MiB     |
| redis              | 76 %     | 17 %     | 20 MiB      |

CPU is a percentage of one core.

## What it means for sizing

- Two replicas with one core each absorb a burst of 5,000 collections. In normal running the load is
  about 5.6 collections a second (5,000 repeaters every 15 minutes), a thirtieth of the burst rate.
- PostgreSQL does the most work. Each collection writes the command row, its status changes and
  the sample. Give the database two cores or more, and fast storage.
- 500 idle connections cost little. Memory per replica stayed under 300 MiB.
- A radio's own queue sets how fresh telemetry can be, not the server. Keep repeaters per radio
  around ten, or lengthen the interval when a radio serves more.

## Not covered

- Real radios and mesh latency. Real MeshCore round trips are slower and less even than 250 ms
  per operation; that lengthens the time spent queued at each radio but adds no server load.
- Edges reconnecting after a replica restart: the fake edges do not reconnect. Graceful shutdown
  sends edges to the other replica (see [operations](operations.md#upgrades)).
- Many simultaneous UI users. The health probe shows the web side stayed responsive; page
  rendering under load was not measured.

#!/usr/bin/env bash
# Smoke-tests a built image, under QEMU if it is for another architecture than the machine's (which
# needs QEMU registered: docker run --privileged --rm tonistiigi/binfmt --install arm64). CI runs it
# on the amd64 and arm64 images.
#
#   docker/smoke-test.sh server atalaya-server:dev
#   docker/smoke-test.sh edge   atalaya-edge:dev
#
# server: starts it read-only against throwaway TimescaleDB and Redis containers, then checks that
#         migrations apply, /api/health is 200, the sign-in page renders, and the native modules
#         (sharp, msgpackr-extract) load.
# edge:   checks the serialport native binding loads and runs, and that the client starts
#         read-only and keeps running while the server is unreachable.
set -euo pipefail

kind="${1:?usage: smoke-test.sh server|edge IMAGE}"
image="${2:?usage: smoke-test.sh server|edge IMAGE}"
run="atalaya-smoke-$$"
harden=(--read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges)

cleanup() {
  docker rm -f "$run-app" "$run-pg" "$run-redis" >/dev/null 2>&1 || true
  docker network rm "$run" >/dev/null 2>&1 || true
}
trap cleanup EXIT

arch="$(docker image inspect "$image" --format '{{.Architecture}}')"
harden+=(--platform "linux/$arch")
echo "smoke-testing $image ($arch)"

if [[ "$kind" == "edge" ]]; then
  docker run --rm "${harden[@]}" --entrypoint node "$image" -e '
    const { SerialPort } = require("serialport");
    new SerialPort({ path: "/dev/ttyATALAYA0", baudRate: 115200 }, (err) => {
      if (err && /No such file/.test(err.message)) {
        console.log("serialport native binding ok (" + process.arch + ")");
        process.exit(0);
      }
      console.error("serialport check failed:", err);
      process.exit(1);
    });'
  # A well-formed but unknown key, and a server that is not there: the edge must keep retrying.
  # No volume and a read-only root: the edge runs without a data directory.
  docker run -d --name "$run-app" "${harden[@]}" \
    -e ATALAYA_URL=http://127.0.0.1:9 -e ATALAYA_ALLOW_INSECURE=true \
    -e ATALAYA_API_KEY=atl_edge_00000000_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA \
    "$image" >/dev/null
  # Under QEMU (CI without a runner of this architecture) the client takes 15 seconds or more to
  # start, so wait for its first try, then see that it keeps running after it.
  for _ in $(seq 120); do
    grep -q '"connection' <<<"$(docker logs "$run-app" 2>&1)" && break
    [[ "$(docker inspect -f '{{.State.Running}}' "$run-app")" == "true" ]] || break
    sleep 1
  done
  sleep 5
  if [[ "$(docker inspect -f '{{.State.Running}}' "$run-app")" != "true" ]]; then
    docker logs "$run-app"
    echo "edge exited" >&2
    exit 1
  fi
  logs="$(docker logs "$run-app" 2>&1)"
  grep -q '"connection' <<<"$logs" || { echo "$logs"; echo "no connection attempt logged" >&2; exit 1; }
  grep -q 'kept in memory only' <<<"$logs" || { echo "$logs"; echo "no note of the in-memory outbox" >&2; exit 1; }
  echo "edge ok"
  exit 0
fi

[[ "$kind" == "server" ]] || { echo "unknown kind: $kind" >&2; exit 2; }

docker network create "$run" >/dev/null
# NO_TS_TUNE: the image sizes the database to the memory it may use, and exits at its first start on
# a host whose kernel has no memory cgroup, such as a Raspberry Pi with its default settings.
docker run -d --name "$run-pg" --network "$run" \
  -e POSTGRES_USER=atalaya -e POSTGRES_PASSWORD=atalaya -e POSTGRES_DB=atalaya -e NO_TS_TUNE=true \
  timescale/timescaledb:latest-pg17 >/dev/null
docker run -d --name "$run-redis" --network "$run" redis:7-alpine >/dev/null
pg_ready=false
for _ in $(seq 120); do
  docker exec "$run-pg" pg_isready -U atalaya -d atalaya -h 127.0.0.1 >/dev/null 2>&1 && { pg_ready=true; break; }
  [[ "$(docker inspect -f '{{.State.Running}}' "$run-pg")" == "true" ]] || break
  sleep 1
done
if [[ "$pg_ready" != "true" ]]; then
  docker logs "$run-pg" 2>&1 | tail -n 50
  docker inspect -f 'database container: {{.State.Status}}, exit code {{.State.ExitCode}}, out of memory: {{.State.OOMKilled}}' "$run-pg"
  echo "the test database never became ready" >&2
  exit 1
fi

docker run -d --name "$run-app" --network "$run" "${harden[@]}" \
  -e DATABASE_URL="postgres://atalaya:atalaya@$run-pg:5432/atalaya" \
  -e REDIS_URL="redis://$run-redis:6379" \
  -e ATALAYA_PUBLIC_URL=http://localhost:3000 \
  -e BETTER_AUTH_SECRET=smoke-test-only-secret-not-for-any-real-deployment \
  -e ATALAYA_ADMIN_PASSWORD=smoke-test-password-1 \
  "$image" >/dev/null

# Requests go through `docker exec`, so the test needs no published port.
fetch() {
  docker exec "$run-app" node -e "fetch('http://127.0.0.1:3000$1').then(async r => { console.log(r.status); process.exit(0) }, () => { console.log(0); process.exit(0) })"
}
status=0
for _ in $(seq 90); do
  status="$(fetch /api/health 2>/dev/null || echo 0)"
  [[ "$status" == "200" ]] && break
  if [[ "$(docker inspect -f '{{.State.Running}}' "$run-app")" != "true" ]]; then break; fi
  sleep 2
done
if [[ "$status" != "200" ]]; then
  docker logs "$run-app"
  echo "server never became healthy (last status $status)" >&2
  exit 1
fi
echo "health 200"
# Not `docker logs | grep -q`: grep stops at the first match, and with pipefail the writer's
# SIGPIPE fails the check even though the line was found.
grep -q "database migrations applied" <<<"$(docker logs "$run-app" 2>&1)" || { docker logs "$run-app"; echo "migrations not applied" >&2; exit 1; }
echo "migrations applied"
[[ "$(fetch /sign-in)" == "200" ]] || { docker logs "$run-app"; echo "sign-in page failed" >&2; exit 1; }
echo "sign-in page 200"

# Native modules, loaded the way their dependants load them (pnpm keeps them next to those).
docker exec "$run-app" node -e '
  const { createRequire } = require("node:module");
  const near = (file) => createRequire(file);
  const app = near("/app/package.json");
  const sharp = near(app.resolve("next"))("sharp");
  console.log("sharp " + sharp.versions.sharp + " ok (" + process.arch + ")");
  const msgpackr = near(app.resolve("bullmq")).resolve("msgpackr");
  const extract = near(msgpackr)("msgpackr-extract");
  if (typeof extract.extractStrings !== "function") throw new Error("msgpackr-extract did not load");
  console.log("msgpackr-extract ok (" + process.arch + ")");'
echo "server ok"

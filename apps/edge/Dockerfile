# syntax=docker/dockerfile:1.7
# Atalaya edge client: connects companion radios (USB or TCP) to the Atalaya server.
# Build from the repository root:  docker build -f apps/edge/Dockerfile .
ARG NODE_VERSION=24

# Compiles on the building machine's own architecture, whatever the target: the output is the same
# JavaScript, and compiling under QEMU is several times slower.
FROM --platform=$BUILDPLATFORM node:${NODE_VERSION}-bookworm-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable
WORKDIR /repo

FROM base AS build
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .pnpmfile.cjs ./
COPY apps/edge/package.json apps/edge/
COPY packages/protocol/package.json packages/protocol/
COPY packages/driver-core/package.json packages/driver-core/
COPY packages/driver-meshcore/package.json packages/driver-meshcore/
COPY packages/flash/package.json packages/flash/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --filter atalaya --filter "@atalaya/edge..."
COPY tsconfig.base.json ./
COPY packages/protocol packages/protocol
COPY packages/driver-core packages/driver-core
COPY packages/driver-meshcore packages/driver-meshcore
COPY packages/flash packages/flash
COPY apps/edge apps/edge
RUN pnpm --filter @atalaya/edge build
# The native modules in the image are the target's, not those of the machine building it.
ARG TARGETARCH
RUN case "$TARGETARCH" in amd64) cpu=x64 ;; *) cpu="$TARGETARCH" ;; esac \
 && printf '\nsupportedArchitectures:\n  os: [linux]\n  cpu: [%s]\n  libc: [glibc]\n' "$cpu" >> pnpm-workspace.yaml
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm --filter @atalaya/edge deploy --legacy --prod /out \
 && rm -rf /out/src /out/test /out/scripts /out/Dockerfile /out/eslint.config.mjs /out/vitest.config.ts /out/tsconfig.json \
 && cp -r apps/edge/dist /out/dist

FROM node:${NODE_VERSION}-bookworm-slim AS runtime
ARG VERSION=dev
LABEL org.opencontainers.image.title="atalaya-edge" \
      org.opencontainers.image.source="https://github.com/ComchanNet/atalaya-ce" \
      org.opencontainers.image.description="Atalaya edge client for MeshCore companion radios" \
      org.opencontainers.image.version="${VERSION}"
ENV NODE_ENV=production ATALAYA_DATA_DIR=/data ATALAYA_EDGE_VERSION=${VERSION}
# - Debian security updates the base image has not picked up yet, so a release need not wait.
# - tini as PID 1: forwards signals (graceful shutdown on SIGTERM) and reaps zombies.
# - npm, corepack and Yarn come with the base image but are never run here; removing them also
#   removes old packages they bundle (such as npm's tar) that vulnerability scans report.
# CI passes the date as SECURITY_UPDATES, so the cached layer is rebuilt with fresh updates daily.
ARG SECURITY_UPDATES=
RUN apt-get update \
 && apt-get upgrade -y --no-install-recommends \
 && apt-get install -y --no-install-recommends tini \
 && rm -rf /var/lib/apt/lists/* \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg
WORKDIR /app
COPY --from=build --chown=node:node /out ./
# Serial devices are usually group dialout; run with --group-add dialout (see docs).
# /data is optional: mount a volume there to keep undelivered results across restarts and
# upgrades. Without one they wait in memory (and with --read-only, /data is not writable at all).
RUN mkdir -p /data && chown node:node /data
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.ATALAYA_HEALTH_PORT||9721)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "--enable-source-maps", "dist/main.js"]

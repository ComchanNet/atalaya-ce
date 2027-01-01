# syntax=docker/dockerfile:1.7
# Atalaya server: Next.js UI and APIs, edge gateway and workers. Build from the repository root:
#   docker build -f apps/server/Dockerfile .
ARG NODE_VERSION=24

# Compiles on the building machine's own architecture, whatever the target: the output is the same
# JavaScript, and compiling under QEMU is several times slower.
FROM --platform=$BUILDPLATFORM node:${NODE_VERSION}-bookworm-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH NEXT_TELEMETRY_DISABLED=1
RUN corepack enable
WORKDIR /repo

FROM base AS build
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .pnpmfile.cjs ./
COPY apps/server/package.json apps/server/
COPY packages/db/package.json packages/db/
COPY packages/mailer/package.json packages/mailer/
COPY packages/push/package.json packages/push/
COPY packages/protocol/package.json packages/protocol/
COPY packages/auth-policy/package.json packages/auth-policy/
COPY packages/driver-core/package.json packages/driver-core/
COPY packages/driver-meshcore/package.json packages/driver-meshcore/
COPY packages/flash/package.json packages/flash/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --filter atalaya --filter "@atalaya/server..."
COPY tsconfig.base.json eslint.config.mjs ./
COPY packages/db packages/db
COPY packages/mailer packages/mailer
COPY packages/push packages/push
COPY packages/protocol packages/protocol
COPY packages/auth-policy packages/auth-policy
COPY packages/driver-core packages/driver-core
COPY packages/driver-meshcore packages/driver-meshcore
COPY packages/flash packages/flash
COPY apps/server apps/server
RUN pnpm --filter @atalaya/server build
# The native modules in the image are the target's, not those of the machine building it.
ARG TARGETARCH
RUN case "$TARGETARCH" in amd64) cpu=x64 ;; *) cpu="$TARGETARCH" ;; esac \
 && printf '\nsupportedArchitectures:\n  os: [linux]\n  cpu: [%s]\n  libc: [glibc]\n' "$cpu" >> pnpm-workspace.yaml
# A self-contained copy of the server package with production dependencies only.
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm --filter @atalaya/server deploy --legacy --prod /out \
 && rm -rf /out/src /out/test /out/scripts /out/Dockerfile /out/eslint.config.mjs /out/vitest.config.ts /out/tsconfig.json /out/next-env.d.ts \
 && rm -rf /out/.next && cp -r apps/server/.next /out/.next && rm -rf /out/.next/cache \
 && node apps/server/scripts/relink-externals.mjs apps/server/.next /out \
 && cp -r apps/server/dist /out/dist \
 && rm -rf /out/public && cp -r apps/server/public /out/public \
 && cp -r packages/db/drizzle /out/drizzle

FROM node:${NODE_VERSION}-bookworm-slim AS runtime
ARG VERSION=dev
LABEL org.opencontainers.image.title="atalaya-server" \
      org.opencontainers.image.source="https://github.com/ComchanNet/atalaya-ce" \
      org.opencontainers.image.description="Atalaya UI, APIs and edge gateway" \
      org.opencontainers.image.version="${VERSION}"
ENV NODE_ENV=production \
    PORT=3000 \
    NEXT_TELEMETRY_DISABLED=1 \
    ATALAYA_MIGRATIONS_DIR=/app/drizzle \
    ATALAYA_VERSION=${VERSION}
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
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "--enable-source-maps", "dist/server.js"]

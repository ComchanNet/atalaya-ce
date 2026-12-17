# syntax=docker/dockerfile:1.7
# Atalaya edge client: connects companion radios (USB or TCP) to the Atalaya server.
# Build from the repository root:  docker build -f apps/edge/Dockerfile .
ARG NODE_VERSION=24

FROM node:${NODE_VERSION}-bookworm-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable
WORKDIR /repo

FROM base AS build
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/edge/package.json apps/edge/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --filter atalaya --filter "@atalaya/edge..."
COPY tsconfig.base.json ./
COPY apps/edge apps/edge
RUN pnpm --filter @atalaya/edge build
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm --filter @atalaya/edge deploy --legacy --prod /out \
 && rm -rf /out/src /out/test /out/scripts /out/Dockerfile /out/eslint.config.mjs /out/vitest.config.ts /out/tsconfig.json \
 && cp -r apps/edge/dist /out/dist

FROM node:${NODE_VERSION}-bookworm-slim AS runtime
ARG VERSION=dev
LABEL org.opencontainers.image.title="atalaya-edge" \
      org.opencontainers.image.description="Atalaya edge client for MeshCore companion radios" \
      org.opencontainers.image.version="${VERSION}"
ENV NODE_ENV=production ATALAYA_DATA_DIR=/data ATALAYA_EDGE_VERSION=${VERSION}
WORKDIR /app
COPY --from=build --chown=node:node /out ./
# Serial devices are usually group dialout; run with --group-add dialout (see docs).
RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]
USER node
CMD ["node", "--enable-source-maps", "dist/main.js"]

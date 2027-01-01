# DevPilot AI — API (NestJS) production image.
#
# Build from the REPO ROOT (the build context must contain the npm
# workspaces; building from apps/api alone will not work):
#
#   docker build -f apps/api/Dockerfile -t devpilot-api .
#
# Multi-stage: install + build in `builder`, ship only production
# dependencies and compiled output in `runtime`, running as the
# unprivileged `node` user.
#
# NOTE: built and Trivy-scanned in CI (Phase 9, run #3 green); the
# development environment itself has no Docker, so local builds are
# still unverified here.
#
# Migrations are NOT run by the runtime image and the Prisma CLI is
# not in it (devDependency, pruned below). Phase 10 adds a separate
# `migrator` stage (below) used by the compose `migrate` profile:
#   docker build -f apps/api/Dockerfile --target migrator .
# Run it against the target DATABASE_URL before starting a new API
# version. See infrastructure/README.md.
#
# Base image pin policy (Phase 10): node:22-bookworm-slim floats
# within the Node 22 line so Debian/Node security patches flow on
# rebuild (the Trivy CRITICAL gate depends on it). Pin to an exact
# 22.x.y + digest at release time if reproducibility is required;
# Dependabot (docker ecosystem) proposes base-image updates.

# syntax=docker/dockerfile:1

ARG NODE_VERSION=22

# --------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS builder
WORKDIR /app

# Copy ONLY the workspace manifests that are in the root lockfile
# (api, web, shared, database). apps/mobile is deliberately absent:
# it has its own lockfile, is excluded via .dockerignore, and copying
# its manifest would make `npm ci` fail ("Missing: ... from lock
# file") until the root lockfile is regenerated. web's manifest is
# copied even though this image does not build web, because the root
# lockfile describes the whole workspace tree.
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY packages/database/package.json packages/database/package.json

# --ignore-scripts: skip postinstalls (Prisma engine download etc.);
# the client is generated explicitly below, after the schema is copied.
RUN npm ci --ignore-scripts

# Source needed to build the API. @devpilot/shared is consumed via its
# built dist/, so it is built first.
COPY packages/shared packages/shared
COPY packages/database packages/database
COPY apps/api apps/api

RUN npm run build -w @devpilot/shared \
 && DATABASE_URL="postgresql://build:build@localhost:5432/build" \
    npx prisma generate --schema packages/database/prisma/schema.prisma \
 && npm run build -w @devpilot/api

# NOTE: no `npm prune` in this stage — the migrator stage below
# needs the Prisma CLI. Pruning happens in the `prod-deps` stage.

# --------------------------------------------------------------------
# Migrator: builder tree (Prisma CLI + schema + generated client),
# one-shot `prisma migrate deploy`. Never the default target — the
# runtime stage below stays last so a plain `docker build` still
# produces the API image. Runs as `node`; compose gives it a tmpfs
# HOME//tmp and a read-only root filesystem.
FROM builder AS migrator
ENV NODE_ENV=production \
    HOME=/tmp
USER node
CMD ["npx", "prisma", "migrate", "deploy", "--schema", "packages/database/prisma/schema.prisma"]

# --------------------------------------------------------------------
# Production dependencies only, for the runtime stage. The generated
# Prisma client lives in node_modules/.prisma and @prisma/client
# (a production dependency), so it survives the prune.
FROM builder AS prod-deps
RUN npm prune --omit=dev

# --------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS runtime
WORKDIR /app

# Prisma query engine needs OpenSSL + CA certificates at runtime.
# apt-get upgrade pulls Debian security fixes newer than the base
# image snapshot (Trivy CRITICAL gate in CI). npm/corepack are not
# needed at runtime and are removed to shrink the attack surface.
RUN apt-get update \
 && apt-get upgrade -y \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
            /usr/local/lib/node_modules/npm \
            /usr/local/lib/node_modules/corepack \
            /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

ENV NODE_ENV=production \
    API_PORT=4000

# Production node_modules (includes workspace symlinks:
# node_modules/@devpilot/shared -> ../../packages/shared), compiled
# API, and the shared package it resolves at runtime.
COPY --from=builder --chown=node:node /app/package.json ./package.json
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/apps/api/package.json ./apps/api/package.json
COPY --from=builder --chown=node:node /app/apps/api/dist ./apps/api/dist
COPY --from=builder --chown=node:node /app/packages/shared/package.json ./packages/shared/package.json
COPY --from=builder --chown=node:node /app/packages/shared/dist ./packages/shared/dist

USER node
EXPOSE 4000

# Node 22 has global fetch; no curl/wget needed in the slim image.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.API_PORT||4000)+'/api/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "apps/api/dist/main.js"]

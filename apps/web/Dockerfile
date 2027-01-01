# DevPilot AI — Web (Next.js) production image.
#
# Build from the REPO ROOT (the build context must contain the npm
# workspaces; building from apps/web alone will not work):
#
#   docker build -f apps/web/Dockerfile -t devpilot-web \
#     --build-arg NEXT_PUBLIC_API_URL=https://your-domain.example .
#
# NEXT_PUBLIC_API_URL is a PUBLIC, build-time value (the API origin the
# browser will call; the app appends /api/v1 itself). It is baked into
# the client bundle: changing the API origin requires rebuilding this
# image. Never put a secret in a NEXT_PUBLIC_* variable.
#
# Multi-stage, runs as the unprivileged `node` user.
#
# NOTE: built and Trivy-scanned in CI (Phase 9, run #3 green); the
# development environment itself has no Docker, so local builds are
# still unverified here.
#
# Base image pin policy (Phase 10): node:22-bookworm-slim floats
# within the Node 22 line so security patches flow on rebuild (the
# Trivy CRITICAL gate depends on it); pin exact 22.x.y + digest at
# release time if reproducibility is required. Dependabot (docker
# ecosystem) proposes base-image updates.
#
# Next.js `output: 'standalone'` is not enabled in next.config.mjs
# (changing app config is out of scope for the infrastructure phase),
# so the runtime stage ships production node_modules + .next instead
# of the smaller standalone bundle. Enabling standalone later is a
# recommended follow-up. See infrastructure/README.md.

# syntax=docker/dockerfile:1

ARG NODE_VERSION=22

# --------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS builder
WORKDIR /app

ENV NEXT_TELEMETRY_DISABLED=1

# Copy ONLY the workspace manifests that are in the root lockfile
# (api, web, shared, database). apps/mobile is deliberately absent:
# it has its own lockfile, is excluded via .dockerignore, and copying
# its manifest would make `npm ci` fail ("Missing: ... from lock
# file") until the root lockfile is regenerated.
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY packages/database/package.json packages/database/package.json

RUN npm ci --ignore-scripts

COPY packages/shared packages/shared
COPY apps/web apps/web

# Public API origin, baked into the client bundle at build time.
ARG NEXT_PUBLIC_API_URL=http://localhost:4000
ENV NEXT_PUBLIC_API_URL=${NEXT_PUBLIC_API_URL}

RUN npm run build -w @devpilot/shared \
 && npm run build -w @devpilot/web

# Drop devDependencies (typescript, @types/*, ...).
RUN npm prune --omit=dev

# --------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS runtime
WORKDIR /app

# apt-get upgrade pulls Debian security fixes newer than the base
# image snapshot (Trivy CRITICAL gate in CI). npm/corepack are not
# needed at runtime (`next start` runs directly) and are removed.
RUN apt-get update \
 && apt-get upgrade -y \
 && rm -rf /var/lib/apt/lists/* \
            /usr/local/lib/node_modules/npm \
            /usr/local/lib/node_modules/corepack \
            /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0

COPY --from=builder --chown=node:node /app/package.json ./package.json
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
# Whole web app directory (source + .next build output + config +
# messages). Without standalone output, `next start` needs the app
# directory; node_modules above is the pruned production tree and the
# workspace symlink node_modules/@devpilot/web points here.
COPY --from=builder --chown=node:node /app/apps/web ./apps/web
COPY --from=builder --chown=node:node /app/packages/shared/package.json ./packages/shared/package.json
COPY --from=builder --chown=node:node /app/packages/shared/dist ./packages/shared/dist

USER node
EXPOSE 3000

# Node 22 has global fetch; no curl/wget needed in the slim image.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

WORKDIR /app/apps/web
CMD ["../../node_modules/.bin/next", "start", "-p", "3000", "-H", "0.0.0.0"]

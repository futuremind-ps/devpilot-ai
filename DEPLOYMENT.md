# Deployment — DevPilot AI

> **Nothing is deployed.** No production environment exists, and none may be created — nor paid resources provisioned, nor code pushed to GitHub — without explicit owner approval. This document is the plan for when that gate is passed.

## Environments

| Env | Purpose | Data |
|---|---|---|
| local | Development; in-memory API or compose Postgres/Redis/MinIO | Fake/seed only |
| staging (future) | Pre-release verification, migrations rehearsal | Synthetic only |
| production (future) | Real customers | Backed up, access-controlled |

## Local infrastructure

`docker-compose.yml` (repo root) provides Postgres with pgvector, Redis, and MinIO with healthchecks and named volumes, using clearly-marked **dev placeholder passwords**. It is for local development only — never reuse those credentials or that file as-is in staging/production. The current Phase 1/2 API runs without it (in-memory repository).

```bash
docker compose up -d        # when Docker is available
docker compose ps           # wait for (healthy)
```

## Configuration

All config via environment variables; see `.env.example` for the full list (`DATABASE_URL`, `JWT_SECRET`, `NEXT_PUBLIC_API_URL`, Redis/MinIO settings…). Production secrets come from the host/secret manager, are unique per environment, rotated on suspicion of leak, and never committed or baked into images. `NEXT_PUBLIC_*` values are public by definition — no secrets there.

## Release checklist (future production)

1. Owner approval recorded. Changelog + implementation status updated.
2. CI green: typecheck, lint, unit + e2e tests, dependency audit, secret scan.
3. Prisma migrations reviewed as SQL, applied to staging first, backward-compatible (expand → migrate → contract); rollback plan written.
4. Backups verified by an actual restore test; PITR if the provider supports it.
5. TLS, security headers, rate limiting, audit logging, error tracking, uptime check on `GET /api/v1/health`.
6. Smoke test: register → create workspace → project → task → dashboard, in both ar (RTL) and en (LTR).
7. Monitor error rates/latency after release; know how to roll back the app without rolling back data.

## Hardening preconditions

Close the SECURITY.md launch gaps first: Postgres persistence (no in-memory), argon2id, refresh-token revocation, auth rate limiting, credential encryption at rest, webhook signature verification. Deploying before that requires a written risk acceptance by the owner.

# Staging deployment runbook

Preconditions: owner-approved host/domain, Phase 10 pushed and CI green
(incl. pgvector+Redis job), secrets in a secret manager.

1. Provision: Docker host, Postgres **pgvector** image, Redis, MinIO or
   S3/R2 bucket (private), DNS + TLS (nginx template in infrastructure/).
2. `.env.production` from `.env.example` + Phase 10 vars; IMAGE_TAG set
   per release (never latest); MINIO_ROOT_* set even if profile unused
   (compose interpolation evaluates them).
3. Build/pull pinned images; run `docker compose --profile migrate run
   migrate` (prisma migrate deploy) before starting new api/worker.
4. `ALTER ROLE devpilot_app LOGIN` (secret password); API/worker connect
   as devpilot_app only; boot guard must pass (it refuses owner roles).
5. Start api, web, worker (`--profile worker`), redis, postgres, nginx;
   verify healthchecks, `/health`, `/ready`, `/metrics` (token), setup
   CLI `--check` all Verified/Configured as expected.
6. Smoke: register → verify email → workspace → project/task → invite →
   passkey register/login on real domain → GitHub App link + private
   sync → AI chat + stream → file upload/download → monitor + incident →
   billing test checkout → push to device → admin tickets/system.
7. Backup rehearsal: pg_dump → restore into scratch DB → row counts +
   login; record RPO/RTO actually achieved.
8. Load + a11y: k6 scripts against staging, Lighthouse/axe manual job.
9. Rollback: previous IMAGE_TAG + migration compatibility check;
   deploy-staging workflow stays disabled until this runbook passes once
   manually.

Gate to production: all above green, pen-test findings triaged, legal
terms published, owner sign-off. Until then: Staging Ready /
Integration Pending.

# Phase 10 plan — Complete all remaining engineering requirements

Goal state: **Engineering Complete — External Integration & Deployment
Validation Pending**. Local only this round: no GitHub push, no deploy, no
purchases, no real secrets. Mock evidence never counts as live integration.

Baseline (end Phase 9, CI green 8/8 on GitHub at cc369fc): audit 123 rows =
67 Verified / 15 Not Verified / 21 Partial / 15 Not Implemented / 5 Blocked
by External Credentials. API tests 127 pass + 7 RLS skipped (7/7 on real
Postgres during Phase 9), mobile 7/7, typecheck clean, web build OK.
Note: account deletion landed after the audit recount, so one Not
Implemented row is already effectively Verified; Phase 10 re-audit will
recount from evidence.

## Waves (non-overlapping file ownership)

Wave 1 (parallel):
- W1 Backend refactor + tenant isolation P0: split the 212-route
  `devpilot.controller.ts` into domain controllers/modules, close by-id
  bypass lanes, `RLS_REQUIRE_CONTEXT=1` readiness, isolation tests.
  Owns existing `apps/api/src/*.ts` + new `apps/api/src/controllers/`.
- W2 Platform modules (new files only): Redis/BullMQ queues + worker
  entrypoint, object-storage abstraction (local/MinIO/S3/R2), observability
  (Prometheus metrics, OTel/Sentry optional), setup CLI. Owns new dirs
  under `apps/api/src/{queues,storage,observability}` + `scripts/setup*`.
- W3 Web + mobile: session/device UI, public account-deletion page, data
  export UI, passkey management UI (against Phase 10 API contract),
  Super Admin additions, a11y/RTL fixes. Owns `apps/web`, `apps/mobile`.
- W4 Infra/CI/Docker: pin image versions, non-root/read-only/resource
  limits, Dependabot, ESLint/Prettier gate, CI jobs for Redis/pgvector
  integration tests. Owns `.github/`, Dockerfiles, compose, `infrastructure/`.
- W5 Schema/migrations: pgvector migration (applicable, data-preserving),
  GitHub installation→workspace mapping, passkey credential fields,
  file metadata, support tickets. Owns `packages/database`.

Wave 2 (after W1 split lands): wire Passkeys/WebAuthn (remove 501),
GitHub App installation ownership, AI streaming/fallback/routing/hybrid
into endpoints + UI contract, storage + queues into email/push/indexing
paths, data export endpoint, security scanner execution workers
(binary-absent = explicit unavailable), admin endpoints (tickets etc.).

Wave 3: full regression (npm test, typecheck, web build, mobile),
re-audit all 123 rows into REQUIREMENTS_AUDIT_FINAL.md, final docs set.

## Rules
- No classification change without evidence; no deleting/skipping tests.
- Every endpoint keeps its current path/shape (web+mobile compatibility).
- External-credential rows: complete code + tests + activation steps,
  keep honest classification.

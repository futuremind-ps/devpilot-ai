# Requirements audit — final (end of Phase 10)

Same 123 rows as REQUIREMENTS_AUDIT.md (Phase 9), reclassified only where
Phase 10 produced evidence. Legend unchanged: mock/local evidence verifies
our logic, never live third-party integration.

## Counts

| Classification | Phase 9 | Phase 10 |
|---|---|---|
| Implemented and Verified | 67 | **76** |
| Implemented but Not Verified | 15 | **24** |
| Partially Implemented | 21 | **10** |
| Not Implemented | 15 | **8** |
| Blocked by External Credentials | 5 | **5** |
| Total | 123 | 123 |

Not Verified grew deliberately: Phase 10 built the production halves
(Redis queues, pgvector, GitHub installation binding, AI
streaming/fallback/hybrid wiring, scanner execution, Dependabot) with
mock/protocol-level tests only — they move to Verified only after CI with
real services and/or live credentials.

## Row movements with evidence

Verified gains: Passkeys/WebAuthn (phase10-passkeys 8/8, ES256+RS256
authenticator simulator; 501 removed); session/device UI (web+mobile,
build+typecheck); RLS policies + tenant-context wiring (by-id lanes
closed, strict-mode real-Postgres smoke 28/28, phase9-rls 7/7,
phase10-isolation ~55 cross-tenant probes 404); account deletion
(phase9-account 5/5 + public /delete-account page); architecture split
(212 routes → 13 controllers/238 routes with Wave 2, inventory test);
support tickets/admin system (phase10-files-admin 8/8); CI executed and
Dockerfiles built (GitHub CI run #3, 8/8, Trivy gate passed — recorded
in IMPLEMENTATION_STATUS.md).

Partial → Not Verified (wired, mock-tested): GitHub App installation
binding/ownership (phase10-github-ai), AI fallback/routing, AI
streaming SSE, hybrid search in ask path, email delivery queue,
background jobs/queues.

Not Implemented → Not Verified: pgvector (migration applied on
PGlite+pgvector locally, HNSW/backfill/RLS proven there; server Postgres
in CI pending), Redis cache/rate-limit/pub-sub and BullMQ-shaped queues
(fake RESP protocol tests 22/22; real Redis in CI pending — note: not
BullMQ itself, interface-compatible), external scanner execution
(fake-binary tests; real binaries in CI/staging pending), Dependabot
(config written; first PRs pending push).

Not Implemented → Partial: ESLint/Prettier (configs written, packages
not installed, CI gate auto-activates when present).

## Remaining Not Implemented (8)
GitLab OAuth user flow; refunds/proration/dunning/tax rules (owner tax
decision); Playwright E2E/contract tests; Lighthouse; axe-core;
screen-reader manual pass; any real deployment (owner approval);
commercial license/terms (owner/legal).

## Remaining Partial (10, principal)
Document parsers (basic PDF/no OCR); input validation (no schema lib);
loading/empty/error + a11y residuals (style-src-attr, focus trap,
Kanban keyboard); k6 thresholds; caching/N+1 profiling; scheduled
off-host backups/PITR; CD (deploy workflow disabled); launch gates;
ESLint activation; DR rehearsal on target.

## Blocked by External Credentials (5, unchanged)
Live AI providers; Stripe account; EAS/store accounts; branch
protection application; actual accounts/keys provisioning. Code paths
for all are complete and mock-tested; see OWNER_ACTIONS_ONLY.md.

Full per-row table: REQUIREMENTS_AUDIT.md with the movements above.
Evidence files: docs/phase10-*.md (8 worker reports),
PHASE_10_PROGRESS.md, TEST_REPORT_FINAL.md.

CI evidence (2027-01-01): run #19 green 8/8 on the Phase 9 workflow
(real Postgres+Redis integration job passed). The new pgvector+Redis
job in the Phase 10 ci.yml has not run (workflow upload pending), so
pgvector/Redis requirement classifications are unchanged pending that
run.

## CI update 2027-01-01 (run #25)
Integration Phase 10 (pgvector + Redis) job is green in CI run #25
(https://github.com/futuremind-ps/devpilot-ai/actions/runs/53134267749)
against real service containers: pgvector extension + nearest-neighbour
round-trip, Redis SET/GET/DEL round-trip, migrations from scratch,
phase10 env-conditional tests pass. The conditional pgvector Prisma
test still skips (PHASE10_PGVECTOR_URL unset in uploaded workflow;
local ci.yml fix pending browser upload), so pgvector/Redis
classifications remain Not Verified until it executes in CI.

## CI update 2027-01-01 (run #27)
Run #27 (https://github.com/futuremind-ps/devpilot-ai/actions/runs/53134814653,
commit `941fedc`) green 9/9: Secret scan, Lint & syntax, Build & test
(Node 22 + 24), Mobile, SAST, Integration (Postgres + Redis),
Integration Phase 10 (pgvector + Redis, 1m32s), Container build & Trivy.
The workflow now sets PHASE10_PGVECTOR_URL, so the conditional pgvector
Prisma test's skip condition is false and it executed against the real
pgvector service container (migrations from scratch, phase10
env-conditional suites green with REDIS_URL set). Classifications updated
on this evidence: pgvector storage + ANN index and Redis
cache/rate-limit/queues move Not Verified → Implemented and Verified
(counts: Verified 76 → 78, Not Verified 24 → 22; total still 123).
Caveat unchanged: queues are BullMQ-shaped (own RESP client), not BullMQ
itself, and multi-instance behaviour under production load remains a
staging-validation item.

# Test report — final (Phase 10, coordinator-verified)

Commands run by the coordinator after Wave 2 merge, 2027-01-01:
- `npm test` → **201 tests: 193 pass, 0 fail, 8 skipped** (7 RLS
  real-DB env-gated + 1 pgvector env-gated). Baseline Phase 9: 127 pass
  + 7 skipped. New Phase 10 suites: isolation 9, rls-env 8, platform 22,
  passkeys 8, github-ai 11+1 skipped, files-admin 8.
- `npm run typecheck` (shared+api+web+mobile) → exit 0.
- `npm run build -w @devpilot/web` → success, 21 routes.
- `npm --prefix apps/mobile test` → 7/7.
- API build → success incl. `dist/worker.js`; production worker without
  REDIS_URL exits 1 with explicit message (worker-reported).

Worker-recorded real-infrastructure evidence relied on:
- Embedded PostgreSQL 19: phase9-rls 7/7 (twice), strict-context smoke
  28/28 as `devpilot_app`, boot-guard refusal as owner/superuser.
- PGlite + pgvector: all 14 migrations applied, backfill provenance,
  HNSW cosine, CHECK/unique/quota/RLS assertions, fail-fast without
  extension. Not a server Postgres — CI job added for that.
- GitHub CI run #3 (Phase 9 tree): 8/8 incl. Postgres+Redis integration
  and Docker builds + Trivy. Phase 10 tree has NOT been pushed, so its
  new CI job (pgvector+Redis) is unrun; it fails honestly if Phase 10
  env-gated tests are absent.

Not verified anywhere yet: live Redis/MinIO/S3, real scanner binaries,
real browser/device WebAuthn ceremony, live email/OAuth/AI/Stripe/push,
axe/Lighthouse/Playwright, k6 under load on staging.

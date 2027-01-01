# Phase 9 plan — Full completion, security hardening & production validation

Started 2027-01-01. Owner prompt: 25 sections (audit → final report), priorities
P0 security/auth/tenant-isolation/data-integrity, P1 core/Redis/workers/integrations,
P2 AI/billing/email/mobile/UI-UX, P3 performance/testing/infra/docs.

## Environment facts (verified 2027-01-01, this box)

- Node v24.22.1, npm present. **No Docker, no pnpm, no redis-server, no psql/pg_dump**
  (`which` empty) — Docker/Redis-server/pg_dump execution is a documented blocker here,
  not a claim. Embedded PostgreSQL (port 55432) was used in earlier phases.
- Baseline: API tests 65/65, mobile 7/7, typecheck strict, web build 15 routes.
- A separate worker is pushing Phase 8 to GitHub (futuremind-ps/devpilot-ai, public).
  Phase 9 changes are NOT pushed without owner approval.

## Batches (non-overlapping file ownership)

1. **Audit & docs** — REQUIREMENTS_AUDIT.md + the 11 Phase 9 docs skeleton with
   evidence-based classification; EXTERNAL_CREDENTIALS_REQUIRED.md.
2. **P0 Auth** — email verification, password reset, TOTP MFA + recovery codes,
   account lockout, login history/suspicious-login, session/device management,
   HttpOnly cookie transport + CSRF for web (mobile keeps bearer+secure storage),
   OAuth (Google/GitHub/Microsoft) structure behind env config, tests.
3. **P0 Tenant isolation / RLS** — RLS migration SQL + tenant-context wiring design,
   isolation tests on real embedded Postgres where possible.
4. **P1 Email + GitHub App + push sender** — provider interface (SMTP/Resend/
   SendGrid/SES), ar/en templates, delivery log/retry structure; GitHub App JWT/
   installation-token client; Expo push sender with receipt handling. All inert
   (explicit 503/not-configured) without credentials.
5. **P1/P2 AI/RAG** — provider fallback/routing/test-connection, streaming where
   feasible; document parsers (PDF/DOCX/CSV/JSON/code/OpenAPI), pgvector migration
   design + hybrid search structure.
6. **P2 Web UI/UX + CSP nonce** — remove unsafe-inline script-src if feasible,
   a11y fixes, UI_UX_AUDIT.md with evidence.
7. **P3 Infra/testing/perf** — CI hardening, k6 scripts + local load run,
   backup/restore improvements, integration-test harness on embedded Postgres.

## Rules

No production deploy, no paid resources, no real secrets, no financial transactions,
no offensive external scans, no feature deletion, no fake claims (mock ≠ live proof).
Update PHASE_9_PROGRESS.md after every task.

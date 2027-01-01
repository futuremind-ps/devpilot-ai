# Deployment checklist — DevPilot AI

Final Phase 9 snapshot, 2027-01-01. **Nothing is deployed. No production
deploy, paid resource, or GitHub push without explicit owner approval
(AGENTS.md).** Verdict: **Staging Ready / Integration Pending — not
Production Ready** (PRODUCTION_READINESS_FINAL.md). A box is checked only
with evidence recorded next to it. Items marked *(code done, Phase 9)*
are implemented/tested locally but their live/host execution gate below
remains unchecked — do not read them as deployed.

Environment fact driving several gates: this environment has **no
Docker, pnpm, redis-server, or psql/pg_dump** — Docker/CI/compose/nginx/
Redis/real-pg_dump have never executed here.

## Gate 0 — Owner decisions (before spending anything)

- [ ] Approve hosting provider + budget; domain chosen/owned.
- [ ] Launch scope confirmed: OAuth/email/AI/Stripe/push live at launch
      or fast-follow (code exists for all; credentials decide).
- [ ] Payment provider confirmed for owner's country (Stripe payout).
- [ ] Commercial terms/license finalized by owner/legal (none exists).
- [ ] Apple/Google/Expo accounts started (longest lead time).
- [ ] Redis/BullMQ now vs owner-accepted single-instance launch.
- [ ] RPO/RTO tiers ratified (proposal: infrastructure/DR_RUNBOOK.md).

## Gate 1 — Code freeze quality

- [x] Phase 9 batches merged; REQUIREMENTS_AUDIT reclassified
      (67/15/21/15/5 of 123) — 2027-01-01.
- [x] Local quality runs green: `npm test` 122 pass + 7 skipped (RLS
      env-gated; 7/7 with real PG), mobile 7/7, typecheck exit 0,
      web build OK (20 routes) — recorded PHASE_9_PROGRESS.md.
      Re-run on the release commit and record output again.
- [x] OSV scan 0 findings (Phase 8, 750 pkgs); secret grep clean.
      Re-run at freeze; CI gates unproven until Gate 2.
- [x] Migrations from scratch on throwaway Postgres: 11/11 deploy
      (incl. phase7 push, phase9 auth, phase9 RLS), status up to date
      — embedded PG19 local, 2027-01-01.
- [ ] Rollback plan rehearsed: previous image tag kept (pin tags —
      compose still `:latest`, fix first); migration reversibility noted.
- [ ] Account deletion built (store blocker) or mobile launch descoped.
- [ ] RLS service context binding + comment author-name fix, or
      explicitly accepted bypass-lane risk for staging.

## Gate 2 — CI first run (never executed yet)

- [ ] `ci.yml` runs on GitHub: secret scan, lint/syntax, Node 22+24
      typecheck/test/build, mobile, audit policy, **Postgres+Redis
      integration** (migrate-from-scratch + smoke), gitleaks/Semgrep/
      hadolint report-only, **container build + Trivy** gate.
- [ ] Fix first-run fallout; CI green on `main`; triage/promote
      report-only jobs.
- [ ] Branch protection applied (exact settings:
      infrastructure/BRANCH_PROTECTION.md) + CODEOWNERS.
- [ ] Dependabot config added + enabled (npm, actions, docker).

## Gate 3 — Staging environment

- [ ] Host provisioned; DNS app+api; TLS Let's Encrypt; renewal verified.
- [ ] Secrets in secret manager / chmod-600 env, fresh: `JWT_SECRET`,
      `AI_ENCRYPTION_KEY`, DB passwords, `PLATFORM_ADMIN_EMAILS`,
      `CORS_ORIGINS` exact, `TRUST_PROXY`, `HSTS_ENABLED=1`,
      `NEXT_PUBLIC_SITE_URL`, `NEXT_PUBLIC_API_URL` (**build-time and
      runtime** — middleware connect-src), email/OAuth/GitHub App/Expo
      vars per EXTERNAL_CREDENTIALS_REQUIRED.md.
- [ ] **First ever Docker build**: `docker compose -f
      docker-compose.prod.yml --env-file .env.production up -d --build`;
      record issues/fixes. Apply infra review fixes first (pin
      tags/digests, split env files, Redis credential off command line,
      standalone web output/PORT, resource limits).
- [ ] Containers non-root, healthchecks green, restart verified by kill;
      nginx `-t` + TLS/444/rate-limit behaviour checked live.
- [ ] `prisma migrate deploy` as owner role; seed plans; enable
      `devpilot_app` LOGIN with vault secret; API `DATABASE_URL` as
      `devpilot_app` (**never owner/superuser**); set
      `RLS_REQUIRE_CONTEXT=1` once service binding lands.
- [ ] HTTPS smoke: register→verify→workspace→project→task→dashboard
      (ar+en), invite (email + returned-once), MFA, sessions, viewer
      read-only, admin summary/404, `/health`+`/ready`, CSP nonce +
      headers by curl.
- [ ] Redis/worker smoke if Gate 0 chose queues (enqueue, restart API,
      job completes); otherwise record single-instance limits.

## Gate 4 — Integrations live-verification (each needs its credential)

Code status Phase 9 in parentheses; every box needs a live smoke
recorded in INTEGRATION_TEST_REPORT.md. See
EXTERNAL_CREDENTIALS_REQUIRED.md for obtaining/testing each.

- [ ] Email (code wired, mock/log-verified): provider + SPF/DKIM/DMARC;
      verification/reset/invitation delivered to real inboxes.
- [ ] OAuth (code env-gated, mock-verified): real Google/GitHub/
      Microsoft apps; login + linking smoke.
- [ ] AI (mock-verified; fallback/streaming/hybrid unwired): real key;
      review/draft/KB/chat live; quota behaviour; wire or descope
      unwired modules; pgvector decision (draft unapplied).
- [ ] Stripe (mock, 503 unconfigured): test-mode checkout→webhook→paid,
      replay idempotent; then live keys + webhook secret.
- [ ] GitHub App (structure mock-verified, binding unpersisted):
      register app, persist installation→workspace binding, private
      import + live webhook.
- [ ] Push (sender mock-verified): EAS + APNs/FCM; device E2E + receipts.
- [ ] Sentry api/web/mobile receiving errors; uptime alert test fired.

## Gate 5 — Backup / DR rehearsal (launch gate, not assumption)

- [x] Backup/restore scripts hardened (encryption, retention, manifest,
      verify-only) and stub-tested — Phase 9. Real tools unrun.
- [ ] Real `pg_dump` via `scripts/backup-db.sh --encrypt` on staging.
- [ ] Restore into fresh DB; row counts + app smoke; record duration.
- [ ] Scheduled backups + off-host copy + failure alerting; retention
      policy live.
- [ ] PITR/WAL decision; RPO/RTO ratified and documented.
- [ ] Runbook followed successfully by someone using only the document.

## Gate 6 — Performance / accessibility / security passes

- [x] Local load smoke: 0/24,000 errors, mixed p95 69–188 ms
      (in-memory) — PERFORMANCE_REPORT.md. Not a staging result.
- [ ] k6 vs staging (Postgres, nginx/TLS) meets targets; RLS overhead
      measured; soak test done.
- [ ] Lighthouse + axe on staging; dashboard label/skip-link/tab fixes;
      critical issues fixed or accepted in writing.
- [ ] External pen-test / focused review; findings triaged
      (SECURITY_AUDIT.md SEC-07…SEC-15).
- [ ] Rate limits, lockout, maintenance mode, email queue failure
      behaviour exercised on staging.

## Gate 7 — Production launch

- [ ] Production = same pinned images as staging (promote, don't rebuild).
- [ ] Fresh production secrets; HSTS on (preload only when certain);
      `upgrade-insecure-requests` added once HTTPS-only.
- [ ] Migrate (owner role), API as `devpilot_app`, seed, smoke, monitor
      error rate/latency/logs for first hours.
- [ ] Status page slug + support contact published; rollback triggers +
      on-call named.
- [ ] Mobile production EAS builds submitted (separate store timelines;
      account deletion + `EXPO_PUBLIC_API_URL` verified first).
- [ ] Staging deploy workflow enabled deliberately (currently
      hard-disabled) only after Gates 2–3 pass; production workflow
      created separately with protected environment.

## Gate 8 — Post-launch (first week)

- [ ] Daily: errors, p95, DB size/connections, backup success, email
      delivery log, suspicious-login events.
- [ ] Dependency/OSV cadence; secret rotation calendar; DMARC reports.
- [ ] Incident log + postmortem template in use.
- [ ] Update IMPLEMENTATION_STATUS / PRODUCTION_READINESS_FINAL with
      launch evidence; re-run REQUIREMENTS_AUDIT classification.

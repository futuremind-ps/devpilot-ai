# Production readiness — DevPilot AI

**Verdict (2027-01-01, end of Phase 8): code-ready for a staging deployment;
not yet launched.** Nothing is deployed, no code has been pushed to GitHub,
and no paid resources exist. Every claim below is from an actual run in this
environment (commands in IMPLEMENTATION_STATUS.md); anything not run here is
labelled as such.

## What works today (verified)

- **Product**: multi-tenant SaaS — auth (argon2id, rotating refresh + reuse
  revocation), workspaces/RBAC/tenant isolation (404), projects/tasks/Kanban/
  sprints, GitHub/GitLab read-only sync + signed webhooks, AI layer
  (per-workspace providers, encrypted keys, quotas, code review, project
  drafts, RAG), security center (live OSV) + API monitoring, CRM + client
  portal + billing/entitlements, chat/SSE, automation, reports, Expo mobile
  app (iOS+Android bundles), marketing site (pricing/faq/privacy/terms/
  security/status, ar/en RTL/LTR, SEO/sitemap/robots).
- **Tests**: API **65/65**, mobile **7/7**, strict typecheck
  (shared+api+web+mobile), web production build (15 static routes),
  `npm ci --dry-run` clean at root and in `apps/mobile`.
- **Hardening (Phase 8)**: security headers/CSP on API (`default-src 'none'`)
  and Web, env-driven CORS (`*` rejected in production), per-IP rate
  limiting with a stricter auth bucket (429 + Retry-After), path-aware body
  limits (1mb default / 6mb uploads), production env validation that fails
  fast on missing/weak `JWT_SECRET`/`DATABASE_URL`/`AI_ENCRYPTION_KEY`/
  `CORS_ORIGINS`, unified error envelope without stack traces,
  `/health` + `/ready` (real DB check on Prisma), structured JSON logs with
  `x-request-id`, graceful SIGTERM shutdown (verified), Super Admin behind
  `PLATFORM_ADMIN_EMAILS` allowlist (metadata only, feature flags,
  maintenance mode, audited; non-admins get 404).
- **Dependencies**: OSV scan of all 750 unique packages in both lockfiles
  found 8 advisories (postcss ×4, deepmerge-ts, effect, minimatch ×2 — all
  transitive). Fixed via `overrides` (postcss ^8.5.23, effect ^3.22.1,
  deepmerge-ts ^8.0.0, minimatch ^11.0.8 in mobile); re-scan: **0 findings**,
  web build + Prisma validate + full tests still green. `npm audit` itself
  is blocked by this environment's registry policy (403) — CI runs it where
  the registry allows.
- **Secret scan**: high-confidence patterns (sk-/ghp_/AKIA/private keys)
  across the repo: **none found**. CI repeats this on every push/PR.
- **Performance (measured, in-memory store, this 1.5-CPU box, 300 requests
  @ concurrency 20)**: `/health` p95 49.8ms (~962 rps), `/ready` p95 74.4ms,
  dashboard summary p95 49.5ms, task list p95 52.3ms — all inside the
  300ms p95 engineering target under this light load. Marketing pages serve
  in ~10–57ms locally; dashboard First Load JS 192kB, marketing ~154kB.
  These are local numbers, not production guarantees.
- **Accessibility (basic automated check)**: marketing pages have one `h1`,
  one `main`, skip-link, landmarks, `lang="ar" dir="rtl"`, no images
  without alt; measured contrast ≥7.1:1 on main text pairs. No screen-reader
  or Lighthouse audit has been run — do one before launch.
- **Backups**: `scripts/backup-db.sh` / `restore-db.sh` (pg_dump custom
  format + SHA-256 + guarded restore). A real pg_dump could **not** run
  here (no PostgreSQL client tools; embedded server is PG 19). Substitute
  logical roundtrip via the `pg` driver verified: 5 workspaces + 50 tasks
  dumped and restored into a fresh DB with identical content hash.
  **First real pg_dump/restore rehearsal on the target host is a launch
  gate, not an assumption.**
- **CI/infra templates**: `.github/workflows/ci.yml` (secret scan, Node
  22+24 typecheck/test/build, mobile job, audit policy), Dockerfiles
  (api/web, multi-stage, non-root, healthchecks), `docker-compose.prod.yml`
  + nginx TLS reverse proxy, `.dockerignore`. **Docker images have never
  been built** (no Docker in this environment) — first build/boot is a gate.

## Launch checklist — external accounts/secrets still needed (in order)

1. **GitHub**: create the repo (owner approval), push, confirm CI green.
   Register a **GitHub App** (read-only: contents/metadata/pull-requests/
   issues/actions) for private-repo sync; set `GITHUB_APP_ID`,
   `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET` (app code path for
   installation tokens still to implement — public import + operator token
   work today).
2. **Hosting + domain**: server/VM or PaaS, DNS for app + API hosts, TLS
   (Let's Encrypt steps in infrastructure/README.md), set
   `NEXT_PUBLIC_SITE_URL`, `NEXT_PUBLIC_API_URL`, `CORS_ORIGINS`,
   `TRUST_PROXY`, `HSTS_ENABLED=1`.
3. **Database**: hosted PostgreSQL (or compose volume on the host), apply
   all migrations (`prisma migrate deploy`, incl. Phase 7 push devices),
   enable **RLS** policies as defense-in-depth (app-layer isolation is
   tested; RLS is not implemented yet), scheduled **backups off-host** +
   restore rehearsal, consider PITR/WAL.
4. **Core secrets**: `JWT_SECRET`, `AI_ENCRYPTION_KEY` from a secret
   manager; `PLATFORM_ADMIN_EMAILS` with the owner's email.
5. **Email (SMTP/provider)**: invitations, email verification, password
   reset, notifications — none send today (invite tokens are shown once
   in-app). Pick a provider, implement sending, SPF/DKIM/DMARC.
6. **AI keys**: at least one provider key per workspace (OpenAI/Anthropic/
   Gemini) or a reachable Ollama; verify against the real provider (all AI
   paths are mock-tested only). Set quotas/prices; pgvector migration when
   knowledge bases grow.
7. **Payments**: Stripe (or local provider) account + keys + webhook;
   until then manual/offline payments are the working path. Tax/invoicing
   rules for the target market; commercial license/terms finalised by owner.
8. **Auth completion**: OAuth (Google/GitHub/Microsoft), MFA/passkeys,
   email verification — designed in schema, not implemented. Decide if
   launch-blocking.
9. **Mobile**: Expo/EAS account, Apple Developer + Google Play accounts
   under FutureMind.ps, APNs/FCM credentials + server-side push sender
   (registration exists; sending does not), store listings/review.
10. **Observability**: error tracking (e.g. Sentry), uptime check on
    `/api/v1/health` + `/ready`, log aggregation/alerts, status page slug
    (`NEXT_PUBLIC_STATUS_SLUG`) once a public workspace exists.
11. **Security pass**: external pen-test or at least a focused review,
    nonce-based CSP for web (currently `unsafe-inline` script/style —
    documented), httpOnly-cookie refresh transport (tokens are in
    localStorage/JSON today), dependency-audit gate in CI once the
    registry allows, scanner binaries (Semgrep/Trivy/Gitleaks/ZAP) in the
    runtime image if in-product execution is wanted (import-only today).

## Residual risks (known, accepted for now)

- Single-process rate limiting, monitor scheduling, automation, and SSE
  fan-out: fine for one instance; horizontal scaling needs Redis/queue and
  shared state (Redis is provisioned in compose but unused by the API).
- Tenant isolation is application-layer (tested, 404 semantics) without
  database RLS yet.
- Refresh tokens travel in JSON/localStorage (XSS impact mitigated by CSP +
  15m access tokens + rotation/reuse revocation; httpOnly cookies pending).
- No email delivery, no MFA/OAuth, no push sending, no PDF ingestion,
  embeddings in Json with app-layer cosine (no pgvector yet).
- Docker/CI/compose are templates verified by inspection + YAML parsing,
  not by execution; first runs may surface fixes.
- Local Postgres used in development is an ephemeral embedded instance;
  no production data exists anywhere yet.

## Suggested deployment sequence (when the owner approves)

1. Push to GitHub → CI green (fix anything the first real run surfaces).
2. Provision staging host + domain + TLS; `docker compose -f
   docker-compose.prod.yml --env-file .env.production up -d --build`.
3. `prisma migrate deploy` on staging; seed plans; smoke the full flow
   (register → workspace → project → task → dashboard, ar + en).
4. Backup + restore rehearsal on staging; set cron backups off-host.
5. Configure AI key, Stripe test keys, SMTP; verify each integration live.
6. Production host with the same compose file, real secrets, HSTS on;
   migrate, smoke, monitor error rates/latency; keep previous image tag
   for rollback (app rollback must not require data rollback).
7. Mobile: EAS build → TestFlight/internal testing → store submission.

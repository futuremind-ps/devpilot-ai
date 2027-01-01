# Requirements audit — DevPilot AI (Phase 9, final reclassification)

Final snapshot: 2027-01-01, **end of Phase 9**, after all batches landed
(auth P0, RLS P0, email/GitHub App/push, merge wiring, web nonce CSP + a11y,
AI/RAG parsers, Super Admin UI + mobile EAS, infra/CI/load/backup). Replaces
the start-of-Phase-9 snapshot (121 rows: 52/13/16/35/5). Two rows added
(Super Admin UI, in-app account deletion) → denominator **123 rows**.

## Method and evidence base

Read: `PHASE_9_PROGRESS.md`, `docs/phase9-*.md` (integrations, ai-rag,
web-audit, admin-mobile, infra, rls), `IMPLEMENTATION_STATUS.md`, root
audit/report set. Spot-checked by grep 2027-01-01: **211 route decorators**
(one controller), **76 Prisma models / 35 enums**, **11 migrations**
(→ `20270101021000_phase9_rls`), 15 API test files, 16 web `page.tsx`;
`ai-routing` fallback/streaming and RAG `hybridSearch` are **not imported**
by the service (only `testProviderConnection`) → Partial below; no
account-deletion endpoint/UI; pgvector only as unapplied
`migrations-draft-pgvector/`.

Recorded runs relied on (commands in PHASE_9_PROGRESS/IMPLEMENTATION_STATUS):
`npm test` **122 pass + 7 skipped (RLS, env-gated) + 0 fail**; RLS **7/7 on
real embedded PostgreSQL 19**, twice, 11 migrations from scratch; mobile
**7/7**; typecheck exit 0 (shared+api+web+mobile); web build OK (20 routes);
load **0 errors / 24,000** (in-memory, PERFORMANCE_REPORT.md).

## Classification legend

- **Implemented and Verified** — code + recorded evidence covers the scope.
  Local/mock evidence verifies *our logic*; live third-party parts are
  separate rows.
- **Implemented but Not Verified** — code exists, never run against the real
  thing (mock-only, unbuilt Docker, unrun CI). **Mock ≠ live proof.**
- **Partially Implemented** — real subset works; named remainder missing.
- **Not Implemented** — no code (schema/docs/draft-only counts here/Partial).
- **Blocked by External Credentials** — needs owner account/key/domain/paid
  resource to complete or verify.

## Summary counts (final, end of Phase 9)

| Classification — rows | % | Start of Phase 9 |
|---|---|---|---|
| Implemented and Verified — 67 | 54.5% | 52 |
| Implemented but Not Verified — 15 | 12.2% | 13 |
| Partially Implemented — 21 | 17.1% | 16 |
| Not Implemented — 15 | 12.2% | 35 |
| Blocked by External Credentials — 5 | 4.1% | 5 |
| **Total requirement rows — 123** | 100% | 121 |

Counted by grep over the classification column (`grep -c '| <label> |'`).
Movement: not-implemented 35 → 15 (auth, email, RLS, CSP, parsers, push
sender, admin UI landed), verified 52 → 67; partial/not-verified grew
because several features are real but mock-only, unwired, or missing their
production half (passkeys, fallback/streaming/hybrid modules, GitHub App
binding, RLS service wiring, in-process queues). Progress with the honest
remainder named — not launch readiness (PRODUCTION_READINESS_FINAL.md).

## 1. Audit itself

| Requirement | Classification | Evidence |
|---|---|---|
| Full code/docs inspection before Phase 9 work | Implemented and Verified | Start snapshot (185 endpoints/70 models) + this final re-audit (211/76/11 migrations) |
| Evidence-based classification of all 25 sections | Implemented and Verified | Tables below; every row names a file/test/report |
| No fake claims (mock ≠ live proof) | Implemented and Verified | Legend above; mock-tested integrations classified Not Verified |

## 2. Authentication (complete)

| Requirement | Classification | Evidence |
|---|---|---|
| Register/login, argon2id passwords (legacy scrypt verify) | Implemented and Verified | `apps/api/src/security.ts`, `devpilot.service.ts`; `apps/api/test/api.test.mjs`, `phase1.test.mjs` |
| JWT access 15m + rotating refresh, reuse = family revocation | Implemented and Verified | `devpilot.service.ts` session logic; phase1 tests; IMPLEMENTATION_STATUS Phase 1/3 |
| Logout / logout-all | Implemented and Verified | `POST auth/logout`, `auth/logout-all`; phase1 tests |
| Workspace invitations (token shown once to inviter) | Implemented and Verified | Invitation endpoints; emailed when provider configured (§8), returned-once otherwise |
| Email verification | Implemented and Verified | Hashed/expiring/single-use tokens + delivery log; phase9-auth 11/11, merge emailed-link via local mock SMTP. Live delivery = §8 |
| Password reset / forgot password | Implemented and Verified | Uniform response, single-use, sessions revoked; phase9-auth/merge; web `/reset-password` |
| OAuth Google/GitHub/Microsoft | Implemented but Not Verified | PKCE+state, env-gated 503, web `/auth/callback`; local mock provider only — no real provider apps |
| TOTP MFA + recovery codes | Implemented and Verified | RFC 6238 node:crypto, AES-256-GCM secret, recovery codes; phase9-auth |
| Passkeys / WebAuthn | Partially Implemented | Schema model + explicit 501; no registration/assertion ceremony |
| Account lockout / brute-force protection | Implemented and Verified | Progressive per-account lockout + IP auth bucket 429; phase9-auth/8. No CAPTCHA |
| Login history / suspicious-login detection | Implemented and Verified | Login events + history + suspicious-login audit/notification; phase9-auth |
| Session/device management UI (list, revoke one) | Partially Implemented | API verified (`GET/DELETE auth/sessions`, revoke-others); no web/mobile session UI |
| HttpOnly cookie transport + CSRF (web) | Implemented and Verified | HttpOnly refresh cookie + CSRF double-submit, access memory-only, restoreSession on reload; Bearer/mobile unchanged; phase9-auth/merge |

## 3. Tenant isolation / RLS

| Requirement | Classification | Evidence |
|---|---|---|
| App-layer tenant isolation, non-member = 404, RBAC viewer read-only | Implemented and Verified | Membership checks in services; isolation probes in api/phase2–6 tests (12 probes recorded Phase 1) |
| PostgreSQL Row Level Security policies | Partially Implemented | Migration 20270101021000: ENABLE+FORCE 77 tables, 107 default-deny policies, non-owner devpilot_app; 7/7 real-DB. Remainder: NOLOGIN role (prod step), by-id bypass fallback, no prod DB — docs/phase9-rls.md |
| DB tenant-context wiring (session variable per request) | Partially Implemented | ALS runWithTenantContext/runWithSystemContext + auto-bind + RLS_REQUIRE_CONTEXT=1 strict (tested). Remainder: service per-request binding pending |

## 4. Redis / BullMQ / workers

| Requirement | Classification | Evidence |
|---|---|---|
| Redis provisioned in compose | Implemented but Not Verified | Compose service + CI Redis ping job (written, never run); API does not consume Redis; no Docker/Redis here |
| Redis cache / shared rate-limit / SSE fan-out | Not Implemented | `hardening.ts` comment: single-process until Redis introduced |
| BullMQ queues + worker process | Not Implemented | No bullmq/ioredis dependency; no worker entrypoint |
| Background jobs (automation, monitor checks, overdue sweep) | Partially Implemented | In-process scheduling/sweep + in-process email retry queue (tested); dies with process, no persistent DLQ |

## 5. GitHub App / GitLab OAuth / source control

| Requirement | Classification | Evidence |
|---|---|---|
| GitHub public repo import + sync (branches/commits/PRs/issues/releases/checks) | Implemented and Verified | `source-control-client.ts`; phase3 tests + recorded real-GitHub smoke on Postgres |
| GitHub private repos via operator env token | Implemented but Not Verified | Code path + `GITHUB_TOKEN` in `.env.example`; no token ever configured/tested live |
| Signed, idempotent GitHub/GitLab webhooks; commit→task linking | Implemented and Verified | `webhooks/github`, `webhooks/gitlab`; phase3 tests with real HMAC over mock fixtures (live delivery from GitHub not tested) |
| GitHub App (JWT, installation tokens, per-installation sync) | Partially Implemented | RS256 JWT, installation tokens+cache, repo list/select, webhook HMAC+replay guard, status/repos endpoints (owner/admin, audited, 503 unconfigured), mock-tested 20/20+merge. Remainder: app not registered, installation→workspace binding not persisted, per-installation sync unwired |
| GitLab import + sync + webhook token | Implemented but Not Verified | phase3 tests against mock GitLab fixture server only |
| GitLab OAuth (user connect flow) | Not Implemented | Token-based only; no OAuth flow |

## 6. AI providers / streaming / fallback

| Requirement | Classification | Evidence |
|---|---|---|
| Per-workspace providers OpenAI/Anthropic/Gemini/Ollama/compatible, AES-256-GCM key storage, key never returned | Implemented and Verified | `ai-core.ts`, `ai-service.ts`; phase4 tests (encryption, refusal without `AI_ENCRYPTION_KEY`, non-leak) |
| Live calls to real OpenAI/Anthropic/Gemini | Blocked by External Credentials | All AI tests use a mock OpenAI-compatible server; no real keys exist (AGENTS.md) |
| Structured output + repair retry, usage log, quotas (429) | Implemented and Verified | phase4 tests (draft repair-retry, quota 429) against mock provider |
| Static code review fallback; labelled extractive/local-hash fallbacks; 503 `ai_not_configured` | Implemented and Verified | `ai-core.ts` static rules; phase4 tests; never fake AI output |
| Provider fallback chain / routing across providers | Partially Implemented | ai-routing.ts routing+fallback tested (phase9-rag 18/18, mock) but not wired into endpoints (grep: only testProviderConnection imported) |
| Streaming responses (chat) | Partially Implemented | SSE + OpenAI/compatible streaming (pre-first-delta fallback) tested in ai-routing.ts; no endpoint wired; Anthropic/Gemini/Ollama streaming absent |
| Test-connection endpoint for a provider | Implemented and Verified | Wired behind ai:manage + tenant check; phase9-merge vs mock (probe = reachability+auth, not chat success) |

## 7. RAG / pgvector / parsers

| Requirement | Classification | Evidence |
|---|---|---|
| Knowledge base documents, chunking, search, cited answers | Implemented and Verified | `ai-service.ts`; phase4 tests incl. prompt-injection fixture, isolation, delete |
| Provider embeddings | Implemented but Not Verified | Code path tested against mock provider only; Anthropic has no embeddings API (documented) |
| Local-hash embedding fallback (labelled) | Implemented and Verified | phase4 tests; explicitly labelled, not presented as semantic |
| pgvector storage + ANN index | Not Implemented | Draft only: migrations-draft-pgvector/ not applied to schema/DB; embedding Json, app-layer cosine |
| Document parsers PDF/DOCX/CSV/JSON/code/OpenAPI | Partially Implemented | Zero-dep parsers wired into documents endpoint (PDF/DOCX base64, CSV/JSON/code/OpenAPI, warnings, 415 else); fixtures phase9-rag/merge. Limits: basic PDF/no OCR/encrypted rejected, DOCX flattening, OpenAPI YAML minimal scan |
| Hybrid search (vector + full-text) | Partially Implemented | BM25+cosine + citations + tenant pre-filter in rag/search.ts, tested; not wired into ask path; in-memory, needs pgvector to scale |

## 8. Email providers / templates

| Requirement | Classification | Evidence |
|---|---|---|
| Provider interface SMTP/Resend/SendGrid/SES | Implemented but Not Verified | SMTP/Resend/SendGrid/SES zero-dep, wired into auth (sent when configured; incomplete = explicit email_not_configured). Log provider + local mock SMTP only — no live provider/SPF/DKIM/DMARC |
| ar/en email templates | Implemented and Verified | 9 templates × ar/en RTL/LTR, escaped; phase9-integrations |
| Delivery log + retry | Partially Implemented | Metadata-only log + admin endpoint + in-process retry queue (backoff/dedupe/dead-letter tested); lost on restart, single instance, pre-BullMQ |
| Invite delivery today | Implemented and Verified | Emailed when configured (token withheld); explicit returned_once_no_email_provider otherwise; phase9-merge |

## 9. Payments / billing

| Requirement | Classification | Evidence |
|---|---|---|
| Plans, subscriptions, 14-day trial, cancel/change | Implemented and Verified | `business-service.ts`; phase6-business tests |
| Invoices, partial→paid, overpay guard, manual/offline payments | Implemented and Verified | phase6-business tests |
| Coupons, entitlements (402 when exceeded) | Implemented and Verified | phase6-business tests |
| Stripe hosted checkout + signed webhook | Implemented but Not Verified | Mock success + signature/idempotency tests; 503 until keys configured; never run against Stripe |
| Live Stripe account, products/prices, tax setup | Blocked by External Credentials | No Stripe account; see EXTERNAL_CREDENTIALS_REQUIRED.md |
| Refunds, proration, dunning, tax/VAT invoicing rules | Not Implemented | No refund endpoint; tax rules undecided by owner |

## 10. Security scanning

| Requirement | Classification | Evidence |
|---|---|---|
| OSV dependency scan (live) + CycloneDX SBOM | Implemented and Verified | `security-service.ts`; phase5 tests (mock OSV) + recorded real OSV smoke; own-repo OSV scan 8→0 advisories Phase 8 |
| Static code + secret scan (in-product) | Implemented and Verified | phase5 tests incl. redaction; repo secret grep clean Phase 8 |
| Semgrep/Trivy/Gitleaks/ZAP report import + normalization | Implemented and Verified | `security/scans/import`; phase5 tests |
| Executing Semgrep/Trivy/Gitleaks/ZAP binaries | Not Implemented | In-product import only; CI gitleaks/Semgrep/Trivy jobs defined but CI never run — execution unproven |
| Finding lifecycle → task creation | Implemented and Verified | `security/findings/:id/task`; phase5 tests |
| API monitors, incidents, public status page, SSRF guard | Implemented and Verified | phase5 tests (up→incident→recovery, SSRF blocks); SSL expiry null where egress blocks TLS (documented) |

## 11. OWASP / CSP / CSRF / hardening

| Requirement | Classification | Evidence |
|---|---|---|
| Security headers, API CSP `default-src 'none'`, no X-Powered-By | Implemented and Verified | `hardening.ts`; phase8-hardening tests |
| Web CSP without `unsafe-inline` (nonce-based) | Implemented and Verified | Middleware nonce CSP script-src 'self' 'nonce-…' 'strict-dynamic', no unsafe-inline/eval (prod); curl+scripted 10 routes, 0 un-nonced inline scripts. Residual style-src-attr unsafe-inline (~253 dashboard inline styles); pages dynamic — docs/phase9-web-audit.md |
| Env-driven CORS, `*` rejected in production | Implemented and Verified | `env.ts`, `hardening.ts`; phase8 tests |
| Rate limiting global + auth bucket, body limits | Implemented and Verified | phase8 tests (429 + Retry-After via env) |
| Production env fail-fast (weak/missing secrets) | Implemented and Verified | `env.ts` placeholder detection; phase8 tests |
| Unified error envelope, no stack leak, request id, JSON logs | Implemented and Verified | `error-filter.ts`; phase8 tests |
| Input validation at boundary | Partially Implemented | Manual validation helpers in services; no DTO/schema library (no zod/class-validator dependency); coverage is test-driven, not exhaustive |
| CSRF protection | Implemented and Verified | Double-submit for cookie web mutations; Bearer/mobile unchanged; phase9-auth |
| SSRF guard for monitors/AI base URLs | Implemented and Verified | phase5 tests; private AI baseUrl rejected in production except Ollama (`ai-core.ts`) |

## 12. UI/UX (web)

| Requirement | Classification | Evidence |
|---|---|---|
| Landing + marketing (pricing/faq/privacy/terms/security/status), SEO/sitemap/robots | Implemented and Verified | 16 page routes incl. admin/auth; build+curl 200s; dynamic under nonce CSP |
| Dashboard: projects/Kanban/tasks/sprints, CRM, billing, chat SSE, automation, reports, portal, AI, security, monitoring, repositories | Implemented and Verified | 18 dashboard components; builds + typecheck recorded Phases 2–8 (no browser E2E) |
| ar/en i18n, RTL/LTR, logical CSS | Implemented and Verified | Parity 941=941 recorded at merge; inline locale strings removed from login/register |
| Loading/empty/error states, viewer read-only UI, client portal scoping | Partially Implemented | Per-section + admin states; audit gaps: dashboard labels, no skip link, tab roles, SSR locale flash — docs/phase9-web-audit.md |
| Design system tokens (purple/navy, Inter + IBM Plex Sans Arabic) | Implemented and Verified | DESIGN_SYSTEM.md + Tailwind v4; visual QA is manual only |

## 13. Mobile / push / EAS

| Requirement | Classification | Evidence |
|---|---|---|
| Expo app: auth, dashboard, projects, Kanban, chat, notifications, AI, repos/CI, security, monitors, settings, ar/en RTL, themes | Implemented and Verified | 15 screen files; iOS+Android Hermes bundles exported; typecheck strict (Phase 7b). Verified by bundle+unit+API smoke, **not** on a device/emulator |
| Secure-store session + refresh rotation, offline cache | Implemented and Verified | `apps/mobile/lib` unit tests 7/7 incl. 401 refresh retry, cache fallback |
| Biometric lock, deep links | Implemented but Not Verified | expo-local-authentication + scheme in `app.json`; no device run |
| Push device registration API (token never returned, ownership transfer) | Implemented and Verified | phase7 5/5; migration applied in fresh-DB 11-migration deploy |
| Push sending (Expo push service, receipts) | Implemented but Not Verified | Sender: ≤100 chunks, receipts, dead-token pruning, test-send (own devices), explicit not_configured; local mock Expo only — no EAS/APNs/FCM/device delivery |
| In-app account deletion (Apple 5.1.1(v) / Play) | Not Implemented | Verified gap: no DELETE /auth/me, no deletion UI — store blocker; spec docs/phase9-admin-mobile.md |
| EAS build / store submission | Blocked by External Credentials | Profiles hardened (dev/preview/production, channels, AAB, autoIncrement, no ids); no Expo/Apple/Google accounts, no build |

## 14. Super Admin

| Requirement | Classification | Evidence |
|---|---|---|
| Allowlist-gated admin API, non-admin = 404, metadata-only workspaces | Implemented and Verified | phase8 + Phase 9 live smoke admin 200/non-admin 404/anon 401 |
| Feature flags CRUD, maintenance mode (health/ready/admin exempt) | Implemented and Verified | phase8; flag PUT/list/DELETE smoke Phase 9 |
| Admin audit trail | Implemented and Verified | admin/audit; rows in Phase 9 smoke |
| Support tickets, platform analytics, impersonation | Partially Implemented | `SupportTicket` model exists in schema; no admin endpoints for tickets/analytics; impersonation deliberately absent |
| Super Admin UI | Implemented and Verified | New /admin (summary/workspaces/flags/maintenance/audit, ar/en RTL, loading/empty/error, explicit non-admin 404, no fake data); typecheck+build 0, live contract smoke; browser visual unverified |

## 15. Tests on real infrastructure

| Requirement | Classification | Evidence |
|---|---|---|
| API test suite (auth, isolation, RBAC, CRUD, all phases) | Implemented and Verified | 15 files; npm test 122 pass + 7 skipped (RLS env-gated) + 0 fail; baseline 65 preserved |
| Mobile unit tests | Implemented and Verified | 7/7 recorded Phase 7b/8 |
| Real PostgreSQL runs (migrations + API on Prisma) | Implemented and Verified | Embedded PG19; fresh DB 11 migrations, API on Prisma+RLS as devpilot_app. Local only, not hosted prod |
| Phase 7 push-devices migration applied | Implemented and Verified | Applied in fresh-DB deploy with phase9_auth+rls; migrate status up to date |
| CI executed on GitHub | Implemented but Not Verified | Expanded CI (lint, PG+Redis integration, scanners, container/Trivy) never executed; YAML-parse only, no Docker/GitHub run here |
| E2E browser tests (Playwright), contract tests, mutation tests | Not Implemented | No such dependency or test files |

## 16. Performance / k6

| Requirement | Classification | Evidence |
|---|---|---|
| Local load measurement | Implemented and Verified | 24,000 req, 0 errors, mixed p95 69–188ms in-memory/loopback/contended — regression smoke not capacity (PERFORMANCE_REPORT) |
| k6 scripts + thresholds in CI | Partially Implemented | k6/Artillery/Node scripts written; Node runner executed; k6/Artillery not run, no CI thresholds |
| DB indexes on tenant keys | Implemented and Verified | `@@index([workspaceId])` convention in schema (structural check Phase 0/3) |
| Caching, pagination audit, N+1 profiling | Partially Implemented | No cache; no PG profiling under load; RLS per-op tx round-trip unmeasured |

## 17. Accessibility (Lighthouse / axe)

| Requirement | Classification | Evidence |
|---|---|---|
| Basic automated a11y check (h1/main/skip-link/alt/contrast ≥7.1:1) | Implemented and Verified | Scripted audit 10 routes: h1/main/heading/ids, contrast ≥AA; fixes: skip-link focus, 44px targets, reduced-motion |
| Lighthouse audit | Not Implemented | Never run (explicit in PRODUCTION_READINESS) |
| axe-core audit | Not Implemented | No axe dependency |
| Screen-reader / keyboard-only manual pass | Not Implemented | Not recorded anywhere |

## 18. Docker / deployment packaging

| Requirement | Classification | Evidence |
|---|---|---|
| Dockerfiles api/web (multi-stage, non-root, healthchecks) | Implemented but Not Verified | Files exist; images never built (no Docker in this environment) |
| `docker-compose.prod.yml` (postgres/redis/api/web/nginx/certbot) | Implemented but Not Verified | YAML parsed only |
| nginx TLS reverse-proxy template | Implemented but Not Verified | Hardened Phase 9 (444 default, server_tokens off, OCSP, auth rate-limit); never nginx -t/run |
| Any real deployment (staging or production) | Not Implemented | Nothing deployed; owner approval required (AGENTS.md rule 1) |

## 19. Backup / disaster recovery

| Requirement | Classification | Evidence |
|---|---|---|
| `scripts/backup-db.sh` / `restore-db.sh` (pg_dump custom + SHA-256 + guarded restore) | Implemented but Not Verified | Encryption/retention/manifest/verify-only stub-tested (wrong-pass/tamper/refusal fail correctly); real pg_dump never run |
| Logical dump/restore roundtrip | Implemented and Verified | Via `pg` driver: 5 workspaces + 50 tasks, hash identical (Phase 8) |
| Scheduled off-host backups, PITR/WAL, retention | Partially Implemented | Retention+encryption code done; no schedule/off-host/PITR — no host |
| DR runbook with RTO/RPO | Partially Implemented | infrastructure/DR_RUNBOOK.md tiers proposed; owner-unratified, restore unrehearsed on target |

## 20. CI/CD

| Requirement | Classification | Evidence |
|---|---|---|
| CI workflow (secret scan, Node 22+24 typecheck/test/build, mobile job, audit policy) | Implemented but Not Verified | Expanded: lint/syntax, PG+Redis integration, gitleaks/Semgrep/hadolint report-only, container+Trivy gate; never executed |
| CD / automated deployment | Partially Implemented | deploy-staging.yml manual/protected/typed-confirm/pinned-tag, deploy step hard-disabled (if:false); nothing deployed |
| Dependabot / scheduled dependency updates | Not Implemented | Proposal in BRANCH_PROTECTION.md only; no config |
| Branch protection / required checks | Blocked by External Credentials | Settings documented exactly; not applied by owner in GitHub |

## 21. Code quality

| Requirement | Classification | Evidence |
|---|---|---|
| TypeScript strict, typecheck shared+api+web+mobile | Implemented and Verified | Exit 0 recorded Phase 8 |
| ESLint / Prettier enforcement | Not Implemented | No lint config; CI lint job auto-detects, gates on bash/node/YAML syntax meanwhile |
| Architecture: single 185-route controller, service modules per domain | Partially Implemented | 211 routes one controller; tested but maintainability risk; no split |
| Dependency vulnerability posture | Implemented and Verified | OSV over 750 packages: 8 advisories → overrides → 0 findings (Phase 8). `npm audit` blocked by registry policy here (403) |
| Docs kept with code (status/changelog/api docs) | Implemented and Verified | IMPLEMENTATION_STATUS, CHANGELOG, API_DOCUMENTATION updated through Phase 8 |

## 22. Management / Phase 9 documents

| Requirement | Classification | Evidence |
|---|---|---|
| Pre-Phase-9 docs (README, ARCHITECTURE, SECURITY, THREAT_MODEL, DEPLOYMENT, TESTING, DESIGN_SYSTEM, DATABASE_SCHEMA, CONTRIBUTING) | Implemented and Verified | Present in repo root at snapshot |
| Phase 9 audit/report set (this file + 8 companions) | Implemented and Verified | Finalized end of Phase 9, reclassified counts (this batch) |
| Commercial license/terms | Not Implemented | Deliberately no LICENSE (AGENTS.md rule 3); terms pending owner/legal |

## 23. External credentials inventory

| Requirement | Classification | Evidence |
|---|---|---|
| Inventory of every external account/key needed | Implemented and Verified | EXTERNAL_CREDENTIALS_REQUIRED.md (this batch) |
| Actual accounts/keys provisioned | Blocked by External Credentials | No AI/Stripe/email/OAuth/GitHub App/EAS/Sentry/S3/hosting credentials exist yet |

## 24. Production readiness criteria

| Requirement | Classification | Evidence |
|---|---|---|
| Readiness verdict + launch checklist | Implemented and Verified | PRODUCTION_READINESS_FINAL: Staging Ready / Integration Pending, not Production Ready |
| All launch gates passed | Partially Implemented | Code gates largely closed; open: first Docker/CI runs, live integrations, pg_dump rehearsal, Redis decision, account deletion, pen-test |

## 25. Final report

| Requirement | Classification | Evidence |
|---|---|---|
| Phase 9 final report with honest verdict | Implemented and Verified | This reclassification + PRODUCTION_READINESS_FINAL + PHASE_9_PROGRESS final table |

## Top remaining gaps (ranked, end of Phase 9)

1. **Nothing ran on real infrastructure** — Docker unbuilt, CI unexecuted,
   compose/nginx unbooted, no staging/prod host; first runs are launch gates.
2. **No live third-party integration** — email/OAuth/GitHub App/AI/Stripe/
   push mock-verified only; zero external credentials provisioned.
3. **No Redis/BullMQ/workers** — rate limit/monitors/automation/SSE/email
   queue/replay guard single-process; no horizontal scaling.
4. **RLS production half** — service context binding, RLS_REQUIRE_CONTEXT=1,
   prod devpilot_app LOGIN pending; by-id bypass fallback meanwhile.
5. **Account deletion missing** — store blocker; no EAS/device/store accounts.
6. **Unwired AI modules** — fallback/streaming/hybrid tested, not connected;
   pgvector draft; passkeys schema+501.
7. **GitHub App binding not persisted**, app unregistered.
8. **Thin quality gates** — no E2E/axe/Lighthouse/lint execution, pen-test,
   Sentry/alerting; real pg_dump rehearsal outstanding.

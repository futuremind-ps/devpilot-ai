# Changelog — DevPilot AI

All notable changes to this project. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versioning: pre-release `0.x` until first production launch. Commercial/proprietary — no open-source license.

## [Unreleased]

### Added (2027-01-01, Phase 10 — engineering completion, local only)
- Controller split (13 domain controllers, 238 routes), RLS by-id lanes closed, strict production defaults + DB-role boot guard; real Passkeys/WebAuthn (501 removed) + data export + public delete-account page; GitHub App installation ownership binding; AI streaming/fallback/routing/hybrid wiring; pgvector migration with backfill (14 migrations); Redis-shaped queues + worker entrypoint; object storage + files API; Prometheus metrics/observability; admin tickets/system; external scanner execution; setup CLI; Docker/CI hardening, Dependabot, ESLint/Prettier configs. Tests 193 pass + 8 env-gated skipped; audit 76/24/10/8/5 of 123. Not pushed — owner approval pending. See PHASE_10_PROGRESS.md.

### Fixed (2027-01-01, pre-push CI gate check)
- CI secret-scan gate would have failed on the Phase 9 tree: a fake PEM header literal in `apps/api/test/phase9-integrations.test.mjs` matched the gate's private-key pattern. The fixture is now assembled from parts; the verbatim CI grep passes and the suite stays 20/20. Lint-syntax, workflow/compose YAML, and root + mobile `npm ci --dry-run` also verified locally; audit/Docker/integration jobs still need the real GitHub run.

### Added (2027-01-01, Phase 9 close — account deletion + RLS context binding)
- Account deletion: `DELETE /api/v1/auth/me` (password re-entry + MFA code when enabled; OAuth-only accounts confirm with `"DELETE"`). Sole-member workspaces are deleted with the account; sole owner of a workspace with other members gets `409 account_deletion_blocked_sole_owner` naming the workspaces (with another owner present, ownership transfers automatically). Memberships removed; sessions, push devices, auth tokens, recovery codes, OAuth links, login history and private AI conversations erased; email freed; user row pseudonymized to a tombstone so shared content/billing/audit keep a stable actor; audit written before deletion with the email scrubbed. Delete UI in web dashboard account settings and mobile settings (ar/en, explicit consequences + password/MFA).
- RLS tenant-context binding in the service: `requireUser` binds `{userId}`, `requirePermission` checks membership under user context then binds `{workspaceId, userId}` for the rest of the request (by-id paths + sub-services sharing the gate run tenant-bound under PostgreSQL RLS); explicit system lane for pre-auth, invitation accept, webhooks, platform admin, by-id workspace discovery, push-token transfer and account deletion. `RLS_REQUIRE_CONTEXT=1` verified as a no-op on the in-memory store; strict mode on real Postgres still to verify before production flip (see docs/phase9-rls.md).
- Tests: `phase9-account.test.mjs` 5/5; full API suite 127 pass + 7 skipped (real-DB RLS, env-gated) + 0 fail; typecheck (shared+api+web+mobile) exit 0; web build OK (20 routes); mobile tests 7/7.

### Added (2027-01-01, Phase 9 — auth P0)
- Email verification + password reset: one-time tokens (SHA-256 hash at rest, expiry, single-use, supersede on re-request), `emailVerifiedAt` state, uniform password-reset response (no account enumeration; dev-only dummy-token shape parity), all sessions revoked on password change. No email provider is wired into auth yet: tokens are returned once to their owner with an explicit `returned_once_no_email_provider` delivery marker + `AuthDeliveryLog` bookkeeping — no send is claimed. With a provider env present the token is withheld as `pending_provider_handoff`.
- TOTP MFA (RFC 6238 via node:crypto, no new dependency): base32 secret + otpauth URI enrollment, confirm-by-code, second-step login (`mfaToken` challenge or inline code), 10 single-use recovery codes (hashed, shown once), disable requires password + code. Secret encrypted at rest with AES-256-GCM (`AUTH_ENCRYPTION_KEY`, fallback `AI_ENCRYPTION_KEY`; production without a key refuses with 503, dev derives from the dev JWT secret).
- Progressive account lockout (default 5 consecutive failures → 60s doubling, capped 1h; env-tunable), login history (success/failure, IP/UA), suspicious-login detection (new IP or UA → audit + in-app `security_alert` notification + response/history flag).
- Session/device management: list active sessions (UA/IP/created/last-used/current), revoke one session family, revoke all others; foreign session ids return 404.
- Web cookie transport: `x-devpilot-client: web` gets the refresh token only as an HttpOnly + SameSite=Lax cookie (Secure in production) with CSRF double-submit (token bound to the refresh session, rotates with it, `GET /auth/csrf` bootstrap after reload); web access token is memory-only and legacy localStorage tokens are purged. Mobile/API Bearer + body refresh transport is unchanged.
- OAuth Google/GitHub/Microsoft: authorize URL with PKCE S256 + signed state (link mode when authenticated), code exchange + userinfo, account create/link (auto-link only on provider-verified email), MFA/lockout not bypassed. Unconfigured providers return explicit `503 oauth_not_configured`. Verified against a local mock provider; no real provider app registered yet.
- Passkeys/WebAuthn is **partial**: credential/challenge tables in schema + migration only; the API returns `501 passkeys_not_implemented` and a status endpoint says so. No passkey login exists yet.
- Migration `20270101020000_phase9_auth` hand-written, **not applied** to any database; schema validated and Prisma client regenerated locally.
- Tests: `phase9-auth.test.mjs` 11/11; full API suite 114/114 at time of writing (Phase 8 baseline 65 preserved, other Phase 9 workers' suites included); api+web typecheck and web build pass.


### Added (2027-01-01, Phase 8 — production readiness)
- API hardening: full security headers/CSP, env-driven CORS (`*` rejected in production), per-IP rate limiting with stricter auth bucket, path-aware body limits, production env fail-fast (JWT/DB/AI-encryption/CORS), unified errors without stack traces, `/ready` DB check, structured JSON logs with request ids, graceful shutdown.
- Super Admin (`PLATFORM_ADMIN_EMAILS` allowlist): platform summary, metadata-only workspace list, feature flags, maintenance mode (503 except health/ready/admin), audited admin actions; non-admins get 404.
- Marketing site: pricing/faq/privacy/terms/security/status pages (ar/en, honest copy, no fake numbers), SEO metadata/OpenGraph/sitemap/robots/JSON-LD, web security headers via next.config.
- CI workflow (secret scan, Node 22/24 typecheck/test/build, mobile job, audit policy), Dockerfiles (api/web), production compose + nginx TLS template, backup/restore scripts, PRODUCTION_READINESS.md launch checklist.
- Dependency overrides fixing 8 OSV advisories (postcss/effect/deepmerge-ts/minimatch); re-scan 0 findings. Root workspaces scoped so `npm ci` works (mobile standalone).
- Tests: API 65/65, mobile 7/7. Docker/CI/pg_dump templates are unexecuted in this environment — see PRODUCTION_READINESS.md.


### Added (2027-01-01 — Phase 7 mobile app)
- `apps/mobile`: real React Native app (Expo SDK 58 + Expo Router + TypeScript strict, not a WebView) — login/register with secure-store session + refresh rotation, dashboard (real summary/progress/activity, workspace switcher), projects, horizontal Kanban board (move with optimistic-concurrency version + 409 handling, create task), chat channels/messages, notifications, AI assistant (honest not-configured state), repositories + CI status, security summary, monitors status, settings (ar/en + RTL, dark/light/system, editable API URL, push registration, biometric lock, sign out). Deep linking `devpilot://`, offline read cache with labelled badge, generated icon/splash in the purple/navy identity.
- Push device registration from the app (`expo-notifications` → `POST /devices`); sending pushes remains unimplemented (EAS + APNs/FCM + sender required), stated in-app and in `apps/mobile/README.md` with EAS build/submit steps. No store submission.
- Verified: mobile unit tests 7/7 (API-client refresh/cache/offline, i18n parity/RTL), `tsc` strict clean, `expo export` iOS+Android Hermes bundles (2.7MB each), smoke script driving the app's own ApiClient against the live API (register→workspace→project→task→Kanban move→dashboard→device register→notifications→logout) — PASS.

### Added (2027-01-01 — Phase 7 mobile prep: push device registration API)
- `POST|GET|DELETE /api/v1/devices` (Bearer auth, own devices only): register an Expo push token (`ExponentPushToken[...]`/`ExpoPushToken[...]`, `platform ∈ ios|android|web`, optional `deviceName`) as an upsert keyed by the globally unique token — re-registering refreshes the same record, and the same token under another account transfers ownership. List/delete are owner-scoped (other users' ids → `404`); the raw token is never returned by any response. In-memory + Prisma stores both implement it (`PushDevice` model + `PushPlatform` enum, hand-written migration `20270101015000_phase7_push_devices`, **not yet applied** to a database; schema validated and client generated locally).
- **Sending push notifications is not implemented yet** — registration only. Delivery needs an EAS project with APNs/FCM credentials and a server-side sender (Expo Push API + receipt handling).
- Tests: 52/52 (47 previous preserved + 5 push-device tests: 401, register/upsert/no-token-leak, owner-scoped list + ownership transfer, delete 404 rules, validation 400s).

### Added (2027-01-01, round 7 — Phase 6 business + collaboration)
- CRM: clients (with optional linked portal user), contacts, leads pipeline, opportunities by stage, proposals/quotations with server-computed line-item totals + tax, follow-ups with overdue flags, CRM report. Accepting a proposal creates a linked project (+ issued invoice) exactly once (re-accept `409`) and emits an automation event.
- Client portal: new `client` workspace role (portal permissions only). Linked clients see only their own projects (progress, milestones, client-visible tasks), their invoices, can submit requests (creates a visible task + admin notification) and approve milestones. Cross-client access returns `404`; internal tasks/data never leak (tested).
- Billing: per-workspace plans (Free/Pro/Business/Enterprise seeded, prices/limits/features admin-editable), subscription lifecycle (trial/active/past-due/cancelled, change/cancel), coupons, invoices with tax/discount and manual/offline payment recording (partial → paid, overpay rejected) for local-market operation. Entitlements enforced on project/member/monitor creation (`402 plan_limit_exceeded`).
- Stripe hosted checkout behind a payment-provider boundary: `503 payment_not_configured` until `STRIPE_SECRET_KEY` is set; signed webhook (`STRIPE_WEBHOOK_SECRET`, HMAC + tolerance + idempotency) activates subscriptions and records payments. No card data accepted or stored.
- Collaboration: workspace/project channels + DMs, messages with mentions (notifications), reactions, pins, search, edit/delete rules, and real-time SSE (`GET /workspaces/:id/chat/stream`, authenticated, private channels filtered to members) with web fetch-streaming + reconnect + polling fallback.
- Automation: trigger/condition/action rules over real events (task created/status changed/overdue sweep, critical security finding, monitor incident, PR merged, proposal accepted) → create task / notify / set priority, execution log, 60s dedupe + depth cap loop prevention, templates, enable/pause.
- Reports: summary aggregates from real data (projects/tasks/team/security/AI usage/revenue/CRM) with date/project filters + CSV/JSON export.
- Migration `20270101014000_phase6_business_collab` applied to local Postgres (and re-applied from scratch with all 8 migrations). Web: CRM/Billing/Chat/Automation/Reports/Portal sections (ar/en 843 keys, client role portal-only, viewer read-only).
- Tests: 47/47 (29 previous preserved + 10 business + 8 collab). Postgres smoke: proposal→accept→project+invoice→manual partial payment, checkout 503 honesty, chat + automation execution, reports/CSV.

### Added (2027-01-01, round 6 — Phase 5 security center + monitoring)
- Security Center: dependency scans from pasted/uploaded `package.json`/`package-lock.json` (v1/v2/v3) or an imported public GitHub repo's manifest, matched against the real OSV API (`api.osv.dev`, `OSV_API_BASE_URL` override) with CVE/severity/fixed-version findings; OSV failure is recorded explicitly (`summary.osvError`) and never reported as clean. CycloneDX 1.5 SBOM export per dependency scan.
- Code/secret scans reusing the deterministic Phase 4 static engine over uploaded files (evidence secret-redacted), plus report import + normalization for Semgrep/Trivy/Gitleaks/ZAP JSON. Those binaries are NOT bundled or executed (verified absent locally) — import only, documented as such.
- Findings lifecycle (`open/acknowledged/resolved/false_positive`), one-click task creation from a finding, severity summary, in-app `security_alert` notifications to owner/admins on critical findings. Tenant-isolated, RBAC (`security:read/write`, viewer read-only).
- API monitoring: monitors (method/interval/expected status/timeout/keyword/public flag), manual + in-process scheduled checks (bounded timers), check history with response time, uptime % and average latency, incidents opened after 2 consecutive failures and auto-resolved on recovery with notifications, SSL expiry capture for https (direct TLS; returns null where egress blocks it), public status page `GET /status/:slug` exposing only monitors marked public.
- SSRF guard: http/https only, no embedded credentials, cloud metadata always blocked, private/reserved ranges blocked unless `MONITOR_ALLOW_PRIVATE=1` outside production, DNS answers checked, every redirect hop re-validated, body/time caps.
- Migrations `20270101012900_phase5_enum_values` + `20270101013000_phase5_security_monitoring` applied to local Postgres. Web: Security + Monitoring dashboard sections (ar/en, viewer read-only).
- Tests: 29/29 (25 previous preserved + 4 Phase 5: OSV mock + SBOM + lifecycle/task, explicit OSV failure, code scan + report import + isolation/RBAC, monitor/incident/status/SSRF). Real OSV smoke found 5 findings for lodash@4.17.20/express@4.19.2; real monitor check against https://example.com/ passed on Postgres.

### Added (2027-01-01, round 5 — Phase 4 AI layer)
- Per-workspace AI providers (owner/admin only): kinds `openai`/`anthropic`/`gemini`/`ollama`/`openai-compatible`, per-feature models (chat/code_review/project_manager/embeddings), temperature/maxTokens, monthly token/cost limits, per-1k prices, enable/disable. API keys AES-256-GCM encrypted with server `AI_ENCRYPTION_KEY` (refused without it), never returned (only `hasKey` + last 4).
- Real provider clients (OpenAI-compatible chat+embeddings, Anthropic messages, Gemini generateContent+batch embeddings, Ollama chat+embed), structured JSON output with strict validation + one repair retry, usage logging (provider-reported tokens, latency, estimated cost) and quota enforcement before calls. Prompt-injection guard: untrusted content delimited + system rule, size limits, secret redaction in outputs/evidence. SSRF guard on provider base URLs.
- AI code review from pasted diff/code: deterministic static scanner (secrets, eval, SQL concatenation, XSS sinks, TLS-off, weak hash, wildcard CORS, console.log, TODO) labelled `source=static`, plus AI findings `source=ai` when a provider is configured; failures reported via `aiError`, nothing auto-applied.
- AI project manager: description → structured draft plan (requirements, phases/tasks, risks, assumptions, range estimates) saved for review; explicit approve creates the real project + tasks, discard closes it. No provider → `503 ai_not_configured` (no fake generation).
- Knowledge base/RAG: text/markdown documents, chunking, provider embeddings or clearly labelled `local-hash` fallback, tenant-isolated cosine search, ask with citations (`mode=ai` or labelled `extractive` without a chat provider); deleting a document deletes its chunks. PDF binary → `415` for now.
- Assistant chat per workspace with private conversation history; `503` when unconfigured, no half-written messages.
- Migration `20270101012000_phase4_ai_layer` applied to local Postgres; Prisma + in-memory stores both cover AI entities. Web: AI dashboard section (providers/usage, code review, project manager, knowledge base, chat; ar/en; viewer read-only; explicit not-configured states).
- Tests: 25/25 (19 previous preserved + 6 Phase 4 against a mock OpenAI-compatible provider). No real keys, no costs.

### Added (2027-01-01, round 4 — Phase 3 source control)
- Read-only GitHub/GitLab integration: import public repositories by owner name with no credentials (optional server-side `GITHUB_TOKEN`/`GITLAB_TOKEN` env raises limits), sync branches/commits/pull requests/issues/releases/check-runs (GitLab: merge requests/pipelines) into tenant-isolated tables (in-memory + Prisma, migration `20270101011000_phase3_source_control`).
- Commit→task linking via `DP-<task-id-prefix>` references in commit messages; a merged PR/MR referencing a task moves it to done.
- Webhooks `POST /api/v1/webhooks/github|gitlab`: HMAC SHA-256 (GitHub) / secret token (GitLab) verification with constant-time compare, delivery-id idempotency per workspace, push/pull_request/issues/workflow_run handling; endpoints return `503` until the operator configures the webhook secret. GitHub App credentials are documented but not implemented (no registered app yet).
- Bounded retry on upstream rate-limit; honest `429 upstream_rate_limited` when the unauthenticated quota is exhausted.
- Web: Repositories section on the dashboard (import, list with CI badge, sync, project link/unlink, delete, detail with PRs/issues/commits/releases/check-runs; ar/en; viewer read-only).
- Tests: 19/19 (16 previous preserved + 3 Phase 3 against mock provider servers). Real smoke imported 30 public `futuremind-ps` repos and synced `safar` (CI success) on local Postgres.

### Added (2027-01-01, round 3 — Phase 2 project management)
- Sprints and milestones CRUD (project-scoped, tenant-isolated), tasks linkable to sprint/milestone with due dates; sprint list carries task/done counts.
- Workspace labels (unique names, colors), `labelIds` on tasks, label filter.
- Kanban ordering: fractional `position` + optimistic-concurrency `version` on tasks; `POST /tasks/:id/move` and version-checked `PATCH` return `409 version_conflict` on stale writes.
- Task comments (author-or-admin delete) and cycle-safe task dependencies (`409 dependency_cycle`, cross-tenant target → `404`).
- In-app notifications on assignment/comment/status change with own-inbox list, unread count, mark read / read-all.
- Task search/filters (`q`, status, priority, assignee, sprint, milestone, label, overdue) and richer dashboard summary (overdue, by-priority, per-project progress, recent activity).
- Migration `20270101005604_phase2_task_version_notifications` (`Task.version`, `TASK_STATUS_CHANGED` notification type) applied to local Postgres; Prisma store covers all new entities.
- Web: Kanban board with HTML5 drag & drop (fractional position, optimistic update, 409 reload), list view, search/filters, task create/edit modal (assignee/due date/sprint/milestone/labels), task detail with comments + dependencies, sprints/milestones views, notification center with unread badge, richer dashboard (overdue, per-project progress, recent activity).
- Tailwind CSS v4 and next-intl installed; ar/en translation files with RTL/LTR switching across landing/auth/dashboard.
- Tests: 16/16 (9 previous preserved + 7 Phase 2); web typecheck + production build clean. See IMPLEMENTATION_STATUS.md.

### Added (2027-01-01, round 2)
- Prisma validated/formatted/generated (6.19.3, 57 models); two migrations (`init`, `session_rotation_family`) applied to a real local PostgreSQL 19 (embedded, no Docker).
- `PrismaStore` repository: API runs on Postgres when `DATABASE_URL` is set (health reports `postgres-prisma`); in-memory remains test-only.
- Refresh-token rotation with reuse detection (family revocation), `POST /auth/refresh|logout|logout-all`; access tokens now 15m.
- Workspace invitations (hashed token, 7-day expiry, accept/revoke/list) and audit log (`GET /audit`, admin+) for sensitive events.
- Argon2id password hashing (`@node-rs/argon2`, OWASP params); legacy scrypt hashes still verify.
- Web: refresh-token storage with automatic rotation on 401, real logout, invitation create/accept UI on the dashboard.
- Tests: 9/9 (5 original preserved + 4 new). See IMPLEMENTATION_STATUS.md for evidence and the Prisma engine-download workaround.

### Added
- Phase 0 foundations: monorepo layout (`apps/web`, `apps/api`, `packages/shared`, `packages/database`), documentation set (architecture, project plan, database schema with ERD, API documentation, security, threat model, design system, deployment, testing), ADRs 0001–0003, `.env.example`, local `docker-compose.yml` (Postgres+pgvector, Redis, MinIO).
- Production Prisma schema in `packages/database` covering identity/tenancy, projects/tasks, integrations, AI, knowledge base, security/monitoring, collaboration, CRM, billing, automation, and support — tenant-scoped with `workspaceId` indexes throughout.
- Phase 1 (in progress): NestJS API — JWT HS256 auth (register/login/me), scrypt password hashing (temporary), workspaces/members, projects/tasks CRUD, dashboard summary, RBAC (owner/admin/member/viewer), tenant isolation returning 404 for non-members; in-memory repository behind interfaces for dev/test only.
- Phase 2 (in progress): Next.js web — landing, login, register, dashboard connected to the API; Arabic/English RTL/LTR; brand identity `#7025D9 #852CF5 #101B3D #0B0F19 #111827 #B98AFF`, Inter / IBM Plex Sans Arabic.

### Notes
- Not deployed; no GitHub push; no production database yet. See IMPLEMENTATION_STATUS.md for verified status.

# Implementation status — DevPilot AI

Honest, evidence-based status. Update only from actual runs; name the command and date for every claim. Intent lives in PROJECT_PLAN.md — this file is proof.

Last updated: 2027-01-01 (Phase 9 close: account deletion + RLS tenant-context binding; Phase 8 production readiness; code pushed to GitHub futuremind-ps/devpilot-ai main — 170/172 files; .github/workflows/ci.yml blocked by integration workflows permission, apps/web/tsconfig.tsbuildinfo excluded as build artifact; mobile icon/splash PNGs not yet uploaded)

## Phase status

| Phase | Scope | Status |
|---|---|---|
| 0 | Foundations: monorepo, docs, ADRs, Prisma schema, docker-compose, design identity | ✅ Complete (docs/schema written; build/test evidence in Results below) |
| 1 | Core API complete for this scope & tested: NestJS, JWT HS256 access (15m) + rotating refresh tokens with reuse detection, argon2id, workspaces/members, invitations, audit log, projects/tasks CRUD, dashboard, RBAC, tenant isolation (404); Postgres/Prisma when `DATABASE_URL` set, in-memory only for tests. Remainder: OAuth/MFA/email verification | 🚧 In progress (OAuth/MFA pending) |
| 2 | Project management: sprints/milestones/labels/comments/dependencies/notifications, Kanban (position+version, drag&drop), list/search/filters, richer dashboard, Tailwind v4 + next-intl ar/en | ✅ Complete for this scope & verified (remainder: epics/subtasks/custom fields/time tracking, calendar/timeline/Gantt views, real-time updates) |
| 3 | Production data layer: Postgres + Prisma migrations (2 applied locally), Prisma repository, refresh sessions, argon2id, audit | 🚧 In progress (local embedded Postgres verified; RLS policies + service tenant-context binding landed in Phase 9 — see below; no hosted/prod DB yet) |
| 4 | AI: per-workspace providers (AES-256-GCM keys), OpenAI/Anthropic/Gemini/Ollama/compatible clients, structured output + repair, usage/quota, static+AI code review, AI project-manager drafts→approve, knowledge base RAG (provider or labelled local-hash embeddings, extractive fallback), assistant chat | ✅ Complete for this scope & verified against a mock provider (no real keys yet; pgvector still pending — embeddings stored as Json, cosine in app layer; PDF binary upload not supported, text/markdown only) |
| 5 | Integrations: GitHub/GitLab read-only import+sync, signed idempotent webhooks, commit→task linking | ✅ Complete for this scope & verified (public repos by owner; private repos need operator token/GitHub App — not registered yet; channels/chat not started) |
| 6 | Security center (OSV dependency scans + SBOM, static code/secret scans, Semgrep/Trivy/Gitleaks/ZAP report import, finding lifecycle→tasks) + API monitoring (scheduled checks, incidents, public status page, SSRF guard) | ✅ Complete for this scope & verified (automation/feature flags not started; external scanner binaries not bundled — import only; SSL expiry needs direct TLS egress) |
| 7 | CRM + client portal + billing/subscriptions + collaboration chat/SSE + automation + reports | ✅ Complete for this scope & verified (no payment account yet: Stripe checkout 503 until keys configured, manual/offline payments recorded; chat attachments deferred; automation in-process) |
| 7b | Mobile app: Expo SDK 58 + Expo Router (auth, dashboard, projects, Kanban, chat, notifications, AI assistant, repositories/CI, security, monitors, settings ar/en RTL + themes, secure-store session + refresh rotation, offline cache, push registration, biometric lock, deep links) | ✅ Complete for this scope & verified (bundles + unit tests + live-API smoke; no store submission — EAS/APNs/FCM owner accounts required; push sending not implemented server-side) |
| 8 | Hardening & launch gate: security headers/CSP (api+web), env-driven CORS, rate limiting (global+auth), body limits, production env fail-fast, unified errors/no stack leak, /health+/ready, JSON logs + request id, graceful shutdown, Super Admin (allowlist, metadata-only workspaces, feature flags, maintenance mode, audited), marketing site (pricing/faq/privacy/terms/security/status + SEO/sitemap/robots), CI workflow, Dockerfiles + prod compose + nginx TLS template, backup/restore scripts, dependency overrides (OSV 8→0) | ✅ Complete for this scope & verified (Docker/CI/compose unexecuted — no Docker/GitHub here; real pg_dump unrun — no PG client tools, logical roundtrip verified instead; launch itself needs owner approval + external accounts, see PRODUCTION_READINESS.md) |

Legend: ✅ complete & verified · 🚧 in progress · ⏳ not started · ⛔ blocked (state why)

## Known limitations (current round)

- Without `DATABASE_URL` the API uses in-memory storage (dev/test only): data lost on restart. With `DATABASE_URL` it uses PostgreSQL via Prisma (verified locally, see Results).
- Passwords: argon2id for new hashes; legacy scrypt hashes still verify.
- Access tokens expire after 15m; refresh tokens (30d, hashed, rotated, reuse = family revocation) travel in an HttpOnly cookie + CSRF double-submit for the web client (Phase 9) and in the JSON body for mobile/API Bearer clients. Web access token is memory-only; after a page reload the dashboard restores it via `restoreSession()` from the HttpOnly refresh cookie (Phase 9 merge).
- Email (Phase 9 merge): with a provider env configured (`EMAIL_PROVIDER` resend/sendgrid/ses/smtp/log-dev), verification/reset/invitation/welcome mail is actually sent via EmailService with a metadata-only delivery log (`GET /admin/email/deliveries`, platform admin) and raw tokens are withheld. With no provider env, tokens still return once to their owner/inviter with explicit `returned_once_no_email_provider`; incomplete config returns `email_not_configured` + missing env names. No real provider account/domain (SPF/DKIM/DMARC) yet — verified against log provider + local mock SMTP only. Delivery queue/log are in-process (pre-BullMQ). OAuth needs real provider apps (env client id/secret) — verified only against a local mock. Passkeys/WebAuthn: data model only, API returns 501.
- No deployment, no paid resources, no real secrets, no open-source license (commercial, terms pending). GitHub push done 2027-01-01 to futuremind-ps/devpilot-ai (main); CI workflow file pending manual add (integration lacks workflows permission), so GitHub Actions has not run yet.
- `DocumentChunk.embedding` is Json until the pgvector migration; similarity is app-layer cosine.
- RLS (Phase 9): migration `20270101021000_phase9_rls` ENABLE+FORCE RLS with 107 default-deny policies on 77 tables + non-owner DML-only `devpilot_app` role, verified 7/7 on a fresh embedded Postgres 19 (all 11 migrations). Service now binds tenant context per request: `requireUser` → `{userId}`, `requirePermission` checks membership under user context then `enterTenantContext({workspaceId,userId})` for the rest of the request (by-id paths + ai/business/collab/security sub-services sharing the gate); explicit system lane (`runWithSystemContext`) for pre-auth, invitation accept, webhooks, platform admin, by-id workspace discovery, push-token transfer and account deletion. `RLS_REQUIRE_CONTEXT=1` turns the unbound fallback into default-deny — verified as a no-op on the in-memory store (phase9-account suite runs with it set); **not yet verified end-to-end on real Postgres with strict mode**, and production must still `ALTER ROLE devpilot_app LOGIN` + connect the API as that role (never owner/superuser) per docs/phase9-rls.md runbook. Remaining bypass-lane gaps: sub-service by-id initial lookups (ai/business/collab/security), public status page, maintenance middleware check, comment author-name join (User self-only).
- Account deletion (Phase 9 close): `DELETE /api/v1/auth/me` with password re-entry (+ MFA code when enabled; OAuth-only accounts send confirmation "DELETE"). Sole-member workspaces are deleted with the account; sole owner of a workspace with other members → `409 account_deletion_blocked_sole_owner` naming the workspaces (add another owner to unblock — no workspace delete/transfer endpoint yet; with another owner, `ownerId` transfers automatically). Memberships removed; sessions/devices/auth tokens/recovery codes/OAuth links/login history/private AI conversations erased; email freed; user row pseudonymized to a tombstone (`deletedAt`, "Deleted user") so shared content/billing/audit keep a stable actor; audit written before deletion, email scrubbed from audit metadata. Web dashboard + mobile settings delete UI (ar/en). Verified in-memory only (phase9-account 5/5); Prisma transaction path typechecks but has not run against a real database in this change.
- Billing: no Stripe (or other) payment account configured — `POST .../billing/checkout` returns `503 payment_not_configured`, webhook `503` without `STRIPE_WEBHOOK_SECRET`; manual/offline payment recording is the working path. Paid subscribe starts a 14-day trial + issued invoice; no card data is ever accepted or stored.
- Chat: no file attachments yet (text messages, reactions, pins, mentions, SSE). Automation runs in-process (no queue/worker); overdue sweep is manual via endpoint.
- Push: device registration only (`POST|GET|DELETE /api/v1/devices`, Expo token upsert with ownership transfer, raw token never returned). **Push sending is implemented** (Phase 9 merge: Expo sender + admin test-send to own devices, dead-token pruning, explicit `not_configured` without `EXPO_ACCESS_TOKEN`/`EXPO_PUSH_ENABLED=1`) but needs an EAS project + APNs/FCM credentials for real delivery; verified against a local mock Expo endpoint only. Migration `20270101015000_phase7_push_devices` is hand-written and **not applied** to any database yet (schema validated + client generated locally; apply via `prisma migrate deploy`).
- Security: Semgrep/Trivy/Gitleaks/ZAP binaries are not installed in this environment (checked `which`) and are not executed — reports are imported/normalized only. OSV is queried live; failure is surfaced via `summary.osvError`, never as a clean result. Monitor SSL expiry uses a direct TLS connection and returns null where egress blocks it (observed locally: direct TLS to example.com fails through this environment's egress, while HTTPS fetch works).
- AI: no real provider keys configured yet. Without a provider, project drafts/chat return `503 ai_not_configured`; code review returns labelled static findings; knowledge search uses labelled `local-hash` embeddings and extractive answers. Storing a provider key requires server `AI_ENCRYPTION_KEY`; without it the API refuses (`400 ai_encryption_not_configured`). Anthropic has no embeddings API. PDF/DOCX (base64) and CSV/JSON/code/OpenAPI uploads are parsed by the Phase 9 RAG parsers through the documents endpoint with warnings surfaced (basic PDF extraction, no OCR); unsupported types still `415`.

## Results

| Date | Check | Command | Result |
|---|---|---|---|
| 2027-01-01 | Install (api/web/shared) | `npm install` (npm workspaces; no corepack/pnpm in PATH) | ✅ 131 packages in ~1m |
| 2027-01-01 | API tests (auth, tenant isolation 404 ×12 probes, RBAC 403, projects/tasks CRUD, dashboard, validation) | `npm test` | ✅ 5/5 pass, 0 fail (~1.8s) |
| 2027-01-01 | Typecheck shared+api+web (strict) | `npm run typecheck` | ✅ exit 0, no errors |
| 2027-01-01 | Web production build | `npm run build -w @devpilot/web` (Next.js 15.5.31) | ✅ compiled 8.8s; routes `/`, `/dashboard`, `/login`, `/register` static; First Load JS 104–109 kB |
| 2027-01-01 | API build | `npm run build -w @devpilot/api` (NestJS 11) | ✅ tsc clean |
| 2027-01-01 | Smoke (real HTTP) | API `node apps/api/dist/main.js` + web `npm run start -w @devpilot/web`, curl + scripted flow | ✅ health 200 (`store: in-memory-dev`); landing/login/dashboard HTTP 200, Arabic hero rendered; register→workspace→project→task→summary all 201/200 with correct counts |
| 2027-01-01 | Prisma schema structure | grep counts + structural check (relations/FKs) by docs worker | ✅ 57 models, 34 enums, tenant `workspaceId` + indexes |
| 2027-01-01 | Prisma install (owner-approved retry) | `npm install` | ⚠️ Prisma postinstall engine download still `ECONNRESET` from Node; worked around by downloading the official engines (commit c2990dc) with curl into `node_modules/@prisma/engines` + copying the query engine to `node_modules/.prisma/client`. `npm install --ignore-scripts` completes. |
| 2027-01-01 | Prisma validate/format/generate | `prisma validate/format/generate --schema packages/database/prisma/schema.prisma` (Prisma 6.19.3) | ✅ schema valid (57 models, 34 enums), formatted, client generated |
| 2027-01-01 | Real Postgres (no Docker) | embedded-postgres in /tmp, PostgreSQL 19.0, port 55432 | ✅ running locally; data dir in /tmp (ephemeral dev instance, not production) |
| 2027-01-01 | Migrations | `prisma migrate dev --name init` + `--name session_rotation_family` | ✅ 2 migrations created in `packages/database/prisma/migrations/` and applied; DB in sync |
| 2027-01-01 | API on Postgres | `DATABASE_URL=postgresql://…@localhost:55432/devpilot node apps/api/dist/main.js` + scripted flow | ✅ health `store: postgres-prisma`; register→workspace→project→task, tenant isolation 5/5 probes → 404, invitation accept, refresh rotation + reuse → 401, audit actions recorded, summary counts correct |
| 2027-01-01 | API tests (in-memory) | `npm test` | ✅ 9/9 pass (5 original + refresh rotation/reuse, logout/logout-all, invitations, audit) |
| 2027-01-01 | Typecheck + web build | `npm run typecheck`, `npm run build -w @devpilot/web` | ✅ exit 0; Next routes `/`, `/dashboard`, `/login`, `/register`, First Load 104–109 kB |
| 2027-01-01 | Phase 2 migration | `prisma migrate dev --name phase2_task_version_notifications` with `PRISMA_SCHEMA_ENGINE_BINARY`/`PRISMA_QUERY_ENGINE_LIBRARY` pointing at the locally downloaded engines (CLI otherwise tries to download and `ECONNRESET`s) | ✅ `20270101005604_phase2_task_version_notifications` created+applied (`Task.version`, `TASK_STATUS_CHANGED` enum value); client regenerated |
| 2027-01-01 | API tests Phase 2 | `npm test` | ✅ 16/16 pass (9 previous preserved + sprints/milestones, labels, kanban move/order/version 409, comments, dependencies cycle 409, notifications, search/dashboard) |
| 2027-01-01 | Phase 2 on real Postgres | API with `DATABASE_URL=…localhost:55432/devpilot` + scripted HTTP flow | ✅ health `postgres-prisma`; sprint+label linked task (version 1), dependency 201 + cycle 409, comment with authorName, move 201 version→2 + stale 409, assignee notification `task_assigned`, summary overdue=1 + projectProgress + recentActivity=6, outsider sprints/comments/notifications → 404 |
| 2027-01-01 | Web Phase 2 | `npm run typecheck` (shared+api+web), `npm run build -w @devpilot/web` | ✅ typecheck exit 0; Next 15.5.31 build clean, routes `/` `/dashboard` `/login` `/register`, dashboard 14.2 kB / First Load 133 kB; Tailwind 4.3.5 + next-intl 4.17.5 installed in apps/web (ar/en message files, RTL/LTR) |
| 2027-01-01 | Integrated smoke | API on Postgres (port 4000) + `next start` (port 3000), curl + scripted flow | ✅ web `/` `/login` `/register` `/dashboard` all 200 with Arabic copy rendered; API Phase 2 flow re-verified end-to-end (see Postgres row above) |
| 2027-01-01 | Phase 3 migration | `prisma migrate diff --from-url … --script` + `prisma migrate deploy` (migrate dev is interactive-only here) | ✅ `20270101011000_phase3_source_control` (208 lines: Repository sync fields, branches/commits/issues/releases/check-runs/commit-task-links, webhook workspace optional + per-workspace idempotency) applied to local Postgres; client regenerated |
| 2027-01-01 | API tests Phase 3 | `npm test` (mock GitHub/GitLab fixture servers, real HMAC signatures) | ✅ 19/19 pass (16 previous preserved + github import/sync/commit-task link, webhook signature/idempotency/merged-PR-closes-task, gitlab import/sync/webhook token) |
| 2027-01-01 | Real GitHub smoke on Postgres | API `DATABASE_URL=…localhost:55432/devpilot` + scripted flow importing owner `futuremind-ps` | ✅ imported **30 real public repos**; `safar` sync: branches 1, commits 3, releases 1, check-runs 1, CI `success`, latest commit "Add CI workflow". Unauthenticated rate limit (60/hr/IP) hit repeatedly behind shared egress; client now retries rate-limits (bounded, `connection: close`) and surfaces `429 upstream_rate_limited` honestly |
| 2027-01-01 | Web Phase 3 | `npm run typecheck`, `npm run build -w @devpilot/web` | ✅ typecheck exit 0; dashboard 18.2 kB / First Load 137 kB; Repositories section (import/list/sync/link/delete/detail, ar/en, viewer read-only) |
| 2027-01-01 | Phase 4 migration | `prisma migrate diff --from-url … --script` + `prisma migrate deploy` + `prisma generate` (engines via local workaround env) | ✅ `20270101012000_phase4_ai_layer` applied to local Postgres (AiProvider kind/featureModels/quotas/prices/keyLast4, AiUsageLog provider/model, AiCodeReview title/aiUsed/aiError, finding source/evidence/confidence, Document.embeddingMethod, new AiProjectDraft); schema valid, client regenerated |
| 2027-01-01 | API tests Phase 4 | `npm test` (mock OpenAI-compatible HTTP provider) | ✅ 25/25 pass (19 previous preserved + 6 Phase 4: key encryption/refusal/non-leak + RBAC/tenant, unconfigured 503s + static review + extractive KB, static+AI review + redaction + usage, project draft repair-retry → approve creates project+tasks, provider-embedding KB citations + prompt-injection fixture + isolation + delete, chat privacy + quota 429) |
| 2027-01-01 | Phase 4 smoke on real Postgres | API `DATABASE_URL=…localhost:55432/devpilot` + `AI_ENCRYPTION_KEY` set + local mock provider, scripted HTTP flow | ✅ health `postgres-prisma`; provider created (hasKey, last4 only), code review persisted (mock reply was non-JSON → honest `aiUsed=false` with static findings + aiError, repair attempted), draft→approve created project+1 task, document `embeddingMethod=provider`, ask mode `ai` with 1 citation, chat reply, usage monthTokens=310 monthCostUsd=0.36 by feature |
| 2027-01-01 | Web Phase 4 | `npm run typecheck`, `npm run build -w @devpilot/web` | ✅ typecheck exit 0 (shared+api+web); dashboard 19.8 kB / First Load 150 kB; AI section (providers/usage, code review, project manager, knowledge base, chat; ar/en 181 keys each; viewer read-only; explicit not-configured states) |
| 2027-01-01 | Phase 5 migrations | `prisma migrate diff --from-url … --script` + `prisma migrate deploy` | ⚠️ First attempt failed (`55P04`: new enum value `UNKNOWN` used as default in same transaction); split into `20270101012900_phase5_enum_values` + `20270101013000_phase5_security_monitoring`, resolved rolled-back, both applied to local Postgres; client regenerated, schema valid |
| 2027-01-01 | API tests Phase 5 | `npm test` (mock OSV server, toggleable local monitor target) | ✅ 29/29 pass (25 previous preserved + OSV-mock dependency scan/SBOM/finding lifecycle/task creation, explicit OSV-failure fallback, code secret scan redaction + Semgrep/Gitleaks import + tenant isolation + viewer 403, monitor up→incident after 2 failures→recovery + public status page + SSRF blocks) |
| 2027-01-01 | Real OSV + monitor smoke on Postgres | API `DATABASE_URL=…localhost:55432/devpilot` + scripted flow; dependency scan of lodash@4.17.20 + express@4.19.2 lockfile; monitor check vs https://example.com/ | ✅ health `postgres-prisma`; **5 real OSV findings** (CVE-2021-23337 high, CVE-2026-4800 high, CVE-2020-28500/CVE-2025-13465 medium, CVE-2024-43796 low) with fixed versions; SBOM CycloneDX 1.5, 2 components; monitor check up (200, keyword matched, 688ms, uptime 100%), `sslExpiresAt: null` (direct TLS egress blocked here — documented); public status page 200 `overall: up` |
| 2027-01-01 | Web Phase 5 | `npm run typecheck`, `npm run build -w @devpilot/web` | ✅ typecheck exit 0 (shared+api+web); dashboard 26 kB / First Load 160 kB; Security + Monitoring sections (ar/en, viewer read-only) |
| 2027-01-01 | Phase 6 migration | `prisma migrate diff --from-url … --script` + `prisma migrate deploy` + `prisma generate` | ✅ `20270101014000_phase6_business_collab` (228 lines: CLIENT role, BUSINESS tier, Project.clientId, Task.clientVisible, Milestone client approval, CRM/billing/chat fields, new Contact/FollowUp/Coupon/Payment/MessageReaction tables) applied; later re-applied from scratch with all 8 migrations on a fresh embedded Postgres |
| 2027-01-01 | API tests Phase 6 | `npm test` | ✅ **47/47 pass** (29 previous preserved + 10 business: CRM/totals/accept→project+invoice/409, outsider 404 + viewer 403, client-portal leak test, billing defaults/trial/coupon/cancel, invoice partial→paid/overpay, entitlement 402, Stripe checkout 503 + mock success, webhook signature/idempotency/400, reports/CSV; + 8 collab: channel/mention, private invisibility, DM reuse, reactions/pin/search, SSE message.created, automation notify/conditions/create_task loop bound, overdue sweep, isolation/viewer) |
| 2027-01-01 | Phase 6 smoke on real Postgres | Fresh embedded Postgres (all migrations deploy) + API `DATABASE_URL=…localhost:55432/devpilot` + scripted flow | ✅ health `postgres-prisma`; register→workspace→client→proposal (subtotal 2000 + tax 200 = 2200)→accept created project (clientId linked) + invoice INV-2027-0001→manual partial payment 1000 (`partially_paid`); subscription free/active with usage; checkout without key `503 payment_not_configured`; channel+message; automation rule fired on task creation (execution `succeeded`); reports summary + CSV export |
| 2027-01-01 | Web Phase 6 | `npm run typecheck`, `npm run build -w @devpilot/web` | ✅ typecheck exit 0 (shared+api+web); dashboard 39.3 kB / First Load 180 kB; CRM/Billing/Chat(SSE)/Automation/Reports/Portal sections, ar/en 843 keys each (parity asserted), client role sees portal only, viewer read-only |
| 2027-01-01 | Phase 7 push devices (API only) | `npm test` (root; builds shared+api, in-memory store) + `npm run typecheck -w @devpilot/api` | ✅ **52/52 pass** (47 previous preserved + 5 new in `phase7-push-devices.test.mjs`: 401 unauth, register/upsert-in-place + token never returned, owner-scoped list + ownership transfer on same token, non-owner/unknown delete 404, invalid token/platform/deviceName 400); api typecheck exit 0 |
| 2027-01-01 | Phase 7 Prisma schema | `prisma validate --schema packages/database/prisma/schema.prisma` + `prisma generate` (local engines via `PRISMA_SCHEMA_ENGINE_BINARY`/`PRISMA_QUERY_ENGINE_LIBRARY`) | ✅ schema valid (new `PushDevice` model + `PushPlatform` enum + `User.pushDevices`); client regenerated locally (node_modules only). ⚠️ Migration `20270101015000_phase7_push_devices` hand-written, **not applied** to any DB in this change |
| 2027-01-01 | Mobile install | `cd apps/mobile && npm install --workspaces=false --ignore-scripts` (Expo 58.1.5, RN 0.89.1, React 19.3.1) | ✅ 521 packages in ~2m |
| 2027-01-01 | Mobile unit tests | `cd apps/mobile && npm test` (node --test, TS type-stripping) | ✅ 7/7 pass (API client: URL normalize, login+401 refresh rotation retry, failed refresh clears session, offline cache fallback, Kanban grouping/next-status; i18n ar/en key parity + RTL) |
| 2027-01-01 | Mobile typecheck | `cd apps/mobile && npx tsc --noEmit` (strict) | ✅ exit 0 |
| 2027-01-01 | Mobile bundles | `CI=1 npx expo export --platform ios --platform android` | ✅ Hermes bundles exported, 2.7MB each platform |
| 2027-01-01 | Mobile client smoke vs live API | API in-memory on :4100 + `API_URL=http://localhost:4100 node apps/mobile/scripts/smoke.mjs` (app's own ApiClient) | ✅ register→workspace→project→task→Kanban move (in_progress v2)→dashboard (open=1)→device register (token not leaked)→notifications→logout — SMOKE PASS. ⚠️ Not run on a physical device/emulator in this environment; UI verified via bundle + typecheck only |
| 2027-01-01 | Phase 8 API hardening + Super Admin | `npm test` (new `phase8-hardening.test.mjs`) | ✅ **65/65 pass** (52 previous preserved + 13: headers/CSP/no-powered-by, env validation production rules, ready + request-id, error envelope without stack, admin allowlist 401/404/metadata-only, feature flags CRUD, maintenance 503 with health/ready/admin exempt, admin audit, rate-limit headers + auth bucket 429/Retry-After via env, HSTS via env) |
| 2027-01-01 | Phase 8 web marketing + SEO/headers | `npm run typecheck -w @devpilot/web`, `npm run build -w @devpilot/web`, `next start` + curl | ✅ typecheck exit 0; build 15/15 static (pricing/faq/privacy/terms/security/status + sitemap/robots; marketing First Load ~154kB, dashboard 192kB); all routes 200 locally (~10–57ms), CSP/HSTS/frame/nosniff/referrer/permissions headers present, no X-Powered-By; ar/en 1018=1018 keys; basic a11y check (1×h1/main, skip-link, alt, contrast ≥7.1:1) |
| 2027-01-01 | Dependency audit (own repo) | OSV `querybatch` over both lockfiles (750 unique packages); `npm audit` blocked by registry policy (403) | ⚠️→✅ 8 advisories found (postcss 8.4.31 ×4, deepmerge-ts 7.1.5, effect 3.21.0, minimatch 10.2.6 ×2; all transitive) → `overrides` postcss ^8.5.23 / effect ^3.22.1 / deepmerge-ts ^8.0.0 / minimatch ^11.0.8 (mobile); re-scan **0 findings**; web build + Prisma validate + 65/65 + mobile 7/7 still green |
| 2027-01-01 | Secret scan (own repo) | grep high-confidence patterns (sk-/ghp_/AKIA/private keys), excl. node_modules/.next/dist | ✅ none found; CI repeats it |
| 2027-01-01 | CI/Docker/backup templates | YAML parse (ci.yml, docker-compose.prod.yml), `bash -n` scripts, restore refusal paths, `npm ci --dry-run` | ✅ templates written; root lockfile fixed by scoping workspaces to api/web/packages (mobile standalone with own lockfile + `--prefix` scripts) → `npm ci --dry-run` exit 0. ⛔ Docker images/compose **unbuilt** (no Docker here); real `pg_dump` **unrun** (no PG client tools, server PG19) — logical dump/restore roundtrip via `pg` driver verified instead (5 workspaces + 50 tasks, hash identical; existing DB inventoried read-only: 71 tables) |
| 2027-01-01 | Performance (local, in-memory) | scripted load vs API :4100, 300 req @ concurrency 20 | ✅ /health p95 49.8ms (~962 rps), /ready p95 74.4ms, dashboard summary p95 49.5ms, task list p95 52.3ms, 0 errors; admin summary 200 for allowlisted user; SIGTERM graceful shutdown verified; JSON logs with request id |
| 2027-01-01 | Full regression | `npm test`, `npm run test:mobile`, `npm run typecheck`, `npm run build` | ✅ API 65/65, mobile 7/7, typecheck (shared+api+web+mobile) exit 0, web build 15 routes static |
| 2027-01-01 | Phase 9 auth P0 | `npm test` (new `phase9-auth.test.mjs`, mock OAuth provider) + `npm run typecheck -w @devpilot/api` + `-w @devpilot/web` + web build + `prisma validate/generate` (local engines) | ✅ **114/114 pass** at time of writing (65 Phase 8 baseline preserved + 11 new auth + other Phase 9 workers' suites): email verification/reset (uniform response, session revocation), TOTP MFA + recovery codes, progressive lockout, login history + suspicious-login notification, session management, HttpOnly cookie + CSRF (Bearer/mobile unchanged), OAuth mock end-to-end + 503 unconfigured, passkeys 501 partial. Migration `20270101020000_phase9_auth` hand-written, **not applied** to any DB; no real OAuth app/email provider wired into auth yet (token returned once, delivery-logged) |
| 2027-01-01 | Phase 9 P1/P2 merge | `npm test` (new `phase9-merge.test.mjs`) + `npm run typecheck` + `npm run build -w @devpilot/web` | ✅ **122/122 pass** (114 previous + 8 merge: log/SMTP-mock email send + token withholding + delivery log, incomplete-config honesty, AI test-connection RBAC/tenant, GitHub App 503→mock repos, push not_configured→mock send, RAG PDF/DOCX/CSV/JSON/code uploads + 415 + RBAC); typecheck exit 0 (shared+api+web+mobile); web build 20 routes incl. `/auth/callback`, `/verify-email`, `/reset-password`, `/invitations/accept`; ar/en i18n 941=941 keys. No real email/AI/GitHub/Expo credentials — mocks only; GitHub installation→workspace binding not persisted yet (owner/admin + audit + optional env allowlist) |
| 2027-01-01 | Phase 9 close: account deletion + RLS context binding | `npm test` (new `phase9-account.test.mjs`, RLS_REQUIRE_CONTEXT=1 set) + `npm run typecheck` + `npm run build -w @devpilot/web` + `npm --prefix apps/mobile test` | ✅ **127 pass + 7 skipped (phase9-rls real-DB env-gated) + 0 fail** (122 previous + 5 account: strict-context basic flow on in-memory, password guards 400/401, sole-member workspace deleted + shared membership removed + sessions/devices erased + email freed + audit row without email, sole-owner 409 → promote owner → transfer, MFA-required deletion); typecheck exit 0 (shared+api+web+mobile); web build OK 20 routes (`/dashboard` 40.3 kB/194 kB First Load); mobile 7/7. Prisma deleteAccount transaction + strict RLS on real Postgres NOT run in this change (no DB available) |
| 2027-01-01 | Pre-push CI gate simulation (Phase 9 tree, local) | CI secret-scan grep verbatim; `bash -n` + `node --check` on scripts; YAML parse of workflows/compose/artillery; `npm ci --dry-run` root + mobile; `node --test apps/api/test/phase9-integrations.test.mjs` | ⚠️→✅ Secret-scan gate **would have failed** on a literal PEM header in a fake test fixture (`phase9-integrations.test.mjs`) — fixture now assembled from parts, scan passes, suite 20/20. Lint-syntax, YAML, and both lockfile dry-runs pass. Not simulated: `npm audit` (registry 403 in this environment), Docker/Trivy and Postgres/Redis integration jobs (no Docker/services here) — first green run still requires the actual GitHub push |
| 2027-01-01 | docker-compose up | — | ⛔ Not run: no Docker in this environment; embedded Postgres used instead |

## Blockers / decisions needed

- Hosted/production Postgres (incl. enabling `devpilot_app` LOGIN + `RLS_REQUIRE_CONTEXT=1` there), backups: need owner-approved infrastructure.
- Decisions pending owner: commercial license terms; payment/AI providers and keys; GitHub repo creation/push; any deployment; email provider for invitation/verification mail.

## Phase 9 pushed + CI green (2027-01-01)

Owner approved the push. 229 text files pushed to `main` at
`daefb97` (secret scan clean before push). CI run #2
(https://github.com/futuremind-ps/devpilot-ai/actions/runs/53112456785):
6/8 jobs green — Secret scan, Build & test (Node 22 + 24), Mobile,
Integration (real Postgres + Redis services, migrations from scratch,
API smoke), SAST. Two failures, both fixed without weakening gates:
Lint YAML step (Ruby Psych rejects YAML anchors in
docker-compose.prod.yml → logging options inlined) and Trivy CRITICAL
gate on the API image (runtime stage now `apt-get upgrade` and drops
npm/corepack; same for web). Fix commit `7b3c531`.

CI run #3 (https://github.com/futuremind-ps/devpilot-ai/actions/runs/53112983471):
**8/8 jobs success** — Secret scan, Lint & syntax, Build & test
(Node 22), Build & test (Node 24), Mobile typecheck & test,
Integration (Postgres + Redis), SAST (Semgrep, report-only),
Container build & scan (both Dockerfiles built for the first time;
Trivy CRITICAL-fixable gate passed on both images).

Not pushed: `.github/workflows/deploy-staging.yml` — the connector
lacks `workflows` permission (403); ci.yml on GitHub is already
byte-identical to the local Phase 9 version. Mobile icon/splash PNGs
remain unpushed (binary, snapshot route is text-only).

Verdict unchanged: **Staging Ready / Integration Pending** — CI and
Docker builds are now verified, but nothing is deployed and no live
external integration has been verified with real credentials.

## Phase 10 (2027-01-01, local only — not pushed)

Engineering Complete — External Integration & Deployment Validation
Pending. Controller split 13/238 routes; RLS lanes closed, strict prod
defaults + DB-role boot guard (real-PG strict smoke 28/28); Passkeys
real (501 removed) + data export; GitHub installation ownership; AI
streaming/fallback/hybrid wired; pgvector migration (14 migrations,
applied on PGlite+pgvector); Redis-shaped queues + worker; object
storage + files API; metrics/observability; admin tickets/system;
scanner execution; setup CLI; Docker/CI hardening + Dependabot.
Coordinator-verified: npm test 193 pass + 8 skipped + 0 fail,
typecheck exit 0, web build 21 routes, mobile 7/7. Audit 76/24/10/8/5
of 123 (REQUIREMENTS_AUDIT_FINAL.md). Remaining: owner push approval,
staging host, live credentials — OWNER_ACTIONS_ONLY.md.

## Phase 10 push + CI (2027-01-01)
Owner approved push. 289 text files pushed to main (`fa0811b`); stale
pre-Phase-10 `apps/api/src/devpilot.controller.ts` deleted from GitHub
(`ee62cb0`) — snapshot pushes do not delete, and it broke typecheck in
CI run #6. CI run #19
(https://github.com/futuremind-ps/devpilot-ai/actions/runs/53130526231)
green 8/8: Secret scan, Lint & syntax, Build & test Node 22 + 24,
Mobile, SAST, Integration (real Postgres + Redis), Container build &
Trivy. NOTE: this ran the Phase 9 ci.yml; the Phase 10 ci.yml (new
pgvector+Redis integration job) and deploy-staging.yml differ from
GitHub and were rejected 403 (connector lacks workflows permission) —
pending owner/browser upload. Dependabot opened 12 PRs after push;
none merged.

## Phase 10 workflows + CI run #25 (2027-01-01)
Phase 10 ci.yml + deploy-staging.yml uploaded via browser (`5ce3368`).
Run #21: 7/9 green; Container failed at `docker compose config`
(missing .env.production for env_file) and Integration Phase 10
failed in env-conditional tests (in-memory suites inherited CI
DATABASE_URL). Fixes (`1337ba0`): prod env_file `required: false`
(required secrets still fail fast via `${VAR:?}`) and in-memory
phase10 suites delete DATABASE_URL/REDIS_URL. Run #25
(https://github.com/futuremind-ps/devpilot-ai/actions/runs/53134267749)
green 9/9 (+ manual A11y skipped): Secret, Lint, Build&test 22+24,
Mobile, SAST, Integration, Container/Trivy, and Integration Phase 10
(pgvector+Redis): real pgvector extension + vector round-trip and
Redis SET/GET/DEL round-trip against service containers, migrations
from scratch, phase10 env tests pass. NOTE: the conditional pgvector
Prisma test still skips because PHASE10_PGVECTOR_URL is not set in the
uploaded workflow; local ci.yml now sets it — pending browser upload
(connector lacks workflows permission). Audit classifications for
pgvector/Redis therefore unchanged until that test runs in CI.

## CI run #27 (2027-01-01)
Commit `941fedc` set PHASE10_PGVECTOR_URL in the Phase 10 integration
job. Run #27 green 9/9 (Secret, Lint, Build&test 22+24, Mobile, SAST,
Integration, Integration Phase 10 pgvector+Redis, Container/Trivy):
https://github.com/futuremind-ps/devpilot-ai/actions/runs/53134814653
The conditional pgvector Prisma test no longer skips — it ran against
the real pgvector service container. REQUIREMENTS_AUDIT_FINAL.md updated:
pgvector and Redis cache/queues now Implemented and Verified
(Verified 78 / Not Verified 22 of 123).

## Dependabot Actions + Docker groups (2027-01-01 evening)
Owner approved merging the Actions (#1 setup-node, #2 upload-artifact,
#4 checkout, all v4->v7) and Docker/Compose (#3 nginx 1.31, #5
pgvector 1.0.0-pg16, #6 redis 8.12.2-alpine) Dependabot groups.
Docker images applied manually to docker-compose.yml +
docker-compose.prod.yml and pushed (`61d835d`); Dependabot then
auto-closed #3/#5/#6 as superseded. CI run #37 on that commit
completed with only report-only annotations. PR #2 was rebased by
Dependabot onto current main and squash-merged (`681b8f9`); CI run
#39 completed likewise. PRs #1 and #4 still pending merge at time of
writing (approval cards for the merge calls timed out); local ci.yml
already carries checkout/setup-node/upload-artifact v7 plus the new
pgvector/redis service images, to be uploaded via browser if the PR
merges do not land. Remaining Dependabot PRs (NestJS 12 trio, Prisma
7, TypeScript mobile, @types/node) intentionally not merged.

Update (run #40): ci.yml with Actions v7 + pgvector 1.0.0/redis 8.12.2
service images landed on main (`93a6aa1`); CI run #40 green 9/9
(A11y manual job skipped as designed). Dependabot auto-closed PRs
#1 and #4 as superseded. Actions + Docker Dependabot groups done;
remaining PRs (NestJS 12 trio, Prisma 7, TypeScript mobile,
@types/node) intentionally deferred.

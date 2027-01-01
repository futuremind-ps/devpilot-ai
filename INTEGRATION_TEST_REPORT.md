# Integration test report — DevPilot AI

Final Phase 9 snapshot, 2027-01-01. Honest rule: **a mock proves our
code's logic against a fixture we wrote; it does not prove the live
third-party integration.** Rows say which is which.

## Test inventory (final)

| Suite | Files | Result (recorded) | Runner / store |
|---|---|---|---|
| API | 15 (`apps/api/test/*.mjs`: api, phase1–5, phase6-business/collab, phase7-push-devices, phase8-hardening, phase9-auth/integrations/merge/rag/rls) | `npm test` **122 pass + 7 skipped (RLS, env-gated) + 0 fail**; RLS suite **7/7** with real Postgres env (run twice) | node:test; in-memory by default, embedded PostgreSQL 19 for RLS |
| Mobile | 2 | **7/7** | node --test, client logic |
| Web | 0 unit/E2E | Typecheck + build (20 routes) + curl/scripted checks + admin contract smoke | — |
| E2E browser | 0 | Not implemented (no Playwright) | — |
| Load | Node runner executed; k6/Artillery scripts only | 0 errors / 24,000 (in-memory) | `scripts/load/` |
| A11y | Scripted HTML audit only | 10 routes pass structural checks | No axe/Lighthouse |

Phase 9 suites: phase9-auth 11/11 (verification/reset/MFA/lockout/
sessions/cookie+CSRF/OAuth-mock/passkey-501), phase9-integrations 20/20
(email providers/templates/queue, GitHub App JWT/tokens/webhook, Expo
push — mock fetch + local SMTP), phase9-rag 18/18 (parsers/chunking/
hybrid/routing/streaming — in-test fixtures + local mock), phase9-merge
8/8 (email wired into auth, AI test-connection, GitHub App 503→mock,
push not_configured→mock, parser uploads), phase9-rls 7/7 real-DB.
Baseline 65 (Phase 8) preserved throughout. Typecheck exit 0
(shared+api+web+mobile).

## Integration-by-integration truth table (final)

| Integration | Code | Tested against | Live-verified? | Evidence / gap |
|---|---|---|---|---|
| PostgreSQL + Prisma + RLS | Repository, 11 migrations, 107 RLS policies | Fresh embedded PG19: 11/11 migrations deploy, API on Prisma+RLS as `devpilot_app`, cross-tenant SQL/API probes blocked/404 | Local only | No hosted/prod DB; prod role LOGIN + service context binding pending |
| GitHub REST (public) | Import/sync read-only | Mock fixtures + recorded real-GitHub smoke | **Yes (public read)** | Private/operator-token/App live: no |
| GitHub App | JWT, installation tokens, repos, webhook replay guard, status/repos endpoints | Mock GitHub server; 503 unconfigured | **No** | App unregistered; installation→workspace binding not persisted |
| GitHub/GitLab webhooks | HMAC/token verify + idempotent | Fixtures, real HMAC | No live delivery | Needs public URL + registered webhook/App |
| GitLab REST | Import/sync | Mock fixture only | No | GitLab OAuth not implemented |
| OpenAI/Anthropic/Gemini/Ollama | Per-workspace clients, encrypted keys, test-connection, routing/streaming modules | Mock OpenAI-compatible server | **No** | No real keys; fallback/streaming/hybrid unwired |
| OSV.dev | Dependency scan + SBOM | Mock + recorded real smoke, own-repo 750 pkgs | **Yes** | Failure surfaced, never fake-clean |
| Stripe | Hosted checkout + signed webhook | Mock; 503 unconfigured | **No** | Needs test keys + public webhook URL |
| Email SMTP/Resend/SendGrid/SES | All four providers + 9×ar/en templates + queue/log, wired into auth | Log provider + local mock SMTP (working emailed link); payload/SigV4 unit tests | **No** | No provider account/domain; SPF/DKIM/DMARC not set |
| OAuth Google/GitHub/Microsoft | PKCE+state, env-gated 503, web callback | Local mock provider end-to-end | **No** | No real provider apps |
| Expo push sending | Sender + receipts + pruning + test-send | Local mock Expo endpoint; explicit not_configured | **No** | No EAS/APNs/FCM, no device delivery |
| Redis / BullMQ | Compose + CI service definition only | CI Redis PING written, never run | **No** | API does not connect; queues in-process |
| S3 / MinIO | Compose (dev) + env placeholders | — | No | No upload code |
| Sentry | Not integrated | — | No | — |
| Docker / compose / nginx | Dockerfiles, prod compose, hardened nginx, CI container job | YAML parse + critical review only | **No** | **No Docker in this environment; images never built** |
| CI (GitHub Actions) | Expanded ci.yml + disabled deploy-staging.yml | YAML validity (PyYAML) | **No** | **Never executed on GitHub** |
| Backup pg_dump/restore | Encryption/retention/manifest/verify-only | Stub pg_dump/pg_restore paths; logical roundtrip via `pg` driver | No real pg_dump | No PG client tools here; rehearsal is a launch gate |
| Mobile ↔ API | Expo app + ApiClient, EAS profiles | Unit 7/7 + bundles ~2.7 MB/platform + local API smoke | Local API only | No device/emulator/EAS build |
| Web ↔ API | Dashboard/marketing/admin/auth pages, nonce CSP | Build + curl 200s + scripted CSP/a11y checks + admin contract smoke | Local only | No browser E2E/visual verification |

## Coverage notes

Covered by tests (by suite): auth/isolation/RBAC/CRUD (api, phase1–2),
source control + webhooks (phase3), AI/RAG mock paths (phase4),
security/monitoring/SSRF (phase5), business/collab/Stripe-mock (phase6),
push registration (phase7), hardening/admin (phase8), and the Phase 9
suites above.

**Not covered by any test**: live third-party behaviour (all providers),
real Docker/CI/compose/nginx boot, browser flows/E2E, axe/Lighthouse,
device push/biometrics, Redis/queues (don't exist), pgvector (draft),
passkey ceremony (501), account deletion (missing), refunds, load on
Postgres, backup with real pg_dump.

## Remaining integration-test gates (pre-launch)

- [ ] First GitHub CI run green (integration services migrate-from-scratch
      + smoke, container build + Trivy, scanner triage).
- [ ] Docker/compose staging boot smoke over HTTPS.
- [ ] Live smoke per credential as owner provides them, recorded here
      with date: email delivery + SPF/DKIM, OAuth login, GitHub App
      install + private import, AI call per provider, Stripe test
      checkout→webhook, push to real devices.
- [ ] Playwright E2E (register→workspace→project→task→Kanban, ar/en,
      viewer read-only, client portal, admin 404) + axe in CI.
- [ ] k6 vs staging Postgres; backup→restore rehearsal with real pg_dump.

## Results log (append only real runs)

| Date | Run | Command | Result |
|---|---|---|---|
| 2027-01-01 | API suite (Phase 8 baseline) | `npm test` | 65/65 |
| 2027-01-01 | Phase 9 integrations | `node --test apps/api/test/phase9-integrations.test.mjs` | 20/20 (mock/local SMTP) |
| 2027-01-01 | Phase 9 RAG | `node --test apps/api/test/phase9-rag.test.mjs` | 18/18 (fixtures/mock) |
| 2027-01-01 | Phase 9 auth | `node --test apps/api/test/phase9-auth.test.mjs` | 11/11 (mock OAuth) |
| 2027-01-01 | Phase 9 merge | `node --test apps/api/test/phase9-merge.test.mjs` | 8/8 (mock SMTP/AI/GitHub/Expo) |
| 2027-01-01 | Full API suite | `npm test` | 122 pass + 7 skipped (RLS env-gated) + 0 fail |
| 2027-01-01 | RLS on real Postgres | `node --test apps/api/test/phase9-rls.test.mjs` (env URLs set) | 7/7, run twice; 11 migrations fresh DB |
| 2027-01-01 | Mobile suite + bundles | `npm test`, `expo export` ios+android | 7/7; Hermes ~2.7 MB/platform |
| 2027-01-01 | Load (local) | `scripts/load/node-load.mjs` | 0/24,000 errors, mixed p95 69–188 ms (in-memory) |
| _pending_ | CI first run | GitHub Actions | |
| _pending_ | Live integration smokes | per credential | |

# Phase 10 W1 — Controller split + RLS by-id lane closure

Worker W1 (Wave 1): split the 212-route `devpilot.controller.ts` into domain
controllers and close the remaining RLS by-id bypass lanes documented in
[phase9-rls.md](phase9-rls.md) ("Known gaps"). No endpoint path, method, or
response shape changed; no test was deleted or skipped.

## 1. Controller split

`apps/api/src/devpilot.controller.ts` is deleted. Its 212 route handlers were
moved **verbatim** (decorator, signature, body, comments) into 12 domain
controllers under `apps/api/src/controllers/`, all still
`@Controller('api/v1')` and all delegating to the same `DevPilotService`.
Shared plumbing (`BodyDto`, `AuthReq`/`AuthRes`, `authCtx`, `sendAuth`) moved
to `controllers/shared.ts`; `controllers/index.ts` exports
`DOMAIN_CONTROLLERS`, registered in `app.module.ts`.

| Controller | File | Routes |
|---|---|---:|
| HealthController | `health.controller.ts` | 2 |
| AdminController | `admin.controller.ts` | 9 |
| AuthController | `auth.controller.ts` | 29 |
| WorkspacesController | `workspaces.controller.ts` | 8 |
| ProjectsTasksController | `projects-tasks.controller.ts` | 30 |
| IntegrationsController | `integrations.controller.ts` | 11 |
| AiController | `ai.controller.ts` | 21 |
| SecurityMonitoringController | `security-monitoring.controller.ts` | 18 |
| CrmBillingController | `crm-billing.controller.ts` | 50 |
| ChatNotificationsController | `chat-notifications.controller.ts` | 21 |
| AutomationReportsController | `automation-reports.controller.ts` | 10 |
| WebhooksController | `webhooks.controller.ts` | 3 |
| **Total** | | **212** |

Notes:

- Route inventory before/after was diffed mechanically (method + path,
  sorted): identical, no duplicates. A regression test
  (`phase10-rls-env.test.mjs`) asserts 12 controllers / 212 routes / no
  monolith file.
- `crm-billing` is the largest (50 routes, ~213 lines) because the Phase 10
  plan groups CRM + client portal + billing in one domain; it is still a
  single coherent domain, not a catch-all. Splitting CRM vs billing is a
  safe follow-up if desired.
- The split was done in three batches, running API tests after each:
  1. health/admin/auth/webhooks (43 routes) — api + phase8 suites 18/18.
  2. + workspaces/projects-tasks/integrations/ai (113 routes) —
     api + phase1–4 suites 25/25.
  3. + security-monitoring/crm-billing/chat-notifications/
     automation-reports (212 routes, monolith deleted) —
     phase5 + phase6 suites 22/22.

## 2. Two root-cause bugs found by strict-mode verification on Postgres

Closing the lanes and then actually running strict mode
(`RLS_REQUIRE_CONTEXT=1`, API as `devpilot_app`) on a real Postgres exposed
two latent Phase 9 defects that the transitional bypass fallback had hidden:

1. **`enterWith()` does not propagate to the caller.**
   `requirePermission` bound `{ workspaceId, userId }` via
   `AsyncLocalStorage.enterWith()` inside an awaited helper; the caller's
   continuation resumed with its pre-gate context snapshot. Post-gate by-id
   operations therefore ran **unbound** (bypass fallback) instead of
   tenant-bound — e.g. `GET /tasks/:id/comments` returned `[]` on Postgres
   under strict mode. Fix: a request-scoped **mutable** context object.
   `create-app.ts` wraps every HTTP request in `runWithRequestContext()`
   (`prisma-store.ts`); `enterTenantContext()` mutates that object, so a
   binding made by any nested helper is visible to all later operations in
   the request. Nested `runWith*Context()` scopes still override and
   restore. Regression unit test in `phase10-rls-env.test.mjs`.
2. **Lazy Prisma promises executed outside their context scope.**
   `runWithSystemContext(() => this.db.user.findMany(...))` returned an
   unexecuted PrismaPromise; the caller's `await` executed it under the
   request tenant context (User is self-only ⇒ co-member author names came
   back empty). Fix: `runWithTenantContext`/`runWithSystemContext` now
   await `fn()` inside the scope (`async () => fn()`), pinning execution
   to the intended lane for every caller.

## 3. Lanes closed

Every initial by-id lookup that must discover an entity's workspace before
the membership gate now runs on the **explicit system lane** and is gated
immediately after (404 for non-members) before anything is exposed — the
same pattern the main service already used (`DevPilotService.byId`). After
the gate, the request context is tenant-bound (see §2), so subsequent
by-id reads/writes are enforced by RLS as well as by the service checks.

| Area | Sites | Lane |
|---|---|---|
| ai-service | `providerFor`, `getCodeReview`, `draftFor`, `deleteDocument`, `conversationFor` initial lookups | system discovery → gate |
| business-service | `owned()` (all CRM/billing by-id), portal project/milestone discovery | system discovery → gate |
| business-service | `ref()` cross-tenant reference check | **stays tenant-bound** (post-gate; cross-tenant ref is RLS-invisible ⇒ validation error) |
| business-service | Stripe webhook DB work | signature verified first, then explicit system lane (`stripeCheckoutCompleted`); workspace from signed metadata, writes scoped to it |
| business-service | report assignee display names | narrow system lane, name only, ids from this tenant's tasks after `reports:read` gate |
| collab-service | channel/message/automation record loads (only used pre-gate) | system discovery → gate (+ private-channel visibility 404) |
| collab-service | DM target name, @mention member-email match | narrow system lane after membership validation (User is self-only) |
| collab-service | `runAutomations` | **rebinds to the rule's tenant context** (preserving emitter userId only if already that workspace) instead of inheriting emitter lane |
| security-service | scan/finding/monitor by-id (`getScan`, `getSbom`, `updateFinding`, `createTaskFromFinding`, `ownedMonitor`) | system discovery → gate |
| security-service | boot sweep `listEnabledMonitors` | explicit system lane (timer arming only) |
| security-service | `runCheck` (scheduled + manual) | monitor discovered on system lane, check/writes/incidents run **bound to the monitor's tenant** |
| security-service | public status page | workspace resolved by public slug on system lane (name/slug are the page's public identity), monitor/check reads **tenant-bound** with `isPublic` filter in service |
| platform-service | maintenance flag read (middleware, pre-auth) | narrow system lane for the single global flag; without it strict mode would read maintenance as silently "off" |
| prisma-store | comment author-name join | comments fetched under caller's bound context first; display names (id+name only) for those rows' authors resolved on a narrow system lane. No `include: { author }` anymore |

Pre-existing explicit system lanes from Phase 9 remain (pre-auth,
invitation accept, GitHub/GitLab webhooks, platform admin, co-member
profile after gate, push-token transfer, own-notification mark-read,
account deletion) — see phase9-rls.md.

### Remaining / not closed, with reasons

- **Denormalized `TaskComment.authorName`** (as `Message` already has) is
  the cleaner long-term fix for the author-name join, but it needs a schema
  migration (`packages/database`, W5 ownership). The narrow name-only lane
  above is correct and minimal until then.
- **`AiMessage` has no `userId` column** — workspace-scoped only;
  conversation ownership is service-checked. Unchanged; needs schema work.
- **Invitation acceptance** still joins on the system lane (the invitee is
  not bound to the tenant yet). Unchanged from Phase 9, justified.
- **Direct service calls outside HTTP** (unit tests, future workers) have
  no request scope; `enterTenantContext` falls back to `enterWith` with
  its propagation limits. All current non-HTTP entry points (monitor
  timers, automation handler, webhooks, boot sweep) bind explicit scoped
  contexts, so nothing in production relies on the fallback.
- **Stored-file by-id endpoints do not exist yet** (W5 adds file metadata
  tables in Wave 1; endpoints are Wave 2). Wave 2 must gate file by-id
  access exactly like the lanes above; there was no file surface to probe
  in W1 (AI documents are the closest equivalent and are covered).

## 4. Production defaults (chosen behaviour)

- **Strict context is the production default.** `rlsRequireContext()`
  (`env.ts`, single source of truth read by `prisma-store.ts`): production
  ⇒ strict unless explicitly `RLS_REQUIRE_CONTEXT=1` (also strict);
  `RLS_REQUIRE_CONTEXT=0` in production is a **boot error** in
  `validateEnv` — the safe behaviour cannot be switched off silently.
  Outside production, `=1` opts into strict; unset/`0` keeps the documented
  dev fallback. Invalid values are validation errors everywhere.
  `loadConfig` exposes `rlsRequireContext`, logged at production boot.
- **Startup DB-role guard.** When `DATABASE_URL` is set, `createApp()`
  calls `PrismaStore.checkDatabaseRole()` — a `pg_roles` query for
  `rolsuper`/`rolbypassrls` plus public-table ownership
  (`pg_class.relowner`). Production **refuses to boot** if the connecting
  role is superuser, BYPASSRLS, or owns tables (RLS would be silently
  inert), or if the check itself fails (fail closed). Non-production logs
  a loud `db_role_rls_unsafe` warning so local owner-role dev keeps
  working, visibly. The pure decision (`evaluateDatabaseRole`) is
  unit-tested.

## 5. Tests added

- `apps/api/test/phase10-isolation.test.mjs` (9 tests): runs the whole
  suite with `RLS_REQUIRE_CONTEXT=1` on the in-memory store. Two tenants;
  ~55 cross-tenant by-id probes across projects/tasks/comments/sprints/
  milestones/labels/portal, AI provider/review/document/conversation,
  security scan/finding/monitor, CRM client/invoice/payments, channel/
  message/automation/notifications — all must return 404 with no data
  leak. Plus: legitimate owner flow under strict flag, public status page
  exposes only public monitors, co-member comment author name, maintenance
  gate 503 with health/admin exempt.
- `apps/api/test/phase10-rls-env.test.mjs` (8 tests): production strict
  default, `=0` boot refusal, dev opt-in, invalid value, role evaluation
  (safe/owner/BYPASSRLS/superuser), request-context propagation regression,
  controller-split inventory (12/212/no monolith).

## 6. Verification (actual runs, 2027-01-01)

- Baseline before W1: `npm test` 127 pass + 7 skipped.
- After W1 (+ parallel W2 suite): **`npm test` 166 pass + 7 skipped,
  0 fail** (127 baseline + 17 W1 + 22 W2). `npm run typecheck -w
  @devpilot/api` exit 0.
- **Real Postgres** (embedded PostgreSQL 19.0 in `/tmp`, fresh DB):
  migrations applied through `20270101021000_phase9_rls`;
  `ALTER ROLE devpilot_app LOGIN` (dev-only password, throwaway DB);
  `phase9-rls.test.mjs` **7/7 pass** (twice: before and after the §2
  context fixes).
  - The W5 `20270101022000_phase10_pgvector` migration then failed cleanly
    as designed (`pgvector extension is not available on this PostgreSQL
    server`, applied nothing) — embedded Postgres has no pgvector. The
    two later W5 migrations and the `DocumentChunk.documentVersion` column
    were applied **manually to the throwaway test DB only** so the
    already-regenerated Prisma client matched; the pgvector migration
    itself remains unapplied anywhere and still needs a pgvector-enabled
    Postgres (W5/Wave 3 verification item).
- **Strict-mode API smoke on real Postgres** (API as `devpilot_app`,
  `RLS_REQUIRE_CONTEXT=1`, script kept in `/tmp`, not committed):
  **28/28 checks** — register/workspace/project/task/comment, co-member
  author name, fixtures in every domain, 16 cross-tenant by-id probes all
  404, owner data intact, public status page, maintenance gate, signed
  Stripe webhook applied + invoice paid, monitor checkNow, automation
  execution.
- **Production boot guard**: `NODE_ENV=production` + owner/superuser
  `DATABASE_URL` ⇒ boot refused naming superuser/BYPASSRLS/81 owned
  tables; production + `devpilot_app` + no `RLS_REQUIRE_CONTEXT` ⇒ boots,
  logs `db_role_rls_safe` and `rlsRequireContext: true`, `/health` 200.

Still not verified: anything against a hosted/production database (none
exists yet), and the pgvector migration (needs pgvector-enabled Postgres).
Production runbook in phase9-rls.md still applies; with §4, flipping
strict mode in production is now the default rather than an operator step,
but connecting as `devpilot_app` remains mandatory — the boot guard
enforces it.

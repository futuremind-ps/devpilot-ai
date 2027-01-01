# Phase 9 P0 — PostgreSQL Row-Level Security (RLS)

Tenant isolation was app-layer only (membership check + `workspaceId`
filters + 404). This change adds database-layer enforcement as defense in
depth: even a query that forgets its `workspaceId` filter cannot read or
write another tenant's rows, **provided** the API connects as the
non-owner `devpilot_app` role and a tenant context is bound (see
"Context binding" and "Known gaps" — both matter).

Artifacts:

- Migration: `packages/database/prisma/migrations/20270101021000_phase9_rls/migration.sql`
- Context binding: `apps/api/src/prisma-store.ts` (`TenantContext`,
  `runWithTenantContext`, `runWithSystemContext`)
- Integration tests: `apps/api/test/phase9-rls.test.mjs`

## What the migration does

- Creates role **`devpilot_app`**: `NOLOGIN NOSUPERUSER NOBYPASSRLS
  NOCREATEDB NOCREATEROLE`, DML only (`SELECT/INSERT/UPDATE/DELETE` on all
  current tables + default privileges for future tables created by the
  migration role, sequence usage, schema `USAGE` without `CREATE`).
  `_prisma_migrations` is explicitly revoked from it.
- Helper functions `app_workspace_id()`, `app_user_id()`,
  `app_rls_bypass()` reading `current_setting('app.*', true)` (unset ⇒
  empty ⇒ deny).
- `ENABLE` + **`FORCE`** Row-Level Security on **77 tables** (all 76
  Prisma models + the implicit `_TaskLabels` join table), **107
  policies**, default-deny:
  - Workspace tables (`workspaceId` NOT NULL): `bypass OR workspaceId =
    app.workspace_id` for all commands.
  - Nullable `workspaceId`, system-only NULL rows (`WebhookEvent`,
    `AuditLog`, `AiProvider` — the last holds encrypted provider keys):
    same strict rule; NULL rows are bypass-only.
  - Nullable `workspaceId`, shared catalog NULL rows (`Role`,
    `SubscriptionPlan`, `FeatureFlag`): readable by any bound tenant,
    writable only in its own workspace. Split per-command policies so
    `UPDATE`/`DELETE` cannot touch shared rows.
  - Personal tables (`Session`, `AuthToken`, `RecoveryCode`,
    `WebAuthnCredential`, `PushDevice`, `OAuthAccount`, and nullable-user
    `LoginEvent`/`AuthDeliveryLog`/`WebAuthnChallenge`):
    `bypass OR userId = app.user_id`.
  - `User`: self-only (`id = app.user_id`) or bypass; delete is
    bypass-only. Password/TOTP hashes live here, so there is deliberately
    no tenant-wide read (see gaps).
  - `Workspace`: readable by bound tenant, owner, or any member (so a
    user can list their workspaces); writable only as the bound tenant;
    insert requires `ownerId = app.user_id` (or bypass).
  - `WorkspaceMember`: own memberships readable across workspaces
    (membership check / workspace list); writes only in bound tenant.
  - `Notification`: recipient-only read/update/delete inside the tenant;
    insert allowed for another user of the same tenant (mentions).
  - `AiConversation`: owner-only inside the tenant.
  - `_TaskLabels`: only when the task belongs to the bound tenant.
  - Global catalogs `Permission`/`RolePermission`/`AiModel`: read for
    all, write bypass-only. `SystemSetting` (may hold secrets):
    bypass-only, no tenant read.

## The bypass lane

`app.bypass_rls = 'on'` disables policy checks for that transaction. It
exists for trusted system operations with no tenant context: pre-auth
lookups by email/token hash, webhook ingestion, monitor/automation
sweeps, super-admin/platform counts.

Honest threat model: anyone who can run arbitrary SQL as `devpilot_app`
can set this flag (or set `app.workspace_id` to a victim). RLS here
protects against **application query mistakes** — a missing filter, a
wrong id reaching the store — not against a leaked app-role credential.
Keep that credential server-side only, and never expose a raw-SQL
endpoint.

## Context binding in PrismaStore

Every Prisma model operation runs inside a transaction that first binds
the settings with `set_config(..., is_local = true)`, so pooled
connections cannot leak one request's tenant into the next. Resolution
order (`resolveContext` in `prisma-store.ts`):

1. **Explicit** AsyncLocalStorage context via `runWithTenantContext({
   workspaceId, userId }, fn)` / `runWithSystemContext(fn)`.
   **Service wiring landed in the Phase 9 close** (see "Service-side
   binding" below): the service binds this per request right after its
   membership check.
2. **Auto-bound** from operation arguments carrying a string
   `workspaceId`/`userId` (`where`/`data`/`create`, incl.
   compound-unique objects). This makes list/create paths tenant-bound
   today with no service change. `Notification`/`AiConversation`
   (policies need both ids) auto-bind only when both are present
   (`Notification` insert needs only `workspaceId`); `PushDevice`
   upsert (token ownership transfer) stays on the bypass lane.
3. **Bypass fallback** for operations with no context at all. Set
   **`RLS_REQUIRE_CONTEXT=1`** to turn this fallback into default-deny;
   pre-auth/system paths call `runWithSystemContext()` explicitly (done
   for the paths listed below; remaining gaps are named under
   "Known gaps").

## Service-side binding (Phase 9 close)

`DevPilotService` / `DevPilotController` now bind context per request:

- `requireUser` verifies the access token, loads the user under
  `{ userId }` (User is self-only), rejects deleted-account tombstones,
  then `enterTenantContext({ userId })` for the rest of the request
  (personal tables: sessions, devices, MFA, login history).
- `requirePermission` runs the membership check itself under
  `{ userId }` (Workspace readable by members, own WorkspaceMember rows
  readable — a non-member probe is denied by RLS too), and on success
  `enterTenantContext({ workspaceId, userId })`. Every subsequent store
  operation in the request — by-id `find*`/`update*`/`delete*` included,
  plus the ai/business/collab/security sub-services that share this
  gate — therefore runs tenant-bound, so by-id paths work under
  `RLS_REQUIRE_CONTEXT=1` instead of hitting the deny fallback.
- Initial by-id lookups that must discover an entity's workspace before
  the membership check (`projectFor`/`taskFor`/`sprintFor`/
  `milestoneFor`/`labelFor`/comment/repository/AI-provider in the main
  service) run on the explicit system lane, immediately followed by the
  gate (404 for non-members) before anything is exposed.
- Explicit system lane: pre-auth (register, login, refresh, logout,
  CSRF bootstrap, email verification confirm, password reset, MFA
  verify, OAuth callback), invitation acceptance (joining), GitHub/
  GitLab webhooks, platform-admin endpoints, co-member profile lookup
  after the membership check, add-member/invite email lookup after
  `members:manage`, push-token upsert (ownership transfer), own-
  notification mark-read by id, and account deletion (spans all of the
  caller's workspaces; authorized by password/MFA re-entry).
- `audit()` binds the lane matching the row: tenant context for
  workspace rows, system lane for platform rows (`workspaceId: null`).
- `createWorkspace` binds the new `{ workspaceId, userId }` explicitly
  (the member insert needs the new tenant bound).

On the in-memory store all of this is a no-op (only PrismaStore reads
the context): `phase9-account.test.mjs` runs the basic
register → workspace → project → task (by-id) → dashboard flow and
account deletion with `RLS_REQUIRE_CONTEXT=1` set and passes 5/5;
full suite 127 pass + 7 skipped (this file's real-DB suite) + 0 fail.
Strict-mode behaviour on real Postgres has **not** been re-run in the
close change (no database available); flip `RLS_REQUIRE_CONTEXT=1` in
production only after running `phase9-rls.test.mjs` plus a full API
flow against the target database as `devpilot_app`.

Multi-statement units (`createWorkspace`, `replaceRecoveryCodes`,
`createSecurityScan`) run through an `inContext()` helper on the
unextended client with settings bound once per transaction. Do **not**
use the per-operation extension inside an outer transaction: wrapping
each operation in its own transaction silently breaks atomicity
(verified experimentally: a failing array/interactive transaction left
partial writes committed).

Cost: one extra round-trip (single `SELECT set_config(...)×3`) plus
`BEGIN`/`COMMIT` per model operation.

On a database without the RLS migration, or when connecting as
owner/superuser, the binding is a harmless no-op (`set_config` of custom
variables always succeeds; policies simply don't bite). That also means
**RLS silently does nothing if production connects as the owner** — see
the runbook.

## Production runbook (operator steps, not done by this change)

1. Apply migrations as the owner/migration role:
   `DATABASE_URL=<owner-url> prisma migrate deploy`.
2. Enable the app role with a vault-managed secret (the migration
   deliberately creates it `NOLOGIN` with no password in the repo):
   `ALTER ROLE devpilot_app LOGIN PASSWORD '<secret>';`
3. Point the API at it: `DATABASE_URL=postgresql://devpilot_app:<secret>@host:5432/devpilot`.
   Keep the owner URL separate (migrations/backups only). The API must
   **never** run as owner/superuser in production.
4. New tenant tables in future migrations must add their RLS policies in
   the same migration (default privileges grant DML automatically, but
   a table without policies + RLS enabled would be readable by
   `devpilot_app` across tenants; a table with RLS enabled and no
   policy is default-deny and will break the app until policies land).
5. After service-side context binding lands, set
   `RLS_REQUIRE_CONTEXT=1` and watch for denied by-id paths.

## Verification (2027-01-01, embedded PostgreSQL 19.0, 127.0.0.1:55432)

Fresh database `devpilot_p9`; all **11 migrations** applied with
`prisma migrate deploy` (incl. previously unapplied
`20270101015000_phase7_push_devices` and `20270101020000_phase9_auth`,
plus this RLS migration); `prisma migrate status` = up to date;
78 public tables, 77 with RLS+FORCE, 107 policies.
`ALTER ROLE devpilot_app LOGIN PASSWORD '<dev-only>'` locally, then:

```
PHASE9_RLS_ADMIN_URL=postgresql://devpilot:***@127.0.0.1:55432/devpilot_p9 \
PHASE9_RLS_APP_URL=postgresql://devpilot_app:***@127.0.0.1:55432/devpilot_p9 \
node --test apps/api/test/phase9-rls.test.mjs   # 7/7 pass, run twice
```

Covered: direct SQL as `devpilot_app` with no context sees nothing;
tenant A context sees only A; cross-tenant INSERT rejected
(`row-level security`), UPDATE/DELETE affect 0 rows, moving a row to
another tenant rejected; DDL and `_prisma_migrations` denied; store
auto-bind + explicit-context isolation (cross-tenant `findProject` ⇒
`undefined` ⇒ service 404, cross-tenant create rejected); notification
recipient privacy; push-token ownership transfer; recovery-code and
workspace-creation transactions; `RLS_REQUIRE_CONTEXT=1` default-deny;
full API flow on Prisma+RLS as `devpilot_app` (register → workspace →
project → task → login) with 7 cross-tenant probes all 404 and no data
leak. Test data is cleaned up (0 leftover rows verified).

Without the two env vars the suite skips all 7 tests with the reason in
the output, so default `npm test` stays green: full suite after this
change = **122 pass, 7 skipped (this suite), 0 fail**; API typecheck
exit 0; `prisma validate` OK.

Note: the embedded Postgres instance was lost mid-task when the VM was
replaced (`/usr/local/p6pg` is ephemeral); it was rebuilt under `/tmp`
and the fresh-database verification above was re-run end to end on the
rebuilt instance. Local data is disposable dev data only.

## Known gaps (explicit)

- **Sub-service by-id discovery**: the main service's by-id paths are
  bound (above), but ai/business/collab/security sub-services still do
  their initial by-id lookup (`findAiProvider` in ai-service,
  `getBusinessEntity`, monitor/scan/finding lookups, chat channel
  lookups) before calling the shared gate, with only the caller's
  `{ userId }` context bound. Under `RLS_REQUIRE_CONTEXT=1` on Postgres
  those lookups would be denied (404) until each is wrapped in the
  system lane like the main service's `byId()` helper. Same for the
  public status page (`GET /status/:slug`, no session) and the
  maintenance-mode middleware check (no context; a denied flag read
  reads as maintenance-off, not a crash). Monitor/automation sweeps in
  security/collab services likewise still rely on the fallback.
  These files were outside the Phase 9 close ownership; the service
  membership check + 404 remains the guard there today, and strict
  mode must not be flipped in production until they are wrapped and
  verified on a real database.
- **`AiMessage`** has no `userId` column: workspace-scoped only;
  conversation ownership is checked in the service.
- **Comment author names**: `User` is self-only, so the author-name
  join in comment reads under a tenant context returns no author row
  (API falls back to empty name). Fix options: denormalize
  `authorName` (as `Message` already does) or a narrow
  security-definer view. Not done here.
- **Invitation acceptance / joining** a workspace you are not bound to
  yet runs on the bypass lane (`WorkspaceMember` insert requires the
  bound tenant).
- **No production database yet**: nothing here has run against a
  hosted/prod Postgres; the runbook above is unexecuted in production.

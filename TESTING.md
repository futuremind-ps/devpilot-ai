# Testing — DevPilot AI

Principle: a feature works when a test or a recorded manual run proves it. `IMPLEMENTATION_STATUS.md` records actual commands and outcomes — never aspirational ones.

## Layers

| Layer | Scope | Tooling (per root/package config) |
|---|---|---|
| Unit | Services, RBAC/tenant guards, password hashing, pure logic | API test runner (Jest/Vitest as configured) |
| API e2e | Full HTTP flows against the Nest app with in-memory repositories | Supertest-style, in `apps/api/test` |
| Schema | `prisma validate` + `prisma format --check` on `packages/database` | Prisma CLI (once installed by coordinator) |
| Web | Typecheck, lint, build; component tests as UI grows | Next.js build, ESLint, tsc |
| Manual | ar/en RTL/LTR walkthrough, dashboard against live API | Browser, checklist below |

## Mandatory test cases (API)

Auth:
- Register → login → `GET /auth/me` happy path; duplicate email → 409; wrong password and unknown email → identical 401; missing/expired token → 401; response never contains password hash.

Tenant isolation (the critical suite):
- User B cannot read/update/delete user A's workspace, project, or task → **404** in every case (not 403, no data in body).
- Listing projects/tasks with another tenant's `workspaceId`/`projectId` → 404; listings never include other tenants' rows.
- Dashboard summary for a foreign workspace → 404.

RBAC:
- `viewer` can read, every mutation → 403. `member` cannot manage members → 403. `admin` can add members but cannot grant `owner`. Creator is `owner` of their workspace.

CRUD & validation:
- Project/task create-read-update-delete; invalid status/priority/title → 400; assignee outside workspace rejected; `workspaceId` cannot be changed via PATCH.

## Running

Use the scripts defined in root `package.json` (coordinator-owned) — typically:

```bash
pnpm test            # unit + e2e as wired
pnpm --filter @devpilot/database validate   # prisma validate (needs DATABASE_URL set, dummy value ok)
pnpm build           # web + api typecheck/build
```

If a script doesn't exist yet, say so in the status report instead of inventing a command. Tests must not require real secrets, network, or a production database; the in-memory repository exists precisely so API tests are hermetic. When Prisma repositories land (Phase 3), add an integration suite against a disposable Postgres (compose) and keep the in-memory suite for speed.

## Manual checklist (web)

Landing renders ar + en; RTL mirrors layout without overlap; register → login → dashboard shows the user's real workspace data; logout/expired token returns to login; empty states honest (no fake data); keyboard focus visible; mobile viewport usable.

# API documentation — DevPilot AI

Base URL (dev): `http://localhost:4000/api/v1` (`API_PORT`, default 4000). All bodies JSON. This documents the Phase 1/2 surface; the Prisma schema describes future domains that have **no endpoints yet**.

## Conventions

- **Auth:** `Authorization: Bearer <JWT>` (HS256, 15m) on everything except `GET /health`, `POST /auth/register`, `POST /auth/login`, `POST /auth/refresh`, `POST /auth/logout`.
- **Tenancy:** workspace-scoped endpoints resolve membership first. Non-member, unknown workspace, or entity from another tenant → `404`. Member with insufficient role → `403`.
- **RBAC:** roles `owner > admin > member > viewer`. `viewer` is read-only. Member management requires `admin`+; workspace deletion/transfer (future) requires `owner`.
- **Errors:** consistent envelope, e.g.
  ```json
  { "error": { "code": "not_found", "message": "workspace not found" } }
  ```
  Validation failures → `400` with field messages. Duplicate email/slug → `409`. Bad credentials → `401` (same message for unknown email and wrong password).
- **IDs** are opaque strings (uuid). Never parse them client-side. Persistence: PostgreSQL via Prisma when `DATABASE_URL` is set (`health.store = postgres-prisma`); in-memory otherwise (tests/dev only).
- Pagination/filtering beyond the query params below is not implemented yet; do not assume it.

## Endpoints

### Health

`GET /api/v1/health` — public. `200 { "status": "ok", ... }`. No auth, no tenant data; safe for uptime checks.

### Auth

| Endpoint | Auth | Body / notes | Success |
|---|---|---|---|
| `POST /api/v1/auth/register` | public | `{ name, email, password }` — password min length enforced server-side; email unique → `409` | `201 { user, token, refreshToken, sessionId }` |
| `POST /api/v1/auth/login` | public | `{ email, password }` — bad credentials → `401` | `201 { user, token, refreshToken, sessionId }` |
| `GET /api/v1/auth/me` | Bearer | — | `200 { user }`; invalid/expired token → `401` |
| `POST /api/v1/auth/refresh` | public | `{ refreshToken }` — rotates: old token is invalidated | `201 { user, token, refreshToken, sessionId }`; reuse of a rotated/revoked token → `401 refresh_token_reused` and the whole session family is revoked |
| `POST /api/v1/auth/logout` | public | `{ refreshToken }` | `201 { loggedOut: true }` (idempotent) |
| `POST /api/v1/auth/logout-all` | Bearer | — | `201 { loggedOut: true, revokedSessions }` |

`user` never contains `passwordHash`. Passwords hashed with argon2id (legacy scrypt hashes still verify). Access tokens expire after 15m; refresh tokens last 30d, are stored only as SHA-256 hashes, and rotate on every use.

### Workspaces

| Endpoint | Min role | Body / notes | Success |
|---|---|---|---|
| `POST /api/v1/workspaces` | authenticated | `{ name }` — creator becomes `owner`, slug auto-generated | `201 { workspace }` |
| `GET /api/v1/workspaces` | authenticated | only workspaces the caller belongs to | `200 { workspaces: [...] }` |
| `GET /api/v1/workspaces/:id` | member (viewer+) | non-member → `404` | `200 { workspace, members }` |
| `POST /api/v1/workspaces/:id/members` | admin | `{ email, role }` — `role ∈ owner/admin/member/viewer` (only `owner` may grant `owner`); unknown email → `404 user_not_found` (use invitations below); re-adding a member updates their role | `201 { member }` |

### Invitations & audit

| Endpoint | Min role | Body / notes | Success |
|---|---|---|---|
| `POST /api/v1/workspaces/:id/invitations` | admin | `{ email, role? }` role ∈ admin/member/viewer; expires in 7 days | `201 { invitation, inviteToken }` — raw token shown once to the inviter (no email delivery yet); only its hash is stored |
| `GET /api/v1/workspaces/:id/invitations` | admin | never includes token hashes | `200 { invitations: [...] }` |
| `DELETE /api/v1/workspaces/:id/invitations/:invitationId` | admin | revokes a pending invitation | `200 { revoked: true, id }` |
| `POST /api/v1/invitations/accept` | Bearer | `{ token }` — caller's email must match the invitation | `201 { workspace, role }`; wrong email → `403`, expired → `410`, already used/revoked → `409` |
| `GET /api/v1/audit?workspaceId=` | admin | latest 100 sensitive events (workspace/project/member/invitation changes) | `200 { audit: [...] }`; non-member → `404` |

### Projects

| Endpoint | Min role | Body / notes | Success |
|---|---|---|---|
| `GET /api/v1/projects?workspaceId=` | viewer | `workspaceId` required; non-member → `404` | `200 { projects: [...] }` |
| `POST /api/v1/projects` | member | `{ workspaceId, name, description?, status? }` | `201 { project }` |
| `GET /api/v1/projects/:id` | viewer (of its workspace) | other tenant → `404` | `200 { project }` |
| `PATCH /api/v1/projects/:id` | member | partial `{ name, description, status, ... }`; `workspaceId` is immutable | `200 { project }` |
| `DELETE /api/v1/projects/:id` | admin | hard delete in in-memory impl, cascades its tasks | `200 { deleted: true, id }` |

Project `status ∈ active | on_hold | completed | archived` (lowercase, as returned).

### Tasks

| Endpoint | Min role | Body / notes | Success |
|---|---|---|---|
| `GET /api/v1/tasks?projectId=` or `?workspaceId=` | viewer | one of the two required; optional filters `q` (title/description search), `status`, `priority`, `assigneeId`, `sprintId`, `milestoneId`, `labelId`, `overdue=1`; sorted by `position` | `200 { tasks: [...] }` |
| `POST /api/v1/tasks` | member | `{ projectId, title, description?, status?, priority?, assigneeId?, sprintId?, milestoneId?, dueDate?, labelIds?, position? }` — assignee must be a workspace member; sprint/milestone must belong to the project; labels to the workspace, else `400`. Assigning notifies the assignee | `201 { task }` |
| `GET /api/v1/tasks/:id` | viewer | other tenant → `404` | `200 { task }` |
| `PATCH /api/v1/tasks/:id` | member | partial update incl. `sprintId`, `milestoneId`, `dueDate`, `labelIds`, `position`; optional `version` — mismatch → `409 version_conflict`. Every update increments `version`. Status/assignee changes notify | `200 { task }` |
| `POST /api/v1/tasks/:id/move` | member | Kanban move `{ status, position, version }` — `version` required, stale → `409 version_conflict` (reload and retry) | `201 { task }` |
| `DELETE /api/v1/tasks/:id` | admin/owner (`task:delete`); member/viewer → `403` | cascades comments/dependencies | `200 { deleted: true, id }` |

Task `status ∈ todo | in_progress | in_review | done`; `priority ∈ low | medium | high | critical`. Task also carries `sprintId`, `milestoneId`, `dueDate` (ISO or null), `position` (fractional Kanban order), `version` (optimistic concurrency, starts at 1), `labelIds[]`.

### Sprints & milestones

| Endpoint | Min role | Body / notes | Success |
|---|---|---|---|
| `POST /api/v1/projects/:id/sprints` | member | `{ name, goal?, status?, startDate?, endDate? }`; `endDate < startDate` → `400` | `201 { sprint }` |
| `GET /api/v1/projects/:id/sprints` | viewer | each sprint includes `taskCount`, `doneCount` | `200 { sprints }` |
| `PATCH /api/v1/sprints/:id` | member | partial; other tenant → `404` | `200 { sprint }` |
| `DELETE /api/v1/sprints/:id` | admin | tasks are unlinked (`sprintId: null`), not deleted | `200 { deleted: true, id }` |
| `POST /api/v1/projects/:id/milestones` | member | `{ name, description?, status?, dueDate? }` | `201 { milestone }` |
| `GET /api/v1/projects/:id/milestones` | viewer | | `200 { milestones }` |
| `PATCH /api/v1/milestones/:id` | member | partial; other tenant → `404` | `200 { milestone }` |
| `DELETE /api/v1/milestones/:id` | admin | tasks are unlinked | `200 { deleted: true, id }` |

Sprint `status ∈ planned | active | completed | cancelled`; milestone `status ∈ open | completed | missed`.

### Labels

| Endpoint | Min role | Body / notes | Success |
|---|---|---|---|
| `POST /api/v1/workspaces/:id/labels` | member | `{ name, color? }` (`#RRGGBB`, default `#7025D9`); duplicate name in workspace → `409 label_exists` | `201 { label }` |
| `GET /api/v1/workspaces/:id/labels` | viewer | | `200 { labels }` |
| `PATCH /api/v1/labels/:id` | member | rename/recolor; duplicate → `409` | `200 { label }` |
| `DELETE /api/v1/labels/:id` | admin | removed from all tasks | `200 { deleted: true, id }` |

### Comments & dependencies

| Endpoint | Min role | Body / notes | Success |
|---|---|---|---|
| `POST /api/v1/tasks/:id/comments` | member (viewer → `403`) | `{ body }`; notifies assignee + creator (not the author) | `201 { comment }` with `authorName` |
| `GET /api/v1/tasks/:id/comments` | viewer | chronological | `200 { comments }` |
| `DELETE /api/comments/:id` | author, or workspace admin/owner | others → `403`; other tenant → `404` | `200 { deleted: true, id }` |
| `POST /api/v1/tasks/:id/dependencies` | member | `{ dependsOnId }` — self → `400`; duplicate → `409 dependency_exists`; cycle → `409 dependency_cycle`; target in another tenant → `404` | `201 { dependency }` |
| `GET /api/v1/tasks/:id/dependencies` | viewer | | `200 { dependencies }` |
| `DELETE /api/v1/tasks/:id/dependencies/:dependencyId` | member | | `200 { deleted: true, id }` |

### Notifications (in-app inbox)

Created on task assignment, task comments, and task status changes (recipients: assignee/creator, never the actor). Each user only ever sees their own inbox.

| Endpoint | Min role | Body / notes | Success |
|---|---|---|---|
| `GET /api/v1/notifications?workspaceId=&unread=1` | viewer | own notifications in that workspace, newest first | `200 { notifications, unreadCount }` |
| `POST /api/v1/notifications/:id/read` | owner of the notification | someone else's id → `404` | `201 { read: true, id }` |
| `POST /api/v1/notifications/read-all` | viewer | `{ workspaceId }` | `201 { read: true, updated }` |

Notification `type ∈ task_assigned | task_comment | task_status_changed | mention | invitation | system`.

### Dashboard

`GET /api/v1/dashboard/summary?workspaceId=` — viewer+. Non-member → `404`. Returns `{ summary: { workspaceId, projects: { total, active, completed }, tasks: { total, open, done, overdue, byStatus, byPriority }, members, projectProgress: [{ projectId, name, status, totalTasks, doneTasks, percent }], recentActivity: [...] } }`. `recentActivity` is the last 10 project/task/sprint/milestone audit events (member/invitation/auth audit remains admin-only via `GET /audit`).

## Security notes for clients

- Send the JWT only to the API origin; never log it. Treat `404` on tenant resources as "not found or no access" — do not retry with other IDs.
- Basic per-email auth rate limiting exists (30 attempts / 15 min → `429`). On `401`, clients should rotate via `/auth/refresh` once, then return to login if that fails.

## Phase 3 — source control (read-only)

| Endpoint | Role | Body / notes | Response |
|---|---|---|---|
| `POST /api/v1/workspaces/:id/integrations/github/import` | member+ (`repo:write`) | `{ owner, projectId? }` — imports that owner's public repos (no credentials; optional server `GITHUB_TOKEN`) | `201 { integration, repositories, imported }` |
| `POST /api/v1/workspaces/:id/integrations/gitlab/import` | member+ | `{ owner, projectId? }` — public projects of a GitLab user/group | `201 { integration, repositories, imported }` |
| `GET /api/v1/workspaces/:id/integrations` | viewer | — | `200 { integrations }` |
| `GET /api/v1/repositories?workspaceId=` | viewer | — | `200 { repositories }` |
| `GET /api/v1/repositories/:id` | viewer | detail + stats | `200 { repository, branches, commits, pullRequests, issues, releases, checkRuns, stats }` |
| `POST /api/v1/repositories/:id/sync` | member+ | re-fetch branches/commits/PRs/issues/releases/check-runs | `201 { repository, stats, synced }` |
| `PATCH /api/v1/repositories/:id` | member+ | `{ projectId }` (`null` unlinks) | `200 { repository }` |
| `DELETE /api/v1/repositories/:id` | member+ | removes the local mirror only, never the remote repo | `200 { deleted: true }` |
| `POST /api/v1/webhooks/github` | provider signature | `x-hub-signature-256` HMAC of raw body with `GITHUB_WEBHOOK_SECRET`; `x-github-delivery` idempotency | `201 { received, duplicate, processed }` |
| `POST /api/v1/webhooks/gitlab` | provider secret | `x-gitlab-token` equals `GITLAB_WEBHOOK_SECRET`; `x-gitlab-event-uuid` idempotency | `201 { received, duplicate, processed }` |

Task references: put `DP-<first-8-chars-of-task-id>` in a commit message to link it to that task; a merged PR/MR whose title/body references a task moves it to `done`. Upstream rate-limit exhaustion surfaces as `429 upstream_rate_limited`. No endpoint writes to GitHub/GitLab.

## Phase 4 — AI layer

Permissions: `ai:read` (viewer+), `ai:write` (member+), `ai:manage` (owner/admin, providers only). Non-members → `404` everywhere. Provider API keys are write-only: responses carry `hasKey` + `keyLast4`, never the key or its ciphertext. Storing a key requires server `AI_ENCRYPTION_KEY`, else `400 ai_encryption_not_configured`.

| Endpoint | Role | Body / notes | Response |
|---|---|---|---|
| `GET /api/v1/workspaces/:id/ai/providers` | viewer | — | `200 { providers, encryptionConfigured, usage: { monthTokens, monthCostUsd, byFeature } }` |
| `POST /api/v1/workspaces/:id/ai/providers` | owner/admin | `{ name, kind: openai\|anthropic\|gemini\|ollama\|openai-compatible, baseUrl?, apiKey?, models: { chat?, code_review?, project_manager?, embeddings? }, temperature?, maxTokens?, monthlyTokenLimit?, monthlyCostLimitUsd?, inputCostPer1k?, outputCostPer1k?, isActive? }` | `201 { provider }` |
| `PATCH /api/v1/ai/providers/:id` | owner/admin | partial; `apiKey` omitted/empty keeps the stored key, `null` clears it | `200 { provider }` |
| `DELETE /api/v1/ai/providers/:id` | owner/admin | — | `200 { deleted: true }` |
| `POST /api/v1/workspaces/:id/ai/code-reviews` | member+ | `{ title?, code, useAi? }` diff or source (max 200k chars); PR diffs are not stored by sync — paste the diff | `201 { review: { id, title, status, summary, aiUsed, aiError, findings: [{ source: static\|ai, severity, category, filePath, line, evidence, explanation, suggestion, confidence }] } }` |
| `GET /api/v1/workspaces/:id/ai/code-reviews` | viewer | — | `200 { reviews }` |
| `GET /api/v1/ai/code-reviews/:id` | viewer | — | `200 { review }` |
| `POST /api/v1/workspaces/:id/ai/project-drafts` | member+ | `{ description }` | `201 { draft: { id, status, plan, projectId } }`; no provider → `503 ai_not_configured` |
| `GET /api/v1/workspaces/:id/ai/project-drafts` | viewer | — | `200 { drafts }` |
| `POST /api/v1/ai/project-drafts/:id/approve` | member+ | creates the real project + tasks from the plan | `201 { draft, project, tasks }`; already decided → `409` |
| `POST /api/v1/ai/project-drafts/:id/discard` | member+ | — | `201 { draft }` |
| `POST /api/v1/workspaces/:id/ai/documents` | member+ | `{ title, content }` text/markdown (max 500k chars); PDF binary → `415` | `201 { document: { id, title, chunkCount, embeddingMethod: provider\|local-hash }, embeddingNote }` |
| `GET /api/v1/workspaces/:id/ai/documents` | viewer | — | `200 { documents }` |
| `DELETE /api/v1/ai/documents/:id` | member+ | deletes chunks with the document | `200 { deleted: true }` |
| `POST /api/v1/workspaces/:id/ai/knowledge/search` | viewer | `{ query, limit? }` | `201 { results: [{ documentId, documentTitle, chunkId, chunkIndex, content, score }], method }` |
| `POST /api/v1/workspaces/:id/ai/knowledge/ask` | member+ | `{ query }` | `201 { answer, mode: ai\|extractive, citations }` |
| `POST /api/v1/workspaces/:id/ai/conversations` | member+ | `{ title? }` | `201 { conversation }` |
| `GET /api/v1/workspaces/:id/ai/conversations` | viewer | own conversations only | `200 { conversations }` |
| `GET /api/v1/ai/conversations/:id` | owner of conversation | other users (even members) → `404` | `200 { conversation, messages }` |
| `POST /api/v1/ai/conversations/:id/messages` | member+ (owner) | `{ content }` | `201 { conversation, userMessage, assistantMessage }`; no provider → `503 ai_not_configured` |

Honesty rules: without a configured provider, drafts/chat return `503 ai_not_configured`; code review returns deterministic `source=static` findings with `aiUsed=false` and an `aiError` explaining why; knowledge search falls back to labelled `local-hash` embeddings and `mode=extractive` answers. Quota exhaustion → `429 ai_quota_exceeded` (checked before the provider call); provider failures → `502 ai_provider_error` / `429 ai_provider_rate_limited`. Usage (tokens, latency, estimated cost from configured per-1k prices) is recorded per call. Nothing from AI output is applied automatically.

## Phase 5 — security center + monitoring

Permissions: `security:read/write`, `monitor:read/write` (viewer read-only; non-members 404).

| Endpoint | Notes |
|---|---|
| `GET /workspaces/:id/security/summary` | open-by-severity, by-status, total scans, external-tool availability (import-only) |
| `POST /workspaces/:id/security/scans/dependencies` | `{content, filename?}` or `{repositoryId}` (imported public GitHub repo manifest); OSV-matched; `summary.osvError` set on OSV failure |
| `POST /workspaces/:id/security/scans/code` | `{files:[{path,content}]}` or `{content, filename?}`; deterministic static engine, evidence redacted |
| `POST /workspaces/:id/security/scans/import` | `{tool: semgrep\|trivy\|gitleaks\|zap, report}`; report imported + normalized, tool not executed |
| `GET /workspaces/:id/security/scans`, `GET /security/scans/:id` | list / detail with findings |
| `GET /security/scans/:id/sbom` | CycloneDX 1.5 JSON (dependency scans only) |
| `GET /workspaces/:id/security/findings?status=&severity=` | filtered findings |
| `PATCH /security/findings/:id` | `{status: open\|acknowledged\|resolved\|false_positive}` |
| `POST /security/findings/:id/task` | `{projectId}` → creates task, links finding (`409` if already linked) |
| `POST/GET /workspaces/:id/monitors` | create/list (list carries uptime %, avg response ms, open incident id) |
| `PATCH/DELETE /monitors/:id` | update (URL re-validated) / delete |
| `POST /monitors/:id/check` | run one check now → `{check, monitor}` |
| `GET /monitors/:id/checks` | recent check history |
| `GET /workspaces/:id/incidents` | incidents (open after 2 consecutive failures, auto-resolved on recovery) |
| `GET /status/:slug` | **public, no auth** — only monitors with `isPublic=true` |

Monitor URLs are SSRF-guarded (metadata always blocked; private ranges need
`MONITOR_ALLOW_PRIVATE=1` outside production). No scan proves a system safe.

## Phase 6 — CRM, client portal, billing, collaboration, automation, reports

Permissions: `crm:read/write`, `billing:read/write` (write = owner/admin),
`chat:read/write`, `automation:read/write` (write = owner/admin),
`reports:read`, `portal:read/write` (client role only has portal permissions).
Non-members and cross-tenant IDs return `404`; members lacking a permission
get `403`. Money totals are computed server-side (2dp); `taxRate` is a percent.

- CRM: `POST|GET /workspaces/:id/crm/clients`, `GET|PATCH|DELETE /crm/clients/:id`,
  `POST|GET /crm/clients/:id/contacts`, `DELETE /crm/contacts/:id`,
  `POST|GET /workspaces/:id/crm/leads`, `PATCH|DELETE /crm/leads/:id`,
  `POST|GET /workspaces/:id/crm/opportunities`, `PATCH|DELETE /crm/opportunities/:id`,
  `POST|GET /workspaces/:id/crm/proposals`, `GET|PATCH|DELETE /crm/proposals/:id`,
  `POST /crm/proposals/:id/accept` (creates linked project + issued invoice;
  re-accept `409`), `POST|GET /workspaces/:id/crm/follow-ups`,
  `PATCH|DELETE /crm/follow-ups/:id`, `GET /workspaces/:id/crm/report`.
- Client portal (role `client`, pinned to the client record whose `userId`
  matches; internal roles may preview with `?clientId=`):
  `GET /workspaces/:id/portal/projects`, `GET /portal/projects/:id`,
  `POST /portal/projects/:id/requests`, `POST /portal/milestones/:id/approve`,
  `GET /workspaces/:id/portal/invoices`. Only client-visible tasks are exposed.
- Billing: `GET|POST /workspaces/:id/billing/plans`, `PATCH|DELETE /billing/plans/:id`,
  `GET /workspaces/:id/billing/subscription` (plan + usage + limits),
  `POST /workspaces/:id/billing/subscribe|subscription/change|subscription/cancel`,
  `GET|POST /workspaces/:id/billing/coupons`, `DELETE /billing/coupons/:id`,
  `GET|POST /workspaces/:id/billing/invoices`, `GET|PATCH /billing/invoices/:id`,
  `POST /billing/invoices/:id/payments` (manual/offline payment recording),
  `GET /workspaces/:id/billing/payments`,
  `POST /workspaces/:id/billing/checkout` (Stripe hosted checkout; `503
  payment_not_configured` until `STRIPE_SECRET_KEY` is set; never accepts card data).
  Plan entitlements are enforced on project/member/monitor creation with
  `402 plan_limit_exceeded`.
- Stripe webhook: `POST /webhooks/stripe` (signature-verified with
  `STRIPE_WEBHOOK_SECRET`, idempotent by checkout session id; `503` unconfigured).
- Chat: `POST|GET /workspaces/:id/channels`, `POST /workspaces/:id/channels/direct`,
  `GET|PATCH|DELETE /channels/:id`, `POST /channels/:id/members`,
  `GET|POST /channels/:id/messages`, `PATCH|DELETE /messages/:id`,
  `POST /messages/:id/reactions`, `POST /messages/:id/pin`,
  `GET /workspaces/:id/chat/search?q=`,
  `GET /workspaces/:id/chat/stream` (SSE, Bearer auth; private/direct events
  only to channel members). No file attachments yet.
- Automation: `GET|POST /workspaces/:id/automations`,
  `GET /workspaces/:id/automations/templates`,
  `POST /workspaces/:id/automations/run-overdue`,
  `GET|PATCH|DELETE /automations/:id`, `GET /automations/:id/executions`.
  Triggers: `task.created`, `task.status_changed`, `task.overdue`,
  `security.critical_finding`, `monitor.incident`, `repo.pr_merged`,
  `crm.proposal_accepted`. Actions: `create_task`, `notify`,
  `set_task_priority`. Loop prevention: depth cap + 60s rule/entity dedupe.
- Reports: `GET /workspaces/:id/reports/summary?from&to&projectId`,
  `GET /workspaces/:id/reports/export?format=csv|json`.

## Phase 7 — Devices (mobile push registration)

Expo push-token registration for the mobile app. All endpoints require
`Authorization: Bearer <JWT>` (no token/invalid → `401`) and are scoped to
the caller's own account — there is no workspace/RBAC dimension. The raw
push token is **never returned** by any response (register/list omit it
entirely); treat it as a credential-like identifier and do not log it.

| Endpoint | Body / notes | Success |
|---|---|---|
| `POST /api/v1/devices` | `{ token, platform, deviceName? }` — `token` must be `ExponentPushToken[...]` or `ExpoPushToken[...]`; `platform ∈ ios \| android \| web` (lowercase, required); `deviceName` optional string ≤ 120 chars. Invalid shape/platform/name → `400 validation`. | `201 { device: { id, platform, deviceName, lastSeenAt, createdAt, updatedAt } }` |
| `GET /api/v1/devices` | caller's devices only, most recently seen first; no raw tokens | `200 { devices: [...] }` |
| `DELETE /api/v1/devices/:id` | own device only; another user's id (or unknown) → `404 not_found`, existence not leaked | `200 { deleted: true, id }` |

Semantics: registration is an **upsert keyed by the globally unique
token**. Re-registering the same token refreshes `platform`/`deviceName`/
`lastSeenAt` on the same device record (same `id`/`createdAt`, still
`201`). Registering a token that currently belongs to a **different user
transfers ownership** to the caller (shared device / account switch) — the
previous owner no longer sees or can delete it. Clients should register on
login/app start and `DELETE` on logout.

**Not implemented yet:** actually *sending* push notifications. This phase
only stores registrations (`PushDevice` table, migration
`20270101015000_phase7_push_devices`). Sending requires an EAS project with
APNs/FCM credentials configured, plus a server-side sender (Expo Push API)
with receipt/error handling (e.g. pruning `DeviceNotRegistered` tokens) —
none of that exists yet, so no push is delivered today.

## Platform / hardening (Phase 8)

- `GET /api/v1/health` — liveness (public, rate-limit exempt).
- `GET /api/v1/ready` — readiness; on Prisma it runs a real DB check and
  returns `503` when the database is unreachable; in-memory mode says so.
- Every response carries `x-request-id`; errors use the unified envelope
  without stack traces. Security headers (CSP `default-src 'none'`, frame
  denial, nosniff, referrer/permissions policies; HSTS when
  `HSTS_ENABLED=1`) are set on all API responses. Per-IP rate limiting
  (global + stricter auth bucket) returns `429` with `Retry-After`.
- Super Admin (`PLATFORM_ADMIN_EMAILS` allowlist; authenticated
  non-allowlisted users get `404`, unauthenticated `401`):
  `GET /api/v1/admin/summary`, `GET /api/v1/admin/workspaces`
  (metadata/counts only — no customer content),
  `GET|PUT|DELETE /api/v1/admin/feature-flags[/:key]`,
  `GET|PUT /api/v1/admin/maintenance` (when enabled, everything except
  health/ready/admin returns `503 maintenance`), `GET /api/v1/admin/audit`.
  All admin mutations are audit-logged.

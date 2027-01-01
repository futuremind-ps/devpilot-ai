# Architecture — DevPilot AI

## Shape: modular monolith (ADR-0001)

One NestJS API and one Next.js web app in a monorepo. Modules have explicit boundaries (auth, workspaces, projects, tasks, dashboard now; AI, integrations, billing, CRM later) so a module can be extracted into a service later without a rewrite. No microservices until scale or team size forces it.

```
Browser ──HTTPS──> apps/web (Next.js, SSR/CSR, ar/en RTL/LTR)
                      │  REST /api/v1, Bearer JWT
                      ▼
                   apps/api (NestJS)
                   ├─ Auth guard (JWT HS256) → RBAC guard → tenant check
                   ├─ Controllers → Services → Repository interfaces
                   │                              ├─ In-memory impl (dev/test ONLY, current)
                   │                              └─ Prisma impl (production target)
                   ▼
        PostgreSQL (+pgvector)   Redis (cache/queue, planned)   MinIO/S3 (files, planned)
```

## Tenancy

- A **workspace** is the tenant. Users join workspaces via `WorkspaceMember` with role `OWNER | ADMIN | MEMBER | VIEWER`.
- Every tenant-scoped entity carries `workspaceId` (see DATABASE_SCHEMA.md).
- Request flow for tenant endpoints: authenticate → resolve workspace → check membership → check role permission → query filtered by `workspaceId`.
- Non-member or unknown workspace/entity → **404**. `403` is reserved for members whose role is insufficient, so existence never leaks across tenants (ADR-0002).

## Auth

- Register/login with email + password. Passwords hashed with scrypt (`node:crypto`, per-user salt) as a temporary measure; argon2id is the pre-launch target.
- Access token: JWT HS256, short-lived, `sub` = user id. Secret from `JWT_SECRET` env, never in code.
- `GET /api/v1/auth/me` returns the current user from the token.
- Planned: refresh-token sessions (`Session` model), OAuth (`OAuthAccount`), email verification, password reset.

## Data layer

- Production: PostgreSQL via Prisma. Full model in `packages/database/prisma/schema.prisma` (identity, workspaces/RBAC, projects/tasks, integrations/repos/PRs, AI providers/conversations/reviews, knowledge base + document chunks, security scans, monitoring/incidents, channels/messages, CRM, invoicing, subscriptions/usage, automation, feature flags, support tickets).
- Current dev/test: in-memory repositories implementing the same interfaces, seeded per process, data lost on restart. This exists because no Docker/Postgres is available in the current environment — it is not a production path (ADR-0003).
- pgvector: `DocumentChunk.embedding` is `Json` in the schema so `prisma validate` passes without the extension; production migration adds `vector(1536)` via raw SQL (see schema header).

## Web

- Next.js App Router: landing, `/login`, `/register`, `/dashboard`.
- Talks to the API with `NEXT_PUBLIC_API_URL`; JWT stored client-side for the dev phase (revisit httpOnly cookies before launch — see SECURITY.md).
- i18n ar/en with `dir=rtl|ltr` switching; design tokens from DESIGN_SYSTEM.md.

## Cross-cutting (planned, in schema or plan)

Audit log on mutating actions, rate limiting, request IDs, structured logging, background jobs (Redis queue) for AI reviews/scans/webhooks, webhook signature verification + idempotency (`WebhookEvent.deliveryId`), usage metering for billing (`UsageRecord`, `AiUsageLog`), feature flags.

## Non-goals for this round

Production deployment, payments, real AI provider calls, GitHub integration sync, email sending. Schema/plan may describe them; code must not pretend they work.

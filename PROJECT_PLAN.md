# Project plan — DevPilot AI (FutureMind.ps)

Commercial AI multi-tenant SaaS. Arabic + English (RTL/LTR). No production deploy, paid resources, or GitHub push without owner approval at each gate.

## Phase 0 — Foundations ✅ (this round)

- Monorepo skeleton: `apps/web`, `apps/api`, `packages/shared`, `packages/database`.
- Documentation set: architecture, plan, schema, API, security, threat model, design system, deployment, testing, ADRs.
- Prisma production schema (full domain model) + `docker-compose.yml` for local Postgres/pgvector, Redis, MinIO.
- Design identity: `#7025D9 #852CF5 #101B3D #0B0F19 #111827 #B98AFF`, Inter / IBM Plex Sans Arabic.

## Phase 1 — Core API (in progress)

- NestJS API, REST `/api/v1`, JWT HS256 auth (register/login/me), scrypt password hashing (temporary).
- Workspaces + members, RBAC `owner/admin/member/viewer`, tenant isolation → 404 for non-members.
- Projects and tasks CRUD, dashboard summary.
- Persistence: in-memory repository behind interfaces (dev/test only, no Docker available). Prisma/Postgres is the production target.

## Phase 2 — Web app (in progress)

- Next.js landing, login, register, dashboard connected to the API.
- ar/en + RTL/LTR, design tokens, responsive layout.

## Phase 3 — Production data layer

- Run Postgres (docker-compose or managed), Prisma migrations, replace in-memory repositories with Prisma implementations behind the same interfaces.
- Refresh-token sessions, email verification, password reset, argon2id migration.
- Audit logging, rate limiting, structured logs, backups.

## Phase 4 — AI features

- AI providers/models (platform + BYOK), conversations, usage metering and quotas.
- AI code review on pull requests; knowledge base with document ingestion + pgvector search.

## Phase 5 — Integrations & collaboration

- GitHub/GitLab integrations, repositories/PR sync, signed idempotent webhooks.
- Channels/messages, notifications, teams, invitations by email.

## Phase 6 — Security, monitoring, automation

- Security scans and vulnerability tracking; API monitors and incidents.
- Automation workflows/executions; feature flags.

## Phase 7 — CRM & billing

- Clients, leads, opportunities, proposals, invoices.
- Subscription plans, checkout via a payment provider, usage-based limits. **Paid resources and live payments need explicit owner approval.**

## Phase 8 — Hardening & launch gate

- Threat-model review, dependency audit, load testing, accessibility (WCAG) pass, Arabic copy review.
- Deployment per DEPLOYMENT.md, only after owner approval. Commercial license terms finalized (currently pending; no open-source license).

## Scope discipline

Each phase ships only what its tests prove. `IMPLEMENTATION_STATUS.md` is the source of truth for what actually works; this plan is intent, not evidence.

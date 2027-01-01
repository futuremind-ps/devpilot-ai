# DevPilot AI — FutureMind.ps

منصة SaaS متعددة المستأجرين (multi-tenant) مدعومة بالذكاء الاصطناعي لإدارة المشاريع والمهام ومراجعة الكود، بواجهة عربية/إنجليزية كاملة (RTL/LTR).

DevPilot AI is an AI-powered, multi-tenant SaaS platform for project and task management, AI code review, knowledge bases, monitoring, CRM, and automation — Arabic-first with full English support.

> **Status:** Phase 0 (foundations) complete; Phase 1/2 in progress. The API currently runs on an in-memory repository behind interfaces for dev/test only. PostgreSQL + Prisma is the production target. Not deployed, not production-ready. See [IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md).
>
> **License:** Commercial, proprietary — licensing terms pending. No open-source license is granted. All rights reserved by FutureMind Technologies.

## Stack

| Layer | Technology |
|---|---|
| Web | Next.js (App Router), TypeScript, CSS design tokens (Tailwind/shadcn planned) |
| API | NestJS, TypeScript, REST under `/api/v1` |
| Database | PostgreSQL + Prisma (`packages/database`), pgvector planned |
| Cache / queue | Redis (planned, in `docker-compose.yml`) |
| Object storage | MinIO / S3-compatible (planned) |
| Auth | JWT HS256 (15m) + rotating refresh tokens, argon2id password hashing |
| Fonts | Inter (Latin), IBM Plex Sans Arabic (Arabic) |
| Identity | `#7025D9` `#852CF5` `#101B3D` `#0B0F19` `#111827` `#B98AFF` |

## Repository layout

```
apps/web            Next.js — landing, login, register, dashboard
apps/api            NestJS — REST API (/api/v1)
packages/shared     Shared types/constants (owned by coordinator)
packages/database   Prisma schema for PostgreSQL (production model)
docs/adr            Architecture decision records
```

## Quick start (dev)

Prerequisites: Node.js 20+ and npm. This environment has no `corepack`/`pnpm` in PATH, so the monorepo uses **npm workspaces** (`turbo.json` is present for when Turborepo/pnpm are adopted).

```bash
npm install
npm run build -w @devpilot/shared
npm run dev:api   # terminal 1 — API on http://localhost:4000
npm run dev:web   # terminal 2 — web on http://localhost:3000
npm test          # API test suite (auth, RBAC, tenant isolation, CRUD)
```

The API serves `GET /api/v1/health`. The web app talks to the API via `NEXT_PUBLIC_API_URL` (see `.env.example`).

Optional local infrastructure (Postgres+pgvector, Redis, MinIO) is defined in `docker-compose.yml` for when Docker is available; the current dev/test API does not require it.

## Documentation

- [ARCHITECTURE.md](ARCHITECTURE.md) — system design, tenancy, module boundaries
- [PROJECT_PLAN.md](PROJECT_PLAN.md) — phases and scope
- [DATABASE_SCHEMA.md](DATABASE_SCHEMA.md) — ERD and tenant isolation in data
- [API_DOCUMENTATION.md](API_DOCUMENTATION.md) — REST endpoints, auth, RBAC, errors
- [SECURITY.md](SECURITY.md) · [THREAT_MODEL.md](THREAT_MODEL.md)
- [DESIGN_SYSTEM.md](DESIGN_SYSTEM.md) — colors, type, RTL/LTR rules
- [DEPLOYMENT.md](DEPLOYMENT.md) · [TESTING.md](TESTING.md)
- [IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md) — honest phase status
- [CONTRIBUTING.md](CONTRIBUTING.md) · [CHANGELOG.md](CHANGELOG.md)
- ADRs: [0001 modular monolith](docs/adr/0001-modular-monolith.md), [0002 tenant isolation](docs/adr/0002-tenant-isolation.md), [0003 in-memory dev repository](docs/adr/0003-in-memory-dev-repository.md)

## Guardrails

- No production deployment, paid resources, or GitHub push without explicit owner approval.
- No real secrets in the repo. `.env.example` contains placeholders only.
- Tenant isolation is a security boundary: non-members get `404`, never data or existence hints.

# ADR-0001: Modular monolith (NestJS API + Next.js web)

- Status: Accepted
- Date: 2027-01-01

## Context

DevPilot AI is a multi-tenant SaaS with many future domains (projects/tasks, AI review, knowledge base, integrations, monitoring, CRM, billing, automation) but a small team and no production traffic yet. Microservices would add deployment, networking, and distributed-transaction costs before any scaling need exists, and would slow the Arabic/English product iteration that matters now.

## Decision

Build a **modular monolith**: one NestJS API (`apps/api`, REST `/api/v1`) and one Next.js web app (`apps/web`) in a monorepo with `packages/shared` and `packages/database` (Prisma). Each domain is a Nest module with its own controllers/services/repository interfaces; modules communicate through service interfaces, not by reaching into each other's tables/repositories. Shared types live in `packages/shared`.

## Consequences

- One deployable API, one database, transactions stay local; tenant isolation enforced in one place (guards + `workspaceId` filters).
- Module boundaries must be disciplined from day one, or extraction later becomes a rewrite. Cross-module data access goes through the owning module's service.
- Scaling is vertical / multi-instance behind a load balancer first; background work (AI reviews, scans, webhooks) moves to a Redis-backed queue before any service split.
- Revisit when a module has clearly different scaling, compliance, or team-ownership needs — then extract that module behind the same API contracts.

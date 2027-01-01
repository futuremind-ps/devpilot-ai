# ADR-0003: In-memory repository for dev/test (temporary)

- Status: Accepted (temporary — supersede when Phase 3 lands)
- Date: 2027-01-01

## Context

Phase 1/2 must deliver a working API (auth, workspaces, projects, tasks, RBAC, tenant isolation) and a connected web app, but the current environment has **no Docker and no PostgreSQL** available. Blocking all API/web work on infrastructure would stall the product; faking persistence in controllers would poison the codebase.

## Decision

- Services depend on **repository interfaces**, never on a concrete store.
- The current implementation is **in-memory** (process-local maps), used for dev and tests only. Data is lost on restart; there is exactly one process; no concurrency or durability guarantees.
- The production target remains **PostgreSQL + Prisma**; the full schema already exists in `packages/database/prisma/schema.prisma` and defines the vocabulary (enums, `workspaceId` scoping, soft delete) the in-memory implementation mirrors for its subset (users, workspaces, members, projects, tasks).
- Related temporary choice: password hashing uses **scrypt from `node:crypto`** (no native dependency) instead of argon2; migrate to argon2id before launch.
- JWT HS256 auth is real and carries over unchanged.

## Consequences

- API e2e tests are hermetic and fast; web development is unblocked.
- Nothing built on in-memory behavior (ordering, ID format, error timing) may be treated as a contract. IDs are opaque.
- **Never** deploy this configuration for real users, and never describe it as production persistence in docs, demos, or status reports.
- Phase 3 exit criteria: Prisma repositories implement the same interfaces, migrations run against compose/managed Postgres, the e2e suite passes against Postgres, and this ADR is marked superseded.

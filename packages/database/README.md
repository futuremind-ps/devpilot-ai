# @devpilot/database

Production data model for DevPilot AI: Prisma schema (`prisma/schema.prisma`) targeting **PostgreSQL + pgvector**.

The Phase 1/2 API currently runs on an in-memory repository behind interfaces (dev/test only, ADR-0003). This package is the production target that replaces it in Phase 3 — the schema already covers the full domain and tenant-scopes every tenant model with `workspaceId` + indexes. See `../../DATABASE_SCHEMA.md` for the ERD and isolation rules.

## Usage

Requires `DATABASE_URL` in the environment (a dummy value is enough for `validate`; see root `.env.example`). Dependencies are installed by the workspace coordinator — do not install ad hoc.

```bash
pnpm --filter @devpilot/database validate   # prisma validate
pnpm --filter @devpilot/database format     # prisma format
pnpm --filter @devpilot/database generate   # generate Prisma Client
pnpm --filter @devpilot/database migrate    # create/apply dev migrations (needs real Postgres)
```

Local Postgres with pgvector: `docker compose up -d postgres` from the repo root (dev placeholder credentials only).

## Notes

- No migrations exist yet; the first migration is a Phase 3 task, reviewed as SQL before applying anywhere shared.
- `DocumentChunk.embedding` is `Json?` so `validate` passes without the vector extension. Production migration adds `vector(1536)` via raw SQL — see the schema header comment. Never run similarity search on the Json column.
- Never edit an applied migration; never `migrate reset` against shared/production data.

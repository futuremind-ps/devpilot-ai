# Contributing — DevPilot AI

DevPilot AI is a commercial, proprietary product of FutureMind Technologies (FutureMind.ps). Licensing terms are pending; no open-source license applies, and contributions are accepted only from authorized team members/agents. AI agents must also follow [AGENTS.md](AGENTS.md).

## Workflow

1. Work from the current phase scope in [PROJECT_PLAN.md](PROJECT_PLAN.md); check [IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md) for what already works.
2. Branch per change (`feat/...`, `fix/...`, `docs/...`). Small, scoped commits; conventional commit messages.
3. Respect parallel-work file ownership: don't edit paths another task owns (e.g. `apps/`, `packages/shared`, root `package.json`) unless your task says so.
4. No production deploy, paid resources, or GitHub push without explicit owner approval.

## Code standards

- TypeScript strict. Validate input at API boundaries; authorization (auth + RBAC + tenant membership) on every endpoint; tenant queries always filtered by `workspaceId`; non-members get 404.
- No secrets in code, tests, fixtures, or docs. `.env.example` placeholders only; keep `.env` out of git.
- UI strings through i18n (ar/en); logical CSS properties for RTL; design tokens only, no hard-coded brand hex (DESIGN_SYSTEM.md).
- Prisma schema changes: keep relations bidirectional, tenant models carry `workspaceId` + index, run `prisma validate`/`format` in `packages/database`.

## Definition of done

- Relevant tests pass (see TESTING.md) — including cross-tenant 404 and viewer-403 cases for new endpoints.
- Typecheck/lint/build clean for touched packages.
- Docs updated in the same change when behavior, endpoints, or schema change; CHANGELOG entry under Unreleased; IMPLEMENTATION_STATUS updated with the actual commands run and their results.
- Report honestly: failing or unrun checks are stated as such, never rounded up to "done".

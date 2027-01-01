# AGENTS.md — working rules for AI agents and contributors

Applies to the whole `devpilot-ai` repo. Human contributors: see also [CONTRIBUTING.md](CONTRIBUTING.md).

## Product context

DevPilot AI (FutureMind.ps): AI multi-tenant SaaS. Next.js web, NestJS API, PostgreSQL/Prisma production target. Arabic + English, RTL/LTR. Identity: `#7025D9 #852CF5 #101B3D #0B0F19 #111827 #B98AFF`; fonts Inter + IBM Plex Sans Arabic.

Current round: Phase 6 business + collaboration (CRM, client portal with `client` role, billing/subscriptions with entitlements + manual payments + Stripe hosted checkout behind env keys — 503 until configured, chat channels/DMs/SSE, automation rules, reports/CSV) on top of Phase 5 security center + monitoring (OSV dependency scans + CycloneDX SBOM, static code/secret scans, Semgrep/Trivy/Gitleaks/ZAP report import only — binaries not bundled/executed, finding lifecycle→tasks, API monitors with scheduled checks/incidents/public status page behind an SSRF guard; `MONITOR_ALLOW_PRIVATE=1` is dev-only and metadata is always blocked) on top of Phase 4 AI layer (per-workspace providers with AES-256-GCM keys via `AI_ENCRYPTION_KEY`, OpenAI/Anthropic/Gemini/Ollama/compatible clients, static+AI code review, project-manager drafts, RAG knowledge base, assistant chat) on top of Phase 0–3. No real AI keys yet: unconfigured features return `503 ai_not_configured` or clearly labelled static/local-hash/extractive fallbacks — never fake AI output. No GitHub App registered yet; public repos import by owner, private need operator env token. API runs on **PostgreSQL/Prisma when `DATABASE_URL` is set**; in-memory repository is dev/test only. Argon2id passwords (legacy scrypt verifies), JWT HS256 access (15m) + rotating refresh tokens with reuse detection, invitations, audit log, workspaces/projects/tasks CRUD, RBAC `owner/admin/member/viewer`, tenant isolation returns **404** for non-members. Web: landing/login/register/dashboard with refresh rotation and invitation UI.

## Hard rules

1. **No production deploy, no paid resources, no GitHub push** without explicit owner approval.
2. **No real secrets** in code, docs, commits, or logs. `.env.example` placeholders only. Never print or commit `.env`.
3. **No open-source license.** Commercial/proprietary, terms pending. Do not add a `LICENSE` file or license headers granting rights.
4. **Tenant isolation is non-negotiable.** Every tenant-scoped query is filtered by `workspaceId` after a membership check. Non-members and cross-tenant IDs return `404`, not `403`, and never leak existence.
5. **RBAC on every mutating endpoint.** `viewer` is read-only. Only `owner`/`admin` manage members; only `owner` transfers/deletes a workspace (when implemented).
6. **In-memory is dev/test only.** Never present it as production persistence, never add production features that depend on process memory, and keep it behind repository interfaces so Prisma can replace it (ADR-0003).
7. **Don't invent results.** Test/build status goes in `IMPLEMENTATION_STATUS.md` only from actual runs, with the command named.
8. **Respect file ownership in parallel work.** If a task scopes you to certain paths, do not edit outside them (e.g. docs/schema work must not touch `apps/`, `packages/shared`, or root `package.json`).

## Conventions

- TypeScript strict; no `any` without a comment explaining why.
- API: REST under `/api/v1`, JSON, consistent error envelope (see API_DOCUMENTATION.md). Validate all input at the boundary (DTOs); never trust client-supplied `workspaceId`/`role` without membership checks.
- Passwords: argon2id (`@node-rs/argon2`, OWASP params); legacy scrypt hashes still verify. Refresh/invitation tokens stored only as SHA-256 hashes; raw tokens returned once to their owner.
- DB: Prisma schema in `packages/database/prisma/schema.prisma` is the production model. Tenant models carry `workspaceId` + `@@index([workspaceId])`. Soft delete (`deletedAt`) where recovery/audit matters.
- UI: all strings through i18n (ar/en), logical CSS properties (`margin-inline-start`, `text-align: start`) so RTL works without overrides. No hard-coded colors — use design tokens (DESIGN_SYSTEM.md).
- Commits: conventional commits (`feat:`, `fix:`, `docs:`, `chore:`), small and scoped.

## Before claiming done

- Run the relevant tests/typecheck/build and report the actual output.
- Update `IMPLEMENTATION_STATUS.md` and `CHANGELOG.md` when behavior or scope changes.
- If a doc and the code disagree, fix the doc in the same change.

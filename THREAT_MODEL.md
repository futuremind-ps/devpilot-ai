# Threat model — DevPilot AI

Scope: web (Next.js), API (NestJS), PostgreSQL (production target), future Redis/MinIO, AI providers, GitHub-type integrations. Method: STRIDE-lite per surface, reviewed each phase.

## Assets

User credentials and sessions; workspace (tenant) data — projects, tasks, code-review findings, documents; integration/AI provider credentials; billing/usage records; platform availability and reputation.

## Actors

Anonymous internet attacker; malicious or curious authenticated user of another tenant; compromised member account; malicious workspace admin; compromised third-party integration/webhook sender; insider with repo access (no prod access by default).

## Key threats and mitigations

| # | Threat | Mitigation (status) |
|---|---|---|
| T1 | Cross-tenant data access via guessed/enumerated IDs (IDOR) | Membership check + `workspaceId` filter on every tenant query; 404 for non-members; opaque cuid IDs. **Implemented in Phase 1 design; must be test-covered per endpoint.** |
| T2 | Privilege escalation (viewer/member acting as admin/owner) | RBAC guard per endpoint; role changes admin+ only; `owner` not grantable via member endpoint. Implemented; audit-log role changes (planned). |
| T3 | Credential stuffing / brute force on login | scrypt hashing now, argon2id pre-launch; generic 401 message. Rate limiting + lockout **planned — gap**. |
| T4 | Token theft (XSS, logs, client storage) | Short-lived JWT; never log tokens; CSP + httpOnly cookie evaluation pre-launch. **Partial — gap.** |
| T5 | SQL injection / ORM misuse | Prisma parameterized queries; no raw SQL except reviewed pgvector migration; validate DTOs. By design. |
| T6 | XSS via task titles, comments, AI output, documents | Framework escaping; sanitize any rendered HTML/Markdown; treat AI output as untrusted text. Web must not use `dangerouslySetInnerHTML` on user/AI content unsanitized. |
| T7 | SSRF via API monitors, webhooks, document URL import (future) | Allowlist schemes, block private/metadata IP ranges, timeouts, no redirect-to-private. Required before those features ship. |
| T8 | Webhook forgery/replay (future integrations) | Verify provider signatures, store `deliveryId` unique for idempotency, timestamp tolerance. Schema ready; not wired. |
| T9 | AI prompt injection via documents/repos leaking other-tenant data | Retrieval always filtered by `workspaceId`; provider keys per workspace (BYOK) encrypted; no cross-tenant context assembly. Required design constraint for Phase 4. |
| T10 | Secret leakage in repo/logs/errors | `.env` gitignored, placeholders in `.env.example`, secret scanning (planned), error envelope without internals/stack traces. |
| T11 | DoS / resource abuse (AI cost, uploads, automation loops) | Usage metering + plan quotas (`UsageRecord`, `AiUsageLog`), upload size/type limits, execution timeouts. Planned with those features. |
| T12 | Malicious admin exfiltrating workspace data | Audit log, least-privilege roles, export controls. Partially planned; accepted residual risk for workspace owners. |
| T13 | Supply-chain compromise (npm, images) | Lockfile committed, dependency audit in CI (planned), pinned Docker image tags, minimal base images. |

## Trust boundaries

Browser ↔ API (untrusted client; all authorization server-side) · API ↔ DB (only API holds credentials) · API ↔ AI/integration providers (workspace data leaves only under workspace config) · webhook senders → API (unauthenticated until signature verified).

## Out of scope (for now)

Physical/hosting-provider attacks, nation-state actors, side channels. Revisit at Phase 8 hardening with a fresh review before launch.

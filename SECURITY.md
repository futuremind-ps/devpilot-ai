# Security — DevPilot AI

Commercial SaaS handling other teams' projects and code: security is a feature, not a phase. This file states current controls honestly and the pre-launch bar. Threats: [THREAT_MODEL.md](THREAT_MODEL.md).

## Current controls (Phase 1/2)

- Passwords: argon2id (`@node-rs/argon2`, m=19MiB t=2 p=1); legacy scrypt hashes still verify. Refresh tokens rotate with reuse detection (family revocation); only SHA-256 hashes stored.
- Auth tokens: JWT HS256, secret from `JWT_SECRET` env only, short expiry. No secrets in repo; `.env.example` placeholders only.
- Tenant isolation: membership check before every tenant query, `workspaceId` filter on all tenant data, `404` for non-members/cross-tenant IDs (no existence leak). RBAC `owner/admin/member/viewer`; viewer read-only; member management admin+.
- Input validation at DTO boundary; unknown fields rejected/stripped; client-supplied role/workspace never trusted without checks.
- API responses never include password hashes, token hashes, or `*Enc` credential fields.

## Source control (Phase 3)

- Sync is **read-only**: the API only issues GET requests to GitHub/GitLab; no merge/push/delete of remote repositories exists in code.
- Public repos import by owner name unauthenticated. Optional `GITHUB_TOKEN`/`GITLAB_TOKEN` are server env only — never accepted from clients, never returned by the API.
- Webhooks verify `x-hub-signature-256` HMAC (GitHub) or `x-gitlab-token` (GitLab) with constant-time comparison and deduplicate by delivery id per workspace; without a configured secret they return `503`.
- Private-repo production path is a GitHub App (read-only permissions, installation tokens) — **not implemented**: DevPilot has no registered GitHub App yet. Required env documented in `.env.example`.
- Webhook payloads are treated as untrusted data: only known fields are mapped, task references (`DP-<prefix>`) resolve only inside the importing workspace.

## Security center + monitoring (Phase 5)

- Dependency findings come from OSV at scan time; an OSV/network failure is stored as `summary.osvError` and must never be read as "no vulnerabilities". Code/secret scans use the deterministic static engine (pattern-based; not a full SAST). Semgrep/Trivy/Gitleaks/ZAP are **not bundled or executed** — only their JSON reports are imported and normalized, with secret values redacted on import.
- Only scan systems/code you are authorized to test. A clean scan is not proof of safety.
- Monitors fetch owner-configured URLs through an SSRF guard: http/https only, embedded credentials rejected, cloud metadata (169.254.169.254, fd00:ec2::254, metadata.google.internal, …) always blocked, private/reserved ranges blocked unless `MONITOR_ALLOW_PRIVATE=1` is set outside production, all DNS answers checked, each redirect hop re-validated, response body capped at 256KB for keyword checks, per-monitor timeout. Residual risk: DNS-rebinding TOCTOU between resolution check and connect is not fully eliminated in-process; production should also egress-filter monitor traffic.
- The public status page exposes only monitors explicitly marked public (name/status/uptime), never URLs or check errors.

## Known gaps (must close before any production launch)

1. In-memory persistence (dev/test only) — no durability, no backups, single process.
2. No refresh-token rotation/revocation, email verification, password reset, MFA, or OAuth yet (schema models exist).
3. JWT stored client-side by the web app in dev — evaluate httpOnly, Secure, SameSite cookies + CSRF defenses before launch.
4. Rate limiting / brute-force protection on auth endpoints; account lockout or CAPTCHA policy.
5. Audit logging on mutating/sensitive actions (`AuditLog` model ready, not wired).
6. Encryption at rest for integration/AI/OAuth credentials (`*Enc` fields) with managed keys; TLS everywhere; security headers (CSP, HSTS) on web/API.
7. Dependency and container scanning in CI; secret scanning on the repo.
8. ~~Webhook signature verification~~ Done in Phase 3 (HMAC/token + delivery-id idempotency); still needs a public HTTPS endpoint + operator-configured secrets before going live.

## Rules for contributors/agents

- Never commit `.env`, keys, tokens, or real customer data — including in tests/fixtures/screenshots. Use clearly fake data.
- Never weaken tenant checks for convenience ("just fetch by id"). Every tenant query carries `workspaceId`.
- New endpoints: auth guard + RBAC + tenant check + validation + tests for cross-tenant access (expect 404) and viewer mutation (expect 403).
- Report suspected vulnerabilities privately to the owner (FutureMind.ps); do not open public issues with exploit details. No bug-bounty program exists yet — do not promise one.

## Data handling

- Minimize personal data; soft-delete where recovery matters, hard-delete on verified erasure requests (process to be defined pre-launch, incl. backups and logs).
- AI features (Phase 4): workspace data is sent to a provider only under that workspace's own configuration (owner/admin-managed). Provider API keys are AES-256-GCM encrypted at rest with the server `AI_ENCRYPTION_KEY`, refused when that key is unset, and never returned by the API (only `hasKey` + last 4). Usage is logged (`AiUsageLog`: feature, tokens, latency, estimated cost) without prompt contents. Untrusted content (code, documents, descriptions) is delimited as data under an explicit system rule; outputs and finding evidence are secret-redacted. Provider base URLs pass an SSRF guard (metadata endpoints always blocked; private targets only for Ollama outside production). AI output is never auto-applied — project drafts need human approval, code-review suggestions are advisory.

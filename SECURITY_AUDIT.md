# Security audit — DevPilot AI (Phase 9, final)

Date: 2027-01-01, end of Phase 9. Scope: code/config inspection + recorded
Phase 9 evidence (`docs/phase9-*.md`, PHASE_9_PROGRESS.md). **No penetration
test, no external scan, no DAST against a running deployment was performed.**
Companions: THREAT_MODEL.md, SECURITY.md, REQUIREMENTS_AUDIT.md.
Frameworks: OWASP Top 10 (2021), ASVS 4.0 (indicative, not a formal
assessment). This replaces the start-of-Phase-9 snapshot; findings SEC-01…
SEC-06 largely closed in code during Phase 9, with production/live
verification still outstanding as noted per finding.

## What is strong (verified evidence)

- Argon2id passwords (legacy scrypt verifies); refresh/invitation/auth
  tokens stored only as SHA-256 hashes, shown once; refresh rotation with
  reuse detection revoking the family.
- **Auth completed in code (Phase 9)**: email verification + password
  reset (uniform reset response, single-use, session revocation), TOTP
  MFA (RFC 6238, AES-256-GCM secret) + recovery codes, progressive
  per-account lockout, login history + suspicious-login audit/notification,
  session list/revoke API, HttpOnly refresh cookie + CSRF double-submit
  for web (access token memory-only; Bearer unchanged for mobile),
  OAuth Google/GitHub/Microsoft (PKCE+state, env-gated 503, mock-verified).
  Passkeys remain partial (schema + 501).
- Tenant isolation app-layer (membership + `workspaceId`, non-member 404,
  RBAC owner/admin/member/viewer/client) **plus database RLS**: 107
  default-deny policies, ENABLE+FORCE on 77 tables, non-owner
  `devpilot_app` role; direct-SQL cross-tenant read/write blocked in
  7/7 real-Postgres tests. Caveats below (bypass lane, prod wiring).
- **Web nonce CSP**: `script-src 'self' 'nonce-…' 'strict-dynamic'`, no
  `unsafe-inline`/prod `unsafe-eval`, verified by curl + scripted check
  over 10 routes. Residual `style-src-attr 'unsafe-inline'`.
- AI provider keys AES-256-GCM, never returned, refusal without
  `AI_ENCRYPTION_KEY`. Email/GitHub/push secrets env-only, explicit
  `*_not_configured` 503s, delivery log metadata-only (no bodies/links).
- Hardening: API CSP `default-src 'none'`, headers, no X-Powered-By,
  CORS `*` rejected in prod, rate limits, body limits, prod env
  fail-fast, error envelope without stacks, request ids, JSON logs.
- Webhook signatures (GitHub HMAC incl. App replay guard, GitLab token,
  Stripe) + idempotency. SSRF guard on monitors/AI URLs, metadata
  always blocked. RAG ingestion redacts secrets, wraps untrusted
  content, tenant-filters before scoring.
- Dependency posture: OSV 750 packages 8→0 advisories; secret grep
  clean. CI scanner jobs defined (gitleaks/Semgrep/Trivy) — never run.
- Super Admin: allowlist, non-admin 404 (API + UI), metadata-only,
  audited; admin UI shows no data to non-admins, no fake data.
- No card data accepted/stored; push tokens never returned.

## OWASP Top 10 (2021) assessment (final)

### A01 Broken Access Control — PARTIAL (medium, improved)
RLS defense-in-depth now exists and is proven on real Postgres, but:
service does not yet bind tenant context per request, by-id paths use
the bypass fallback, `RLS_REQUIRE_CONTEXT=1` not yet enabled, and prod
must connect as `devpilot_app` (RLS silently does nothing as owner).
Anyone with the app-role credential can set the bypass flag — RLS here
stops application query mistakes, not credential leakage. Single
211-route controller; authorization is per-service convention; no
per-object authz matrix for every endpoint.

### A02 Cryptographic Failures — PARTIAL (medium-low, improved)
Web tokens out of localStorage (HttpOnly cookie + memory-only access).
Remaining: JWT HS256 single shared secret, no rotation/`kid`; GitHub
App private key via env (prefer secret manager/mounted file); backup
encryption is symmetric passphrase (age/gpg preferable); no field-level
encryption for CRM/chat; host disk/DB encryption unprovisioned.

### A03 Injection — PARTIAL (medium-low)
Prisma parameterized queries; prompt-injection mitigations + fixtures.
Remaining: hand-rolled validation (no schema library), CSV formula
injection untested, new PDF/DOCX parser surface (zip-bomb guards and
warnings exist; parsers are basic/zero-dependency — treat as untrusted
input path), AI prompt injection mitigated not solved.

### A04 Insecure Design — PARTIAL (medium-low, improved)
Verification/reset/MFA/lockout/sessions now exist. Remaining: no
CAPTCHA (distributed credential stuffing bounded by lockout+rate limit
only), passkeys incomplete, no per-workspace abuse limits on expensive
AI/scan endpoints beyond AI quotas, account deletion absent (also a
store/compliance issue), invitation acceptance runs on RLS bypass lane.

### A05 Security Misconfiguration — PARTIAL (medium)
Nonce CSP landed; prod env fail-fast. Remaining: Docker/compose/nginx
**never executed** (first-boot misconfiguration unknown; compose
`:latest` tags, whole-env-file exposure, Redis password on command
line — docs/phase9-infra.md findings 1–10); `style-src-attr
'unsafe-inline'`; middleware needs `NEXT_PUBLIC_API_URL` at runtime or
connect-src falls back to localhost; no `upgrade-insecure-requests`
until HTTPS-only; dev compose ports/passwords must never reach prod.

### A06 Vulnerable and Outdated Components — GOOD (low, monitored)
OSV 0 findings; in-product scanning. Gaps: CI audit/scanner gates
unproven (never run), no Dependabot config, base images unpinned by
digest, scanner binaries import-only in product.

### A07 Identification and Authentication Failures — PARTIAL (medium, was WEAK/high)
The Phase 9 auth batch closed the code gaps (verification, reset, MFA,
lockout, login history, sessions, cookie transport, OAuth code).
Remaining: OAuth never verified against real providers, passkeys 501,
no CAPTCHA, session-management UI missing, absolute session lifetime
policy undocumented, email delivery live-unverified (reset/verification
depend on a real provider + SPF/DKIM/DMARC).

### A08 Software and Data Integrity Failures — PARTIAL (medium-low)
Webhook signatures/idempotency/replay guard, SBOM, lockfiles, CI
least-privilege, staging deploy hard-disabled with pinned-tag checks.
Gaps: CI never run, no signed images/commits, branch protection
documented but not applied, Prisma engines hand-downloaded during dev
(CI/prod must install from official registry only).

### A09 Security Logging and Monitoring Failures — PARTIAL (medium)
Audit logs (workspace/admin/auth), login/suspicious-login events, email
delivery log, JSON logs + request id, monitors/incidents. Gaps: no
Sentry/log aggregation/alerting (nobody is paged), no uptime check on
the product itself, audit retention/tamper-evidence undefined.

### A10 SSRF — GOOD (low)
Monitor + AI base-URL guards tested, metadata always blocked, private
AI baseUrl rejected in prod except Ollama; test-connection probe behind
the same guard. Residual: DNS-rebinding TOCTOU and redirect behaviour
not explicitly tested.

## ASVS-oriented gap list (selected, final)

| ASVS area | Gap | Priority |
|---|---|---|
| V2 Authentication | OAuth live verification, passkeys ceremony, CAPTCHA decision | P1 |
| V3 Session management | Session UI, absolute lifetime policy | P2 |
| V4 Access control | RLS service binding + strict mode + prod role; declarative authz; endpoint authz matrix | P0 (prod wiring) |
| V5 Validation | Schema validation library; CSV formula injection; parser upload hardening | P1 |
| V7 Error handling/logging | Sentry, log aggregation, alerting, audit retention | P1 |
| V9 Communications | TLS on real host, HSTS preload decision, cert renewal test, upgrade-insecure-requests | P1 (launch) |
| V10 Malicious code | Execute CI scanners + triage; Dependabot | P2 |
| V12 Files/resources | Upload scanning/size/type with S3; account deletion data handling | P1 |
| V13 API | Per-workspace rate limits; versioning/deprecation policy | P2 |
| V14 Configuration | Pin digests/tags, split env files, secrets via manager, first Docker boot verification | P1 (launch) |

## Findings register (final status)

| ID | Finding | Severity | Status end of Phase 9 |
|---|---|---|---|
| SEC-01 | No email verification / password reset | High | **Closed in code** (tested; live email delivery pending provider) |
| SEC-02 | No MFA/passkeys/OAuth | Medium-High | **Mostly closed**: TOTP+recovery done; OAuth code mock-verified; passkeys partial (501) |
| SEC-03 | Tokens in localStorage; no cookie+CSRF | High | **Closed** (HttpOnly cookie + CSRF double-submit, memory-only access) |
| SEC-04 | No per-account lockout / login history | Medium | **Closed** (progressive lockout, history, suspicious-login alerts) |
| SEC-05 | No PostgreSQL RLS | Medium-High | **Mostly closed**: policies proven on real PG; service binding/strict mode/prod role pending |
| SEC-06 | Web CSP `unsafe-inline` | Medium | **Closed for script-src** (nonce+strict-dynamic); style-src-attr residual |
| SEC-07 | Docker/CI/nginx never executed | Medium | **Open** — still never run (no Docker here); templates hardened/reviewed |
| SEC-08 | No Sentry/log aggregation/alerting | Medium | **Open** |
| SEC-09 | Hand-rolled validation, no schema lib | Medium-Low | **Open** |
| SEC-10 | No Dependabot / executed SAST in CI | Low-Medium | **Open** — CI jobs written, never executed; Dependabot proposal only |
| SEC-11 | JWT single-secret, no rotation | Low-Medium | **Open** |
| SEC-12 | CSV export formula injection untested | Low | **Open** |
| SEC-13 | No in-app account deletion | Medium | **Open (new, verified Phase 9)** — store blocker + data-rights gap |
| SEC-14 | GitHub App installation binding unpersisted | Medium | **Open (new)** — owner/admin+allowlist interim; persist binding before live use |
| SEC-15 | In-process queues/replay guard (restart loss, single instance) | Low-Medium | **Open (new)** — BullMQ/Redis migration documented |

## Explicitly not done (do not claim otherwise)

- No penetration test, DAST, fuzzing, formal ASVS verification, SOC 2/ISO.
- Scanner binaries not executed anywhere yet (CI defined, unrun).
- No live OAuth/email/GitHub App/Stripe/AI/push security verification.
- This audit relies on recorded runs + inspection; it did not re-run
  the full suite.

## Pre-launch security checklist

- [ ] RLS: service context binding, `RLS_REQUIRE_CONTEXT=1`, prod API as
      `devpilot_app`; comment author-name join fix decided.
- [ ] Docker/compose/nginx first boot; pin tags/digests; split env files;
      Redis credential off command line; headers/CSP curl on staging.
- [ ] CI green incl. scanners; branch protection + Dependabot applied.
- [ ] Live email (SPF/DKIM/DMARC), OAuth, GitHub App binding persisted.
- [ ] Account deletion implemented (password+MFA re-entry, semantics in
      privacy policy).
- [ ] Sentry + uptime + log aggregation; alert test fired; secret
      rotation procedure documented.
- [ ] External pen-test / focused review; findings triaged.

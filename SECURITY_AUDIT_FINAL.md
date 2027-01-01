# Security audit — final (Phase 10 delta over SECURITY_AUDIT.md)

Closed/hardened in Phase 10, with evidence:
- Tenant isolation: by-id bypass lanes closed across ai/business/collab/
  security, public status, maintenance middleware, comment author join;
  ~55 cross-tenant by-id probes return 404 under strict context;
  real-Postgres strict smoke 28/28 as non-owner `devpilot_app`.
- RLS strict mode is production default; boot refuses owner/superuser/
  BYPASSRLS DB roles and `RLS_REQUIRE_CONTEXT=0` in production.
- Passkeys: UV required, challenge single-use atomic + burned on failure,
  origin/RP validation, counter clone detection, lockout applies,
  production refuses unconfigured RP/origin. Attestation `none` only —
  packed-attestation hardware keys will not register yet (documented).
- GitHub installation linking: ownership verified via GitHub API before
  insert, cross-workspace link 409 with no owner leakage, optional
  user-token proof (`GITHUB_APP_REQUIRE_USER_TOKEN=1` recommended;
  residual risk without it documented in docs/phase10-github-ai.md).
- Files: tenant-prefixed keys, traversal/MIME/size/quota enforcement,
  scanStatus never faked (`unavailable` explicit; production can require
  scanning), presign only on S3-class storage.
- Scanner execution: execFile no shell, isolated temp dir, timeouts,
  minimal child env (no app secrets), ZAP never targets by default.
- Metrics endpoint token-gated (503 in production without token);
  structured logs redact secrets; setup CLI never prints secret values.
- CI/container: pinned tool/service versions, compose read-only FS,
  cap_drop, resource limits, non-root, internal networks.

Residual risks (unchanged owners): no live pen-test; no real scanner
binaries run yet; Redis/MinIO/Sentry unverified live; style-src-attr
unsafe-inline residual; DNS-rebinding residual documented in
SECURITY.md; rate limiting distributed only when Redis is configured.

# Phase 10 (W8) — Files, queues/worker, observability, admin tickets/system, scanner execution

Wave-2 wiring on top of W2 platform modules (`docs/phase10-platform.md`),
W5 schema (`docs/phase10-schema.md`), W3 UI contracts
(`docs/phase10-web-mobile.md`) and the W4 worker contract
(`node apps/api/dist/worker.js`, `docs/phase10-infra.md`).
No push/deploy/secrets. Mock/fake evidence is labelled as such and does
not count as live integration.

## 1. Files endpoints (`controllers/files.controller.ts`, new)

All routes are workspace-scoped and tenant-gated (non-member → 404,
member without permission → 403, cross-tenant file id → 404):

| Route | Permission | Notes |
|---|---|---|
| `POST /workspaces/:id/files` | `project:write` | JSON `{name, contentType, contentBase64, purpose?, metadata?}` or raw binary body with `x-file-name` header |
| `GET /workspaces/:id/files?purpose=&messageId=` | `workspace:read` | list + `{usage:{usedBytes, quotaBytes, maxFileBytes}}` |
| `GET /workspaces/:id/files/:fileId` | `workspace:read` | metadata |
| `GET /workspaces/:id/files/:fileId/download` | `workspace:read` | streamed bytes; `?mode=presign` → `{downloadUrl, expiresInSeconds:300}` on S3/MinIO/R2, explicit `501 presign_not_supported` on local FS |
| `POST /workspaces/:id/files/:fileId/attach` | `chat:write` | link to a chat message (`{messageId}`) |
| `DELETE /workspaces/:id/files/:fileId` | uploader or `project:delete` | soft-delete (quota freed) + object delete, reported as `objectDeleted` |

- Bytes go through W2 `StorageService` (tenant-prefixed keys
  `tenants/<workspaceId>/<fileId>/<name>`, traversal rejection, MIME
  allowlist → 415, size cap → 413). Metadata is a `StoredFile` row
  (store/prisma-store additions for files/tickets only).
- Quota is DB-backed (`SUM(sizeBytes)` of non-deleted rows,
  `FILE_QUOTA_BYTES_PER_WORKSPACE`, default 100 MiB; per-file
  `FILE_MAX_BYTES`, default 25 MiB). Concurrent uploads can both pass
  the check; the rows reconcile usage for the next upload.
- `scanStatus` is explicit: `clean` only when a configured scanner
  (`MALWARE_SCANNER_URL`) says so; otherwise **`unavailable`** (persisted
  as DB `SKIPPED` + `scanDetails.status='unavailable'`, mapped back on
  read). In production (or `FILE_SCAN_REQUIRED=1`) uploads are rejected
  `503 scan_unavailable` while scanning is unavailable, and downloads of
  non-clean files are blocked (`409 file_not_downloadable`); outside
  production, unscanned files download with their status shown as-is.
- Storage selection: S3/MinIO/R2 when `S3_BUCKET/S3_ACCESS_KEY/
  S3_SECRET_KEY` are set (`STORAGE_PROVIDER=minio|r2` labels the
  provider), else local FS (`STORAGE_LOCAL_DIR`, default
  `.devpilot-storage` in dev). **Production without S3 config and
  without an explicit `STORAGE_LOCAL_DIR` → `503
  storage_not_configured`** for upload/download.
- Chat attachments: the link lives on `StoredFile.metadata`
  (`{chatMessageId, channelId}`, `purpose='attachment'`); render via
  `GET .../files?messageId=`. The chat message payload itself (collab
  service, not W8-owned) does not embed attachments yet — that embedding
  is deferred to the collab owner; the link + listing above is the
  working contract today.
- Known cap: the hardening body limit (`BODY_LIMIT`, default 1 MiB)
  bounds upload size until the file routes join its large-body
  allowlist (hardening.ts is outside W8 ownership; flagged for the
  coordinator).

## 2. Queues + worker (`worker.ts`, email/push wiring)

- `apps/api/src/worker.ts` builds to `dist/worker.js` (W4 contract):
  binds no port, graceful SIGTERM/SIGINT (stop claiming → drain →
  close queue/DB), non-zero exit on fatal startup errors. **Production
  without `REDIS_URL` or `DATABASE_URL` refuses to start**; dev/test
  uses the labelled in-memory queue with a loud warning.
- Handlers registered: `email`, `push`, `monitor-check`, `automation`,
  `report` (real summary computation, counts logged; artifact delivery
  not claimed), `security-scan`. `ai-review` / `doc-indexing` /
  `repo-sync` are **not registered** — such jobs stay waiting (visible
  in stats) instead of being fake-completed; no producers exist yet.
- Email: `EmailService.enqueueTemplateQueued()` +
  `enqueueEmailJob()` / `createEmailJobHandler()` (`email/queue.ts`).
  Returns `{status:'queued', jobId, backend}` — never claims delivery.
  Auth mail keeps the synchronous in-process delivery path because
  callers need the real outcome before withholding a token; non-urgent
  mail should use the queued path.
- Push: `enqueuePushJob()` / `createPushJobHandler()` (`push-sender.ts`),
  payload `{messages[]}` or `{userId, title, body, data}` (worker
  resolves device tokens). Not-configured / no-devices / chunk failures
  throw so jobs retry/dead-letter visibly. Dead tokens are logged, not
  pruned (the store delete is owner-scoped; pruning stays on the API
  test-send path).
- **Production without `REDIS_URL` is explicit everywhere**: queued
  email/push throw `QueueNotConfiguredError` (`queue_not_configured`,
  map to 503), the worker refuses to start, the API logs
  `redis_not_configured` at boot, and `GET /admin/system` reports
  `health:'degraded'` + `queueStatus:'not_configured: …'`.

## 3. Observability (`create-app.ts`, metrics/health scope only)

- `GET /metrics` and `GET /api/v1/metrics`: Prometheus text
  (`devpilot_http_requests_total`, duration histogram, uptime/RSS/5xx
  gauges, `devpilot_store_info`). Token gate via `METRICS_TOKEN`
  (`Authorization: Bearer` or `x-metrics-token`); **production without
  `METRICS_TOKEN` → 503 `metrics_not_configured`**, never open.
  Metrics bypass maintenance/rate-limit so scrapes work during
  incidents; the token is the protection.
- Correlation: `x-correlation-id`/`x-request-id` sanitized, echoed as
  `X-Correlation-Id`, bound via `withCorrelationId` around the request
  (structured logger + Sentry/OTel share it).
- Structured logger for boot/observability/5xx; Sentry capture on 5xx
  and OTel span per request, both env-gated (`SENTRY_DSN`,
  `OTEL_EXPORTER_OTLP_ENDPOINT`) and fire-and-forget. Disabled adapters
  are explicit no-ops (W2 behaviour), reported in `/admin/system`.

## 4. Admin tickets/system + support tickets

Contract: `docs/phase10-web-mobile.md`. Allowlist
(`PLATFORM_ADMIN_EMAILS`) + RBAC + audit as the existing admin pattern;
non-allowlisted authenticated users get 404.

- `GET /admin/tickets?status=&limit=` → `{tickets:[{id, subject, body,
  status, priority, category, requesterId, requesterEmail, assigneeId,
  workspaceId, createdAt, updatedAt, …}]}` (audited read).
- `PATCH /admin/tickets/:id` `{status?, priority?, assigneeId?,
  category?}` — statuses `open/in_progress/waiting/resolved/closed`;
  `resolvedAt`/`closedAt` transitions maintained; reopening clears
  both; assignee must be a registered user (400 otherwise). Audited.
- `GET /admin/system` → `{system:{health, store, version,
  uptimeSeconds, queues:[{name,waiting,active,failed,completed}],
  queueStatus, queueBackend, redisConfigured, backup:{status,
  lastBackupAt, nextBackupAt}, maintenance, errors, observability,
  timestamp}}`. Queue numbers come from a live `stats()` call when
  `REDIS_URL` is set (aggregate row; per-type depth is not exposed by
  the queue abstraction); without Redis, `queues:[]` +
  `queueStatus:'not_configured: …'` instead of invented numbers.
  Backup is `not_reported` with nulls unless the operator sets
  `BACKUP_STATUS` / `BACKUP_LAST_AT` / `BACKUP_NEXT_AT`.
- `POST /support/tickets` `{workspaceId, subject, body, priority?,
  category?}` for any authenticated workspace member (404 for
  non-members); `GET /support/tickets` lists the caller's own tickets.

## 5. Security scanner execution (`security-service.ts`)

`executeExternalScanner(tool, files, opts)` + `SecurityService.
runExternalScan(user, workspaceId, body)` (gate `security:write`;
completed runs persist scan+findings with execution provenance;
unavailable/failed/timeout persist **no** scan and return the explicit
status). Also wired as the worker `security-scan` handler. No HTTP
route was added (security controller is outside W8 ownership) — the
service method + worker job are the entry points; adding
`POST /workspaces/:id/security/scans/run` is a one-route follow-up for
the controller owner.

- Binary resolution: `SCANNER_<TOOL>_BIN` override or PATH lookup
  (`semgrep`, `trivy`, `gitleaks`, `zap.sh|zaproxy|zap`). Absent →
  `{status:'unavailable', detail:'… not found in PATH …'}`.
- Execution: `execFile` **without a shell**, isolated `mkdtemp` dir
  (files 0600, traversal-sanitized paths, always removed), timeout
  (`SCANNER_TIMEOUT_MS`, default 120 s, capped 600 s), 10 MiB output
  cap, minimal child env (`PATH/HOME/TMPDIR` only — app secrets are
  never inherited), input caps (50 files / 500 KB each / 4 MB total).
- Semgrep: `--json --metrics=off`, config from `SEMGREP_CONFIG`
  (default `auto`, which may fetch registry rules — set a local rules
  path for fully offline scans). Trivy: `fs --offline-scan` (no DB
  download; missing local DB → `failed`, not clean). Gitleaks:
  `--no-git` report file, secrets redacted by the normalizer. ZAP is
  DAST and only runs with `SECURITY_ZAP_ENABLED=1` + explicit
  `targetUrl` passing the SSRF guard; otherwise `unavailable` with the
  reason — **no network traffic to any target by default**.
- `GET …/security/summary` tool availability is now dynamic (PATH
  presence), still with `importSupported:true`.

## Verification (actual runs, 2027-01-01)

- `node --test apps/api/test/phase10-files-admin.test.mjs` — **8/8
  pass**: file upload/list/download/delete, tenant isolation 404s,
  viewer 403, presign 501 on local FS, MIME 415, size/quota 413,
  chat-attachment link + `?messageId=` listing, ticket create/own-list,
  admin-only queue/PATCH (404 non-admin, 401 unauthenticated), system
  shape with unreported backup/queues, metrics token gate + correlation
  header, scanner unavailable (empty PATH) + fake `semgrep`/`gitleaks`
  binaries in a temp PATH (findings parsed, secret redacted), email +
  push delivered through `InMemoryQueue` + `buildWorker` with fake
  providers, production queue guards.
- `npm run typecheck -w @devpilot/api` — clean.
- `npm run build -w @devpilot/api` — success; `dist/worker.js` exists;
  `NODE_ENV=production node dist/worker.js` exits 1 with the explicit
  `DATABASE_URL is required…` startup error.
- Full `npm test` (2027-01-01, while sibling Wave-2 workers were also
  landing changes): **201 tests, 188 pass, 5 fail, 8 skipped**. All 8
  W8 tests pass inside the full run. Failures: the route-inventory test
  (still counts 12 controllers / 212 routes; the tree now has 13
  controllers / 237 routes after Wave-2 additions, +11 from W8 — needs
  a coordinator bump), plus passkeys/AI-streaming/chat-fallback tests
  owned by sibling workers' in-flight changes.

**Not verified (needs CI/staging/credentials):** real Redis queue
round-trip through the worker, real S3/MinIO/R2 upload + presigned URL
acceptance, real malware scanner, real Semgrep/Trivy/Gitleaks/ZAP
binaries, Prisma paths for StoredFile/SupportTicket against a live
Postgres (typechecked only), Sentry/OTel delivery, multi-process
worker contention. Fake-binary/fake-provider evidence above must not
be counted as live integration.

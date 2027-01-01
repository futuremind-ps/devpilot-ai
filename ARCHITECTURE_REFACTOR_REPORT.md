# Architecture refactor report — Phase 10

- Monolith controller (212 route decorators) split into 13 domain
  controllers under `apps/api/src/controllers/` (health, admin, auth,
  workspaces, projects-tasks, integrations, ai, security-monitoring,
  crm-billing, chat-notifications, automation-reports, webhooks, files),
  238 routes after Wave 2 additions. Method+path inventory compared
  mechanically before/after: identical for the original 212; regression
  test pins 13/238/no-monolith.
- Tenant isolation: every by-id initial lookup is now either
  tenant-context-bound after a membership gate (404 for non-members) or
  an explicit, documented narrow system lane. Two root-cause bugs fixed:
  AsyncLocalStorage `enterWith` not propagating to callers (mutable
  request context now) and lazy PrismaPromise executing outside the
  context scope (context runners now await inside scope).
- Production defaults: `RLS_REQUIRE_CONTEXT` defaults ON in production
  (`=0` refuses boot); boot guard refuses DB owner/superuser/BYPASSRLS
  roles in production (fail-closed), warns elsewhere.
- New platform modules with injection-friendly interfaces:
  `queues/` (RESP Redis client, DLQ/retry/dedupe/locks/rate-limit/
  pub-sub, WorkerRunner; in-memory adapters labelled dev/test),
  `storage/` (local + SigV4 S3/MinIO/R2, tenant keys, presign, quota,
  malware-scan hook), `observability/` (Prometheus, redacting structured
  logger, correlation ids, Sentry/OTel env-gated), `passkeys.ts`
  (WebAuthn ES256/RS256, node:crypto only), `github-installations.ts`,
  `rag/pgvector.ts`, `worker.ts` (dist/worker.js per compose contract).
- Schema: 76→80 models, 3 new migrations (pgvector ChunkEmbedding with
  per-dimension HNSW + Json backfill, GithubInstallation unique binding,
  StoredFile, SupportTicketMessage, passkey/challenge fields, document
  versioning), all tenant tables RLS ENABLE+FORCE default-deny.
- Honest limits: queues are BullMQ-shaped, not BullMQ; Prisma raw-SQL
  paths for vector/tsvector; chat attachment payload embedding deferred;
  AiMessage has no userId (workspace-scoped, documented).
Details: docs/phase10-refactor-rls.md, docs/phase10-platform.md,
docs/phase10-schema.md.

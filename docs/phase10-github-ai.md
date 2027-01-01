# Phase 10 (W7) — GitHub App installation mapping, AI streaming/routing, pgvector path

Wave-2 wiring worker. Ownership: `ai.controller.ts`,
`integrations.controller.ts`, `ai-service.ts`, `ai-routing.ts`,
`github-app.ts`, new `github-installations.ts`, `rag/` (new
`rag/pgvector.ts`), clearly-marked W7 sections in `store.ts` /
`prisma-store.ts` (GitHub installation + chunk embeddings only),
`apps/api/test/phase10-github-ai.test.mjs`, this file. The route-inventory
assertion in `phase10-rls-env.test.mjs` was updated to the wave-2 total
(13 controllers / 237 routes) — recount when merging parallel wave-2 work.

**No live integration is claimed.** There is still no registered GitHub
App, no real AI keys, and no pgvector-enabled Postgres in this
environment. Everything below is verified against local mocks only;
unconfigured states stay explicit (`503 github_app_not_configured`,
`503 ai_not_configured`, labelled fallbacks).

## 1. GitHub App installation mapping

Schema: `GithubInstallation` + `Repository.githubInstallationId`
(docs/phase10-schema.md §2, literal fields). `installationId`/`accountId`
are BigInt in Prisma, decimal strings in the store/API JSON.

Endpoints (base `/api/v1`, owner/admin only via `members:manage`;
non-members 404, member/viewer 403):

| Endpoint | Behaviour |
|---|---|
| `GET workspaces/:id/integrations/github-app/installations` | Bound installations + persisted repository selection |
| `POST workspaces/:id/integrations/github-app/installations` `{installationId, accountLogin, githubUserToken?, repositoryIds?}` | Verify via GitHub API, then link; optional selection synced immediately |
| `DELETE .../installations/:installationId` | Hard-unlink: row deleted, repos unlinked, token cache invalidated |
| `PATCH .../installations/:installationId` `{repositoryIds}` | Replace persisted selection (validated against GitHub's list) + sync |
| `POST .../installations/:installationId/sync` `{repositoryIds?}` | Sync accessible repos (private included) via the cached installation token |
| `POST github/webhook` | GitHub App webhook (HMAC, raw body). Point the App webhook URL here; legacy repo webhook stays at `webhooks/github` |
| `GET .../github-app/status` | Now reports `installationBinding: 'persisted'` |
| `GET .../installations/:installationId/repositories` | Pre-existing listing, except an installation bound to **another** workspace is 404 (no leak) |

Ownership verification before insert (`GithubInstallationService`):
`GET /app/installations/{id}` with the App JWT must succeed, report our
`app_id`, not be suspended, and its account login must match the claimed
`accountLogin` (422 `github_installation_mismatch` otherwise, nothing
inserted). Strong proof: when `githubUserToken` is supplied (transient,
never stored/logged) or `GITHUB_APP_REQUIRE_USER_TOKEN=1`, the token must
list the installation under `GET /user/installations` (403
`github_installation_not_owned`). **Residual risk without a user token:**
knowing an unbound installation id + account login could claim it.
Operators should enable `GITHUB_APP_REQUIRE_USER_TOKEN=1` once the UI
collects a user token, and/or set `GITHUB_APP_ALLOWED_INSTALLATION_IDS`.

One installation = one workspace: service check + DB unique. A second
workspace gets `409 github_installation_already_linked` with no detail
about the owning tenant. Re-linking in the same workspace is idempotent;
re-linking after a webhook removal reactivates the REMOVED row.

Token lifecycle: one shared `GithubAppClient` per controller (rebuilt
when App env changes) so the installation-token cache persists across
requests; tokens refresh 60s before expiry, in-flight requests dedupe,
cache invalidated on unlink/removal/suspend. Tokens are never returned
or logged. Sync preserves richer repo metadata from earlier syncs and
links rows via `githubInstallationId`; selection can never widen access
(`selectRepositories` rejects inaccessible ids with 422).

Webhook routing/idempotency: signature verified against the raw body
(`GITHUB_APP_WEBHOOK_SECRET`, falling back to `GITHUB_WEBHOOK_SECRET`);
tenant discovered by `installationId` on the RLS system lane, writes run
bound to that workspace's tenant context. Delivery-id idempotent per
workspace (redelivery → `{duplicate: true, processed: 0}`). Events:
`installation` created/suspend/unsuspend/new_permissions_accepted update
status/permissions/`lastEventAt`; `installation.deleted` keeps a REMOVED
audit row, unlinks repos, invalidates tokens (sync then 409);
`installation_repositories` added/removed updates the persisted
selection; repo events (push/pull_request/issues/workflow_run) apply
**only** inside the bound workspace and only to repos it has — the same
fullName in another tenant is never touched. Unbound installations are
recorded as ignored (workspace null), never auto-bound.

## 2. AI wiring

**Streaming** `POST workspaces/:id/ai/chat/stream` `{conversationId, content}`
(W3 contract): pre-flight (auth, tenant, conversation ownership,
provider eligibility) returns the normal JSON error envelope before any
SSE header — `ai_not_configured` (503), quota (429),
`ai_streaming_unsupported` (503, configured providers are
Anthropic/Gemini/Ollama-only; web client falls back to the regular
endpoint). Then SSE `data: {"delta": ...}` chunks and exactly one
terminal `{"done": true, ...}` or `{"error": {code, message}}`.
User+assistant messages persist server-side (user on first delta,
assistant = redacted accumulation on completion; partial assistant text
persists on mid-stream failure/client disconnect so reload matches what
was seen). Client disconnect aborts the provider fetch (AbortSignal
through routing into the streaming client, reader cancelled). Provider
fallback only before the first text delta. Usage/cost recorded for the
winning provider; token counts are provider-reported when the stream
includes usage (`stream_options.include_usage`), otherwise estimated and
flagged `usageEstimated: true` in the done event.

**Fallback/routing everywhere:** chat, code review, project manager,
knowledge ask and embeddings all go through `ai-routing`
(`chatWithFallback` / `embeddingsWithFallback` / `streamChatWithFallback`):
priority = provider creation order, per-feature model (embeddings never
fall back to a chat model), quota-aware skips (monthly token limit in
routing; monthly cost limit + undecryptable key + missing key as recorded
skip reasons), retry of retryable errors per candidate
(`AI_PROVIDER_MAX_RETRIES`, default 1, exponential backoff), per-attempt
timeout (`AI_PROVIDER_TIMEOUT_MS`, default 60s; streaming floor 120s),
cancellation stops the chain. Usage/cost recorded once, for the winning
provider; failed attempts audited as `ai.provider_fallback` (codes only).
Error codes preserved: `ai_not_configured` 503, quota 429
`ai_quota_exceeded`, rate-limited 429, other provider failures 502.
Honest limit: non-streaming cancellation/timeout races the ai-core call
(its own fetch cap is 60s); the underlying request is not aborted.

**Hybrid search in ask/search:** BM25 (`rag/search`, statistics over the
tenant-filtered corpus only) fused 0.4/0.6 with cosine. Citations keep
the existing shape plus `bm25`, `cosine`, `embeddingMethod`; responses
add a `retrieval` label (`pgvector-ann+bm25`, `in-memory-ann+bm25`, or
`in-memory-hybrid-fallback (chunk embedding backend: ...)`). Ask uses
`RAG_SYSTEM_RULE` + `buildRagContext` (numbered, untrusted-wrapped
sources). Extractive mode unchanged when no chat provider is eligible.

## 3. pgvector path

`rag/pgvector.ts`: pure SQL builders. Dimension allowlist
256/768/1024/1536 selects the column (never user input); unsupported
dimensions return null. Upsert is `INSERT ... ON CONFLICT
("chunkId","embeddingModel") DO UPDATE` clearing other dimension
columns; ANN search is tenant-predicate + model-predicate cosine
(`<=>`) with `LIMIT`, returning cosine similarity. `vectorLiteral`
rejects non-finite components.

`PrismaStore`: backend probe (extension + table present, 60s cache) →
`'pgvector' | 'unavailable'`; raw SQL runs inside `inContext` so RLS
tenant settings bind the transaction. Document ingest mirrors vectors
into `ChunkEmbedding` and sets `embeddingModel/embeddingDimension`
provenance; any failure/absence keeps the Json embedding as the labelled
fallback (`embeddingNote` says ANN is not active; ingest never breaks).
In-memory store mirrors the same interface with backend `'in-memory'`
(cosine over stored vectors — explicitly not pgvector).

Conditional integration test: `PHASE10_PGVECTOR_URL` env gates a real
pgvector test (backend probe, upsert, ANN hit with cosine 1, cross-tenant
ANN empty) that skips honestly without it — W4's CI pgvector job should
set it against a migrated database. **Not run here** (no pgvector
Postgres in this environment); ANN recall/latency under tenant filtering
and `hnsw.iterative_scan` tuning remain production-validation items.

## 4. Verification (actual runs, 2027-01-01)

- `node --test test/phase10-github-ai.test.mjs` (after `tsc` build):
  **11 pass, 1 skipped** (pgvector integration, env absent), 0 fail.
  Covers: SQL builders/column selection, token cache + refresh-before-
  expiry, verified link + mismatch/suspended rejection, 409 cross-tenant
  without leak, RBAC 403/404, user-token ownership, unlink, private-repo
  sync + token-cache reuse, selection replace + inaccessible 422,
  webhook routing/idempotency/selection-update/removal/relink, SSE
  deltas+done+persistence+usage, stream fallback before first delta,
  `ai_not_configured` with nothing persisted, disconnect cancellation +
  partial persistence, chat/code-review/project-draft fallback, same-
  provider retry, hybrid citations + tenant isolation.
- `npm run typecheck -w @devpilot/api`: exit 0.
- `npm test` (full API suite, same tree): **201 tests, 192 pass,
  8 skipped** (7 RLS-on-Postgres + 1 pgvector conditional), **1 fail** —
  the pre-existing Phase 9 passkey test expecting `501
  passkeys_not_implemented`, which the parallel passkey worker's
  implementation superseded without updating that assertion (auth
  ownership, not W7). All W7 and previously-green suites pass.

Limits: mock GitHub/AI only — no real App registration, installation,
webhook delivery, provider key, or pgvector database was exercised.
Streaming covers OpenAI/OpenAI-compatible only. The non-streaming
provider call cannot be aborted mid-flight (ai-core fetch cap applies).

# Phase 9 — AI routing & RAG (P2 worker deliverable)

Standalone modules built without touching schema/service/controller
(auth worker ownership). They are **not yet wired** into endpoints; this
doc is the merge guide for whoever integrates them.

## What exists

### `apps/api/src/rag/`
- `parsers.ts` — zero-dependency document parsers (`node:zlib` only):
  PDF (basic content-stream text extraction: FlateDecode, Tj/TJ/'/",
  literal+hex strings, basic ToUnicode), DOCX (zip central directory +
  `word/document.xml`, heading styles, core title, zip-bomb guards),
  TXT, Markdown/README (heading sections, fence-aware), CSV/TSV
  (RFC-4180-ish, header-labelled rows), JSON (flattened paths),
  OpenAPI (full for JSON; minimal flagged line-scan for YAML),
  source code (language detection + top-level declaration sections).
  Extracted text passes through ai-core `redactSecrets` at ingestion.
  Degradations are reported in `ParsedDocument.warnings`, never silent.
- `chunking.ts` — section-aware chunking over ai-core `chunkText`;
  chunks carry heading/locator/format/language/tags for citations and
  metadata filtering. `workspaceId` is mandatory on every chunk.
- `search.ts` — hybrid BM25 + cosine with metadata filtering applied
  **before** scoring; BM25 document frequencies computed over the
  tenant-filtered subset only. `buildCitations` / `buildRagContext`
  number sources `[1]…` and wrap snippets with ai-core `wrapUntrusted`;
  `RAG_SYSTEM_RULE` extends `UNTRUSTED_SYSTEM_RULE` with citation rules.
  Chunks/query without provider embeddings use the deterministic
  local-hash embedding and are labelled `local-hash`.

### `apps/api/src/ai-routing.ts`
- `resolveModelForFeature` / `orderCandidates` — per-feature model
  routing (embeddings never falls back to a chat model), priority order,
  inactive/quota-exhausted candidates skipped with recorded reasons.
- `chatWithFallback` / `embeddingsWithFallback` — provider fallback chain
  over ai-core clients; retryable errors (unreachable/rate-limited/
  provider error) advance, validation errors stop. No eligible provider
  → `AiRoutingError('ai_not_configured')` (service maps to 503).
  Attempt records carry codes + redacted messages only.
- `testProviderConnection` — per-kind list-models probe (OpenAI/
  compatible `GET /models`, Anthropic `GET /v1/models`, Gemini
  `GET /models`, Ollama `GET /api/tags`) behind the ai-core SSRF guard;
  optional `probe:'chat'` one-token ping. Never throws, never returns
  the key. A models probe proves reachability+auth, **not** that chat
  will succeed.
- Streaming — `SseParser` (incremental, split-chunk safe),
  `parseOpenAiStreamData`, `streamOpenAiCompatibleChat` (OpenAI/
  compatible only), `streamChatWithFallback` (fallback only before the
  first delta; mid-stream failure propagates), `collectStreamedChat`
  (redacts the accumulated text — raw deltas must not be logged, a
  secret can be split across deltas).

### `packages/database/prisma/migrations-draft-pgvector/`
Draft SQL + README: pgvector extension, vector column, HNSW index,
tsvector/GIN lexical side, tenant-aware hybrid (RRF) query examples,
promotion checklist. **Not applied** to schema or any database.

### Tests
`apps/api/test/phase9-rag.test.mjs` — 18 tests, fixtures generated
in-test (programmatic PDF/DOCX), local mock OpenAI-compatible server for
test-connection + SSE streaming. Run after building the API:
`node --test test/phase9-rag.test.mjs` from `apps/api`.

## Suggested integration (service/controller owner)

1. Ingestion: upload → `parseDocument` → persist `Document`
   (surface `warnings` to the user) → `chunkParsedDocument` →
   `embeddingsWithFallback` (fallback: local-hash, labelled) → persist
   `DocumentChunk` rows with metadata JSON.
2. Ask: membership check (404 for non-members) → embed query →
   `hybridSearch` with `filter.workspaceId` (+ knowledgeBaseId) →
   `buildRagContext` → system prompt = `RAG_SYSTEM_RULE`, user prompt =
   context + question → `chatWithFallback` → return answer + citations.
3. Provider admin: map `AiProvider` rows to `ProviderCandidate`
   (decrypt key via ai-core), expose `testProviderConnection` behind
   owner/admin RBAC, record `attempts` in usage/audit logs.
4. Streaming endpoint: SSE response piping `streamChatWithFallback`
   deltas; persist only `collectStreamedChat`-redacted text + usage.

## Honest limits

- **No real AI keys exist.** Everything provider-facing is verified
  against a local mock only; a mock pass is not live verification.
  Unconfigured features must keep returning `503 ai_not_configured`
  (or labelled local-hash/extractive fallbacks) — never fake AI output.
- PDF extraction is basic: no OCR (scanned PDFs → `pdf_no_text_extracted`),
  encrypted PDFs rejected, complex encodings/columns may garble/reorder.
  For production-grade PDFs, adopt pdf.js/poppler behind the same
  `parseDocument` interface.
- DOCX: tables flatten to paragraph order; headers/footers/footnotes/
  images/textboxes ignored (flagged in warnings).
- OpenAPI YAML is a minimal scan (flagged); JSON is the supported path
  until a YAML parser dependency is approved.
- In-memory hybrid search is the reference/fallback path; it does not
  scale to large corpora. Production retrieval needs the pgvector draft
  promoted and measured (see its README checklist).
- Streaming covers OpenAI/OpenAI-compatible only; Anthropic/Gemini/
  Ollama streaming formats are not implemented.

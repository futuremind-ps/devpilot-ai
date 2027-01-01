-- ============================================================================
-- DRAFT ONLY — Phase 9 pgvector migration design. DO NOT APPLY AS-IS.
-- Not part of prisma/migrations; the current schema keeps
-- DocumentChunk.embedding as Json. See README.md in this folder for the
-- promotion checklist (dimension choice, backfill, Prisma field change,
-- validation on a real PostgreSQL + pgvector instance).
--
-- Dimension warning: vector(N) is fixed at column creation. N must match
-- the embedding model actually in production (e.g. OpenAI
-- text-embedding-3-small = 1536, text-embedding-3-large = 3072,
-- many Ollama models = 768/1024). The local-hash fallback embedding in
-- ai-core is 256-dim and is NOT compatible with a 1536 column: chunks
-- embedded with local-hash must be re-embedded with the provider model
-- before backfill, or stored in a separate column/table. Mixing vector
-- spaces in one column produces meaningless similarities.
-- ============================================================================

-- 1) Extension (requires pgvector installed on the server; superuser or
--    a role allowed to create extensions on managed Postgres).
CREATE EXTENSION IF NOT EXISTS vector;

-- 2) Vector column alongside the existing Json placeholder.
--    1536 below is a PLACEHOLDER for text-embedding-3-small.
ALTER TABLE "DocumentChunk"
  ADD COLUMN IF NOT EXISTS "embeddingVector" vector(1536);

-- Track which model produced each vector so a model change can find and
-- re-embed stale rows instead of silently mixing spaces.
ALTER TABLE "DocumentChunk"
  ADD COLUMN IF NOT EXISTS "embeddingModel" TEXT;

-- 3) HNSW index for cosine distance (<=>). Partial: skip unembedded rows.
--    m / ef_construction are starting points; tune with real corpus size
--    and recall measurements, not by copying these numbers blindly.
CREATE INDEX IF NOT EXISTS "DocumentChunk_embeddingVector_hnsw_idx"
  ON "DocumentChunk" USING hnsw ("embeddingVector" vector_cosine_ops)
  WITH (m = 16, ef_construction = 64)
  WHERE "embeddingVector" IS NOT NULL;

-- 4) Lexical side for hybrid search: generated tsvector + GIN.
--    NOTE: ts_rank_cd is NOT BM25. It is a usable lexical rank in
--    Postgres; true BM25 needs an extension (e.g. pg_search/ParadeDB)
--    or application-side scoring (apps/api/src/rag/search.ts).
--    'simple' config avoids language stemming surprises for ar/en mix;
--    switch per-workspace language only with evidence.
ALTER TABLE "DocumentChunk"
  ADD COLUMN IF NOT EXISTS "contentTsv" tsvector
  GENERATED ALWAYS AS (to_tsvector('simple', coalesce("content", ''))) STORED;

CREATE INDEX IF NOT EXISTS "DocumentChunk_contentTsv_gin_idx"
  ON "DocumentChunk" USING gin ("contentTsv");

-- Tenant filter index already exists via @@index([workspaceId]) in Prisma;
-- a composite helps filtered ANN scans:
CREATE INDEX IF NOT EXISTS "DocumentChunk_workspace_document_idx"
  ON "DocumentChunk" ("workspaceId", "documentId");

-- ============================================================================
-- Backfill sketch (run in batches from the app/worker, not in migration):
--   Only rows whose Json embedding length equals the column dimension and
--   whose embeddingMethod is 'provider' may be cast. Example shape:
--
--   UPDATE "DocumentChunk"
--   SET "embeddingVector" = ("embedding"::text)::vector,
--       "embeddingModel"  = $model
--   WHERE id = ANY($ids)
--     AND jsonb_array_length("embedding"::jsonb) = 1536;
--
--   local-hash rows (256-dim) must be re-embedded via the provider first.
-- ============================================================================

-- ============================================================================
-- Tenant-aware query examples (application must ALSO check workspace
-- membership first and return 404 for non-members — SQL filtering is
-- defense in depth, not a substitute for the membership check).
--
-- HNSW + WHERE filter caveat: the index scan applies the filter while
-- traversing, so a very selective workspaceId can return fewer than LIMIT
-- rows. pgvector >= 0.8 supports iterative scans:
--   SET LOCAL hnsw.iterative_scan = 'relaxed_order';
--   SET LOCAL hnsw.ef_search = 100;  -- tune: recall vs latency
-- For small tenants an exact scan over the filtered set may be better;
-- measure with EXPLAIN ANALYZE on production-like data.
--
-- Vector search:
--   SELECT id, "documentId", "chunkIndex", content, metadata,
--          1 - ("embeddingVector" <=> $1::vector) AS cosine
--   FROM "DocumentChunk"
--   WHERE "workspaceId" = $2
--     AND "embeddingVector" IS NOT NULL
--     AND "embeddingModel" = $3
--   ORDER BY "embeddingVector" <=> $1::vector
--   LIMIT $4;
--
-- Hybrid (reciprocal rank fusion of vector + lexical ranks):
--   WITH vec AS (
--     SELECT id, ROW_NUMBER() OVER (ORDER BY "embeddingVector" <=> $1::vector) AS rnk
--     FROM "DocumentChunk"
--     WHERE "workspaceId" = $2 AND "embeddingVector" IS NOT NULL
--     ORDER BY "embeddingVector" <=> $1::vector LIMIT 50
--   ), lex AS (
--     SELECT id, ROW_NUMBER() OVER (
--              ORDER BY ts_rank_cd("contentTsv", plainto_tsquery('simple', $3)) DESC) AS rnk
--     FROM "DocumentChunk"
--     WHERE "workspaceId" = $2
--       AND "contentTsv" @@ plainto_tsquery('simple', $3)
--     ORDER BY ts_rank_cd("contentTsv", plainto_tsquery('simple', $3)) DESC LIMIT 50
--   )
--   SELECT c.id, c."documentId", c."chunkIndex", c.content, c.metadata,
--          COALESCE(1.0 / (60 + vec.rnk), 0) + COALESCE(1.0 / (60 + lex.rnk), 0) AS score
--   FROM "DocumentChunk" c
--   LEFT JOIN vec ON vec.id = c.id
--   LEFT JOIN lex ON lex.id = c.id
--   WHERE c."workspaceId" = $2 AND (vec.id IS NOT NULL OR lex.id IS NOT NULL)
--   ORDER BY score DESC
--   LIMIT $4;
--
-- Metadata filtering: metadata is Json; filter with ->> for known keys
-- (knowledgeBaseId, sourceType, format, language) and add expression
-- indexes only for keys proven hot. Prefer real columns for
-- knowledgeBaseId if it becomes a primary filter.
-- ============================================================================

-- Rollback (manual, destructive — only before the app depends on it):
--   DROP INDEX IF EXISTS "DocumentChunk_embeddingVector_hnsw_idx";
--   DROP INDEX IF EXISTS "DocumentChunk_contentTsv_gin_idx";
--   DROP INDEX IF EXISTS "DocumentChunk_workspace_document_idx";
--   ALTER TABLE "DocumentChunk" DROP COLUMN IF EXISTS "embeddingVector";
--   ALTER TABLE "DocumentChunk" DROP COLUMN IF EXISTS "embeddingModel";
--   ALTER TABLE "DocumentChunk" DROP COLUMN IF EXISTS "contentTsv";
--   -- DROP EXTENSION vector;  -- only if nothing else uses it

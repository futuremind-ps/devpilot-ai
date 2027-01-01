-- Phase 10 W5: pgvector embeddings (promotes migrations-draft-pgvector).
--
-- Design: ChunkEmbedding, one row per (chunkId, embeddingModel), with
-- dimension-typed vector columns (256 local-hash, 768/1024 common Ollama,
-- 1536 OpenAI text-embedding-3-small), each with its own partial HNSW
-- cosine index. Rationale: a dimensionless `vector` column CANNOT carry
-- an HNSW index in pgvector, and a single fixed dimension cannot serve
-- BYOK embedding models of different sizes. 3072 is deliberately excluded:
-- HNSW on `vector` caps at 2000 dimensions; that model would need a
-- halfvec(3072) column in a future migration.
--
-- Extension behaviour (documented, fail-fast): if pgvector is not
-- available on the server this migration RAISES and the whole migration
-- rolls back (Postgres DDL is transactional; Prisma applies each migration
-- in a transaction). Nothing is half-applied and no silent schema drift is
-- left behind. Operator fix: use a pgvector-enabled Postgres image /
-- install the extension package / allowlist it on managed Postgres, then
-- re-run `prisma migrate deploy`. Do NOT wrap this in an exception-swallowing
-- block: schema.prisma declares ChunkEmbedding, so skipping it here would
-- break every later query against that model.
--
-- Data preservation: DocumentChunk.embedding (Json) is NOT dropped or
-- modified. Rows with a supported dimension and all-numeric elements are
-- backfilled into ChunkEmbedding below; rows with an unsupported dimension
-- or malformed Json stay untouched in the Json column for re-embedding.
-- The backfill is idempotent (deterministic id + ON CONFLICT DO NOTHING),
-- so re-running it manually after a partial manual run is safe. For very
-- large corpora, prefer running the same INSERTs in id batches from a
-- worker instead of one migration transaction (see docs/phase10-schema.md).

-- ---------------------------------------------------------------- extension
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
    RAISE EXCEPTION 'pgvector extension is not available on this PostgreSQL server'
      USING HINT = 'Install pgvector (or use a pgvector-enabled Postgres image / allowlist the extension on managed Postgres), then re-run prisma migrate deploy. This migration applied nothing.';
  END IF;
END
$$;

-- May still fail on managed Postgres if the migration role may not create
-- extensions; that failure is atomic too. Operator: pre-create the
-- extension as an admin (CREATE EXTENSION vector) and re-run.
CREATE EXTENSION IF NOT EXISTS vector;

-- HNSW requires pgvector >= 0.5.0.
DO $$
DECLARE
  v text;
  parts int[];
BEGIN
  SELECT extversion INTO v FROM pg_extension WHERE extname = 'vector';
  parts := string_to_array(split_part(v, '-', 1), '.')::int[];
  IF parts[1] < 0 OR (parts[1] = 0 AND COALESCE(parts[2], 0) < 5) THEN
    RAISE EXCEPTION 'pgvector % is too old: HNSW indexes require >= 0.5.0', v
      USING HINT = 'Upgrade the pgvector extension, then re-run prisma migrate deploy.';
  END IF;
END
$$;

-- ------------------------------------------------- DocumentChunk additions
ALTER TABLE "DocumentChunk" ADD COLUMN "embeddingModel" TEXT;
ALTER TABLE "DocumentChunk" ADD COLUMN "embeddingDimension" INTEGER;
ALTER TABLE "DocumentChunk" ADD COLUMN "documentVersion" INTEGER NOT NULL DEFAULT 1;
-- Lexical side of hybrid search. 'simple' config: no stemming surprises
-- for the ar/en mix. NOTE: ts_rank_cd is not BM25 (see phase10-schema.md).
ALTER TABLE "DocumentChunk" ADD COLUMN "contentTsv" tsvector
  GENERATED ALWAYS AS (to_tsvector('simple', coalesce("content", ''))) STORED;

CREATE INDEX "DocumentChunk_workspaceId_documentVersion_idx"
  ON "DocumentChunk"("workspaceId", "documentVersion");
CREATE INDEX "DocumentChunk_contentTsv_gin_idx"
  ON "DocumentChunk" USING gin ("contentTsv");

-- ------------------------------------------------------------ ChunkEmbedding
CREATE TABLE "ChunkEmbedding" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "chunkId" TEXT NOT NULL,
    "embeddingModel" TEXT NOT NULL,
    "embeddingMethod" TEXT NOT NULL DEFAULT 'provider',
    "dimension" INTEGER NOT NULL,
    "embedding256" vector(256),
    "embedding768" vector(768),
    "embedding1024" vector(1024),
    "embedding1536" vector(1536),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ChunkEmbedding_pkey" PRIMARY KEY ("id"),
    -- Exactly one dimension column is set, and it matches `dimension`.
    CONSTRAINT "ChunkEmbedding_dimension_column_check" CHECK (
      ("dimension" = 256  AND "embedding256"  IS NOT NULL AND "embedding768" IS NULL AND "embedding1024" IS NULL AND "embedding1536" IS NULL) OR
      ("dimension" = 768  AND "embedding768"  IS NOT NULL AND "embedding256" IS NULL AND "embedding1024" IS NULL AND "embedding1536" IS NULL) OR
      ("dimension" = 1024 AND "embedding1024" IS NOT NULL AND "embedding256" IS NULL AND "embedding768"  IS NULL AND "embedding1536" IS NULL) OR
      ("dimension" = 1536 AND "embedding1536" IS NOT NULL AND "embedding256" IS NULL AND "embedding768"  IS NULL AND "embedding1024" IS NULL)
    )
);

CREATE INDEX "ChunkEmbedding_workspaceId_idx" ON "ChunkEmbedding"("workspaceId");
CREATE INDEX "ChunkEmbedding_workspaceId_embeddingModel_dimension_idx"
  ON "ChunkEmbedding"("workspaceId", "embeddingModel", "dimension");
CREATE INDEX "ChunkEmbedding_chunkId_idx" ON "ChunkEmbedding"("chunkId");
CREATE UNIQUE INDEX "ChunkEmbedding_chunkId_embeddingModel_key"
  ON "ChunkEmbedding"("chunkId", "embeddingModel");

ALTER TABLE "ChunkEmbedding" ADD CONSTRAINT "ChunkEmbedding_workspaceId_fkey"
  FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ChunkEmbedding" ADD CONSTRAINT "ChunkEmbedding_chunkId_fkey"
  FOREIGN KEY ("chunkId") REFERENCES "DocumentChunk"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Partial HNSW cosine indexes, one per dimension column.
-- m/ef_construction are starting points; tune with EXPLAIN ANALYZE and
-- measured recall on production-like volume (tenant-filtered ANN can
-- under-return; pgvector >= 0.8 hnsw.iterative_scan mitigates).
CREATE INDEX "ChunkEmbedding_embedding256_hnsw_idx"
  ON "ChunkEmbedding" USING hnsw ("embedding256" vector_cosine_ops)
  WITH (m = 16, ef_construction = 64) WHERE "embedding256" IS NOT NULL;
CREATE INDEX "ChunkEmbedding_embedding768_hnsw_idx"
  ON "ChunkEmbedding" USING hnsw ("embedding768" vector_cosine_ops)
  WITH (m = 16, ef_construction = 64) WHERE "embedding768" IS NOT NULL;
CREATE INDEX "ChunkEmbedding_embedding1024_hnsw_idx"
  ON "ChunkEmbedding" USING hnsw ("embedding1024" vector_cosine_ops)
  WITH (m = 16, ef_construction = 64) WHERE "embedding1024" IS NOT NULL;
CREATE INDEX "ChunkEmbedding_embedding1536_hnsw_idx"
  ON "ChunkEmbedding" USING hnsw ("embedding1536" vector_cosine_ops)
  WITH (m = 16, ef_construction = 64) WHERE "embedding1536" IS NOT NULL;

-- ------------------------------------------------------------------- backfill
-- Provenance: the legacy Json column never recorded the exact model, so
-- backfilled rows are labelled honestly by method+dimension
-- ('local-hash-256', 'legacy-provider-1536', ...). The code wave should
-- re-embed 'legacy-*' rows with the configured provider model and then
-- delete the legacy rows; until then they remain searchable in their own
-- vector space and are never mixed with another model's rows.
-- Only all-numeric Json arrays of a supported length are cast; anything
-- else is left in place (no data loss) for the re-embedding job.

INSERT INTO "ChunkEmbedding"
  ("id", "workspaceId", "chunkId", "embeddingModel", "embeddingMethod",
   "dimension", "embedding256", "createdAt", "updatedAt")
SELECT 'cemb_' || md5(c."id" || ':' || m.model),
       c."workspaceId", c."id", m.model, d."embeddingMethod",
       256, (c."embedding"::text)::vector(256),
       CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "DocumentChunk" c
JOIN "Document" d ON d."id" = c."documentId"
CROSS JOIN LATERAL (SELECT CASE WHEN d."embeddingMethod" = 'local-hash'
                                THEN 'local-hash-256'
                                ELSE 'legacy-provider-256' END AS model) m
WHERE c."embedding" IS NOT NULL
  AND jsonb_typeof(c."embedding"::jsonb) = 'array'
  AND jsonb_array_length(c."embedding"::jsonb) = 256
  AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(c."embedding"::jsonb) e
                  WHERE jsonb_typeof(e) <> 'number')
ON CONFLICT ("chunkId", "embeddingModel") DO NOTHING;

INSERT INTO "ChunkEmbedding"
  ("id", "workspaceId", "chunkId", "embeddingModel", "embeddingMethod",
   "dimension", "embedding768", "createdAt", "updatedAt")
SELECT 'cemb_' || md5(c."id" || ':' || m.model),
       c."workspaceId", c."id", m.model, d."embeddingMethod",
       768, (c."embedding"::text)::vector(768),
       CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "DocumentChunk" c
JOIN "Document" d ON d."id" = c."documentId"
CROSS JOIN LATERAL (SELECT CASE WHEN d."embeddingMethod" = 'local-hash'
                                THEN 'legacy-local-hash-768'
                                ELSE 'legacy-provider-768' END AS model) m
WHERE c."embedding" IS NOT NULL
  AND jsonb_typeof(c."embedding"::jsonb) = 'array'
  AND jsonb_array_length(c."embedding"::jsonb) = 768
  AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(c."embedding"::jsonb) e
                  WHERE jsonb_typeof(e) <> 'number')
ON CONFLICT ("chunkId", "embeddingModel") DO NOTHING;

INSERT INTO "ChunkEmbedding"
  ("id", "workspaceId", "chunkId", "embeddingModel", "embeddingMethod",
   "dimension", "embedding1024", "createdAt", "updatedAt")
SELECT 'cemb_' || md5(c."id" || ':' || m.model),
       c."workspaceId", c."id", m.model, d."embeddingMethod",
       1024, (c."embedding"::text)::vector(1024),
       CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "DocumentChunk" c
JOIN "Document" d ON d."id" = c."documentId"
CROSS JOIN LATERAL (SELECT CASE WHEN d."embeddingMethod" = 'local-hash'
                                THEN 'legacy-local-hash-1024'
                                ELSE 'legacy-provider-1024' END AS model) m
WHERE c."embedding" IS NOT NULL
  AND jsonb_typeof(c."embedding"::jsonb) = 'array'
  AND jsonb_array_length(c."embedding"::jsonb) = 1024
  AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(c."embedding"::jsonb) e
                  WHERE jsonb_typeof(e) <> 'number')
ON CONFLICT ("chunkId", "embeddingModel") DO NOTHING;

INSERT INTO "ChunkEmbedding"
  ("id", "workspaceId", "chunkId", "embeddingModel", "embeddingMethod",
   "dimension", "embedding1536", "createdAt", "updatedAt")
SELECT 'cemb_' || md5(c."id" || ':' || m.model),
       c."workspaceId", c."id", m.model, d."embeddingMethod",
       1536, (c."embedding"::text)::vector(1536),
       CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "DocumentChunk" c
JOIN "Document" d ON d."id" = c."documentId"
CROSS JOIN LATERAL (SELECT CASE WHEN d."embeddingMethod" = 'local-hash'
                                THEN 'legacy-local-hash-1536'
                                ELSE 'legacy-provider-1536' END AS model) m
WHERE c."embedding" IS NOT NULL
  AND jsonb_typeof(c."embedding"::jsonb) = 'array'
  AND jsonb_array_length(c."embedding"::jsonb) = 1536
  AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(c."embedding"::jsonb) e
                  WHERE jsonb_typeof(e) <> 'number')
ON CONFLICT ("chunkId", "embeddingModel") DO NOTHING;

-- Record provenance on the chunk rows that were backfilled.
UPDATE "DocumentChunk" c
SET "embeddingModel" = e."embeddingModel",
    "embeddingDimension" = e."dimension"
FROM "ChunkEmbedding" e
WHERE e."chunkId" = c."id"
  AND c."embeddingModel" IS NULL;

-- ------------------------------------------------------------------------ RLS
-- Same pattern as Phase 9 (20270101021000_phase9_rls): default-deny,
-- tenant context via app.workspace_id, bypass only on the system lane.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "ChunkEmbedding" TO devpilot_app;
ALTER TABLE "ChunkEmbedding" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ChunkEmbedding" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "ChunkEmbedding";
CREATE POLICY tenant_isolation ON "ChunkEmbedding" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

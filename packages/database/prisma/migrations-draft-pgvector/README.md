# pgvector migration — DRAFT (superseded by Phase 10)

Phase 9 design draft, kept for history. **Promoted in Phase 10** as
`../migrations/20270101022000_phase10_pgvector` with a different shape
than sketched here: a separate `ChunkEmbedding` table with
dimension-typed vector columns (256/768/1024/1536) instead of one
`embeddingVector vector(1536)` column, so BYOK models of different
dimensions never mix vector spaces. See `docs/phase10-schema.md` for the
as-built design, backfill, and verification. Do not apply the SQL in
this folder.

## Files

- `0001_pgvector_draft.sql` — extension, `embeddingVector vector(1536)`
  placeholder column, `embeddingModel` tracking column, HNSW cosine index
  (partial), generated `contentTsv` + GIN for the lexical side of hybrid
  search, tenant-aware query examples (vector + RRF hybrid), rollback sketch.

## Decisions required before promotion

1. **Embedding dimension.** `vector(N)` is fixed at creation. Pick N from
   the real production embedding model (1536 = OpenAI
   `text-embedding-3-small`; 3072 = `-large`; common Ollama models
   768/1024). The ai-core local-hash fallback is 256-dim and belongs to a
   different vector space — local-hash chunks must be re-embedded with the
   provider model, never cast into the provider column.
2. **One model per column.** If workspaces can BYOK different embedding
   models/dimensions, one column cannot serve all of them. Options:
   platform-standard embedding model for RAG, per-dimension columns, or a
   separate `ChunkEmbedding` table keyed by (chunkId, model). Decide with
   product before migrating; `embeddingModel` in the draft only tracks
   provenance, it does not solve mixed dimensions.
3. **Lexical ranking.** `ts_rank_cd` is not BM25. Accept it, add a BM25
   extension (e.g. ParadeDB `pg_search`), or keep lexical scoring in the
   app layer. The draft assumes `ts_rank_cd` + RRF fusion.
4. **HNSW parameters + filtered recall.** `m=16, ef_construction=64` are
   starting points. Tenant-filtered ANN can under-return; pgvector ≥ 0.8
   `hnsw.iterative_scan` mitigates. Validate recall/latency with
   `EXPLAIN ANALYZE` on production-like volume per tenant size.

## Promotion checklist

1. Confirm pgvector is available in every environment (local embedded
   Postgres, CI, staging, production/managed). Record the version.
2. Create a real migration (`prisma migrate dev --create-only`), paste the
   reviewed SQL, adjust the dimension.
3. Update `schema.prisma`: add
   `embeddingVector Unsupported("vector(1536)")?` and `embeddingModel String?`
   to `DocumentChunk` (keep the Json column until backfill is verified).
4. Backfill in batches from a worker: only `embeddingMethod = 'provider'`
   rows with matching dimension are cast; re-embed the rest. Verify counts
   and spot-check cosine results against the in-memory implementation.
5. Switch retrieval to the SQL hybrid query behind a flag; keep the
   in-memory path as fallback. Membership check + 404 semantics stay in
   the service layer; `workspaceId` filtering in SQL is defense in depth.
6. Load-test filtered ANN per tenant size; tune `ef_search` /
   iterative scan; document measured recall.
7. Only then consider dropping the Json `embedding` column in a follow-up
   migration.

## Honest status

Untested against a real PostgreSQL + pgvector instance in this phase (no
Docker/psql on the Phase 9 box; see `PHASE_9_PLAN.md`). The SQL follows
documented pgvector syntax but must be executed and measured before any
claim of working vector search.

/**
 * Phase 10 (W7) — pgvector raw-SQL builders for the ChunkEmbedding table
 * (docs/phase10-schema.md §1). Pure functions, no DB access: PrismaStore
 * executes these with bound parameters inside the RLS tenant context.
 *
 * Column selection is by embedding dimension ONLY from this allowlist —
 * the column name is interpolated into SQL, so it must never come from
 * user input. Supported dimensions mirror the schema CHECK constraint:
 * 256 (local-hash), 768/1024 (common Ollama), 1536 (OpenAI small).
 * Anything else (e.g. 3072, or a 5-dim test fixture) returns null and the
 * caller keeps the labelled Json/in-memory fallback — never a broken write.
 */

export const SUPPORTED_EMBEDDING_DIMENSIONS = [256, 768, 1024, 1536] as const;
export type SupportedEmbeddingDimension = (typeof SUPPORTED_EMBEDDING_DIMENSIONS)[number];

export function embeddingColumnForDimension(dimension: number): string | null {
  return (SUPPORTED_EMBEDDING_DIMENSIONS as readonly number[]).includes(dimension)
    ? `embedding${dimension}`
    : null;
}

export function isSupportedEmbeddingDimension(dimension: number): dimension is SupportedEmbeddingDimension {
  return embeddingColumnForDimension(dimension) !== null;
}

/**
 * Serialize a vector to the pgvector text literal "[0.1,0.2,...]".
 * Rejects non-finite values: a NaN/Infinity component would silently
 * poison cosine distances for the whole tenant corpus.
 */
export function vectorLiteral(vector: number[]): string {
  if (!vector.length) throw new Error('embedding vector must not be empty');
  for (const v of vector) {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new Error('embedding vector contains a non-finite value');
    }
  }
  return `[${vector.join(',')}]`;
}

/**
 * Upsert one ChunkEmbedding row. Parameters:
 *   $1 id, $2 workspaceId, $3 chunkId, $4 embeddingModel,
 *   $5 embeddingMethod, $6 dimension, $7 vector literal (cast to vector(n))
 * Conflict target is the schema unique (chunkId, embeddingModel); the
 * update also clears the other dimension columns so a model whose
 * dimension changed cannot leave a stale vector behind (CHECK enforces
 * exactly one non-null dimension column).
 */
export function buildChunkEmbeddingUpsertSql(dimension: number): string | null {
  const column = embeddingColumnForDimension(dimension);
  if (!column) return null;
  const others = SUPPORTED_EMBEDDING_DIMENSIONS
    .filter((d) => d !== dimension)
    .map((d) => `"embedding${d}" = NULL`)
    .join(', ');
  return `INSERT INTO "ChunkEmbedding"
  (id, "workspaceId", "chunkId", "embeddingModel", "embeddingMethod", dimension,
   "${column}", "createdAt", "updatedAt")
VALUES ($1, $2, $3, $4, $5, $6, $7::vector(${dimension}), now(), now())
ON CONFLICT ("chunkId", "embeddingModel")
DO UPDATE SET "${column}" = EXCLUDED."${column}", ${others},
  "workspaceId" = EXCLUDED."workspaceId",
  "embeddingMethod" = EXCLUDED."embeddingMethod",
  dimension = EXCLUDED.dimension,
  "updatedAt" = now()`;
}

/**
 * Tenant-aware ANN search (cosine distance <=>). Parameters:
 *   $1 vector literal, $2 workspaceId, $3 embeddingModel, $4 limit
 * The workspaceId predicate is mandatory and literal in the SQL (RLS is
 * the second line of defence, bound by PrismaStore's tenant context);
 * embeddingModel is never mixed across vector spaces. Returns cosine
 * similarity (1 - distance) so callers fuse it with BM25 directly.
 */
export function buildAnnSearchSql(dimension: number): string | null {
  const column = embeddingColumnForDimension(dimension);
  if (!column) return null;
  return `SELECT c.id AS "chunkId", c."documentId", c."chunkIndex", c.content,
       d.title AS "documentTitle",
       1 - (e."${column}" <=> $1::vector(${dimension})) AS cosine
FROM "ChunkEmbedding" e
JOIN "DocumentChunk" c ON c.id = e."chunkId"
JOIN "Document" d ON d.id = c."documentId"
WHERE e."workspaceId" = $2 AND e."embeddingModel" = $3
  AND e."${column}" IS NOT NULL AND d."deletedAt" IS NULL
ORDER BY e."${column}" <=> $1::vector(${dimension})
LIMIT $4`;
}

/** Probe: extension installed AND the Phase 10 table migrated. */
export const PGVECTOR_PROBE_SQL = `SELECT
  EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') AS "extensionPresent",
  to_regclass('"ChunkEmbedding"') IS NOT NULL AS "tablePresent"`;

import {
  UNTRUSTED_SYSTEM_RULE, cosineSimilarity, localEmbedding, redactSecrets, wrapUntrusted,
} from '../ai-core';
import { Citation, MetadataFilter, RagChunk, SearchHit } from './types';

/**
 * Hybrid retrieval: BM25 (lexical) + cosine over embeddings, with metadata
 * filtering applied BEFORE scoring.
 *
 * Tenant isolation: MetadataFilter.workspaceId is mandatory and every
 * candidate is filtered first; BM25 document frequencies are computed over
 * the filtered subset only, so one tenant's corpus cannot influence (or be
 * inferred from) another tenant's scores. This in-memory implementation is
 * the reference/fallback path — production scale belongs in pgvector
 * (see packages/database/prisma/migrations-draft-pgvector).
 *
 * Prompt-injection: retrieved chunk text is untrusted data. buildRagContext
 * wraps every snippet with ai-core wrapUntrusted and RAG_SYSTEM_RULE extends
 * UNTRUSTED_SYSTEM_RULE with citation instructions. Callers must put
 * RAG_SYSTEM_RULE in the system prompt.
 */

export const RAG_SYSTEM_RULE =
  `${UNTRUSTED_SYSTEM_RULE} Answer using only the numbered sources when they are relevant; ` +
  'cite sources inline as [1], [2], etc. If the sources do not contain the answer, say so ' +
  'instead of inventing facts. Never cite a source number that was not provided.';

/** Unicode-aware tokenizer (Arabic + Latin + digits). No stopword removal. */
export function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => t.length >= 2);
}

export function matchesFilter(chunk: RagChunk, filter: MetadataFilter): boolean {
  if (!filter.workspaceId) throw new Error('workspaceId filter is required (tenant isolation)');
  if (chunk.workspaceId !== filter.workspaceId) return false;
  const m = chunk.metadata;
  if (filter.knowledgeBaseId && m.knowledgeBaseId !== filter.knowledgeBaseId) return false;
  if (filter.documentIds?.length && !filter.documentIds.includes(chunk.documentId)) return false;
  if (filter.sourceTypes?.length && !(m.sourceType && filter.sourceTypes.includes(m.sourceType))) return false;
  if (filter.formats?.length && !filter.formats.includes(m.format)) return false;
  if (filter.languages?.length && !(m.language && filter.languages.includes(m.language))) return false;
  if (filter.tagsAny?.length && !(m.tags ?? []).some((t) => filter.tagsAny?.includes(t))) return false;
  if (filter.createdAfter && !(m.createdAt && m.createdAt >= filter.createdAfter)) return false;
  if (filter.createdBefore && !(m.createdAt && m.createdAt <= filter.createdBefore)) return false;
  return true;
}

export interface Bm25Options { k1?: number; b?: number }

/** BM25 scores for `query` over an already-filtered candidate set. */
export function bm25Scores(candidates: RagChunk[], query: string, opts: Bm25Options = {}): Map<string, number> {
  const k1 = opts.k1 ?? 1.2;
  const b = opts.b ?? 0.75;
  const queryTerms = [...new Set(tokenize(query))];
  const scores = new Map<string, number>();
  if (!candidates.length || !queryTerms.length) return scores;

  const docs = candidates.map((c) => {
    const tokens = tokenize(`${c.metadata.heading ?? ''} ${c.content}`);
    const tf = new Map<string, number>();
    for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
    return { id: c.id, tf, len: Math.max(1, tokens.length) };
  });
  const avgLen = docs.reduce((a, d) => a + d.len, 0) / docs.length;
  const df = new Map<string, number>();
  for (const term of queryTerms) {
    df.set(term, docs.reduce((a, d) => a + (d.tf.has(term) ? 1 : 0), 0));
  }
  const n = docs.length;
  for (const doc of docs) {
    let score = 0;
    for (const term of queryTerms) {
      const tf = doc.tf.get(term) ?? 0;
      if (!tf) continue;
      const docFreq = df.get(term) ?? 0;
      const idf = Math.log(1 + (n - docFreq + 0.5) / (docFreq + 0.5));
      score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * doc.len) / avgLen)));
    }
    if (score > 0) scores.set(doc.id, score);
  }
  return scores;
}

export interface HybridSearchOptions {
  filter: MetadataFilter;
  limit?: number;
  /** Provider embedding for the query; absent = local-hash fallback. */
  queryEmbedding?: number[];
  /** Relative weights; normalized internally. Default bm25 0.4 / vector 0.6. */
  weights?: { bm25?: number; vector?: number };
  minScore?: number;
  bm25?: Bm25Options;
}

/**
 * Hybrid search over in-memory chunks. Chunks without a stored embedding
 * (or whose dimension differs from the query vector) fall back to the
 * deterministic local-hash embedding and are labelled as such — results are
 * never misrepresented as provider-embedding quality.
 */
export function hybridSearch(chunks: RagChunk[], query: string, opts: HybridSearchOptions): SearchHit[] {
  const limit = opts.limit ?? 8;
  const candidates = chunks.filter((c) => matchesFilter(c, opts.filter));
  if (!candidates.length || !query.trim()) return [];

  const bm25 = bm25Scores(candidates, query, opts.bm25);
  const maxBm25 = Math.max(0, ...bm25.values());
  const queryVec = opts.queryEmbedding?.length ? opts.queryEmbedding : localEmbedding(query);
  const queryMethod: 'provider' | 'local-hash' = opts.queryEmbedding?.length ? 'provider' : 'local-hash';

  const wBm25Raw = opts.weights?.bm25 ?? 0.4;
  const wVectorRaw = opts.weights?.vector ?? 0.6;
  const wSum = wBm25Raw + wVectorRaw || 1;
  const wBm25 = wBm25Raw / wSum;
  const wVector = wVectorRaw / wSum;

  const hits: SearchHit[] = candidates.map((chunk) => {
    const bm25Raw = bm25.get(chunk.id) ?? 0;
    const bm25Norm = maxBm25 > 0 ? bm25Raw / maxBm25 : 0;
    let cosine: number | null = null;
    let method: 'provider' | 'local-hash' | null = null;
    if (chunk.embedding?.length && chunk.embedding.length === queryVec.length) {
      cosine = cosineSimilarity(queryVec, chunk.embedding);
      method = queryMethod === 'provider' && chunk.embeddingMethod === 'provider' ? 'provider' : 'local-hash';
    } else if (queryMethod === 'local-hash') {
      cosine = cosineSimilarity(queryVec, localEmbedding(chunk.content));
      method = 'local-hash';
    }
    // Provider query vector vs unembedded chunk: no honest cosine — BM25 only.
    const vectorPart = cosine === null ? 0 : Math.max(0, cosine);
    const score = wBm25 * bm25Norm + wVector * vectorPart;
    return { chunk, score, bm25: bm25Raw, cosine, embeddingMethod: method };
  });

  return hits
    .filter((h) => h.score > (opts.minScore ?? 0) && (h.bm25 > 0 || (h.cosine ?? 0) > 0.05))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

/** BM25-only search (no embeddings involved at all). */
export function bm25Search(chunks: RagChunk[], query: string, filter: MetadataFilter, limit = 8): SearchHit[] {
  const candidates = chunks.filter((c) => matchesFilter(c, filter));
  const scores = bm25Scores(candidates, query);
  return candidates
    .filter((c) => (scores.get(c.id) ?? 0) > 0)
    .map((chunk) => ({
      chunk, score: scores.get(chunk.id) ?? 0, bm25: scores.get(chunk.id) ?? 0,
      cosine: null, embeddingMethod: null,
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

// ---------------------------------------------------------------- citations

export function buildCitations(hits: SearchHit[], snippetChars = 400): Citation[] {
  return hits.map((hit, i) => ({
    index: i + 1,
    documentId: hit.chunk.documentId,
    chunkId: hit.chunk.id,
    chunkIndex: hit.chunk.chunkIndex,
    title: hit.chunk.metadata.title ?? null,
    heading: hit.chunk.metadata.heading,
    locator: hit.chunk.metadata.locator,
    snippet: redactSecrets(hit.chunk.content).slice(0, snippetChars),
    score: hit.score,
  }));
}

/**
 * Prompt-ready context block. Every snippet is wrapped as untrusted data
 * (ai-core guard) and numbered for [n] citations. Pair with RAG_SYSTEM_RULE.
 */
export function buildRagContext(
  hits: SearchHit[], opts: { maxCharsPerChunk?: number; maxTotalChars?: number } = {},
): { context: string; citations: Citation[] } {
  const perChunk = opts.maxCharsPerChunk ?? 1200;
  const maxTotal = opts.maxTotalChars ?? 8000;
  const citations = buildCitations(hits);
  const blocks: string[] = [];
  let used = 0;
  hits.forEach((hit, i) => {
    const label = `source-${i + 1}${hit.chunk.metadata.title ? ` ${hit.chunk.metadata.title}` : ''}`.slice(0, 120);
    const block = `[${i + 1}] ${wrapUntrusted(label, redactSecrets(hit.chunk.content), perChunk)}`;
    if (used + block.length > maxTotal && blocks.length) return;
    blocks.push(block);
    used += block.length;
  });
  return { context: blocks.join('\n\n'), citations: citations.slice(0, blocks.length) };
}

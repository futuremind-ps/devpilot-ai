/**
 * Phase 9 (P2 AI/RAG) — standalone RAG types.
 *
 * These modules are deliberately decoupled from the NestJS service /
 * controller / Prisma schema (owned by other Phase 9 workers). The service
 * layer merges them later: parse -> chunk -> embed -> persist, and
 * hybridSearch -> buildRagContext -> providerChat.
 */

export type RagFormat =
  | 'pdf' | 'docx' | 'txt' | 'markdown' | 'csv' | 'json'
  | 'openapi' | 'code' | 'text';

export interface ParsedSection {
  /** Heading / symbol / sheet label for citations, when known. */
  heading: string | null;
  text: string;
  /** Human locator inside the source, e.g. "page-stream 3", "rows 1-100". */
  locator: string | null;
}

export interface ParsedDocument {
  format: RagFormat;
  title: string | null;
  /** Full extracted text (sections joined). Secrets are redacted. */
  text: string;
  sections: ParsedSection[];
  metadata: Record<string, string | number | boolean | string[]>;
  /**
   * Machine-readable honesty flags, e.g. 'pdf_no_text_extracted',
   * 'csv_rows_truncated', 'openapi_yaml_minimal'. Never silently degrade.
   */
  warnings: string[];
}

export interface RagChunkMetadata {
  heading: string | null;
  locator: string | null;
  format: RagFormat;
  language?: string;
  knowledgeBaseId?: string;
  sourceType?: string;
  title?: string;
  tags?: string[];
  /** ISO timestamp of the source document, for date filtering. */
  createdAt?: string;
  [key: string]: unknown;
}

export interface RagChunk {
  id: string;
  /** Tenant scope. Mandatory: search refuses to run without it. */
  workspaceId: string;
  documentId: string;
  chunkIndex: number;
  content: string;
  tokenEstimate: number;
  /** Provider or local-hash vector; absent = compute local fallback. */
  embedding?: number[];
  embeddingMethod?: 'provider' | 'local-hash';
  metadata: RagChunkMetadata;
}

export interface MetadataFilter {
  /** Tenant isolation: required, applied before any scoring. */
  workspaceId: string;
  knowledgeBaseId?: string;
  documentIds?: string[];
  sourceTypes?: string[];
  formats?: RagFormat[];
  languages?: string[];
  /** Chunk must carry at least one of these tags. */
  tagsAny?: string[];
  createdAfter?: string;
  createdBefore?: string;
}

export interface SearchHit {
  chunk: RagChunk;
  /** Combined hybrid score (or BM25-only score for bm25 search). */
  score: number;
  bm25: number;
  cosine: number | null;
  embeddingMethod: 'provider' | 'local-hash' | null;
}

export interface Citation {
  /** 1-based marker used in the prompt/context, e.g. [1]. */
  index: number;
  documentId: string;
  chunkId: string;
  chunkIndex: number;
  title: string | null;
  heading: string | null;
  locator: string | null;
  snippet: string;
  score: number;
}

export class RagParseError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

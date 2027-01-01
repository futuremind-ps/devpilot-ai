import { chunkText, redactSecrets } from '../ai-core';
import { ParsedDocument, RagChunk } from './types';

/**
 * Section-aware chunking on top of ai-core chunkText (boundary-aware,
 * overlapping). Each chunk keeps its section heading/locator so citations
 * can point back into the source document.
 */

export interface ChunkOptions {
  documentId: string;
  workspaceId: string;
  knowledgeBaseId?: string;
  sourceType?: string;
  tags?: string[];
  createdAt?: string;
  /** Target chunk size in characters (default 1200, ai-core default). */
  size?: number;
  overlap?: number;
  maxChunks?: number;
  /** Injectable id factory (service passes its cuid/uuid generator). */
  makeId?: () => string;
}

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export function chunkParsedDocument(doc: ParsedDocument, opts: ChunkOptions): RagChunk[] {
  const size = opts.size ?? 1200;
  const overlap = opts.overlap ?? 200;
  const maxChunks = opts.maxChunks ?? 500;
  const chunks: RagChunk[] = [];
  const language = typeof doc.metadata.language === 'string' ? doc.metadata.language : undefined;

  for (const section of doc.sections) {
    if (chunks.length >= maxChunks) break;
    const pieces = section.text.length <= size ? [section.text] : chunkText(section.text, size, overlap);
    for (const piece of pieces) {
      if (chunks.length >= maxChunks) break;
      const content = redactSecrets(piece).trim();
      if (!content) continue;
      const chunkIndex = chunks.length;
      chunks.push({
        id: opts.makeId ? opts.makeId() : `${opts.documentId}:${chunkIndex}`,
        workspaceId: opts.workspaceId,
        documentId: opts.documentId,
        chunkIndex,
        content,
        tokenEstimate: estimateTokens(content),
        metadata: {
          heading: section.heading,
          locator: section.locator,
          format: doc.format,
          ...(language ? { language } : {}),
          ...(opts.knowledgeBaseId ? { knowledgeBaseId: opts.knowledgeBaseId } : {}),
          ...(opts.sourceType ? { sourceType: opts.sourceType } : {}),
          ...(doc.title ? { title: doc.title } : {}),
          ...(opts.tags?.length ? { tags: opts.tags } : {}),
          ...(opts.createdAt ? { createdAt: opts.createdAt } : {}),
        },
      });
    }
  }
  return chunks;
}

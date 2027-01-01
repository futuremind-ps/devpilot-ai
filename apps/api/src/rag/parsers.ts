import { inflateRawSync, inflateSync } from 'node:zlib';
import { redactSecrets } from '../ai-core';
import { ParsedDocument, ParsedSection, RagFormat, RagParseError } from './types';

/**
 * Phase 9 document parsers — zero new dependencies (node:zlib only).
 *
 * Honest limits:
 * - PDF: basic text extraction from content streams (FlateDecode inflate,
 *   Tj/TJ/'/" operators, literal + hex strings, basic ToUnicode bfchar /
 *   bfrange). No OCR (scanned PDFs yield no text + warning), encrypted PDFs
 *   are rejected, complex font encodings / ligatures / column layout may
 *   garble or reorder text. This is NOT a replacement for pdf.js/poppler.
 * - DOCX: zip central-directory reader + word/document.xml w:t extraction.
 *   Paragraphs and heading styles only; tables flatten to paragraph order,
 *   headers/footers/footnotes/images/textboxes are ignored.
 * - OpenAPI: full for JSON; YAML gets a minimal line scan (no YAML parser
 *   dependency) and is flagged 'openapi_yaml_minimal'.
 * Extracted text always passes through ai-core redactSecrets so credentials
 * embedded in documents never reach chunks, embeddings or prompts.
 */

export interface ParseInput {
  filename: string;
  mimeType?: string | null;
  data: Buffer;
}
export interface ParseOptions {
  maxBytes?: number;
  maxCsvRows?: number;
  maxJsonEntries?: number;
}

const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;

const CODE_LANGUAGES: Record<string, string> = {
  ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript',
  mjs: 'javascript', cjs: 'javascript', py: 'python', rb: 'ruby', go: 'go',
  rs: 'rust', java: 'java', kt: 'kotlin', swift: 'swift', c: 'c', h: 'c',
  cpp: 'cpp', cc: 'cpp', cs: 'csharp', php: 'php', sh: 'shell', bash: 'shell',
  sql: 'sql', html: 'html', css: 'css', scss: 'css', vue: 'vue', dart: 'dart',
  ex: 'elixir', erl: 'erlang', hs: 'haskell', lua: 'lua', pl: 'perl',
  r: 'r', scala: 'scala', toml: 'toml', ini: 'ini', env: 'env',
  dockerfile: 'dockerfile', tf: 'terraform', proto: 'protobuf', graphql: 'graphql',
};

function extensionOf(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? filename;
  if (/^dockerfile$/i.test(base)) return 'dockerfile';
  if (/^readme(\..*)?$/i.test(base)) return 'md';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

export function detectFormat(filename: string, mimeType?: string | null): RagFormat | null {
  const ext = extensionOf(filename);
  const mime = (mimeType ?? '').toLowerCase();
  if (ext === 'pdf' || mime === 'application/pdf') return 'pdf';
  if (ext === 'docx' || mime.includes('wordprocessingml')) return 'docx';
  if (ext === 'md' || ext === 'markdown' || mime === 'text/markdown') return 'markdown';
  if (ext === 'csv' || ext === 'tsv' || mime === 'text/csv') return 'csv';
  if (ext === 'json' || mime === 'application/json') return 'json';
  if (ext === 'yaml' || ext === 'yml') return 'openapi'; // refined after sniffing
  if (ext === 'txt' || mime === 'text/plain') return 'txt';
  if (CODE_LANGUAGES[ext]) return 'code';
  return null;
}

function finish(
  format: RagFormat, title: string | null, sections: ParsedSection[],
  metadata: ParsedDocument['metadata'], warnings: string[],
): ParsedDocument {
  const clean = sections
    .map((s) => ({ ...s, text: redactSecrets(s.text.replace(/\r\n/g, '\n')).trim() }))
    .filter((s) => s.text.length > 0);
  return {
    format,
    title: title ? redactSecrets(title).slice(0, 300) : null,
    text: clean.map((s) => s.text).join('\n\n'),
    sections: clean,
    metadata,
    warnings,
  };
}

// ------------------------------------------------------------------ text/md

function parseMarkdown(text: string): ParsedSection[] {
  const sections: ParsedSection[] = [];
  let heading: string | null = null;
  let buf: string[] = [];
  let inFence = false;
  const flush = () => {
    if (buf.join('\n').trim()) sections.push({ heading, text: buf.join('\n'), locator: heading ? `section: ${heading}` : null });
    buf = [];
  };
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    const m = !inFence && line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (m) { flush(); heading = m[2].trim(); buf.push(line); } else buf.push(line);
  }
  flush();
  return sections.length ? sections : [{ heading: null, text, locator: null }];
}

// ---------------------------------------------------------------------- csv

/** RFC-4180-ish CSV/TSV parser: quotes, escaped quotes, CRLF, embedded \n. */
export function parseCsvRows(text: string, delimiter = ','): string[][] {
  const rows: string[][] = [];
  let row: string[] = []; let cell = ''; let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === delimiter) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim() !== '')) rows.push(row);
  return rows;
}

function parseCsv(text: string, delimiter: string, maxRows: number): { sections: ParsedSection[]; metadata: ParsedDocument['metadata']; warnings: string[] } {
  const rows = parseCsvRows(text, delimiter);
  if (!rows.length) throw new RagParseError('parse_failed', 'CSV contains no rows');
  const header = rows[0].map((h, i) => h.trim() || `column_${i + 1}`);
  const dataRows = rows.slice(1);
  const warnings: string[] = [];
  const rendered = dataRows.slice(0, maxRows);
  if (dataRows.length > maxRows) warnings.push('csv_rows_truncated');
  const sections: ParsedSection[] = [];
  const perSection = 100;
  for (let i = 0; i < rendered.length; i += perSection) {
    const slice = rendered.slice(i, i + perSection);
    const lines = slice.map((r) => header.map((h, j) => `${h}: ${(r[j] ?? '').trim()}`).join('; '));
    sections.push({ heading: null, text: lines.join('\n'), locator: `rows ${i + 1}-${i + slice.length}` });
  }
  if (!sections.length) sections.push({ heading: null, text: `columns: ${header.join(', ')}`, locator: 'header' });
  return { sections, metadata: { columns: header, rowCount: dataRows.length }, warnings };
}

// --------------------------------------------------------------------- json

function flattenJson(value: unknown, path: string, lines: string[], budget: { left: number }, depth: number): void {
  if (budget.left <= 0) return;
  if (value === null || typeof value !== 'object') {
    lines.push(`${path}: ${String(value).slice(0, 500)}`);
    budget.left--;
    return;
  }
  if (depth > 8) { lines.push(`${path}: [nested object omitted]`); budget.left--; return; }
  if (Array.isArray(value)) {
    if (!value.length) { lines.push(`${path}: []`); budget.left--; return; }
    value.forEach((v, i) => flattenJson(v, `${path}[${i}]`, lines, budget, depth + 1));
    return;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (!entries.length) { lines.push(`${path}: {}`); budget.left--; return; }
  for (const [k, v] of entries) flattenJson(v, path ? `${path}.${k}` : k, lines, budget, depth + 1);
}

function isOpenApi(doc: unknown): doc is Record<string, unknown> {
  if (!doc || typeof doc !== 'object') return false;
  const d = doc as Record<string, unknown>;
  return typeof d.openapi === 'string' || typeof d.swagger === 'string';
}

function parseOpenApiJson(doc: Record<string, unknown>): { sections: ParsedSection[]; title: string | null; metadata: ParsedDocument['metadata'] } {
  const info = (doc.info ?? {}) as Record<string, unknown>;
  const title = typeof info.title === 'string' ? info.title : null;
  const sections: ParsedSection[] = [];
  const head = [
    `API: ${title ?? 'untitled'} version ${String(info.version ?? '?')}`,
    typeof info.description === 'string' ? info.description : '',
    `OpenAPI: ${String(doc.openapi ?? doc.swagger ?? '?')}`,
  ].filter(Boolean).join('\n');
  sections.push({ heading: 'API overview', text: head, locator: 'info' });

  const paths = (doc.paths ?? {}) as Record<string, Record<string, unknown>>;
  const methods = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];
  let operations = 0;
  for (const [path, item] of Object.entries(paths)) {
    for (const method of methods) {
      const op = item?.[method] as Record<string, unknown> | undefined;
      if (!op || typeof op !== 'object') continue;
      operations++;
      const params = Array.isArray(op.parameters)
        ? (op.parameters as Array<Record<string, unknown>>).map((p) => `${String(p.name)} (${String(p.in ?? 'query')}${p.required ? ', required' : ''})`).join(', ')
        : '';
      const responses = op.responses && typeof op.responses === 'object'
        ? Object.keys(op.responses as Record<string, unknown>).join(', ') : '';
      const lines = [
        `${method.toUpperCase()} ${path}`,
        typeof op.summary === 'string' ? `summary: ${op.summary}` : '',
        typeof op.description === 'string' ? `description: ${op.description.slice(0, 1000)}` : '',
        typeof op.operationId === 'string' ? `operationId: ${op.operationId}` : '',
        params ? `parameters: ${params}` : '',
        responses ? `responses: ${responses}` : '',
        Array.isArray(op.tags) ? `tags: ${(op.tags as unknown[]).join(', ')}` : '',
      ].filter(Boolean);
      sections.push({ heading: `${method.toUpperCase()} ${path}`, text: lines.join('\n'), locator: `paths.${path}.${method}` });
    }
  }
  const schemas = ((doc.components as Record<string, unknown> | undefined)?.schemas ?? {}) as Record<string, Record<string, unknown>>;
  for (const [name, schema] of Object.entries(schemas)) {
    const props = schema?.properties && typeof schema.properties === 'object'
      ? Object.entries(schema.properties as Record<string, Record<string, unknown>>)
        .map(([p, s]) => `${p}: ${String(s?.type ?? (s?.$ref ? String(s.$ref).split('/').pop() : 'object'))}`).join(', ')
      : '';
    sections.push({
      heading: `Schema ${name}`,
      text: `Schema ${name}${props ? `\nproperties: ${props}` : ''}${Array.isArray(schema?.required) ? `\nrequired: ${(schema.required as unknown[]).join(', ')}` : ''}`,
      locator: `components.schemas.${name}`,
    });
  }
  return { sections, title, metadata: { operations, schemas: Object.keys(schemas).length, apiVersion: String(info.version ?? '') } };
}

/** Minimal YAML OpenAPI scan — no YAML dependency; flagged in warnings. */
function parseOpenApiYaml(text: string): { sections: ParsedSection[]; title: string | null } {
  const title = text.match(/^\s*title:\s*(.+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, '') ?? null;
  const version = text.match(/^\s*version:\s*(.+)$/m)?.[1]?.trim() ?? '?';
  const sections: ParsedSection[] = [{ heading: 'API overview', text: `API: ${title ?? 'untitled'} version ${version}`, locator: 'info' }];
  const lines = text.split('\n');
  let currentPath: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const pathMatch = lines[i].match(/^(\s*)(\/[^\s:]*):\s*$/);
    if (pathMatch && pathMatch[1].length <= 4) { currentPath = pathMatch[2]; continue; }
    const methodMatch = lines[i].match(/^\s+(get|post|put|patch|delete|head|options):\s*$/);
    if (methodMatch && currentPath) {
      let summary = '';
      for (let j = i + 1; j < Math.min(lines.length, i + 15); j++) {
        const s = lines[j].match(/^\s+summary:\s*(.+)$/);
        if (s) { summary = s[1].trim(); break; }
        if (/^\s+(get|post|put|patch|delete):\s*$/.test(lines[j])) break;
      }
      sections.push({
        heading: `${methodMatch[1].toUpperCase()} ${currentPath}`,
        text: `${methodMatch[1].toUpperCase()} ${currentPath}${summary ? `\nsummary: ${summary}` : ''}`,
        locator: `paths.${currentPath}.${methodMatch[1]}`,
      });
    }
  }
  return { sections, title };
}

// --------------------------------------------------------------------- code

const DECL_RE = /^(export\s+)?(default\s+)?(async\s+)?(function|class|interface|type|enum|const|let|def|func|fn|struct|impl|trait|public|private|protected|module|namespace)\b.*/;
function parseCode(text: string, language: string): ParsedSection[] {
  const sections: ParsedSection[] = [];
  let heading: string | null = null;
  let buf: string[] = [];
  const flush = () => {
    if (buf.join('\n').trim()) sections.push({ heading, text: buf.join('\n'), locator: heading ? `symbol: ${heading}` : null });
    buf = [];
  };
  for (const line of text.split('\n')) {
    // Top-level declarations only (no leading indentation) start a section.
    if (DECL_RE.test(line) && buf.join('\n').trim().length > 0) {
      flush();
      heading = line.trim().slice(0, 100);
    } else if (DECL_RE.test(line) && heading === null) {
      heading = line.trim().slice(0, 100);
    }
    buf.push(line);
    if (sections.length > 500) break;
  }
  flush();
  return sections.length ? sections : [{ heading: null, text, locator: language }];
}

// --------------------------------------------------------------------- docx

interface ZipEntry { name: string; method: number; compressedSize: number; uncompressedSize: number; localOffset: number }

/** Minimal zip central-directory reader with zip-bomb guards. */
export function readZipEntries(data: Buffer): Map<string, Buffer> {
  const MAX_ENTRIES = 2000;
  const MAX_ENTRY_BYTES = 50 * 1024 * 1024;
  const MAX_TOTAL_BYTES = 100 * 1024 * 1024;
  // End Of Central Directory: scan the trailing 64KiB for the signature.
  let eocd = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 22 - 65536); i--) {
    if (data.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new RagParseError('parse_failed', 'not a valid zip/docx file (no end-of-central-directory)');
  const count = data.readUInt16LE(eocd + 10);
  if (count > MAX_ENTRIES) throw new RagParseError('too_large', `zip has ${count} entries (max ${MAX_ENTRIES})`);
  let offset = data.readUInt32LE(eocd + 16);
  const entries: ZipEntry[] = [];
  for (let n = 0; n < count; n++) {
    if (offset + 46 > data.length || data.readUInt32LE(offset) !== 0x02014b50) {
      throw new RagParseError('parse_failed', 'corrupt zip central directory');
    }
    const method = data.readUInt16LE(offset + 10);
    const compressedSize = data.readUInt32LE(offset + 20);
    const uncompressedSize = data.readUInt32LE(offset + 24);
    const nameLen = data.readUInt16LE(offset + 28);
    const extraLen = data.readUInt16LE(offset + 30);
    const commentLen = data.readUInt16LE(offset + 32);
    const localOffset = data.readUInt32LE(offset + 42);
    const name = data.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    entries.push({ name, method, compressedSize, uncompressedSize, localOffset });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  const out = new Map<string, Buffer>();
  let total = 0;
  for (const e of entries) {
    // Only OOXML payload parts are ever read; entry names are never used as
    // filesystem paths, so traversal names are inert here.
    if (!/^(word\/|docProps\/|\[Content_Types\])/.test(e.name)) continue;
    if (e.uncompressedSize > MAX_ENTRY_BYTES) throw new RagParseError('too_large', `zip entry ${e.name} exceeds size cap`);
    if (e.compressedSize > 0 && e.uncompressedSize / e.compressedSize > 200) {
      throw new RagParseError('too_large', `zip entry ${e.name} has a suspicious compression ratio`);
    }
    total += e.uncompressedSize;
    if (total > MAX_TOTAL_BYTES) throw new RagParseError('too_large', 'zip uncompressed total exceeds cap');
    const lo = e.localOffset;
    if (lo + 30 > data.length || data.readUInt32LE(lo) !== 0x04034b50) {
      throw new RagParseError('parse_failed', `corrupt local header for ${e.name}`);
    }
    const nameLen = data.readUInt16LE(lo + 26);
    const extraLen = data.readUInt16LE(lo + 28);
    const start = lo + 30 + nameLen + extraLen;
    const compressed = data.subarray(start, start + e.compressedSize);
    let content: Buffer;
    if (e.method === 0) content = Buffer.from(compressed);
    else if (e.method === 8) {
      try { content = inflateRawSync(compressed, { maxOutputLength: MAX_ENTRY_BYTES }); }
      catch { throw new RagParseError('parse_failed', `cannot inflate zip entry ${e.name}`); }
    } else throw new RagParseError('unsupported_format', `zip compression method ${e.method} not supported`);
    out.set(e.name, content);
  }
  return out;
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

function parseDocx(data: Buffer): { sections: ParsedSection[]; title: string | null; metadata: ParsedDocument['metadata']; warnings: string[] } {
  const entries = readZipEntries(data);
  const documentXml = entries.get('word/document.xml');
  if (!documentXml) throw new RagParseError('parse_failed', 'docx is missing word/document.xml');
  const xml = documentXml.toString('utf8');
  const warnings = ['docx_tables_flattened', 'docx_headers_footers_ignored'];
  const sections: ParsedSection[] = [];
  let heading: string | null = null;
  let buf: string[] = [];
  const flush = () => {
    if (buf.join('\n').trim()) sections.push({ heading, text: buf.join('\n'), locator: heading ? `section: ${heading}` : null });
    buf = [];
  };
  const paragraphs = xml.split(/<w:p[\s>]/).slice(1);
  for (const para of paragraphs) {
    const style = para.match(/<w:pStyle[^>]*w:val="([^"]+)"/)?.[1] ?? '';
    const runs: string[] = [];
    const tokenRe = /<w:t[^>]*>([^<]*)<\/w:t>|<w:tab\s*\/>|<w:br\s*\/>/g;
    let m: RegExpExecArray | null;
    while ((m = tokenRe.exec(para)) !== null) {
      if (m[1] !== undefined) runs.push(decodeXmlEntities(m[1]));
      else runs.push(m[0].startsWith('<w:tab') ? '\t' : '\n');
    }
    const text = runs.join('').trim();
    if (!text) continue;
    if (/^Heading[1-6]$/i.test(style) || /^Title$/i.test(style)) {
      flush();
      heading = text.slice(0, 200);
    }
    buf.push(text);
  }
  flush();
  let title: string | null = null;
  const core = entries.get('docProps/core.xml')?.toString('utf8');
  if (core) title = decodeXmlEntities(core.match(/<dc:title>([^<]*)<\/dc:title>/)?.[1] ?? '') || null;
  if (!sections.length) warnings.push('docx_no_text_extracted');
  return { sections, title, metadata: { paragraphs: paragraphs.length }, warnings };
}

// ---------------------------------------------------------------------- pdf

function pdfStreams(data: Buffer): Array<{ dict: string; content: Buffer }> {
  const streams: Array<{ dict: string; content: Buffer }> = [];
  let idx = 0;
  for (;;) {
    const s = data.indexOf('stream', idx);
    if (s < 0) break;
    // Skip 'endstream' hits and require a newline after the keyword.
    if (s >= 3 && data.subarray(s - 3, s).toString('latin1') === 'end') { idx = s + 6; continue; }
    let start = s + 6;
    if (data[start] === 0x0d && data[start + 1] === 0x0a) start += 2;
    else if (data[start] === 0x0a || data[start] === 0x0d) start += 1;
    else { idx = s + 6; continue; }
    const end = data.indexOf('endstream', start);
    if (end < 0) break;
    let contentEnd = end;
    if (data[contentEnd - 1] === 0x0a) contentEnd--;
    if (data[contentEnd - 1] === 0x0d) contentEnd--;
    const dict = data.subarray(Math.max(0, s - 600), s).toString('latin1');
    let content = data.subarray(start, contentEnd);
    if (/FlateDecode/.test(dict)) {
      try { content = inflateSync(content, { maxOutputLength: 64 * 1024 * 1024 }); }
      catch { idx = end + 9; continue; }
    }
    streams.push({ dict, content: Buffer.from(content) });
    idx = end + 9;
  }
  return streams;
}

/** Basic ToUnicode CMap: bfchar pairs and bfrange (sequential + array). */
function parseToUnicode(streams: Array<{ content: Buffer }>): Map<number, string> {
  const map = new Map<number, string>();
  const hexToStr = (hex: string): string => {
    let out = '';
    for (let i = 0; i + 4 <= hex.length; i += 4) out += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
    if (hex.length % 4 === 2) out += String.fromCharCode(parseInt(hex.slice(-2), 16));
    return out;
  };
  for (const { content } of streams) {
    const text = content.toString('latin1');
    if (!text.includes('beginbf')) continue;
    for (const m of text.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      // bfchar lines; bfrange handled below may overwrite — acceptable basic.
      if (m[1].length <= 4) map.set(parseInt(m[1], 16), hexToStr(m[2]));
    }
    for (const m of text.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      const lo = parseInt(m[1], 16); const hi = parseInt(m[2], 16);
      const base = parseInt(m[3].slice(-4), 16);
      if (hi - lo >= 0 && hi - lo < 1000) {
        for (let c = lo; c <= hi; c++) map.set(c, String.fromCharCode(base + (c - lo)));
      }
    }
  }
  return map;
}

function decodePdfLiteral(raw: string): string {
  return raw.replace(/\\(n|r|t|b|f|\(|\)|\\)|\\([0-7]{1,3})|\\\r?\n/g, (whole, esc: string, oct: string) => {
    if (oct) return String.fromCharCode(parseInt(oct, 8));
    switch (esc) {
      case 'n': return '\n'; case 'r': return '\r'; case 't': return '\t';
      case 'b': return '\b'; case 'f': return '\f';
      case '(': return '('; case ')': return ')'; case '\\': return '\\';
      default: return whole.startsWith('\\') && whole.length > 1 && !esc ? '' : whole;
    }
  });
}

function decodePdfHex(hex: string, toUnicode: Map<number, string>): string {
  const clean = hex.replace(/\s+/g, '');
  if (toUnicode.size && clean.length % 4 === 0 && clean.length >= 4) {
    let out = '';
    let mapped = 0;
    for (let i = 0; i < clean.length; i += 4) {
      const code = parseInt(clean.slice(i, i + 4), 16);
      const ch = toUnicode.get(code);
      if (ch !== undefined) { out += ch; mapped++; } else out += '�';
    }
    if (mapped > 0) return out;
  }
  const bytes = Buffer.from(clean.length % 2 ? `${clean}0` : clean, 'hex');
  // UTF-16BE with BOM, else latin1 single-byte.
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < bytes.length; i += 2) out += String.fromCharCode(bytes.readUInt16BE(i));
    return out;
  }
  return bytes.toString('latin1');
}

/** Extract Tj/TJ/'/" text-showing operations from one content stream. */
function pdfContentText(content: Buffer, toUnicode: Map<number, string>): string {
  const s = content.toString('latin1');
  if (!/\b(Tj|TJ|BT)\b/.test(s)) return '';
  const out: string[] = [];
  // Tokenize: literal strings, hex strings, arrays, operators/numbers.
  const tokenRe = /\((?:\\.|[^\\()])*\)|<([0-9A-Fa-f\s]+)>|\[|\]|(-?\d+(?:\.\d+)?)|([A-Za-z'"*]+)/g;
  let stack: string[] = [];
  let inArray = false;
  let arrayParts: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(s)) !== null) {
    const tok = m[0];
    if (tok === '[') { inArray = true; arrayParts = []; continue; }
    if (tok === ']') { inArray = false; stack.push(arrayParts.join('')); continue; }
    if (tok.startsWith('(')) {
      const v = decodePdfLiteral(tok.slice(1, -1));
      if (inArray) arrayParts.push(v); else stack.push(v);
      continue;
    }
    if (tok.startsWith('<') && m[1] !== undefined) {
      const v = decodePdfHex(m[1], toUnicode);
      if (inArray) arrayParts.push(v); else stack.push(v);
      continue;
    }
    if (m[2] !== undefined) {
      // TJ kerning number: large negative gap ≈ word space.
      if (inArray && Number(m[2]) < -120) arrayParts.push(' ');
      continue;
    }
    const op = m[3];
    if (op === 'Tj' || op === "'" || op === '"') {
      const v = stack.pop() ?? '';
      if (op !== 'Tj') out.push('\n');
      out.push(v);
      stack = [];
    } else if (op === 'TJ') {
      out.push(stack.pop() ?? '');
      stack = [];
    } else if (op === 'Td' || op === 'TD' || op === 'T*') {
      out.push('\n');
      stack = [];
    } else if (op === 'ET') {
      out.push('\n');
      stack = [];
    }
  }
  return out.join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function parsePdf(data: Buffer): { sections: ParsedSection[]; title: string | null; metadata: ParsedDocument['metadata']; warnings: string[] } {
  if (!data.subarray(0, 1024).toString('latin1').includes('%PDF-')) {
    throw new RagParseError('parse_failed', 'file does not start with a %PDF- header');
  }
  const head = data.toString('latin1');
  if (/\/Encrypt\b/.test(head)) {
    throw new RagParseError('unsupported_format', 'encrypted PDFs are not supported by the basic extractor');
  }
  const warnings = ['pdf_basic_extraction'];
  const streams = pdfStreams(data);
  const toUnicode = parseToUnicode(streams);
  const sections: ParsedSection[] = [];
  let pageLike = 0;
  for (const stream of streams) {
    const text = pdfContentText(stream.content, toUnicode);
    if (text) {
      pageLike++;
      sections.push({ heading: null, text, locator: `content-stream ${pageLike}` });
    }
  }
  if (!sections.length) warnings.push('pdf_no_text_extracted');
  const titleMatch = head.match(/\/Title\s*\((?:\\.|[^\\()])*\)/);
  const title = titleMatch ? decodePdfLiteral(titleMatch[0].replace(/^\/Title\s*\(/, '').slice(0, -1)) : null;
  const pageCount = (head.match(/\/Type\s*\/Page[^s]/g) ?? []).length;
  return {
    sections, title: title || null,
    metadata: { streams: streams.length, textStreams: sections.length, ...(pageCount ? { pages: pageCount } : {}) },
    warnings,
  };
}

// -------------------------------------------------------------------- entry

export function parseDocument(input: ParseInput, opts: ParseOptions = {}): ParsedDocument {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  if (input.data.length > maxBytes) {
    throw new RagParseError('too_large', `document is ${input.data.length} bytes (max ${maxBytes})`);
  }
  if (!input.data.length) throw new RagParseError('parse_failed', 'document is empty');
  const format = detectFormat(input.filename, input.mimeType);
  const ext = extensionOf(input.filename);
  const baseMeta: ParsedDocument['metadata'] = { filename: input.filename, sizeBytes: input.data.length };

  switch (format) {
    case 'pdf': {
      const r = parsePdf(input.data);
      return finish('pdf', r.title, r.sections, { ...baseMeta, ...r.metadata }, r.warnings);
    }
    case 'docx': {
      const r = parseDocx(input.data);
      return finish('docx', r.title, r.sections, { ...baseMeta, ...r.metadata }, r.warnings);
    }
    case 'markdown': {
      const text = input.data.toString('utf8');
      const sections = parseMarkdown(text);
      const title = sections.find((s) => s.heading)?.heading ?? null;
      return finish('markdown', title, sections, baseMeta, []);
    }
    case 'csv': {
      const r = parseCsv(input.data.toString('utf8'), ext === 'tsv' ? '\t' : ',', opts.maxCsvRows ?? 5000);
      return finish('csv', null, r.sections, { ...baseMeta, ...r.metadata }, r.warnings);
    }
    case 'json': {
      let doc: unknown;
      try { doc = JSON.parse(input.data.toString('utf8')); }
      catch { throw new RagParseError('parse_failed', 'invalid JSON document'); }
      if (isOpenApi(doc)) {
        const r = parseOpenApiJson(doc);
        return finish('openapi', r.title, r.sections, { ...baseMeta, ...r.metadata }, []);
      }
      const lines: string[] = [];
      const budget = { left: opts.maxJsonEntries ?? 2000 };
      flattenJson(doc, '', lines, budget, 0);
      const warnings = budget.left <= 0 ? ['json_entries_truncated'] : [];
      return finish('json', null, [{ heading: null, text: lines.join('\n'), locator: null }], baseMeta, warnings);
    }
    case 'openapi': { // yaml/yml — sniff for OpenAPI, else plain text
      const text = input.data.toString('utf8');
      if (/^\s*(openapi|swagger)\s*:/m.test(text)) {
        const r = parseOpenApiYaml(text);
        return finish('openapi', r.title, r.sections, baseMeta, ['openapi_yaml_minimal']);
      }
      return finish('text', null, [{ heading: null, text, locator: null }], { ...baseMeta, language: 'yaml' }, ['yaml_as_text']);
    }
    case 'code': {
      const language = CODE_LANGUAGES[ext] ?? 'text';
      const sections = parseCode(input.data.toString('utf8'), language);
      return finish('code', null, sections, { ...baseMeta, language }, []);
    }
    case 'txt':
      return finish('txt', null, [{ heading: null, text: input.data.toString('utf8'), locator: null }], baseMeta, []);
    default:
      throw new RagParseError('unsupported_format', `unsupported document type: ${input.filename} (${input.mimeType ?? 'no mime'})`);
  }
}

/**
 * Phase 10 (W2) — Object-storage abstraction.
 *
 * Providers: LocalFsStorage (development only) and S3Storage (./s3.ts,
 * SigV4 via node:crypto — same code for AWS S3 / MinIO / Cloudflare R2).
 *
 * Safety rules enforced here for every provider:
 *  - keys are tenant-prefixed: `tenants/<tenantId>/<path>`
 *  - path traversal (`..`, absolute paths, backslashes, NUL) is rejected
 *  - size limit + MIME allowlist validated before any write
 *  - optional quota check and malware-scan hook (explicit `unavailable`
 *    when no scanner is configured — never a fake "clean" verdict)
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';

export class StorageError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
  }
}

export const DEFAULT_MAX_BYTES = 25 * 1024 * 1024; // 25 MiB

export const DEFAULT_ALLOWED_MIME: ReadonlySet<string> = new Set([
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml',
  'application/pdf', 'text/plain', 'text/markdown', 'text/csv',
  'application/json', 'application/zip',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'audio/mpeg', 'audio/ogg', 'video/mp4',
]);

const TENANT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export function assertTenantId(tenantId: string): void {
  if (!TENANT_RE.test(tenantId)) {
    throw new StorageError('invalid_tenant', `invalid tenant id: ${JSON.stringify(tenantId)}`);
  }
}

/**
 * Build the canonical tenant-prefixed key. Rejects traversal and anything
 * that could escape the tenant prefix on any backend.
 */
export function buildTenantKey(tenantId: string, path: string): string {
  assertTenantId(tenantId);
  if (!path || path.includes('\0') || path.includes('\\')) {
    throw new StorageError('invalid_key', 'key path is empty or contains illegal characters');
  }
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) {
    throw new StorageError('invalid_key', 'absolute paths are not allowed');
  }
  const segments = path.split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw new StorageError('path_traversal', `illegal path segment in key: ${JSON.stringify(path)}`);
    }
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x1f\x7f]/.test(seg)) {
      throw new StorageError('invalid_key', 'control characters are not allowed in keys');
    }
  }
  return `tenants/${tenantId}/${segments.join('/')}`;
}

/** Verify a full key belongs to the tenant; returns the inner path. */
export function assertKeyBelongsToTenant(tenantId: string, key: string): string {
  assertTenantId(tenantId);
  const prefix = `tenants/${tenantId}/`;
  if (!key.startsWith(prefix)) {
    throw new StorageError('cross_tenant_key', 'key does not belong to this tenant');
  }
  const inner = key.slice(prefix.length);
  // Re-run full validation on the inner path (catches embedded .. etc.).
  buildTenantKey(tenantId, inner);
  return inner;
}

export interface PutOptions {
  contentType: string;
  metadata?: Record<string, string>;
}

export interface StoredObject {
  /** Full tenant-prefixed key. */
  key: string;
  size: number;
  contentType: string;
  /** SHA-256 hex of the content (local) or provider ETag (S3). */
  etag: string;
  metadata: Record<string, string>;
  createdAt: string;
}

export interface StorageProvider {
  readonly backend: string;
  put(tenantId: string, path: string, data: Buffer, opts: PutOptions): Promise<StoredObject>;
  get(tenantId: string, key: string): Promise<{ data: Buffer; object: StoredObject }>;
  head(tenantId: string, key: string): Promise<StoredObject | null>;
  delete(tenantId: string, key: string): Promise<boolean>;
  list(tenantId: string, prefix?: string): Promise<StoredObject[]>;
  /**
   * Presigned URL for direct client upload/download, or null when the
   * backend cannot presign (local FS). Never returns a fake URL.
   */
  presign(
    tenantId: string,
    keyOrPath: string,
    op: 'get' | 'put',
    expiresInSec: number,
    contentType?: string,
  ): Promise<string | null>;
  health(): Promise<{ ok: boolean; backend: string; detail?: string }>;
}

export interface StorageValidationOptions {
  maxBytes?: number;
  allowedMime?: ReadonlySet<string>;
}

export function validateUpload(
  data: Buffer,
  contentType: string,
  opts: StorageValidationOptions = {},
): void {
  const max = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  if (data.length === 0) throw new StorageError('empty_file', 'file is empty');
  if (data.length > max) {
    throw new StorageError('file_too_large', `file is ${data.length} bytes; limit is ${max}`);
  }
  const mime = contentType.split(';')[0].trim().toLowerCase();
  const allowed = opts.allowedMime ?? DEFAULT_ALLOWED_MIME;
  if (!allowed.has(mime)) {
    throw new StorageError('mime_not_allowed', `content type not allowed: ${mime || '(none)'}`);
  }
}

export function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/* ------------------------------------------------------------------ */
/* Quota + malware-scan hooks                                          */
/* ------------------------------------------------------------------ */

export interface QuotaChecker {
  /** Throws StorageError('quota_exceeded') when the put would exceed quota. */
  check(tenantId: string, incomingBytes: number): Promise<void>;
  record(tenantId: string, deltaBytes: number): Promise<void>;
  usage(tenantId: string): Promise<{ usedBytes: number; limitBytes: number }>;
}

/** Process-local quota tracker (dev/test). Production: DB-backed checker. */
export class InMemoryQuota implements QuotaChecker {
  private readonly used = new Map<string, number>();
  constructor(private readonly limitBytes: number) {}

  async check(tenantId: string, incomingBytes: number): Promise<void> {
    const used = this.used.get(tenantId) ?? 0;
    if (used + incomingBytes > this.limitBytes) {
      throw new StorageError(
        'quota_exceeded',
        `tenant quota exceeded: ${used}+${incomingBytes} > ${this.limitBytes} bytes`,
      );
    }
  }

  async record(tenantId: string, deltaBytes: number): Promise<void> {
    this.used.set(tenantId, Math.max(0, (this.used.get(tenantId) ?? 0) + deltaBytes));
  }

  async usage(tenantId: string): Promise<{ usedBytes: number; limitBytes: number }> {
    return { usedBytes: this.used.get(tenantId) ?? 0, limitBytes: this.limitBytes };
  }
}

export type ScanVerdict =
  | { status: 'clean'; scanner: string }
  | { status: 'infected'; scanner: string; detail: string }
  | { status: 'unavailable'; detail: string };

export interface MalwareScanner {
  readonly name: string;
  scan(data: Buffer, contentType: string): Promise<ScanVerdict>;
}

/**
 * Default when no scanner (e.g. ClamAV) is configured: explicitly
 * unavailable. Callers decide whether uploads may proceed unscanned;
 * this never fabricates a "clean" result.
 */
export class UnavailableMalwareScanner implements MalwareScanner {
  readonly name = 'none';
  async scan(): Promise<ScanVerdict> {
    return { status: 'unavailable', detail: 'no malware scanner configured (set MALWARE_SCANNER_URL)' };
  }
}

/** HTTP scanner hook: POST bytes, expect JSON {clean:boolean, detail?}. */
export class HttpMalwareScanner implements MalwareScanner {
  readonly name = 'http';
  constructor(
    private readonly url: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async scan(data: Buffer, contentType: string): Promise<ScanVerdict> {
    try {
      const res = await this.fetchFn(this.url, {
        method: 'POST',
        headers: { 'content-type': contentType },
        body: new Uint8Array(data),
      });
      if (!res.ok) return { status: 'unavailable', detail: `scanner HTTP ${res.status}` };
      const body = (await res.json()) as { clean?: unknown; detail?: unknown };
      if (body.clean === true) return { status: 'clean', scanner: this.name };
      if (body.clean === false) {
        return { status: 'infected', scanner: this.name, detail: String(body.detail ?? 'flagged') };
      }
      return { status: 'unavailable', detail: 'scanner returned malformed verdict' };
    } catch (e) {
      return { status: 'unavailable', detail: e instanceof Error ? e.message : String(e) };
    }
  }
}

/* ------------------------------------------------------------------ */
/* StorageService: validation + quota + scan in front of a provider   */
/* ------------------------------------------------------------------ */

export interface StorageServiceOptions extends StorageValidationOptions {
  quota?: QuotaChecker;
  scanner?: MalwareScanner;
  /** When true, uploads are rejected while scanning is unavailable. */
  requireScan?: boolean;
}

export class StorageService {
  constructor(
    readonly provider: StorageProvider,
    private readonly opts: StorageServiceOptions = {},
  ) {}

  async put(
    tenantId: string,
    path: string,
    data: Buffer,
    putOpts: PutOptions,
  ): Promise<StoredObject & { scan: ScanVerdict }> {
    validateUpload(data, putOpts.contentType, this.opts);
    buildTenantKey(tenantId, path); // validate before quota/scan work
    await this.opts.quota?.check(tenantId, data.length);
    const scanner = this.opts.scanner ?? new UnavailableMalwareScanner();
    const scan = await scanner.scan(data, putOpts.contentType);
    if (scan.status === 'infected') {
      throw new StorageError('malware_detected', `upload rejected by scanner: ${scan.detail}`);
    }
    if (scan.status === 'unavailable' && this.opts.requireScan) {
      throw new StorageError('scan_unavailable', `malware scan required but unavailable: ${scan.detail}`);
    }
    const object = await this.provider.put(tenantId, path, data, putOpts);
    await this.opts.quota?.record(tenantId, data.length);
    return { ...object, scan };
  }

  get(tenantId: string, key: string) { return this.provider.get(tenantId, key); }
  head(tenantId: string, key: string) { return this.provider.head(tenantId, key); }
  list(tenantId: string, prefix?: string) { return this.provider.list(tenantId, prefix); }
  presign(tenantId: string, keyOrPath: string, op: 'get' | 'put', expiresInSec: number, contentType?: string) {
    return this.provider.presign(tenantId, keyOrPath, op, expiresInSec, contentType);
  }

  async delete(tenantId: string, key: string): Promise<boolean> {
    const existing = await this.provider.head(tenantId, key);
    const deleted = await this.provider.delete(tenantId, key);
    if (deleted && existing) await this.opts.quota?.record(tenantId, -existing.size);
    return deleted;
  }
}

/* ------------------------------------------------------------------ */
/* Local filesystem provider (development only)                        */
/* ------------------------------------------------------------------ */

interface Sidecar {
  contentType: string;
  etag: string;
  metadata: Record<string, string>;
  createdAt: string;
}

export class LocalFsStorage implements StorageProvider {
  readonly backend = 'local-fs (development only)';
  private readonly root: string;

  constructor(rootDir: string) {
    this.root = resolve(rootDir);
  }

  private filePath(key: string): string {
    const full = resolve(join(this.root, ...key.split('/')));
    if (full !== this.root && !full.startsWith(this.root + sep)) {
      throw new StorageError('path_traversal', 'resolved path escapes storage root');
    }
    return full;
  }

  async put(tenantId: string, path: string, data: Buffer, opts: PutOptions): Promise<StoredObject> {
    const key = buildTenantKey(tenantId, path);
    const file = this.filePath(key);
    await mkdir(dirname(file), { recursive: true });
    // Write-then-rename would need a temp file in the same dir; keep simple
    // but unique temp name avoids partial reads of the final path.
    const tmp = `${file}.tmp-${randomUUID()}`;
    await writeFile(tmp, data);
    const { rename } = await import('node:fs/promises');
    await rename(tmp, file);
    const sidecar: Sidecar = {
      contentType: opts.contentType,
      etag: sha256Hex(data),
      metadata: opts.metadata ?? {},
      createdAt: new Date().toISOString(),
    };
    await writeFile(`${file}.meta.json`, JSON.stringify(sidecar));
    return { key, size: data.length, ...sidecar };
  }

  private async readSidecar(file: string, size: number): Promise<Sidecar> {
    try {
      return JSON.parse(await readFile(`${file}.meta.json`, 'utf8')) as Sidecar;
    } catch {
      return {
        contentType: 'application/octet-stream',
        etag: '',
        metadata: {},
        createdAt: new Date(0).toISOString(),
      };
    }
  }

  async get(tenantId: string, key: string): Promise<{ data: Buffer; object: StoredObject }> {
    assertKeyBelongsToTenant(tenantId, key);
    const file = this.filePath(key);
    let data: Buffer;
    try {
      data = await readFile(file);
    } catch {
      throw new StorageError('not_found', `object not found: ${key}`);
    }
    const sidecar = await this.readSidecar(file, data.length);
    return { data, object: { key, size: data.length, ...sidecar } };
  }

  async head(tenantId: string, key: string): Promise<StoredObject | null> {
    assertKeyBelongsToTenant(tenantId, key);
    const file = this.filePath(key);
    try {
      const st = await stat(file);
      if (!st.isFile()) return null;
      const sidecar = await this.readSidecar(file, st.size);
      return { key, size: st.size, ...sidecar };
    } catch {
      return null;
    }
  }

  async delete(tenantId: string, key: string): Promise<boolean> {
    assertKeyBelongsToTenant(tenantId, key);
    const file = this.filePath(key);
    try {
      await rm(file);
      await rm(`${file}.meta.json`, { force: true });
      return true;
    } catch {
      return false;
    }
  }

  async list(tenantId: string, prefix = ''): Promise<StoredObject[]> {
    assertTenantId(tenantId);
    if (prefix) buildTenantKey(tenantId, prefix.replace(/\/$/, '') || 'x');
    const base = this.filePath(`tenants/${tenantId}`);
    const out: StoredObject[] = [];
    const walk = async (dir: string, rel: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const childRel = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) await walk(join(dir, e.name), childRel);
        else if (e.isFile() && !e.name.endsWith('.meta.json')) {
          if (prefix && !childRel.startsWith(prefix)) continue;
          const key = `tenants/${tenantId}/${childRel}`;
          const obj = await this.head(tenantId, key);
          if (obj) out.push(obj);
        }
      }
    };
    await walk(base, '');
    return out.sort((a, b) => a.key.localeCompare(b.key));
  }

  async presign(): Promise<string | null> {
    // Local FS has no presigning; callers must proxy through the API.
    return null;
  }

  async health(): Promise<{ ok: boolean; backend: string; detail?: string }> {
    try {
      await mkdir(this.root, { recursive: true });
      return { ok: true, backend: this.backend, detail: this.root };
    } catch (e) {
      return { ok: false, backend: this.backend, detail: e instanceof Error ? e.message : String(e) };
    }
  }
}

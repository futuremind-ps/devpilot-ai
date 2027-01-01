/**
 * Phase 10 (W2) — S3-compatible storage with hand-rolled AWS SigV4
 * (node:crypto only; no AWS SDK dependency). Same code path serves
 * AWS S3, MinIO and Cloudflare R2 via endpoint/region configuration.
 *
 * Verification: SigV4 canonical-request hash is unit-tested against the
 * worked example in the AWS documentation; provider operations are tested
 * against a mock fetch. NOT yet verified against a live MinIO/S3/R2 —
 * that is a CI (W4) / staging step.
 */
import { createHash, createHmac } from 'node:crypto';
import {
  assertKeyBelongsToTenant, assertTenantId, buildTenantKey, sha256Hex,
  StorageError,
  type PutOptions, type StorageProvider, type StoredObject,
} from './index';

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

export function sha256HexStr(data: string): string {
  return createHash('sha256').update(data, 'utf8').digest('hex');
}

/** RFC 3986 URI encoding as required by SigV4 (unreserved chars kept). */
export function uriEncode(value: string, encodeSlash = true): string {
  let out = '';
  for (const ch of value) {
    if (/[A-Za-z0-9\-._~]/.test(ch)) out += ch;
    else if (ch === '/' && !encodeSlash) out += ch;
    else {
      for (const byte of Buffer.from(ch, 'utf8')) {
        out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
      }
    }
  }
  return out;
}

export interface SignRequestInput {
  method: string;
  url: URL;
  headers: Record<string, string>;
  /** Raw body, or 'UNSIGNED-PAYLOAD' for presigned URLs. */
  payload: Buffer | string;
  region: string;
  service: string;
  credentials: AwsCredentials;
  /** Signing time; injectable for tests. */
  date?: Date;
}

export interface SignedRequest {
  headers: Record<string, string>;
  canonicalRequest: string;
  stringToSign: string;
  signature: string;
  signedHeaders: string;
  amzDate: string;
  credentialScope: string;
}

function amzDates(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

export function canonicalUri(pathname: string): string {
  return pathname.split('/').map((seg) => uriEncode(decodeURIComponent(seg))).join('/');
}

export function canonicalQuery(searchParams: URLSearchParams): string {
  const pairs: Array<[string, string]> = [];
  searchParams.forEach((v, k) => pairs.push([uriEncode(k), uriEncode(v)]));
  pairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1));
  return pairs.map(([k, v]) => `${k}=${v}`).join('&');
}

function signingKey(secret: string, dateStamp: string, region: string, service: string): Buffer {
  const kDate = hmac(`AWS4${secret}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  return hmac(kService, 'aws4_request');
}

/** Sign a request with SigV4; returns headers including Authorization. */
export function signRequest(input: SignRequestInput): SignedRequest {
  const date = input.date ?? new Date();
  const { amzDate, dateStamp } = amzDates(date);
  const payloadHash = typeof input.payload === 'string'
    ? (input.payload === 'UNSIGNED-PAYLOAD' ? 'UNSIGNED-PAYLOAD' : sha256HexStr(input.payload))
    : sha256Hex(input.payload);

  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.headers)) headers[k.toLowerCase()] = v.trim();
  headers.host = input.url.host;
  headers['x-amz-date'] = amzDate;
  if (input.service === 's3') headers['x-amz-content-sha256'] = payloadHash;
  if (input.credentials.sessionToken) headers['x-amz-security-token'] = input.credentials.sessionToken;

  const signedHeaderNames = Object.keys(headers).sort();
  const canonicalHeaders = signedHeaderNames
    .map((k) => `${k}:${headers[k].replace(/\s+/g, ' ')}\n`)
    .join('');
  const signedHeaders = signedHeaderNames.join(';');
  const canonicalRequest = [
    input.method.toUpperCase(),
    canonicalUri(input.url.pathname),
    canonicalQuery(input.url.searchParams),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256HexStr(canonicalRequest),
  ].join('\n');
  const signature = createHmac(
    'sha256',
    signingKey(input.credentials.secretAccessKey, dateStamp, input.region, input.service),
  ).update(stringToSign, 'utf8').digest('hex');

  headers.authorization =
    `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return { headers, canonicalRequest, stringToSign, signature, signedHeaders, amzDate, credentialScope };
}

export interface PresignInput {
  method: 'GET' | 'PUT';
  url: URL;
  region: string;
  service?: string;
  credentials: AwsCredentials;
  expiresInSec: number;
  /** Extra headers the client must send (e.g. content-type for PUT). */
  headers?: Record<string, string>;
  date?: Date;
}

/** SigV4 query-string presigned URL (UNSIGNED-PAYLOAD). */
export function presignUrl(input: PresignInput): string {
  const date = input.date ?? new Date();
  const { amzDate, dateStamp } = amzDates(date);
  const service = input.service ?? 's3';
  const expires = Math.min(604_800, Math.max(1, Math.floor(input.expiresInSec)));
  const credentialScope = `${dateStamp}/${input.region}/${service}/aws4_request`;

  const headers: Record<string, string> = { host: input.url.host };
  for (const [k, v] of Object.entries(input.headers ?? {})) headers[k.toLowerCase()] = v.trim();
  const signedHeaderNames = Object.keys(headers).sort();
  const signedHeaders = signedHeaderNames.join(';');

  const url = new URL(input.url.toString());
  url.searchParams.set('X-Amz-Algorithm', 'AWS4-HMAC-SHA256');
  url.searchParams.set('X-Amz-Credential', `${input.credentials.accessKeyId}/${credentialScope}`);
  url.searchParams.set('X-Amz-Date', amzDate);
  url.searchParams.set('X-Amz-Expires', String(expires));
  url.searchParams.set('X-Amz-SignedHeaders', signedHeaders);
  if (input.credentials.sessionToken) {
    url.searchParams.set('X-Amz-Security-Token', input.credentials.sessionToken);
  }

  const canonicalHeaders = signedHeaderNames.map((k) => `${k}:${headers[k]}\n`).join('');
  const canonicalRequest = [
    input.method,
    canonicalUri(url.pathname),
    canonicalQuery(url.searchParams),
    canonicalHeaders,
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n');
  const stringToSign = [
    'AWS4-HMAC-SHA256', amzDate, credentialScope, sha256HexStr(canonicalRequest),
  ].join('\n');
  const signature = createHmac(
    'sha256',
    signingKey(input.credentials.secretAccessKey, dateStamp, input.region, service),
  ).update(stringToSign, 'utf8').digest('hex');
  url.searchParams.set('X-Amz-Signature', signature);
  return url.toString();
}

/* ------------------------------------------------------------------ */

export interface S3StorageOptions {
  bucket: string;
  region: string;
  credentials: AwsCredentials;
  /** e.g. https://minio:9000 or https://<account>.r2.cloudflarestorage.com */
  endpoint?: string;
  /** Path-style (endpoint/bucket/key); required for MinIO. Default: true when endpoint set. */
  forcePathStyle?: boolean;
  fetchFn?: typeof fetch;
}

export class S3Storage implements StorageProvider {
  readonly backend: string;
  private readonly fetchFn: typeof fetch;
  private readonly pathStyle: boolean;

  constructor(private readonly opts: S3StorageOptions) {
    this.fetchFn = opts.fetchFn ?? fetch;
    this.pathStyle = opts.forcePathStyle ?? Boolean(opts.endpoint);
    this.backend = opts.endpoint ? `s3-compatible (${new URL(opts.endpoint).host})` : 'aws-s3';
  }

  private objectUrl(key: string): URL {
    const encodedKey = key.split('/').map((s) => encodeURIComponent(s)).join('/');
    if (this.pathStyle) {
      const base = (this.opts.endpoint ?? `https://s3.${this.opts.region}.amazonaws.com`).replace(/\/$/, '');
      return new URL(`${base}/${this.opts.bucket}/${encodedKey}`);
    }
    return new URL(`https://${this.opts.bucket}.s3.${this.opts.region}.amazonaws.com/${encodedKey}`);
  }

  private async request(
    method: string,
    url: URL,
    body?: Buffer,
    extraHeaders: Record<string, string> = {},
  ): Promise<Response> {
    const signed = signRequest({
      method,
      url,
      headers: extraHeaders,
      payload: body ?? Buffer.alloc(0),
      region: this.opts.region,
      service: 's3',
      credentials: this.opts.credentials,
    });
    const { host: _host, ...sendHeaders } = signed.headers;
    return this.fetchFn(url.toString(), {
      method,
      headers: sendHeaders,
      body: body ? new Uint8Array(body) : undefined,
    });
  }

  private async ensureOk(res: Response, op: string): Promise<void> {
    if (res.ok || res.status === 404) return;
    const text = await res.text().catch(() => '');
    throw new StorageError('s3_error', `S3 ${op} failed: HTTP ${res.status} ${text.slice(0, 200)}`);
  }

  async put(tenantId: string, path: string, data: Buffer, opts: PutOptions): Promise<StoredObject> {
    const key = buildTenantKey(tenantId, path);
    const headers: Record<string, string> = { 'content-type': opts.contentType };
    for (const [k, v] of Object.entries(opts.metadata ?? {})) {
      headers[`x-amz-meta-${k.toLowerCase()}`] = v;
    }
    const res = await this.request('PUT', this.objectUrl(key), data, headers);
    await this.ensureOk(res, 'PUT');
    if (!res.ok) throw new StorageError('s3_error', `S3 PUT failed: HTTP ${res.status}`);
    const etag = (res.headers.get('etag') ?? sha256Hex(data)).replace(/"/g, '');
    return {
      key,
      size: data.length,
      contentType: opts.contentType,
      etag,
      metadata: opts.metadata ?? {},
      createdAt: new Date().toISOString(),
    };
  }

  async get(tenantId: string, key: string): Promise<{ data: Buffer; object: StoredObject }> {
    assertKeyBelongsToTenant(tenantId, key);
    const res = await this.request('GET', this.objectUrl(key));
    if (res.status === 404) throw new StorageError('not_found', `object not found: ${key}`);
    await this.ensureOk(res, 'GET');
    const data = Buffer.from(await res.arrayBuffer());
    return { data, object: this.objectFromHeaders(key, res, data.length) };
  }

  async head(tenantId: string, key: string): Promise<StoredObject | null> {
    assertKeyBelongsToTenant(tenantId, key);
    const res = await this.request('HEAD', this.objectUrl(key));
    if (res.status === 404) return null;
    await this.ensureOk(res, 'HEAD');
    const size = Number(res.headers.get('content-length') ?? 0);
    return this.objectFromHeaders(key, res, size);
  }

  private objectFromHeaders(key: string, res: Response, size: number): StoredObject {
    const metadata: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      if (k.startsWith('x-amz-meta-')) metadata[k.slice('x-amz-meta-'.length)] = v;
    });
    return {
      key,
      size,
      contentType: res.headers.get('content-type') ?? 'application/octet-stream',
      etag: (res.headers.get('etag') ?? '').replace(/"/g, ''),
      metadata,
      createdAt: res.headers.get('last-modified') ?? new Date(0).toISOString(),
    };
  }

  async delete(tenantId: string, key: string): Promise<boolean> {
    assertKeyBelongsToTenant(tenantId, key);
    const res = await this.request('DELETE', this.objectUrl(key));
    await this.ensureOk(res, 'DELETE');
    return res.ok;
  }

  async list(tenantId: string, prefix = ''): Promise<StoredObject[]> {
    assertTenantId(tenantId);
    const fullPrefix = `tenants/${tenantId}/${prefix}`;
    const url = this.pathStyle
      ? new URL(`${(this.opts.endpoint ?? `https://s3.${this.opts.region}.amazonaws.com`).replace(/\/$/, '')}/${this.opts.bucket}`)
      : new URL(`https://${this.opts.bucket}.s3.${this.opts.region}.amazonaws.com/`);
    url.searchParams.set('list-type', '2');
    url.searchParams.set('prefix', fullPrefix);
    const res = await this.request('GET', url);
    await this.ensureOk(res, 'LIST');
    const xml = await res.text();
    const out: StoredObject[] = [];
    const contents = xml.match(/<Contents>[\s\S]*?<\/Contents>/g) ?? [];
    for (const block of contents) {
      const key = /<Key>([^<]*)<\/Key>/.exec(block)?.[1];
      if (!key) continue;
      const decoded = key
        .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&apos;/g, "'");
      // Defence in depth: never surface another tenant's key.
      if (!decoded.startsWith(`tenants/${tenantId}/`)) continue;
      out.push({
        key: decoded,
        size: Number(/<Size>(\d+)<\/Size>/.exec(block)?.[1] ?? 0),
        contentType: 'application/octet-stream',
        etag: (/<ETag>"?([^"<]*)"?<\/ETag>/.exec(block)?.[1] ?? ''),
        metadata: {},
        createdAt: /<LastModified>([^<]*)<\/LastModified>/.exec(block)?.[1] ?? new Date(0).toISOString(),
      });
    }
    return out;
  }

  async presign(
    tenantId: string,
    keyOrPath: string,
    op: 'get' | 'put',
    expiresInSec: number,
    contentType?: string,
  ): Promise<string> {
    const key = keyOrPath.startsWith('tenants/')
      ? (assertKeyBelongsToTenant(tenantId, keyOrPath), keyOrPath)
      : buildTenantKey(tenantId, keyOrPath);
    return presignUrl({
      method: op === 'get' ? 'GET' : 'PUT',
      url: this.objectUrl(key),
      region: this.opts.region,
      credentials: this.opts.credentials,
      expiresInSec,
      headers: op === 'put' && contentType ? { 'content-type': contentType } : undefined,
    });
  }

  async health(): Promise<{ ok: boolean; backend: string; detail?: string }> {
    try {
      const url = this.pathStyle
        ? new URL(`${(this.opts.endpoint ?? `https://s3.${this.opts.region}.amazonaws.com`).replace(/\/$/, '')}/${this.opts.bucket}`)
        : new URL(`https://${this.opts.bucket}.s3.${this.opts.region}.amazonaws.com/`);
      const res = await this.request('HEAD', url);
      return { ok: res.ok, backend: this.backend, detail: `bucket HEAD HTTP ${res.status}` };
    } catch (e) {
      return { ok: false, backend: this.backend, detail: e instanceof Error ? e.message : String(e) };
    }
  }
}

/** Build S3 storage from env; null when not configured (never half-configured). */
export function s3FromEnv(
  env: Record<string, string | undefined>,
  fetchFn?: typeof fetch,
): S3Storage | null {
  const bucket = env.S3_BUCKET;
  const accessKeyId = env.S3_ACCESS_KEY;
  const secretAccessKey = env.S3_SECRET_KEY;
  if (!bucket || !accessKeyId || !secretAccessKey) return null;
  return new S3Storage({
    bucket,
    region: env.S3_REGION ?? 'us-east-1',
    endpoint: env.S3_ENDPOINT || undefined,
    credentials: { accessKeyId, secretAccessKey },
    fetchFn,
  });
}

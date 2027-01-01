import { randomUUID } from 'node:crypto';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import type { ApiConfig } from './env';

/**
 * Phase 8 HTTP hardening middleware (no new dependencies; Express types are
 * not installed, so minimal structural types are used).
 *
 * One middleware, in order: request id + security headers + access-log hook,
 * maintenance gate, per-IP rate limiting, path-aware JSON body parsing.
 * Registered after CORS in create-app.ts so error responses (429/503/413)
 * still carry CORS headers and preflight is answered by the CORS layer.
 */

export interface HttpRequest {
  method?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
  ip?: string;
  secure?: boolean;
  socket?: { remoteAddress?: string; destroy?: () => void };
  requestId?: string;
  body?: unknown;
  rawBody?: Buffer;
  on: (event: string, cb: (chunk?: Buffer) => void) => void;
  destroy?: () => void;
}

export interface HttpResponse {
  statusCode: number;
  setHeader: (k: string, v: string) => void;
  removeHeader?: (k: string) => void;
  writeHead?: (status: number, headers: Record<string, string>) => void;
  end: (chunk?: string) => void;
  on: (event: string, cb: () => void) => void;
  headersSent?: boolean;
  devpilotErrorCode?: string;
}

type Next = (err?: unknown) => void;

// ---------------------------------------------------------------- logging

/** Structured JSON log line. Never pass bodies, headers, or secrets here. */
export function logJson(level: 'info' | 'warn' | 'error', fields: Record<string, unknown>): void {
  const line = JSON.stringify({ time: new Date().toISOString(), level, ...fields });
  if (level === 'error') console.error(line);
  else console.log(line);
}

// ------------------------------------------------------------- error metrics

export interface RecentError {
  at: string; method: string; path: string; status: number; code: string; requestId: string;
}

/** In-process 5xx counter + ring of recent errors for the admin summary. */
export const errorMetrics = {
  total5xx: 0,
  recent: [] as RecentError[],
  record(entry: RecentError): void {
    this.total5xx += 1;
    this.recent.unshift(entry);
    if (this.recent.length > 20) this.recent.length = 20;
  },
  snapshot(): { scope: 'process'; total5xx: number; recent: RecentError[] } {
    return { scope: 'process', total5xx: this.total5xx, recent: [...this.recent] };
  },
};

// ------------------------------------------------------------------ helpers

export function requestPath(req: HttpRequest): string {
  const raw = (req.url ?? '/').split('?')[0];
  try { return decodeURIComponent(raw); } catch { return raw; }
}

const REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

function clientIp(req: HttpRequest): string {
  const ip = req.ip ?? req.socket?.remoteAddress ?? 'unknown';
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}

export function sendError(
  res: HttpResponse, status: number, code: string, message: string,
  extraHeaders: Record<string, string> = {},
): void {
  res.devpilotErrorCode = code;
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
  res.end(JSON.stringify({ error: { code, message } }));
}

// ---------------------------------------------------------- security headers

export function applySecurityHeaders(req: HttpRequest, res: HttpResponse, config: ApiConfig): void {
  // JSON API: nothing may be framed, embedded, or loaded as a document.
  res.setHeader('Content-Security-Policy',
    "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy',
    'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  // Authenticated API responses must not be stored by shared caches.
  // (The SSE handler overwrites this with no-cache for its stream.)
  res.setHeader('Cache-Control', 'no-store');
  res.removeHeader?.('X-Powered-By');
  // HSTS only when the response is actually over HTTPS in production
  // (req.secure honors X-Forwarded-Proto when TRUST_PROXY is configured),
  // or when the operator explicitly forces it with HSTS_ENABLED=1.
  if (config.hstsEnabled || (config.isProduction && req.secure)) {
    res.setHeader('Strict-Transport-Security',
      `max-age=31536000; includeSubDomains${config.hstsPreload ? '; preload' : ''}`);
  }
}

// -------------------------------------------------------------- rate limiting

interface Bucket { count: number; resetAt: number }
export interface RateVerdict {
  allowed: boolean; limit: number; remaining: number; resetSeconds: number; retryAfterSeconds: number;
}

/**
 * Fixed-window in-memory limiter, keyed by bucket+IP. Per-process only:
 * with multiple API replicas each replica enforces its own window, so the
 * effective limit is replicas x configured limit until a shared store
 * (e.g. Redis) is introduced. Documented, not hidden.
 */
export class RateLimiter {
  private buckets = new Map<string, Bucket>();
  constructor(private readonly windowMs: number, private readonly max: number) {}

  hit(key: string, nowMs = Date.now()): RateVerdict {
    if (this.buckets.size > 10_000) {
      for (const [k, b] of this.buckets) if (b.resetAt <= nowMs) this.buckets.delete(k);
    }
    let bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= nowMs) {
      bucket = { count: 0, resetAt: nowMs + this.windowMs };
      this.buckets.set(key, bucket);
    }
    bucket.count += 1;
    const resetSeconds = Math.max(1, Math.ceil((bucket.resetAt - nowMs) / 1000));
    return {
      allowed: bucket.count <= this.max,
      limit: this.max,
      remaining: Math.max(0, this.max - bucket.count),
      resetSeconds,
      retryAfterSeconds: resetSeconds,
    };
  }
}

// ---------------------------------------------------------------- body limits

/**
 * Paths that legitimately receive multi-MB JSON: security scans (lockfiles /
 * scanner reports, content capped at 4M chars in the service), AI document
 * ingest + code review file sets, and provider webhooks. Everything else
 * gets the smaller general limit (BODY_LIMIT, default 1mb).
 */
const LARGE_BODY_PATHS: RegExp[] = [
  /^\/api\/v1\/workspaces\/[^/]+\/security\/scans\/(dependencies|code|import)$/,
  /^\/api\/v1\/workspaces\/[^/]+\/ai\/(documents|code-reviews)$/,
  /^\/api\/v1\/webhooks\/(github|gitlab|stripe)$/,
  /^\/api\/v1\/workspaces\/[^/]+\/files$/,
  /^\/api\/v1\/github\/webhook$/,
];

export function isLargeBodyPath(path: string): boolean {
  return LARGE_BODY_PATHS.some((re) => re.test(path));
}

const AUTH_PATHS = /^\/api\/v1\/(auth\/(login|register|refresh)|invitations\/accept)$/;
const EXEMPT_PATHS = new Set(['/api/v1/health', '/api/v1/ready']);

async function readBody(req: HttpRequest, limitBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  let overflow = false;
  await new Promise<void>((resolve, reject) => {
    req.on('data', (chunk?: Buffer) => {
      if (!chunk) return;
      total += chunk.length;
      if (total > limitBytes) {
        overflow = true;
        chunks.length = 0;
        // Keep draining briefly so the client can read our 413, but cut off
        // abusive streams instead of draining unbounded input.
        if (total > limitBytes + 1024 * 1024) {
          req.socket?.destroy?.();
          reject(Object.assign(new Error('payload_too_large'), { code: 'payload_too_large' }));
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve());
    req.on('error', () => reject(Object.assign(new Error('body_read_failed'), { code: 'body_read_failed' })));
  });
  if (overflow) throw Object.assign(new Error('payload_too_large'), { code: 'payload_too_large' });
  return Buffer.concat(chunks);
}

function inflateIfNeeded(req: HttpRequest, raw: Buffer, limitBytes: number): Buffer {
  const encoding = String(req.headers['content-encoding'] ?? '').toLowerCase();
  if (!encoding || encoding === 'identity') return raw;
  const opts = { maxOutputLength: limitBytes };
  try {
    if (encoding === 'gzip' || encoding === 'x-gzip') return gunzipSync(raw, opts);
    if (encoding === 'deflate') return inflateSync(raw, opts);
    if (encoding === 'br') return brotliDecompressSync(raw, opts);
  } catch (err) {
    const code = (err as { code?: string }).code;
    throw Object.assign(
      new Error(code === 'ERR_BUFFER_TOO_LARGE' ? 'payload_too_large' : 'invalid_body_encoding'),
      { code: code === 'ERR_BUFFER_TOO_LARGE' ? 'payload_too_large' : 'invalid_body_encoding' },
    );
  }
  throw Object.assign(new Error('unsupported_content_encoding'), { code: 'unsupported_content_encoding' });
}

/**
 * JSON/urlencoded body parser replacing Nest's (bodyParser:false), because
 * Nest's parser has one global limit and Phase 8 needs a small general
 * limit with a larger allowance only on scan/upload/webhook paths.
 * Sets req.rawBody (exact inflated bytes) for webhook signature checks.
 */
async function parseBody(req: HttpRequest, res: HttpResponse, config: ApiConfig, path: string): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') { req.body = {}; return true; }
  const hasBody = req.headers['content-length'] !== undefined || req.headers['transfer-encoding'] !== undefined;
  if (!hasBody) { req.body = {}; return true; }

  const contentType = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  const isJson = contentType === 'application/json' || contentType.endsWith('+json');
  const isForm = contentType === 'application/x-www-form-urlencoded';
  const limit = isForm ? 100 * 1024 : isLargeBodyPath(path) ? config.bodyLimitLargeBytes : config.bodyLimitBytes;

  let raw: Buffer;
  try {
    raw = inflateIfNeeded(req, await readBody(req, limit), limit);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === 'payload_too_large') {
      sendError(res, 413, 'payload_too_large', `request body exceeds the ${limit}-byte limit for this route`);
    } else if (code === 'unsupported_content_encoding') {
      sendError(res, 415, 'unsupported_content_encoding', 'unsupported Content-Encoding');
    } else if (code === 'invalid_body_encoding') {
      sendError(res, 400, 'invalid_body', 'request body could not be decompressed');
    } else {
      sendError(res, 400, 'invalid_body', 'request body could not be read');
    }
    return false;
  }
  req.rawBody = raw;

  if (raw.length === 0) { req.body = {}; return true; }
  if (isJson) {
    try {
      req.body = JSON.parse(raw.toString('utf8')) as unknown;
    } catch {
      sendError(res, 400, 'invalid_json', 'request body must be valid JSON');
      return false;
    }
  } else if (isForm) {
    req.body = Object.fromEntries(new URLSearchParams(raw.toString('utf8')));
  } else {
    req.body = {};
  }
  return true;
}

// ----------------------------------------------------------------- middleware

export interface MaintenanceState { enabled: boolean; message: string }
export interface HardeningHooks {
  /** Current maintenance state; may be cached by the caller. Throw = fail open. */
  maintenance: () => Promise<MaintenanceState>;
}

export function createHardeningMiddleware(config: ApiConfig, hooks: HardeningHooks) {
  const general = new RateLimiter(config.rateLimit.windowMs, config.rateLimit.max);
  const auth = new RateLimiter(config.rateLimit.authWindowMs, config.rateLimit.authMax);
  if (process.env.RATE_LIMIT_DISABLED === '1' && config.isProduction) {
    logJson('warn', { msg: 'rate_limit_disable_ignored_in_production' });
  }

  return (req: HttpRequest, res: HttpResponse, next: Next): void => {
    void (async () => {
      const startedAt = Date.now();
      const path = requestPath(req).replace(/\/+$/, '') || '/';
      const incomingId = req.headers['x-request-id'];
      req.requestId = typeof incomingId === 'string' && REQUEST_ID_RE.test(incomingId)
        ? incomingId : randomUUID();
      res.setHeader('X-Request-Id', req.requestId);
      applySecurityHeaders(req, res, config);

      res.on('finish', () => {
        const status = res.statusCode;
        if (status >= 500 && res.devpilotErrorCode !== 'maintenance') {
          errorMetrics.record({
            at: new Date().toISOString(), method: req.method ?? '', path,
            status, code: res.devpilotErrorCode ?? 'internal_error', requestId: req.requestId!,
          });
        }
        if (config.logRequests) {
          // No query string (may carry tokens), no headers, no body.
          logJson(status >= 500 ? 'error' : 'info', {
            msg: 'http_request', requestId: req.requestId, method: req.method,
            path, status, durationMs: Date.now() - startedAt,
          });
        }
      });

      if ((req.method ?? '').toUpperCase() === 'OPTIONS') { next(); return; }

      // Maintenance gate: everything 503s except liveness/readiness and the
      // admin surface itself (so an operator can always turn it back off).
      const maintenanceExempt = EXEMPT_PATHS.has(path) || path.startsWith('/api/v1/admin');
      if (!maintenanceExempt) {
        try {
          const state = await hooks.maintenance();
          if (state.enabled) {
            sendError(res, 503, 'maintenance',
              state.message || 'The platform is temporarily down for maintenance.',
              { 'Retry-After': '60' });
            return;
          }
        } catch {
          // Fail open: a broken flag store must not take the whole API down.
          logJson('warn', { msg: 'maintenance_check_failed', requestId: req.requestId, path });
        }
      }

      // Rate limiting (liveness/readiness probes are exempt so orchestrator
      // health checks can never 429 the instance out of rotation).
      if (!config.rateLimit.disabled && !EXEMPT_PATHS.has(path)) {
        const ip = clientIp(req);
        const isAuthPath = (req.method ?? '').toUpperCase() === 'POST' && AUTH_PATHS.test(path);
        const verdict = isAuthPath ? auth.hit(`auth:${ip}`) : general.hit(`ip:${ip}`);
        // Auth paths also count against the general bucket.
        const generalVerdict = isAuthPath ? general.hit(`ip:${ip}`) : verdict;
        const effective = !verdict.allowed ? verdict : generalVerdict;
        res.setHeader('RateLimit-Limit', String(effective.limit));
        res.setHeader('RateLimit-Remaining', String(effective.remaining));
        res.setHeader('RateLimit-Reset', String(effective.resetSeconds));
        if (!effective.allowed) {
          sendError(res, 429, 'rate_limited', 'Too many requests, try again later',
            { 'Retry-After': String(effective.retryAfterSeconds) });
          return;
        }
      }

      if (!(await parseBody(req, res, config, path))) return;
      next();
    })().catch((err: unknown) => next(err));
  };
}

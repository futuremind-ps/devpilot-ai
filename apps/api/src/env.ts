/**
 * Phase 8: environment validation + typed config.
 *
 * Fail fast at boot when NODE_ENV=production and a required secret/setting is
 * missing or weak, instead of discovering it on the first request. Error
 * messages name the variable and the requirement only — secret values are
 * never included. Development/test keep the previous forgiving defaults so
 * the local smoke flow (in-memory store, dev JWT fallback) still works.
 */

export type EnvMap = Record<string, string | undefined>;

export interface ApiConfig {
  nodeEnv: string;
  isProduction: boolean;
  corsOrigins: string[];
  /** Dev-only: CORS_ORIGINS=* reflects the request origin (credentials-safe). */
  corsReflectAnyOrigin: boolean;
  trustProxyHops: number;
  hstsEnabled: boolean;
  hstsPreload: boolean;
  logRequests: boolean;
  rateLimit: {
    disabled: boolean;
    windowMs: number;
    max: number;
    authWindowMs: number;
    authMax: number;
  };
  bodyLimitBytes: number;
  bodyLimitLargeBytes: number;
  platformAdminEmails: string[];
  /** Phase 10: strict RLS context (unbound store ops default-deny). */
  rlsRequireContext: boolean;
}

/**
 * Phase 10 RLS strict-mode decision (single source of truth; prisma-store
 * reads this): production defaults to strict — an unbound store operation
 * is default-deny, never the transitional bypass fallback — and
 * RLS_REQUIRE_CONTEXT=0 in production is a boot error (validateEnv), so the
 * safe behaviour cannot be switched off silently. Outside production,
 * RLS_REQUIRE_CONTEXT=1 opts into strict mode (tests/dev verification);
 * unset/0 keeps the documented dev fallback.
 */
export function rlsRequireContext(env: EnvMap = process.env): boolean {
  if (env.RLS_REQUIRE_CONTEXT === '1') return true;
  if (env.RLS_REQUIRE_CONTEXT === '0') return false;
  return env.NODE_ENV === 'production';
}

const PLACEHOLDER_MARKERS = [
  'change-me', 'changeme', 'placeholder', 'dev-only', 'your-secret',
  'your_secret', 'replace-me', 'replace_me', 'insecure', 'example-secret',
  'default-secret', 'secret-secret', 'todo', 'xxxx',
];

function looksPlaceholder(value: string): boolean {
  const v = value.toLowerCase();
  if (PLACEHOLDER_MARKERS.some((m) => v.includes(m))) return true;
  // e.g. "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" — long but no entropy.
  if (new Set(value).size < 8) return true;
  return false;
}

/** Mirrors ai-core masterKey() acceptance: 64-char hex, base64 32 bytes, or >=32 chars. */
export function isValidAiEncryptionKey(raw: string | undefined): boolean {
  if (!raw) return false;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return true;
  try {
    if (Buffer.from(raw, 'base64').length === 32 && /^[A-Za-z0-9+/=_-]+$/.test(raw)) return true;
  } catch { /* fall through */ }
  return raw.length >= 32 && !looksPlaceholder(raw);
}

export function parseCorsOrigins(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

export function parseAdminEmails(raw: string | undefined): string[] {
  if (!raw) return [];
  return [...new Set(raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))];
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function parsePositiveInt(raw: string | undefined, fallback: number, name: string, errors: string[]): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    errors.push(`${name} must be a positive integer`);
    return fallback;
  }
  return n;
}

/** Parse a byte size like "1mb", "512kb", "1048576". Returns null when invalid. */
export function parseByteSize(raw: string): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/i.exec(raw.trim());
  if (!m) return null;
  const mult = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 }[(m[2] ?? 'b').toLowerCase()] ?? 1;
  const bytes = Math.floor(Number(m[1]) * mult);
  return bytes > 0 ? bytes : null;
}

/**
 * Validate the environment. Returns a list of human-readable problems
 * (empty = valid). Pure function of the passed map so tests can exercise
 * production rules without booting a production app.
 */
export function validateEnv(env: EnvMap): string[] {
  const errors: string[] = [];
  const isProduction = env.NODE_ENV === 'production';

  // Numeric / format sanity applies in every environment.
  parsePositiveInt(env.RATE_LIMIT_WINDOW_MS, 60_000, 'RATE_LIMIT_WINDOW_MS', errors);
  parsePositiveInt(env.RATE_LIMIT_MAX, 1000, 'RATE_LIMIT_MAX', errors);
  parsePositiveInt(env.RATE_LIMIT_AUTH_WINDOW_MS, 15 * 60_000, 'RATE_LIMIT_AUTH_WINDOW_MS', errors);
  parsePositiveInt(env.RATE_LIMIT_AUTH_MAX, 200, 'RATE_LIMIT_AUTH_MAX', errors);
  if (env.BODY_LIMIT !== undefined && parseByteSize(env.BODY_LIMIT) === null) {
    errors.push('BODY_LIMIT must be a byte size like "1mb" or "512kb"');
  }
  if (env.BODY_LIMIT_LARGE !== undefined && parseByteSize(env.BODY_LIMIT_LARGE) === null) {
    errors.push('BODY_LIMIT_LARGE must be a byte size like "6mb"');
  }
  if (env.TRUST_PROXY !== undefined && env.TRUST_PROXY !== '' &&
      !/^\d+$/.test(env.TRUST_PROXY)) {
    errors.push('TRUST_PROXY must be a non-negative integer (number of proxy hops to trust)');
  }
  if (env.RLS_REQUIRE_CONTEXT !== undefined && env.RLS_REQUIRE_CONTEXT !== ''
      && env.RLS_REQUIRE_CONTEXT !== '0' && env.RLS_REQUIRE_CONTEXT !== '1') {
    errors.push('RLS_REQUIRE_CONTEXT must be "0" or "1" when set');
  }
  for (const email of parseAdminEmails(env.PLATFORM_ADMIN_EMAILS)) {
    if (!EMAIL_RE.test(email)) errors.push('PLATFORM_ADMIN_EMAILS must be a comma-separated list of valid emails');
  }

  const origins = parseCorsOrigins(env.CORS_ORIGINS);
  for (const origin of origins) {
    if (origin === '*') continue;
    let url: URL;
    try { url = new URL(origin); } catch {
      errors.push('CORS_ORIGINS entries must be valid origins like "https://app.example.com"');
      continue;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      errors.push('CORS_ORIGINS entries must use http or https');
    } else if (url.pathname !== '/' && url.pathname !== '') {
      errors.push('CORS_ORIGINS entries must be origins without a path');
    }
  }

  if (!isProduction) return errors;

  // ---- production-only hard requirements (fail fast, no secret values) ----
  const jwt = env.JWT_SECRET;
  if (!jwt) errors.push('JWT_SECRET is required in production (min 32 chars, high entropy)');
  else if (jwt.length < 32) errors.push('JWT_SECRET is too short in production (min 32 chars)');
  else if (looksPlaceholder(jwt)) errors.push('JWT_SECRET looks like a placeholder/weak value in production; set a real random secret');

  const db = env.DATABASE_URL;
  if (!db) {
    errors.push('DATABASE_URL is required in production (in-memory store is dev/test only)');
  } else {
    try {
      const url = new URL(db);
      if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
        errors.push('DATABASE_URL must be a postgres:// or postgresql:// URL in production');
      } else if (!url.hostname) {
        errors.push('DATABASE_URL must include a host in production');
      }
    } catch {
      errors.push('DATABASE_URL is not a valid URL in production');
    }
  }

  // Required in production even before the first AI provider key is stored:
  // discovering a missing/weak key only when a tenant saves a provider key
  // (or worse, after keys were encrypted with a different value) is worse
  // than refusing to boot. Development keeps the explicit
  // ai_encryption_not_configured refusal at key-save time.
  if (!env.AI_ENCRYPTION_KEY) {
    errors.push('AI_ENCRYPTION_KEY is required in production (64-char hex or base64-encoded 32 bytes)');
  } else if (!isValidAiEncryptionKey(env.AI_ENCRYPTION_KEY)) {
    errors.push('AI_ENCRYPTION_KEY is invalid/weak in production (use 64-char hex or base64-encoded 32 bytes)');
  }

  // Phase 10: strict RLS context is the production default and cannot be
  // opted out of — RLS_REQUIRE_CONTEXT=0 would restore the transitional
  // bypass fallback for unbound operations (docs/phase10-refactor-rls.md).
  if (env.RLS_REQUIRE_CONTEXT === '0') {
    errors.push('RLS_REQUIRE_CONTEXT must not be "0" in production (strict tenant-context binding is mandatory; unset it or set "1")');
  }

  if (origins.length === 0) {
    errors.push('CORS_ORIGINS is required in production (comma-separated explicit origins)');
  } else if (origins.includes('*')) {
    errors.push('CORS_ORIGINS must not contain "*" in production (credentials are enabled; list explicit origins)');
  }

  return [...new Set(errors)];
}

/** Throw with all problems listed; called once at boot from createApp(). */
export function assertValidEnv(env: EnvMap = process.env): void {
  const errors = validateEnv(env);
  if (errors.length > 0) {
    throw new Error(
      `Invalid environment configuration:\n${errors.map((e) => `  - ${e}`).join('\n')}`,
    );
  }
}

export function loadConfig(env: EnvMap = process.env): ApiConfig {
  const isProduction = env.NODE_ENV === 'production';
  const origins = parseCorsOrigins(env.CORS_ORIGINS);
  const sink: string[] = [];
  const rateLimitDisabledRequested = env.RATE_LIMIT_DISABLED === '1';
  return {
    nodeEnv: env.NODE_ENV ?? 'development',
    isProduction,
    corsOrigins: origins.length > 0 ? origins : ['http://localhost:3000'],
    // "*" + credentials is rejected in production by validateEnv; in dev it
    // reflects the caller's origin so local tools keep working.
    corsReflectAnyOrigin: !isProduction && origins.includes('*'),
    trustProxyHops: env.TRUST_PROXY ? Number(env.TRUST_PROXY) : 0,
    hstsEnabled: env.HSTS_ENABLED === '1',
    hstsPreload: env.HSTS_PRELOAD === '1',
    // Structured access logs on in production; opt in elsewhere with
    // LOG_REQUESTS=1, opt out anywhere with LOG_REQUESTS=0.
    logRequests: env.LOG_REQUESTS === '1' || (isProduction && env.LOG_REQUESTS !== '0'),
    rateLimit: {
      // The disable switch is honored only outside production so a stray
      // env var can never silently unprotect a deployed API.
      disabled: rateLimitDisabledRequested && !isProduction,
      windowMs: parsePositiveInt(env.RATE_LIMIT_WINDOW_MS, 60_000, 'RATE_LIMIT_WINDOW_MS', sink),
      max: parsePositiveInt(env.RATE_LIMIT_MAX, 1000, 'RATE_LIMIT_MAX', sink),
      authWindowMs: parsePositiveInt(env.RATE_LIMIT_AUTH_WINDOW_MS, 15 * 60_000, 'RATE_LIMIT_AUTH_WINDOW_MS', sink),
      authMax: parsePositiveInt(env.RATE_LIMIT_AUTH_MAX, 200, 'RATE_LIMIT_AUTH_MAX', sink),
    },
    bodyLimitBytes: parseByteSize(env.BODY_LIMIT ?? '1mb') ?? 1024 ** 2,
    bodyLimitLargeBytes: parseByteSize(env.BODY_LIMIT_LARGE ?? '6mb') ?? 6 * 1024 ** 2,
    platformAdminEmails: parseAdminEmails(env.PLATFORM_ADMIN_EMAILS),
    rlsRequireContext: rlsRequireContext(env),
  };
}

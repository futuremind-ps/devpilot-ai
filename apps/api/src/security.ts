import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { hash as argon2Hash, verify as argon2Verify, Algorithm } from '@node-rs/argon2';

/**
 * Password hashing: Argon2id (@node-rs/argon2, OWASP parameters
 * m=19MiB, t=2, p=1). Legacy scrypt hashes from the first round still
 * verify so existing accounts are not invalidated; new hashes are argon2id.
 */
export async function hashPassword(password: string): Promise<string> {
  return argon2Hash(password, { algorithm: Algorithm.Argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 });
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  try {
    if (stored.startsWith('$argon2id$')) return await argon2Verify(stored, password);
    if (stored.startsWith('scrypt$')) {
      const [, n, r, p, saltB64, hashB64] = stored.split('$');
      const expected = Buffer.from(hashB64, 'base64');
      const actual = scryptSync(password, Buffer.from(saltB64, 'base64'), expected.length,
        { N: Number(n), r: Number(r), p: Number(p) });
      return actual.length === expected.length && timingSafeEqual(actual, expected);
    }
    return false;
  } catch { return false; }
}

/** Opaque refresh/invitation tokens: only the SHA-256 hash is ever stored. */
export function newOpaqueToken(): string { return randomBytes(32).toString('base64url'); }
export function hashOpaqueToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function jwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (secret && secret.length >= 32) return secret;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('JWT_SECRET (>=32 chars) is required in production');
  }
  return 'dev-only-insecure-secret-change-me-0123456789';
}

const b64url = (buf: Buffer) => buf.toString('base64url');

export interface TokenPayload { sub: string; email: string; iat: number; exp: number }

/** Minimal HS256 JWT (no external dependency). Short-lived access token;
 *  refresh tokens are opaque, hashed at rest, and rotated (see service). */
export function signToken(userId: string, email: string, ttlSeconds = 15 * 60): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const payload = b64url(Buffer.from(JSON.stringify({ sub: userId, email, iat: now, exp: now + ttlSeconds } satisfies TokenPayload)));
  const sig = b64url(createHmac('sha256', jwtSecret()).update(`${header}.${payload}`).digest());
  return `${header}.${payload}.${sig}`;
}

export function verifyToken(token: string): TokenPayload | null {
  try {
    const [header, payload, sig] = token.split('.');
    if (!header || !payload || !sig) return null;
    const expected = createHmac('sha256', jwtSecret()).update(`${header}.${payload}`).digest();
    const actual = Buffer.from(sig, 'base64url');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as TokenPayload;
    if (!parsed.sub || parsed.exp < Math.floor(Date.now() / 1000)) return null;
    return parsed;
  } catch { return null; }
}

// ---------------------------------------------------------------- Phase 9 auth

/**
 * Purpose-scoped signed tokens (MFA second step, OAuth state). Same HS256
 * secret as access tokens but a distinct `purpose` claim; verifyPurposeToken
 * rejects any other purpose, and access-token verification ignores these
 * because requireUser only accepts tokens whose payload resolves to a user
 * AND purpose tokens carry no `email` claim shape expected there... they do
 * carry sub, so the purpose check below is the real boundary: never pass a
 * purpose token to verifyToken callers. To keep that enforceable, purpose
 * tokens use a different signing input prefix.
 */
export interface PurposePayload { sub: string; purpose: string; data?: Record<string, unknown>; iat: number; exp: number }
export function signPurposeToken(sub: string, purpose: string, ttlSeconds: number, data?: Record<string, unknown>): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT', purpose })));
  const payload = b64url(Buffer.from(JSON.stringify({ sub, purpose, data, iat: now, exp: now + ttlSeconds } satisfies PurposePayload)));
  const sig = b64url(createHmac('sha256', jwtSecret()).update(`purpose:${header}.${payload}`).digest());
  return `${header}.${payload}.${sig}`;
}
export function verifyPurposeToken(token: string, purpose: string): PurposePayload | null {
  try {
    const [header, payload, sig] = token.split('.');
    if (!header || !payload || !sig) return null;
    const expected = createHmac('sha256', jwtSecret()).update(`purpose:${header}.${payload}`).digest();
    const actual = Buffer.from(sig, 'base64url');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as PurposePayload;
    if (parsed.purpose !== purpose || parsed.exp < Math.floor(Date.now() / 1000)) return null;
    return parsed;
  } catch { return null; }
}

// --- AES-256-GCM secret encryption at rest (TOTP secrets, OAuth tokens).
// Key: AUTH_ENCRYPTION_KEY, falling back to AI_ENCRYPTION_KEY (same format:
// 64-hex, base64 32 bytes, or >=32 chars hashed). In production with neither
// configured, encryption refuses (callers surface 503). Outside production a
// key is derived from the dev JWT secret so local MFA works; that fallback
// is dev-only and must never protect real secrets.
function authMasterKey(): Buffer | null {
  const raw = process.env.AUTH_ENCRYPTION_KEY || process.env.AI_ENCRYPTION_KEY;
  if (raw) {
    if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
    const b64 = Buffer.from(raw, 'base64');
    if (b64.length === 32) return b64;
    if (raw.length >= 32) return createHash('sha256').update(raw).digest();
    return null;
  }
  if (process.env.NODE_ENV === 'production') return null;
  return createHash('sha256').update(`devpilot-dev-auth-key:${jwtSecret()}`).digest();
}
export function authEncryptionConfigured(): boolean { return authMasterKey() !== null; }
/** Format: v1.<iv b64url>.<tag b64url>.<ciphertext b64url> (same as ai-core). */
export function encryptSecret(plain: string): string {
  const key = authMasterKey();
  if (!key) throw new Error('auth_encryption_not_configured');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return `v1.${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${ct.toString('base64url')}`;
}
export function decryptSecret(enc: string): string {
  const key = authMasterKey();
  if (!key) throw new Error('auth_encryption_not_configured');
  const [v, iv, tag, ct] = enc.split('.');
  if (v !== 'v1' || !iv || !tag || !ct) throw new Error('secret_decrypt_failed');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(ct, 'base64url')), decipher.final()]).toString('utf8');
}

// --- TOTP (RFC 6238, HMAC-SHA1, 30s step, 6 digits) via node:crypto only.
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32Encode(buf: Buffer): string {
  let bits = 0; let value = 0; let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
export function base32Decode(s: string): Buffer {
  const clean = s.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0; let value = 0; const out: number[] = [];
  for (const ch of clean) {
    value = (value << 5) | B32.indexOf(ch); bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}
export function newTotpSecret(): string { return base32Encode(randomBytes(20)); }
export function totpCode(secretBase32: string, atMs: number = Date.now()): string {
  const counter = Math.floor(atMs / 30_000);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', base32Decode(secretBase32)).update(msg).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = ((digest[offset] & 0x7f) << 24) | (digest[offset + 1] << 16) | (digest[offset + 2] << 8) | digest[offset + 3];
  return String(binary % 1_000_000).padStart(6, '0');
}
/** Accepts the current step and ±1 step of clock drift. */
export function verifyTotp(secretBase32: string, code: string, atMs: number = Date.now()): boolean {
  if (!/^\d{6}$/.test(code)) return false;
  for (const drift of [-30_000, 0, 30_000]) {
    const expected = Buffer.from(totpCode(secretBase32, atMs + drift));
    const actual = Buffer.from(code);
    if (expected.length === actual.length && timingSafeEqual(expected, actual)) return true;
  }
  return false;
}
export function otpauthUri(secretBase32: string, account: string, issuer = 'DevPilot AI'): string {
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${secretBase32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}
/** Recovery codes: shown once, stored only as SHA-256 hashes. */
export function newRecoveryCodes(count = 10): string[] {
  return Array.from({ length: count }, () => {
    const raw = base32Encode(randomBytes(10)).slice(0, 12).toLowerCase();
    return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
  });
}
export function hashRecoveryCode(code: string): string {
  return createHash('sha256').update(code.toLowerCase().replace(/[^a-z2-7]/g, '')).digest('hex');
}

// --- Cookies (web refresh transport). Mobile keeps Bearer + body tokens.
export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
export function serializeCookie(name: string, value: string, opts: { httpOnly?: boolean; maxAgeSeconds: number; path: string }): string {
  const secure = process.env.NODE_ENV === 'production' || process.env.AUTH_COOKIE_SECURE === '1';
  return [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${opts.path}`,
    `Max-Age=${opts.maxAgeSeconds}`,
    'SameSite=Lax',
    ...(opts.httpOnly ? ['HttpOnly'] : []),
    ...(secure ? ['Secure'] : []),
  ].join('; ');
}
export function timingSafeStringEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a); const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

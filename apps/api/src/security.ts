import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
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

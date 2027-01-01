/**
 * Phase 10 — Passkeys / WebAuthn verification with node:crypto only.
 *
 * No new dependency: a minimal CBOR decoder (the subset attestationObject /
 * COSE keys actually use), authenticatorData parsing, `none` attestation,
 * and assertion signature verification for ES256 (-7) and RS256 (-257).
 * Other attestation formats (packed, fido-u2f, android-key, apple, tpm)
 * and other algorithms (EdDSA -8, ES384) are rejected explicitly — never
 * silently accepted. `none` is what platform passkeys (iCloud Keychain,
 * Google Password Manager, Windows Hello) commonly return when the RP asks
 * for attestation: 'none', which is what our options request.
 *
 * Config (env, read per call so ops/tests can reconfigure):
 *   WEBAUTHN_RP_ID    e.g. "app.example.com" (no scheme/port)
 *   WEBAUTHN_ORIGIN   e.g. "https://app.example.com" (comma list allowed)
 *   WEBAUTHN_RP_NAME  display name, default "DevPilot AI"
 * Production refuses (503 passkeys_not_configured) unless both RP_ID and
 * ORIGIN are set and consistent. Development defaults: rpId "localhost",
 * origins http://localhost:3000 + http://127.0.0.1:3000.
 */
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify as cryptoVerify } from 'node:crypto';

export class PasskeyError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) {
    super(message);
  }
}

export interface WebAuthnConfig { rpId: string; rpName: string; origins: string[] }

const DEV_ORIGINS = ['http://localhost:3000', 'http://127.0.0.1:3000'];

export function webAuthnConfig(env: NodeJS.ProcessEnv = process.env): WebAuthnConfig {
  const rpId = (env.WEBAUTHN_RP_ID ?? '').trim();
  const origins = (env.WEBAUTHN_ORIGIN ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const rpName = (env.WEBAUTHN_RP_NAME ?? '').trim() || 'DevPilot AI';
  const isProd = env.NODE_ENV === 'production';
  if (!rpId || origins.length === 0) {
    if (isProd) {
      throw new PasskeyError(
        'passkeys_not_configured',
        'WEBAUTHN_RP_ID and WEBAUTHN_ORIGIN must be set in production to enable passkeys',
        503,
      );
    }
    return { rpId: rpId || 'localhost', rpName, origins: origins.length ? origins : DEV_ORIGINS };
  }
  if (/[/:\s]/.test(rpId)) {
    throw new PasskeyError('passkeys_not_configured', 'WEBAUTHN_RP_ID must be a bare host name (no scheme or port)', 503);
  }
  for (const origin of origins) {
    let url: URL;
    try { url = new URL(origin); } catch {
      throw new PasskeyError('passkeys_not_configured', `WEBAUTHN_ORIGIN entry "${origin}" is not a valid origin`, 503);
    }
    if (url.origin !== origin) {
      throw new PasskeyError('passkeys_not_configured', `WEBAUTHN_ORIGIN entry "${origin}" must be an origin without a path`, 503);
    }
    // RP ID must be the origin host or a registrable-domain suffix of it.
    if (url.hostname !== rpId && !url.hostname.endsWith(`.${rpId}`)) {
      throw new PasskeyError('passkeys_not_configured', `WEBAUTHN_RP_ID "${rpId}" is not a suffix of origin host "${url.hostname}"`, 503);
    }
    if (isProd && url.protocol !== 'https:' && url.hostname !== 'localhost') {
      throw new PasskeyError('passkeys_not_configured', 'WEBAUTHN_ORIGIN must use https in production', 503);
    }
  }
  return { rpId, rpName, origins };
}

export const b64url = (buf: Buffer): string => buf.toString('base64url');

/** Strict base64url decode: rejects non-alphabet input instead of ignoring it. */
export function fromB64url(value: unknown, field: string, maxBytes = 8192): Buffer {
  if (typeof value !== 'string' || value.length === 0 || !/^[A-Za-z0-9_-]+={0,2}$/.test(value)) {
    throw new PasskeyError('passkey_invalid', `${field} must be a base64url string`);
  }
  const buf = Buffer.from(value, 'base64url');
  if (buf.length === 0 || buf.length > maxBytes) {
    throw new PasskeyError('passkey_invalid', `${field} has an invalid length`);
  }
  return buf;
}

export const newChallenge = (): string => b64url(randomBytes(32));

// --------------------------------------------------------------- CBOR
// Minimal decoder: major types 0-7, definite + indefinite lengths for
// byte/text strings, arrays and maps. Maps decode to Map<unknown, unknown>
// (COSE keys use integer keys). Tags are unwrapped. Floats decode to number.
export type CborValue = number | bigint | string | Buffer | boolean | null | undefined
  | CborValue[] | Map<unknown, CborValue>;

const MAX_CBOR_DEPTH = 16;

export function decodeCbor(buf: Buffer, offset = 0): { value: CborValue; bytesRead: number } {
  let pos = offset;
  const read = (n: number): Buffer => {
    if (pos + n > buf.length) throw new PasskeyError('passkey_invalid', 'truncated CBOR');
    const out = buf.subarray(pos, pos + n);
    pos += n;
    return out;
  };
  const decode = (depth: number): CborValue => {
    if (depth > MAX_CBOR_DEPTH) throw new PasskeyError('passkey_invalid', 'CBOR nesting too deep');
    const initial = read(1)[0];
    const major = initial >> 5;
    const minor = initial & 0x1f;
    const argument = (): number | bigint | null => {
      if (minor < 24) return minor;
      if (minor === 24) return read(1)[0];
      if (minor === 25) return read(2).readUInt16BE(0);
      if (minor === 26) return read(4).readUInt32BE(0);
      if (minor === 27) return read(8).readBigUInt64BE(0);
      if (minor === 31) return null; // indefinite
      throw new PasskeyError('passkey_invalid', 'reserved CBOR additional information');
    };
    switch (major) {
      case 0: { const v = argument(); if (v === null) break; return typeof v === 'bigint' && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v; }
      case 1: { const v = argument(); if (v === null) break; const n = -1n - BigInt(v); return n >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(n) : n; }
      case 2:
      case 3: {
        const len = argument();
        const chunks: Buffer[] = [];
        if (len === null) {
          for (;;) {
            if (pos < buf.length && buf[pos] === 0xff) { pos += 1; break; }
            const chunk = decode(depth + 1);
            if (!Buffer.isBuffer(chunk) && typeof chunk !== 'string') throw new PasskeyError('passkey_invalid', 'invalid indefinite CBOR string chunk');
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
          }
        } else {
          if (typeof len === 'bigint' || len > buf.length) throw new PasskeyError('passkey_invalid', 'CBOR string too large');
          chunks.push(read(len));
        }
        const joined = Buffer.concat(chunks);
        return major === 2 ? joined : joined.toString('utf8');
      }
      case 4: {
        const len = argument();
        const arr: CborValue[] = [];
        if (len === null) {
          while (!(pos < buf.length && buf[pos] === 0xff)) arr.push(decode(depth + 1));
          pos += 1;
        } else {
          if (typeof len === 'bigint' || len > 1024) throw new PasskeyError('passkey_invalid', 'CBOR array too large');
          for (let i = 0; i < len; i += 1) arr.push(decode(depth + 1));
        }
        return arr;
      }
      case 5: {
        const len = argument();
        const map = new Map<unknown, CborValue>();
        const pair = () => { const k = decode(depth + 1); map.set(k, decode(depth + 1)); };
        if (len === null) {
          while (!(pos < buf.length && buf[pos] === 0xff)) pair();
          pos += 1;
        } else {
          if (typeof len === 'bigint' || len > 1024) throw new PasskeyError('passkey_invalid', 'CBOR map too large');
          for (let i = 0; i < len; i += 1) pair();
        }
        return map;
      }
      case 6: argument(); return decode(depth + 1);
      case 7: {
        if (minor === 20) return false;
        if (minor === 21) return true;
        if (minor === 22) return null;
        if (minor === 23) return undefined;
        if (minor === 25) return readHalfFloat(read(2));
        if (minor === 26) return read(4).readFloatBE(0);
        if (minor === 27) return read(8).readDoubleBE(0);
        if (minor === 24) { read(1); return undefined; }
        throw new PasskeyError('passkey_invalid', 'unsupported CBOR simple value');
      }
      default: break;
    }
    throw new PasskeyError('passkey_invalid', 'invalid CBOR');
  };
  const value = decode(0);
  return { value, bytesRead: pos - offset };
}

function readHalfFloat(b: Buffer): number {
  const bits = b.readUInt16BE(0);
  const sign = (bits >> 15) & 1 ? -1 : 1;
  const exp = (bits >> 10) & 0x1f;
  const frac = bits & 0x3ff;
  if (exp === 0) return sign * (frac / 1024) * 2 ** -14;
  if (exp === 31) return frac === 0 ? sign * Infinity : NaN;
  return sign * (1 + frac / 1024) * 2 ** (exp - 15);
}

// -------------------------------------------------- authenticatorData
export interface AuthenticatorData {
  rpIdHash: Buffer;
  userPresent: boolean;
  userVerified: boolean;
  backupEligible: boolean;
  backedUp: boolean;
  counter: number;
  aaguid: string | null;
  credentialId: Buffer | null;
  cosePublicKey: Map<unknown, CborValue> | null;
}

export function parseAuthenticatorData(buf: Buffer): AuthenticatorData {
  if (buf.length < 37) throw new PasskeyError('passkey_invalid', 'authenticatorData too short');
  const rpIdHash = buf.subarray(0, 32);
  const flags = buf[32];
  const counter = buf.readUInt32BE(33);
  let aaguid: string | null = null;
  let credentialId: Buffer | null = null;
  let cosePublicKey: Map<unknown, CborValue> | null = null;
  if (flags & 0x40) { // AT: attested credential data present
    if (buf.length < 37 + 16 + 2) throw new PasskeyError('passkey_invalid', 'attested credential data truncated');
    const aaguidBytes = buf.subarray(37, 53);
    if (!aaguidBytes.every((b) => b === 0)) {
      const hex = aaguidBytes.toString('hex');
      aaguid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
    const credIdLen = buf.readUInt16BE(53);
    if (credIdLen === 0 || 55 + credIdLen > buf.length) throw new PasskeyError('passkey_invalid', 'credential id truncated');
    credentialId = buf.subarray(55, 55 + credIdLen);
    const { value } = decodeCbor(buf, 55 + credIdLen);
    if (!(value instanceof Map)) throw new PasskeyError('passkey_invalid', 'COSE public key is not a map');
    cosePublicKey = value;
  }
  return {
    rpIdHash,
    userPresent: Boolean(flags & 0x01),
    userVerified: Boolean(flags & 0x04),
    backupEligible: Boolean(flags & 0x08),
    backedUp: Boolean(flags & 0x10),
    counter, aaguid, credentialId, cosePublicKey,
  };
}

// ---------------------------------------------------------- COSE key
export interface CoseKeyInfo { algorithm: number; spkiDer: Buffer }

export function coseKeyToSpki(cose: Map<unknown, CborValue>): CoseKeyInfo {
  const kty = cose.get(1);
  const alg = cose.get(3);
  if (typeof alg !== 'number') throw new PasskeyError('passkey_invalid', 'COSE key has no algorithm');
  let jwk: Record<string, string>;
  if (kty === 2 && alg === -7) { // EC2 / ES256 / P-256
    if (cose.get(-1) !== 1) throw new PasskeyError('passkey_unsupported', 'only P-256 EC keys are supported', 400);
    const x = cose.get(-2); const y = cose.get(-3);
    if (!Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) {
      throw new PasskeyError('passkey_invalid', 'EC2 coordinates must be 32 bytes each');
    }
    jwk = { kty: 'EC', crv: 'P-256', x: b64url(x), y: b64url(y) };
  } else if (kty === 3 && alg === -257) { // RSA / RS256
    const n = cose.get(-1); const e = cose.get(-2);
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e) || n.length < 256 || e.length === 0 || e.length > 8) {
      throw new PasskeyError('passkey_invalid', 'RSA modulus must be at least 2048 bits');
    }
    jwk = { kty: 'RSA', n: b64url(n), e: b64url(e) };
  } else {
    throw new PasskeyError('passkey_unsupported', `unsupported COSE key type/algorithm (kty=${String(kty)}, alg=${alg}); ES256 and RS256 only`);
  }
  try {
    const key = createPublicKey({ key: jwk, format: 'jwk' });
    return { algorithm: alg, spkiDer: key.export({ type: 'spki', format: 'der' }) as Buffer };
  } catch {
    throw new PasskeyError('passkey_invalid', 'COSE public key could not be imported');
  }
}

// -------------------------------------------------------- clientData
export interface ClientData { type: string; challenge: string; origin: string }

export function parseClientData(buf: Buffer): ClientData {
  let parsed: unknown;
  try { parsed = JSON.parse(buf.toString('utf8')); } catch {
    throw new PasskeyError('passkey_invalid', 'clientDataJSON is not valid JSON');
  }
  const o = (parsed ?? {}) as Record<string, unknown>;
  if (typeof o.type !== 'string' || typeof o.challenge !== 'string' || typeof o.origin !== 'string') {
    throw new PasskeyError('passkey_invalid', 'clientDataJSON is missing type/challenge/origin');
  }
  if (o.crossOrigin === true) throw new PasskeyError('passkey_invalid', 'cross-origin WebAuthn is not accepted');
  return { type: o.type, challenge: o.challenge, origin: o.origin };
}

function checkClientData(cd: ClientData, expectedType: string, cfg: WebAuthnConfig): void {
  if (cd.type !== expectedType) throw new PasskeyError('passkey_invalid', `clientData type must be ${expectedType}`);
  if (!cfg.origins.includes(cd.origin)) {
    throw new PasskeyError('passkey_origin_mismatch', `origin "${cd.origin}" is not an allowed WebAuthn origin`);
  }
}

function checkAuthDataCommon(auth: AuthenticatorData, cfg: WebAuthnConfig): void {
  const expected = createHash('sha256').update(cfg.rpId).digest();
  if (!timingSafeEqual(auth.rpIdHash, expected)) {
    throw new PasskeyError('passkey_rp_mismatch', 'authenticatorData rpIdHash does not match the configured RP ID');
  }
  if (!auth.userPresent) throw new PasskeyError('passkey_invalid', 'user-presence flag is not set');
  // Options request userVerification: 'required'; a passkey login replaces
  // password (+TOTP), so possession alone is not enough.
  if (!auth.userVerified) throw new PasskeyError('passkey_uv_required', 'user verification (biometric/PIN) is required');
}

// ------------------------------------------------------- registration
export interface VerifiedRegistration {
  credentialId: string;
  publicKey: string; // base64url SPKI DER
  algorithm: number;
  counter: number;
  aaguid: string | null;
  deviceType: 'singleDevice' | 'multiDevice';
  backedUp: boolean;
  backupEligible: boolean;
  transports: string[];
}

const ALLOWED_TRANSPORTS = ['usb', 'nfc', 'ble', 'hybrid', 'internal', 'smart-card'];

export function sanitizeTransports(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.filter((t): t is string => typeof t === 'string' && ALLOWED_TRANSPORTS.includes(t)))];
}

/**
 * Verify a RegistrationResponseJSON. Challenge consumption is the caller's
 * job (atomic, before this runs); `expectedChallenge` is the consumed
 * challenge value and must equal clientData.challenge.
 */
export function verifyRegistration(
  credential: Record<string, unknown>,
  expectedChallenge: string,
  cfg: WebAuthnConfig,
): VerifiedRegistration {
  const response = (credential?.response ?? {}) as Record<string, unknown>;
  const clientDataBuf = fromB64url(response.clientDataJSON, 'response.clientDataJSON');
  const cd = parseClientData(clientDataBuf);
  checkClientData(cd, 'webauthn.create', cfg);
  if (!timingSafeString(cd.challenge, expectedChallenge)) {
    throw new PasskeyError('passkey_challenge_mismatch', 'clientData challenge does not match the issued challenge');
  }
  const attestationBuf = fromB64url(response.attestationObject, 'response.attestationObject', 65536);
  const { value, bytesRead } = decodeCbor(attestationBuf);
  if (bytesRead !== attestationBuf.length || !(value instanceof Map)) {
    throw new PasskeyError('passkey_invalid', 'attestationObject is not a single CBOR map');
  }
  const fmt = value.get('fmt');
  if (fmt !== 'none') {
    throw new PasskeyError('passkey_unsupported', `attestation format "${String(fmt)}" is not supported (only "none")`);
  }
  const attStmt = value.get('attStmt');
  if (attStmt instanceof Map && attStmt.size > 0) {
    throw new PasskeyError('passkey_invalid', '"none" attestation must have an empty attStmt');
  }
  const authDataBuf = value.get('authData');
  if (!Buffer.isBuffer(authDataBuf)) throw new PasskeyError('passkey_invalid', 'attestationObject has no authData');
  const auth = parseAuthenticatorData(authDataBuf);
  checkAuthDataCommon(auth, cfg);
  if (!auth.credentialId || !auth.cosePublicKey) {
    throw new PasskeyError('passkey_invalid', 'attestation carries no attested credential data');
  }
  const credentialId = b64url(auth.credentialId);
  const claimedId = typeof credential.id === 'string' ? credential.id : '';
  const claimedRaw = typeof credential.rawId === 'string' ? credential.rawId : '';
  if ((claimedId && claimedId !== credentialId) || (claimedRaw && claimedRaw !== credentialId)) {
    throw new PasskeyError('passkey_invalid', 'credential id does not match attested credential id');
  }
  const { algorithm, spkiDer } = coseKeyToSpki(auth.cosePublicKey);
  return {
    credentialId,
    publicKey: b64url(spkiDer),
    algorithm,
    counter: auth.counter,
    aaguid: auth.aaguid,
    deviceType: auth.backupEligible ? 'multiDevice' : 'singleDevice',
    backedUp: auth.backedUp,
    backupEligible: auth.backupEligible,
    transports: sanitizeTransports(response.transports),
  };
}

// ---------------------------------------------------------- assertion
export interface VerifiedAssertion { counter: number; backedUp: boolean; backupEligible: boolean }

export function verifyAssertion(
  credential: Record<string, unknown>,
  expectedChallenge: string,
  stored: { credentialId: string; publicKey: string; algorithm: number | null; counter: number },
  cfg: WebAuthnConfig,
): VerifiedAssertion {
  const claimedId = typeof credential.id === 'string' ? credential.id
    : typeof credential.rawId === 'string' ? credential.rawId : '';
  if (!claimedId || claimedId !== stored.credentialId) {
    throw new PasskeyError('passkey_invalid', 'credential id does not match the stored credential');
  }
  const response = (credential?.response ?? {}) as Record<string, unknown>;
  const clientDataBuf = fromB64url(response.clientDataJSON, 'response.clientDataJSON');
  const cd = parseClientData(clientDataBuf);
  checkClientData(cd, 'webauthn.get', cfg);
  if (!timingSafeString(cd.challenge, expectedChallenge)) {
    throw new PasskeyError('passkey_challenge_mismatch', 'clientData challenge does not match the issued challenge');
  }
  const authDataBuf = fromB64url(response.authenticatorData, 'response.authenticatorData');
  const auth = parseAuthenticatorData(authDataBuf);
  checkAuthDataCommon(auth, cfg);
  // Clone detection: a non-zero counter must strictly increase. Zero means
  // the authenticator does not support counters (common for synced passkeys).
  if ((stored.counter > 0 || auth.counter > 0) && auth.counter <= stored.counter) {
    throw new PasskeyError('passkey_counter_replay', 'signature counter did not increase (possible cloned authenticator)');
  }
  const signature = fromB64url(response.signature, 'response.signature');
  const signed = Buffer.concat([authDataBuf, createHash('sha256').update(clientDataBuf).digest()]);
  let ok = false;
  try {
    const key = createPublicKey({ key: fromB64url(stored.publicKey, 'stored publicKey'), format: 'der', type: 'spki' });
    // ES256 authenticator signatures are ASN.1 DER (node default); RS256 is
    // RSASSA-PKCS1-v1_5 with SHA-256 (node default for RSA keys).
    ok = cryptoVerify('sha256', signed, key, signature);
  } catch {
    ok = false;
  }
  if (!ok) throw new PasskeyError('passkey_signature_invalid', 'assertion signature verification failed');
  return { counter: auth.counter, backedUp: auth.backedUp, backupEligible: auth.backupEligible };
}

function timingSafeString(a: string, b: string): boolean {
  const ba = Buffer.from(a); const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  createHash, generateKeyPairSync, randomBytes, sign as cryptoSign,
} from 'node:crypto';
import { createApp } from '../dist/create-app.js';
import { webAuthnConfig } from '../dist/passkeys.js';

// Phase 10 passkeys: a software authenticator built on real ES256/RS256
// keys (node:crypto) + hand-encoded CBOR attestationObject/authenticatorData.
// This proves the server verification math and challenge lifecycle; it is
// NOT a real browser/device passkey ceremony (see docs/phase10-passkeys.md).
process.env.WEBAUTHN_RP_ID = 'localhost';
process.env.WEBAUTHN_ORIGIN = 'http://localhost:3000';
delete process.env.DATABASE_URL; // in-memory suite; CI job sets it for service probes
delete process.env.REDIS_URL;
delete process.env.EMAIL_PROVIDER;
delete process.env.SMTP_HOST;

const ORIGIN = 'http://localhost:3000';
const RP_ID = 'localhost';
let app; let base;
before(async () => {
  app = await createApp();
  await app.listen(0);
  base = `http://127.0.0.1:${app.getHttpServer().address().port}/api/v1`;
});
after(async () => { await app.close(); });

async function req(method, path, { token, body, headers = {} } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return {
    status: res.status,
    setCookies: typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [],
    json: await res.json().catch(() => ({})),
  };
}
const uniq = () => Math.random().toString(36).slice(2, 10);
const PW = 'correct-horse-battery';
async function makeUser(label) {
  const email = `${label}-${uniq()}@example.test`;
  const r = await req('POST', '/auth/register', { body: { name: label, email, password: PW } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return { email, ...r.json };
}

// ---- minimal CBOR encoder (int / bytes / text / array / map-of-pairs) ----
function cborHead(major, arg) {
  if (arg < 24) return Buffer.from([(major << 5) | arg]);
  if (arg < 256) return Buffer.from([(major << 5) | 24, arg]);
  if (arg < 65536) { const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(arg, 1); return b; }
  const b = Buffer.alloc(5); b[0] = (major << 5) | 26; b.writeUInt32BE(arg, 1); return b;
}
function cbor(value) {
  if (typeof value === 'number') return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
  if (Buffer.isBuffer(value)) return Buffer.concat([cborHead(2, value.length), value]);
  if (typeof value === 'string') { const b = Buffer.from(value, 'utf8'); return Buffer.concat([cborHead(3, b.length), b]); }
  if (Array.isArray(value) && value.__map) {
    return Buffer.concat([cborHead(5, value.length), ...value.flatMap(([k, v]) => [cbor(k), cbor(v)])]);
  }
  if (Array.isArray(value)) return Buffer.concat([cborHead(4, value.length), ...value.map(cbor)]);
  throw new Error(`cannot CBOR-encode ${typeof value}`);
}
const cborMap = (pairs) => { const a = [...pairs]; a.__map = true; return a; };

const b64url = (buf) => buf.toString('base64url');
const sha256 = (buf) => createHash('sha256').update(buf).digest();

class SoftwareAuthenticator {
  constructor(kind = 'ES256') {
    this.kind = kind;
    this.credentialId = randomBytes(32);
    this.counter = 0;
    if (kind === 'ES256') {
      const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      this.privateKey = privateKey;
      const jwk = publicKey.export({ format: 'jwk' });
      this.coseKey = cborMap([[1, 2], [3, -7], [-1, 1],
        [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]);
    } else {
      const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      this.privateKey = privateKey;
      const jwk = publicKey.export({ format: 'jwk' });
      this.coseKey = cborMap([[1, 3], [3, -257],
        [-1, Buffer.from(jwk.n, 'base64url')], [-2, Buffer.from(jwk.e, 'base64url')]]);
    }
  }

  clientData(type, challenge, origin = ORIGIN) {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }), 'utf8');
  }

  authData({ attested = false, counter = this.counter, rpId = RP_ID } = {}) {
    const flags = 0x01 | 0x04 | 0x08 | 0x10 | (attested ? 0x40 : 0); // UP|UV|BE|BS[|AT]
    const head = Buffer.alloc(37);
    sha256(Buffer.from(rpId)).copy(head, 0);
    head[32] = flags;
    head.writeUInt32BE(counter, 33);
    if (!attested) return head;
    const credIdLen = Buffer.alloc(2);
    credIdLen.writeUInt16BE(this.credentialId.length, 0);
    return Buffer.concat([head, Buffer.alloc(16), credIdLen, this.credentialId, cbor(this.coseKey)]);
  }

  registerCredential(challenge, { origin = ORIGIN } = {}) {
    const attestationObject = cbor(cborMap([
      ['fmt', 'none'], ['attStmt', cborMap([])], ['authData', this.authData({ attested: true })],
    ]));
    return {
      id: b64url(this.credentialId), rawId: b64url(this.credentialId), type: 'public-key',
      authenticatorAttachment: 'platform', clientExtensionResults: {},
      response: {
        clientDataJSON: b64url(this.clientData('webauthn.create', challenge, origin)),
        attestationObject: b64url(attestationObject),
        transports: ['internal', 'hybrid'],
      },
    };
  }

  assertCredential(challenge, { origin = ORIGIN, counter, userHandle } = {}) {
    this.counter = counter ?? (this.counter + 1);
    const authData = this.authData({ counter: this.counter });
    const clientData = this.clientData('webauthn.get', challenge, origin);
    const signature = cryptoSign('sha256', Buffer.concat([authData, sha256(clientData)]), this.privateKey);
    return {
      id: b64url(this.credentialId), rawId: b64url(this.credentialId), type: 'public-key',
      authenticatorAttachment: 'platform', clientExtensionResults: {},
      response: {
        clientDataJSON: b64url(clientData),
        authenticatorData: b64url(authData),
        signature: b64url(signature),
        ...(userHandle ? { userHandle: b64url(Buffer.from(userHandle, 'utf8')) } : {}),
      },
    };
  }
}

async function registerPasskey(user, authenticator, name) {
  const options = await req('POST', '/auth/passkeys/options', { token: user.token, body: { name } });
  assert.equal(options.status, 201, JSON.stringify(options.json));
  const verify = await req('POST', '/auth/passkeys/verify', {
    token: user.token,
    body: { name, credential: authenticator.registerCredential(options.json.options.challenge) },
  });
  assert.equal(verify.status, 201, JSON.stringify(verify.json));
  return { options: options.json.options, passkey: verify.json.passkey };
}

test('status: implemented and configured; registration options require auth', async () => {
  const status = await req('GET', '/auth/passkeys/status');
  assert.equal(status.status, 200);
  assert.equal(status.json.implemented, true);
  assert.equal(status.json.status, 'available');
  assert.equal(status.json.rpId, 'localhost');
  const unauth = await req('POST', '/auth/passkeys/options', { body: {} });
  assert.equal(unauth.status, 401);
  const unauthList = await req('GET', '/auth/passkeys');
  assert.equal(unauthList.status, 401);
});

test('config: production without RP/origin refuses; RP must suffix origin host', () => {
  assert.throws(
    () => webAuthnConfig({ NODE_ENV: 'production' }),
    (err) => err.code === 'passkeys_not_configured' && err.status === 503,
  );
  assert.throws(
    () => webAuthnConfig({ NODE_ENV: 'production', WEBAUTHN_RP_ID: 'other.example', WEBAUTHN_ORIGIN: 'https://app.example.com' }),
    (err) => err.code === 'passkeys_not_configured',
  );
  const ok = webAuthnConfig({ NODE_ENV: 'production', WEBAUTHN_RP_ID: 'example.com', WEBAUTHN_ORIGIN: 'https://app.example.com' });
  assert.equal(ok.rpId, 'example.com');
});

test('ES256: register two passkeys, list metadata only, excludeCredentials', async () => {
  const user = await makeUser('pk-reg');
  const first = new SoftwareAuthenticator('ES256');
  const { options, passkey } = await registerPasskey(user, first, 'Laptop');
  assert.equal(options.rp.id, 'localhost');
  assert.equal(options.attestation, 'none');
  assert.equal(options.authenticatorSelection.userVerification, 'required');
  assert.deepEqual(options.excludeCredentials, []);
  assert.ok(options.challenge.length >= 40);
  assert.equal(passkey.name, 'Laptop');
  assert.equal(passkey.deviceType, 'multiDevice');
  assert.equal(passkey.backedUp, true);
  assert.equal(passkey.publicKeyAlgorithm, -7);
  assert.equal(passkey.publicKey, undefined, 'public key never serialized');

  const second = new SoftwareAuthenticator('ES256');
  const options2 = await req('POST', '/auth/passkeys/options', { token: user.token, body: {} });
  assert.equal(options2.json.options.excludeCredentials.length, 1);
  assert.equal(options2.json.options.excludeCredentials[0].id, b64url(first.credentialId));
  const verify2 = await req('POST', '/auth/passkeys/verify', {
    token: user.token,
    body: { name: 'Phone', credential: second.registerCredential(options2.json.options.challenge) },
  });
  assert.equal(verify2.status, 201, JSON.stringify(verify2.json));

  const list = await req('GET', '/auth/passkeys', { token: user.token });
  assert.equal(list.status, 200);
  assert.equal(list.json.passkeys.length, 2);
  assert.deepEqual(list.json.passkeys.map((p) => p.name), ['Laptop', 'Phone']);
  assert.ok(!JSON.stringify(list.json).includes('publicKey"'), 'no publicKey field in list');

  // Duplicate credential (fresh challenge) is a conflict, not a second row.
  const options3 = await req('POST', '/auth/passkeys/options', { token: user.token, body: {} });
  const dup = await req('POST', '/auth/passkeys/verify', {
    token: user.token,
    body: { credential: first.registerCredential(options3.json.options.challenge) },
  });
  assert.equal(dup.status, 409);
  assert.equal(dup.json.error.code, 'passkey_already_registered');
});

test('ES256 login: discoverable + email-narrowed, web cookies, replay/origin/counter rejected', async () => {
  const user = await makeUser('pk-login');
  const auth = new SoftwareAuthenticator('ES256');
  await registerPasskey(user, auth, 'Key');

  // Discoverable (no email): empty allowCredentials, unbound challenge.
  const opt1 = await req('POST', '/auth/passkeys/login/options', { body: {} });
  assert.equal(opt1.status, 201, JSON.stringify(opt1.json));
  assert.deepEqual(opt1.json.options.allowCredentials, []);
  assert.equal(opt1.json.options.rpId, 'localhost');
  const assertion1 = auth.assertCredential(opt1.json.options.challenge, { userHandle: user.user.id });
  const login = await req('POST', '/auth/passkeys/login/verify', {
    body: { credential: assertion1 },
    headers: { 'x-devpilot-client': 'web' },
  });
  assert.equal(login.status, 201, JSON.stringify(login.json));
  assert.equal(login.json.user.id, user.user.id);
  assert.ok(login.json.token && login.json.csrfToken && login.json.sessionId, 'same shape as password login');
  assert.ok(login.setCookies.some((c) => c.startsWith('devpilot_refresh=')), 'refresh cookie set');
  const me = await req('GET', '/auth/me', { token: login.json.token });
  assert.equal(me.json.user.email, user.email);

  // Replay of the exact same assertion: challenge already consumed.
  const replay = await req('POST', '/auth/passkeys/login/verify', { body: { credential: assertion1 } });
  assert.equal(replay.status, 400);
  assert.equal(replay.json.error.code, 'passkey_challenge_invalid');

  // Email narrows allowCredentials to this user's passkey.
  const opt2 = await req('POST', '/auth/passkeys/login/options', { body: { email: user.email } });
  assert.equal(opt2.json.options.allowCredentials.length, 1);
  assert.equal(opt2.json.options.allowCredentials[0].id, b64url(auth.credentialId));
  // Unknown email: same shape, no enumeration.
  const optGhost = await req('POST', '/auth/passkeys/login/options', { body: { email: `ghost-${uniq()}@example.test` } });
  assert.equal(optGhost.status, 201);
  assert.deepEqual(optGhost.json.options.allowCredentials, []);

  // Wrong origin is rejected even with a valid signature.
  const wrongOrigin = await req('POST', '/auth/passkeys/login/verify', {
    body: { credential: auth.assertCredential(opt2.json.options.challenge, { origin: 'https://evil.example' }) },
  });
  assert.equal(wrongOrigin.status, 400);
  assert.equal(wrongOrigin.json.error.code, 'passkey_origin_mismatch');

  // Counter regression (valid signature, counter not increasing) rejected.
  const opt3 = await req('POST', '/auth/passkeys/login/options', { body: { email: user.email } });
  const regressed = await req('POST', '/auth/passkeys/login/verify', {
    body: { credential: auth.assertCredential(opt3.json.options.challenge, { counter: 1 }) },
  });
  assert.equal(regressed.status, 400);
  assert.equal(regressed.json.error.code, 'passkey_counter_replay');

  // A fresh, increasing counter still logs in; lastUsedAt is recorded.
  const opt4 = await req('POST', '/auth/passkeys/login/options', { body: {} });
  const login2 = await req('POST', '/auth/passkeys/login/verify', {
    body: { credential: auth.assertCredential(opt4.json.options.challenge, { counter: 5 }) },
  });
  assert.equal(login2.status, 201, JSON.stringify(login2.json));
  assert.ok(login2.json.refreshToken, 'bearer transport keeps refresh token in body');
  const list = await req('GET', '/auth/passkeys', { token: user.token });
  assert.ok(list.json.passkeys[0].lastUsedAt, 'lastUsedAt recorded');

  // Login history records the passkey method.
  const history = await req('GET', '/auth/login-history', { token: user.token });
  assert.ok(history.json.events.some((e) => e.success && e.reason === 'passkey'));
});

test('challenge binding: registration challenge of user A cannot be spent by user B', async () => {
  const a = await makeUser('pk-bind-a');
  const b = await makeUser('pk-bind-b');
  const options = await req('POST', '/auth/passkeys/options', { token: a.token, body: {} });
  const auth = new SoftwareAuthenticator('ES256');
  const stolen = await req('POST', '/auth/passkeys/verify', {
    token: b.token,
    body: { credential: auth.registerCredential(options.json.options.challenge) },
  });
  assert.equal(stolen.status, 400);
  assert.equal(stolen.json.error.code, 'passkey_challenge_invalid');
  const listB = await req('GET', '/auth/passkeys', { token: b.token });
  assert.equal(listB.json.passkeys.length, 0);
});

test('RS256: register and log in', async () => {
  const user = await makeUser('pk-rsa');
  const auth = new SoftwareAuthenticator('RS256');
  const { passkey } = await registerPasskey(user, auth, 'RSA key');
  assert.equal(passkey.publicKeyAlgorithm, -257);
  const opt = await req('POST', '/auth/passkeys/login/options', { body: { email: user.email } });
  const login = await req('POST', '/auth/passkeys/login/verify', {
    body: { credential: auth.assertCredential(opt.json.options.challenge) },
  });
  assert.equal(login.status, 201, JSON.stringify(login.json));
  assert.equal(login.json.user.id, user.user.id);
});

test('revocation: delete own passkey kills login; deleting another user\'s is 404', async () => {
  const user = await makeUser('pk-revoke');
  const other = await makeUser('pk-revoke-other');
  const auth = new SoftwareAuthenticator('ES256');
  const { passkey } = await registerPasskey(user, auth, 'To revoke');

  const foreign = await req('DELETE', `/auth/passkeys/${passkey.id}`, { token: other.token });
  assert.equal(foreign.status, 404);
  const removed = await req('DELETE', `/auth/passkeys/${passkey.id}`, { token: user.token });
  assert.equal(removed.status, 200);
  assert.equal(removed.json.deleted, true);
  const again = await req('DELETE', `/auth/passkeys/${passkey.id}`, { token: user.token });
  assert.equal(again.status, 404);

  const opt = await req('POST', '/auth/passkeys/login/options', { body: {} });
  const login = await req('POST', '/auth/passkeys/login/verify', {
    body: { credential: auth.assertCredential(opt.json.options.challenge) },
  });
  assert.equal(login.status, 401);
  assert.equal(login.json.error.code, 'passkey_not_recognized');
});

test('export: own data only, no secrets, no other user\'s data', async () => {
  const a = await makeUser('export-a');
  const b = await makeUser('export-b');
  const wsA = await req('POST', '/workspaces', { token: a.token, body: { name: 'A Workspace' } });
  assert.equal(wsA.status, 201, JSON.stringify(wsA.json));
  const wsB = await req('POST', '/workspaces', { token: b.token, body: { name: 'B Secret Workspace' } });
  assert.equal(wsB.status, 201, JSON.stringify(wsB.json));
  const convA = await req('POST', `/workspaces/${wsA.json.workspace.id}/ai/conversations`, {
    token: a.token, body: { title: 'A private conversation' },
  });
  assert.equal(convA.status, 201, JSON.stringify(convA.json));
  const convB = await req('POST', `/workspaces/${wsB.json.workspace.id}/ai/conversations`, {
    token: b.token, body: { title: 'B private conversation' },
  });
  assert.equal(convB.status, 201, JSON.stringify(convB.json));
  const device = await req('POST', '/devices', {
    token: a.token,
    body: { token: 'ExponentPushToken[export-test-token-123]', platform: 'ios', deviceName: 'A iPhone' },
  });
  assert.equal(device.status, 201, JSON.stringify(device.json));
  const auth = new SoftwareAuthenticator('ES256');
  await registerPasskey(a, auth, 'Export key');

  const unauth = await req('GET', '/auth/me/export');
  assert.equal(unauth.status, 401);

  const exp = await req('GET', '/auth/me/export', { token: a.token });
  assert.equal(exp.status, 200, JSON.stringify(exp.json).slice(0, 300));
  assert.equal(exp.json.format, 'devpilot-data-export');
  assert.equal(exp.json.profile.email, a.email);
  assert.equal(exp.json.memberships.length, 1);
  assert.equal(exp.json.memberships[0].workspace.name, 'A Workspace');
  assert.equal(exp.json.memberships[0].role, 'owner');
  assert.ok(exp.json.sessions.length >= 1);
  assert.ok(exp.json.loginHistory.length >= 1);
  assert.equal(exp.json.passkeys.length, 1);
  assert.equal(exp.json.passkeys[0].name, 'Export key');
  assert.ok(Array.isArray(exp.json.notifications));
  assert.equal(exp.json.aiConversations.length, 1);
  assert.equal(exp.json.aiConversations[0].title, 'A private conversation');
  assert.ok(Array.isArray(exp.json.aiConversations[0].messages));
  assert.equal(exp.json.devices.length, 1);
  assert.equal(exp.json.devices[0].deviceName, 'A iPhone');

  const serialized = JSON.stringify(exp.json);
  for (const forbidden of [
    'passwordHash', 'tokenHash', 'totpSecret', 'codeHash', 'publicKey"',
    'ExponentPushToken[export-test-token-123]', PW,
    b.email, 'B Secret Workspace', 'B private conversation', wsB.json.workspace.id,
  ]) {
    assert.ok(!serialized.includes(forbidden), `export must not contain ${forbidden}`);
  }
});

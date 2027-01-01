import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, createHmac } from 'node:crypto';
import { createApp } from '../dist/create-app.js';

// Phase 9 auth: email verification, password reset, TOTP MFA + recovery
// codes, progressive lockout, login history + suspicious detection, session
// management, HttpOnly-cookie transport + CSRF, OAuth (mock provider),
// passkeys partial. Lockout is tuned down via env for a fast expiry check.
process.env.AUTH_LOCKOUT_THRESHOLD = '3';
process.env.AUTH_LOCKOUT_BASE_SECONDS = '1';
delete process.env.OAUTH_GOOGLE_CLIENT_ID;
delete process.env.OAUTH_GOOGLE_CLIENT_SECRET;
delete process.env.EMAIL_PROVIDER;
delete process.env.SMTP_HOST;

let app, base;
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
    status: res.status, headers: res.headers,
    setCookies: typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [],
    json: await res.json().catch(() => ({})),
  };
}
const uniq = () => Math.random().toString(36).slice(2, 10);
const PW = 'correct-horse-battery';
async function makeUser(label = 'p9') {
  const email = `${label}-${uniq()}@example.test`;
  const r = await req('POST', '/auth/register', { body: { name: 'P9', email, password: PW } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return { email, ...r.json };
}

// Independent TOTP (RFC 6238) implementation for test codes.
function totp(secretBase32, atMs = Date.now()) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0; let value = 0; const bytes = [];
  for (const ch of secretBase32.toUpperCase().replace(/[^A-Z2-7]/g, '')) {
    value = (value << 5) | alphabet.indexOf(ch); bits += 5;
    if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(Math.floor(atMs / 30_000)));
  const digest = createHmac('sha1', Buffer.from(bytes)).update(msg).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = ((digest[offset] & 0x7f) << 24) | (digest[offset + 1] << 16) | (digest[offset + 2] << 8) | digest[offset + 3];
  return String(binary % 1_000_000).padStart(6, '0');
}

test('email verification: register token confirms once, status flips, re-request is alreadyVerified', async () => {
  const u = await makeUser('verify');
  assert.equal(u.user.emailVerified, false);
  assert.equal(u.emailVerification.delivery, 'returned_once_no_email_provider');
  assert.ok(u.emailVerification.token, 'token returned once to owner (no email provider yet)');

  const bad = await req('POST', '/auth/email-verification/confirm', { body: { token: 'bogus-token' } });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, 'invalid_token');

  const ok = await req('POST', '/auth/email-verification/confirm', { body: { token: u.emailVerification.token } });
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
  assert.equal(ok.json.verified, true);
  assert.ok(ok.json.emailVerifiedAt);

  const reuse = await req('POST', '/auth/email-verification/confirm', { body: { token: u.emailVerification.token } });
  assert.equal(reuse.status, 400, 'single-use token');

  const me = await req('GET', '/auth/me', { token: u.token });
  assert.equal(me.json.user.emailVerified, true);
  const again = await req('POST', '/auth/email-verification/request', { token: u.token, body: {} });
  assert.equal(again.json.alreadyVerified, true);
});

test('email verification: authenticated re-request supersedes the previous token', async () => {
  const u = await makeUser('verify2');
  const first = u.emailVerification.token;
  const req2 = await req('POST', '/auth/email-verification/request', { token: u.token, body: {} });
  assert.ok(req2.json.token && req2.json.token !== first);
  const stale = await req('POST', '/auth/email-verification/confirm', { body: { token: first } });
  assert.equal(stale.status, 400, 'superseded token invalidated');
  const ok = await req('POST', '/auth/email-verification/confirm', { body: { token: req2.json.token } });
  assert.equal(ok.json.verified, true);
});

test('password reset: uniform response, dummy token for unknown email, confirm revokes all sessions', async () => {
  const u = await makeUser('reset');
  const login = await req('POST', '/auth/login', { body: { email: u.email, password: PW } });
  assert.equal(login.status, 201);

  const known = await req('POST', '/auth/password-reset/request', { body: { email: u.email } });
  const unknown = await req('POST', '/auth/password-reset/request', { body: { email: `ghost-${uniq()}@example.test` } });
  assert.equal(known.status, 201);
  assert.equal(unknown.status, 201);
  assert.equal(known.json.message, unknown.json.message, 'no account enumeration');
  assert.equal(known.json.delivery, unknown.json.delivery);
  assert.ok(known.json.resetToken && unknown.json.resetToken, 'same shape in dev (dummy for unknown)');

  const dummy = await req('POST', '/auth/password-reset/confirm', {
    body: { token: unknown.json.resetToken, newPassword: 'brand-new-password-1' },
  });
  assert.equal(dummy.status, 400);

  const weak = await req('POST', '/auth/password-reset/confirm', {
    body: { token: known.json.resetToken, newPassword: 'short' },
  });
  assert.equal(weak.status, 400);

  const ok = await req('POST', '/auth/password-reset/confirm', {
    body: { token: known.json.resetToken, newPassword: 'brand-new-password-1' },
  });
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
  assert.ok(ok.json.revokedSessions >= 2, 'register + login sessions revoked');

  const oldRefresh = await req('POST', '/auth/refresh', { body: { refreshToken: login.json.refreshToken } });
  assert.equal(oldRefresh.status, 401, 'pre-reset refresh token dead');
  const oldPw = await req('POST', '/auth/login', { body: { email: u.email, password: PW } });
  assert.equal(oldPw.status, 401);
  const newPw = await req('POST', '/auth/login', { body: { email: u.email, password: 'brand-new-password-1' } });
  assert.equal(newPw.status, 201);

  const reuse = await req('POST', '/auth/password-reset/confirm', {
    body: { token: known.json.resetToken, newPassword: 'another-password-12' },
  });
  assert.equal(reuse.status, 400, 'reset token single-use');
});

test('TOTP MFA: setup/confirm, login second step, recovery code single-use, disable', async () => {
  const u = await makeUser('mfa');
  const setup = await req('POST', '/auth/mfa/totp/setup', { token: u.token, body: {} });
  assert.equal(setup.status, 201, JSON.stringify(setup.json));
  assert.match(setup.json.secret, /^[A-Z2-7]{32}$/);
  assert.match(setup.json.otpauthUri, /^otpauth:\/\/totp\//);
  assert.ok(setup.json.otpauthUri.includes(setup.json.secret));

  const wrong = await req('POST', '/auth/mfa/totp/confirm', { token: u.token, body: { code: '000000' } });
  // 000000 could theoretically be the live code (1/1e6); accept either branch.
  let confirm;
  if (wrong.status === 201) confirm = wrong;
  else {
    assert.equal(wrong.status, 401);
    confirm = await req('POST', '/auth/mfa/totp/confirm', { token: u.token, body: { code: totp(setup.json.secret) } });
  }
  assert.equal(confirm.status, 201, JSON.stringify(confirm.json));
  assert.equal(confirm.json.enabled, true);
  assert.equal(confirm.json.recoveryCodes.length, 10);

  const status = await req('GET', '/auth/mfa/status', { token: u.token });
  assert.equal(status.json.totpEnabled, true);
  assert.equal(status.json.recoveryCodesRemaining, 10);

  const reSetup = await req('POST', '/auth/mfa/totp/setup', { token: u.token, body: {} });
  assert.equal(reSetup.status, 409);

  // Login now requires the second step and issues no tokens yet.
  const step1 = await req('POST', '/auth/login', { body: { email: u.email, password: PW } });
  assert.equal(step1.status, 201);
  assert.equal(step1.json.mfaRequired, true);
  assert.ok(step1.json.mfaToken);
  assert.equal(step1.json.token, undefined);

  const badCode = await req('POST', '/auth/mfa/verify', { body: { mfaToken: step1.json.mfaToken, code: '123456' } });
  if (badCode.status !== 201) assert.equal(badCode.status, 401); // 123456 live-code fluke guard

  const step2 = await req('POST', '/auth/mfa/verify', {
    body: { mfaToken: step1.json.mfaToken, code: totp(setup.json.secret) },
  });
  assert.equal(step2.status, 201, JSON.stringify(step2.json));
  assert.ok(step2.json.token && step2.json.refreshToken);

  // Inline code on login also works.
  const inline = await req('POST', '/auth/login', {
    body: { email: u.email, password: PW, totpCode: totp(setup.json.secret) },
  });
  assert.equal(inline.status, 201);
  assert.ok(inline.json.token);

  // Recovery code: works once, then is consumed.
  const rc = confirm.json.recoveryCodes[0];
  const s1 = await req('POST', '/auth/login', { body: { email: u.email, password: PW } });
  const viaRecovery = await req('POST', '/auth/mfa/verify', { body: { mfaToken: s1.json.mfaToken, code: rc } });
  assert.equal(viaRecovery.status, 201, JSON.stringify(viaRecovery.json));
  const s2 = await req('POST', '/auth/login', { body: { email: u.email, password: PW } });
  const reuseRc = await req('POST', '/auth/mfa/verify', { body: { mfaToken: s2.json.mfaToken, code: rc } });
  assert.equal(reuseRc.status, 401, 'recovery code is single-use');
  const status2 = await req('GET', '/auth/mfa/status', { token: u.token });
  assert.equal(status2.json.recoveryCodesRemaining, 9);

  // Disable requires password + valid code.
  const noPw = await req('POST', '/auth/mfa/totp/disable', { token: u.token, body: { code: totp(setup.json.secret) } });
  assert.equal(noPw.status, 401);
  const disabled = await req('POST', '/auth/mfa/totp/disable', {
    token: u.token, body: { password: PW, code: totp(setup.json.secret) },
  });
  assert.equal(disabled.status, 201, JSON.stringify(disabled.json));
  const plain = await req('POST', '/auth/login', { body: { email: u.email, password: PW } });
  assert.ok(plain.json.token, 'login without MFA after disable');
});

test('account lockout: progressive temporary lock after consecutive failures, then recovery', async () => {
  const u = await makeUser('lock');
  for (let i = 0; i < 3; i++) {
    const r = await req('POST', '/auth/login', { body: { email: u.email, password: 'wrong-password-x' } });
    assert.equal(r.status, 401);
  }
  const locked = await req('POST', '/auth/login', { body: { email: u.email, password: PW } });
  assert.equal(locked.status, 429, JSON.stringify(locked.json));
  assert.equal(locked.json.error.code, 'account_locked');
  assert.match(locked.json.error.message, /retry in \d+s/);

  await new Promise((r) => setTimeout(r, 1200)); // base lock = 1s in tests
  const ok = await req('POST', '/auth/login', { body: { email: u.email, password: PW } });
  assert.equal(ok.status, 201, 'login succeeds after lock expiry');

  const history = await req('GET', '/auth/login-history', { token: ok.json.token });
  const reasons = history.json.events.map((e) => e.reason);
  assert.ok(reasons.includes('account_locked'));
  assert.ok(history.json.events.some((e) => e.success === false));
  assert.ok(history.json.events[0].userAgent !== undefined);
});

test('suspicious login: new user-agent flags response, history and in-app notification', async () => {
  const u = await makeUser('sus');
  const ws = await req('POST', '/workspaces', { token: u.token, body: { name: `Sus ${uniq()}` } });
  assert.equal(ws.status, 201);
  const workspaceId = ws.json.workspace.id;

  const same = await req('POST', '/auth/login', { body: { email: u.email, password: PW } });
  assert.equal(same.json.suspiciousLogin, undefined, 'same UA/IP is not suspicious');

  const different = await req('POST', '/auth/login', {
    body: { email: u.email, password: PW },
    headers: { 'user-agent': 'TotallyDifferentBrowser/9.9' },
  });
  assert.equal(different.status, 201);
  assert.equal(different.json.suspiciousLogin, true);

  const history = await req('GET', '/auth/login-history', { token: different.json.token });
  assert.equal(history.json.events[0].suspicious, true);
  assert.equal(history.json.events[0].userAgent, 'TotallyDifferentBrowser/9.9');

  const notifs = await req('GET', `/notifications?workspaceId=${workspaceId}`, { token: u.token });
  assert.ok(notifs.json.notifications.some((n) => n.type === 'security_alert'),
    JSON.stringify(notifs.json.notifications));
});

test('session management: list, current marker, revoke one, revoke others, foreign 404', async () => {
  const u = await makeUser('sess');
  const l1 = await req('POST', '/auth/login', { body: { email: u.email, password: PW }, headers: { 'user-agent': 'DeviceA' } });
  const l2 = await req('POST', '/auth/login', { body: { email: u.email, password: PW }, headers: { 'user-agent': 'DeviceB' } });

  const list = await req('GET', '/auth/sessions', {
    token: l2.json.token, headers: { 'x-devpilot-session': l2.json.sessionId },
  });
  assert.ok(list.json.sessions.length >= 3, 'register + 2 logins');
  const current = list.json.sessions.find((s) => s.current);
  assert.equal(current.id, l2.json.sessionId);
  assert.ok(list.json.sessions.some((s) => s.userAgent === 'DeviceA'));

  const other = await makeUser('sess2');
  const foreign = await req('DELETE', `/auth/sessions/${l1.json.sessionId}`, { token: other.token });
  assert.equal(foreign.status, 404, "another user's session is not disclosed");

  const revokeOne = await req('DELETE', `/auth/sessions/${l1.json.sessionId}`, { token: l2.json.token });
  assert.equal(revokeOne.status, 200);
  const deadRefresh = await req('POST', '/auth/refresh', { body: { refreshToken: l1.json.refreshToken } });
  assert.equal(deadRefresh.status, 401);

  const revokeOthers = await req('POST', '/auth/sessions/revoke-others', {
    token: l2.json.token, body: { currentSessionId: l2.json.sessionId },
  });
  assert.ok(revokeOthers.json.revokedSessions >= 1);
  const stillAlive = await req('POST', '/auth/refresh', { body: { refreshToken: l2.json.refreshToken } });
  assert.equal(stillAlive.status, 201, 'current session survives revoke-others');
  const registerDead = await req('POST', '/auth/refresh', { body: { refreshToken: u.refreshToken } });
  assert.equal(registerDead.status, 401);
});

test('cookie transport: HttpOnly refresh cookie, no token in body, CSRF double-submit, rotation, logout clears', async () => {
  const email = `cookie-${uniq()}@example.test`;
  const reg = await req('POST', '/auth/register', {
    body: { name: 'Cookie', email, password: PW },
    headers: { 'x-devpilot-client': 'web' },
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.json));
  assert.equal(reg.json.refreshToken, undefined, 'refresh token must not be in web body');
  assert.ok(reg.json.token && reg.json.csrfToken);
  const refreshCookie = reg.setCookies.find((c) => c.startsWith('devpilot_refresh='));
  assert.ok(refreshCookie, 'refresh cookie set');
  assert.match(refreshCookie, /HttpOnly/);
  assert.match(refreshCookie, /SameSite=Lax/);
  assert.match(refreshCookie, /Path=\/api\/v1\/auth/);
  const csrfCookie = reg.setCookies.find((c) => c.startsWith('devpilot_csrf='));
  assert.ok(csrfCookie && !/HttpOnly/.test(csrfCookie));
  const cookieHeader = reg.setCookies.map((c) => c.split(';')[0]).join('; ');

  // CSRF: cookie refresh without the header is rejected.
  const noCsrf = await req('POST', '/auth/refresh', {
    body: {}, headers: { 'x-devpilot-client': 'web', cookie: cookieHeader },
  });
  assert.equal(noCsrf.status, 403);
  assert.equal(noCsrf.json.error.code, 'csrf_failed');
  const wrongCsrf = await req('POST', '/auth/refresh', {
    body: {}, headers: { 'x-devpilot-client': 'web', cookie: cookieHeader, 'x-csrf-token': 'nope' },
  });
  assert.equal(wrongCsrf.status, 403);

  // CSRF bootstrap (post-reload path) returns the same bound token.
  const boot = await req('GET', '/auth/csrf', { headers: { cookie: cookieHeader } });
  assert.equal(boot.status, 200);
  assert.equal(boot.json.csrfToken, reg.json.csrfToken);

  const rotated = await req('POST', '/auth/refresh', {
    body: {},
    headers: { 'x-devpilot-client': 'web', cookie: cookieHeader, 'x-csrf-token': reg.json.csrfToken },
  });
  assert.equal(rotated.status, 201, JSON.stringify(rotated.json));
  assert.ok(rotated.json.token);
  assert.equal(rotated.json.refreshToken, undefined);
  assert.notEqual(rotated.json.csrfToken, reg.json.csrfToken, 'CSRF rotates with refresh');
  const newCookies = rotated.setCookies.map((c) => c.split(';')[0]).join('; ');
  assert.notEqual(newCookies, cookieHeader);

  // Old cookie reuse = theft detection (family revoked).
  const reuse = await req('POST', '/auth/refresh', {
    body: {}, headers: { 'x-devpilot-client': 'web', cookie: cookieHeader, 'x-csrf-token': reg.json.csrfToken },
  });
  assert.equal(reuse.status, 401);

  // Bearer/mobile transport is unchanged.
  const mobile = await req('POST', '/auth/login', { body: { email, password: PW } });
  assert.ok(mobile.json.refreshToken, 'mobile still receives refresh token in body');
  assert.equal(mobile.setCookies.length, 0);

  // Web logout requires CSRF and clears cookies.
  const webLogin = await req('POST', '/auth/login', {
    body: { email, password: PW }, headers: { 'x-devpilot-client': 'web' },
  });
  const webCookies = webLogin.setCookies.map((c) => c.split(';')[0]).join('; ');
  const logoutNoCsrf = await req('POST', '/auth/logout', {
    body: {}, headers: { 'x-devpilot-client': 'web', cookie: webCookies },
  });
  assert.equal(logoutNoCsrf.status, 403);
  const logout = await req('POST', '/auth/logout', {
    body: {},
    headers: { 'x-devpilot-client': 'web', cookie: webCookies, 'x-csrf-token': webLogin.json.csrfToken },
  });
  assert.equal(logout.status, 201);
  assert.ok(logout.setCookies.some((c) => c.startsWith('devpilot_refresh=;') || /devpilot_refresh=.*Max-Age=0/.test(c)));
});

test('OAuth: unconfigured provider is an explicit 503, providers list is honest', async () => {
  const list = await req('GET', '/auth/oauth/providers');
  assert.equal(list.status, 200);
  assert.deepEqual(list.json.providers.map((p) => p.provider), ['google', 'github', 'microsoft']);
  assert.ok(list.json.providers.every((p) => p.configured === false));
  for (const provider of ['google', 'github', 'microsoft']) {
    const r = await req('GET', `/auth/oauth/${provider}`);
    assert.equal(r.status, 503, provider);
    assert.equal(r.json.error.code, 'oauth_not_configured');
  }
  const unknown = await req('GET', '/auth/oauth/facebook');
  assert.equal(unknown.status, 404);
});

test('OAuth: mock Google provider end-to-end (PKCE, create, re-login, verified-email link, unverified 409, MFA not bypassed)', async () => {
  // Local mock provider: /token verifies PKCE S256 against the challenge the
  // API put in the authorize URL; /userinfo returns a switchable profile.
  let expectedChallenge = '';
  let profile = { sub: 'google-user-1', email: `oauth-${uniq()}@example.test`, email_verified: true, name: 'OAuth User' };
  const mock = createServer((rq, rs) => {
    let data = '';
    rq.on('data', (c) => { data += c; });
    rq.on('end', () => {
      rs.setHeader('content-type', 'application/json');
      if (rq.url === '/token') {
        const params = new URLSearchParams(data);
        const verifier = params.get('code_verifier') ?? '';
        const challenge = createHash('sha256').update(verifier).digest('base64url');
        if (params.get('code') !== 'mock-code' || challenge !== expectedChallenge) {
          rs.statusCode = 400;
          return rs.end(JSON.stringify({ error: 'invalid_grant' }));
        }
        return rs.end(JSON.stringify({ access_token: 'mock-access-token', token_type: 'Bearer' }));
      }
      if (rq.url === '/userinfo') {
        if (rq.headers.authorization !== 'Bearer mock-access-token') {
          rs.statusCode = 401;
          return rs.end(JSON.stringify({ error: 'unauthorized' }));
        }
        return rs.end(JSON.stringify(profile));
      }
      rs.statusCode = 404;
      return rs.end('{}');
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const mockBase = `http://127.0.0.1:${mock.address().port}`;
  process.env.OAUTH_GOOGLE_CLIENT_ID = 'mock-client-id';
  process.env.OAUTH_GOOGLE_CLIENT_SECRET = 'mock-client-secret';
  process.env.OAUTH_GOOGLE_AUTHORIZE_URL = `${mockBase}/authorize`;
  process.env.OAUTH_GOOGLE_TOKEN_URL = `${mockBase}/token`;
  process.env.OAUTH_GOOGLE_USERINFO_URL = `${mockBase}/userinfo`;
  process.env.OAUTH_GOOGLE_REDIRECT_URI = 'http://localhost:3000/auth/oauth/google/callback';
  try {
    const authorize = await req('GET', '/auth/oauth/google');
    assert.equal(authorize.status, 200, JSON.stringify(authorize.json));
    const url = new URL(authorize.json.authorizationUrl);
    assert.equal(url.searchParams.get('client_id'), 'mock-client-id');
    assert.equal(url.searchParams.get('response_type'), 'code');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(url.searchParams.get('state'));
    expectedChallenge = url.searchParams.get('code_challenge');

    const badState = await req('POST', '/auth/oauth/google/callback', { body: { code: 'mock-code', state: 'tampered' } });
    assert.equal(badState.status, 400);
    assert.equal(badState.json.error.code, 'invalid_oauth_state');

    const cb = await req('POST', '/auth/oauth/google/callback', {
      body: { code: 'mock-code', state: authorize.json.state },
    });
    assert.equal(cb.status, 201, JSON.stringify(cb.json));
    assert.equal(cb.json.user.email, profile.email);
    assert.equal(cb.json.user.emailVerified, true);
    assert.ok(cb.json.token && cb.json.refreshToken);
    const firstUserId = cb.json.user.id;

    // Second login resolves to the same account via the stored link.
    const authorize2 = await req('GET', '/auth/oauth/google');
    expectedChallenge = new URL(authorize2.json.authorizationUrl).searchParams.get('code_challenge');
    const cb2 = await req('POST', '/auth/oauth/google/callback', {
      body: { code: 'mock-code', state: authorize2.json.state },
    });
    assert.equal(cb2.json.user.id, firstUserId);

    const accounts = await req('GET', '/auth/oauth/accounts', { token: cb.json.token });
    assert.deepEqual(accounts.json.accounts.map((a) => a.provider), ['google']);

    // Verified provider email matching an existing password account links it.
    const existing = await makeUser('oauthlink');
    profile = { sub: 'google-user-2', email: existing.email, email_verified: true, name: 'Link Me' };
    const authorize3 = await req('GET', '/auth/oauth/google');
    expectedChallenge = new URL(authorize3.json.authorizationUrl).searchParams.get('code_challenge');
    const cb3 = await req('POST', '/auth/oauth/google/callback', {
      body: { code: 'mock-code', state: authorize3.json.state },
    });
    assert.equal(cb3.status, 201, JSON.stringify(cb3.json));
    assert.equal(cb3.json.user.id, existing.user.id, 'linked to existing account, not a duplicate');

    // Unverified provider email must NOT auto-link (account takeover guard).
    const victim = await makeUser('oauthvictim');
    profile = { sub: 'google-user-3', email: victim.email, email_verified: false, name: 'Attacker' };
    const authorize4 = await req('GET', '/auth/oauth/google');
    expectedChallenge = new URL(authorize4.json.authorizationUrl).searchParams.get('code_challenge');
    const cb4 = await req('POST', '/auth/oauth/google/callback', {
      body: { code: 'mock-code', state: authorize4.json.state },
    });
    assert.equal(cb4.status, 409);
    assert.equal(cb4.json.error.code, 'oauth_email_unverified');

    // OAuth does not bypass TOTP MFA.
    const mfaUser = await makeUser('oauthmfa');
    const setup = await req('POST', '/auth/mfa/totp/setup', { token: mfaUser.token, body: {} });
    await req('POST', '/auth/mfa/totp/confirm', { token: mfaUser.token, body: { code: totp(setup.json.secret) } });
    profile = { sub: 'google-user-4', email: mfaUser.email, email_verified: true, name: 'MFA User' };
    const authorize5 = await req('GET', '/auth/oauth/google');
    expectedChallenge = new URL(authorize5.json.authorizationUrl).searchParams.get('code_challenge');
    const cb5 = await req('POST', '/auth/oauth/google/callback', {
      body: { code: 'mock-code', state: authorize5.json.state },
    });
    assert.equal(cb5.json.mfaRequired, true);
    assert.equal(cb5.json.token, undefined);
    const verified = await req('POST', '/auth/mfa/verify', {
      body: { mfaToken: cb5.json.mfaToken, code: totp(setup.json.secret) },
    });
    assert.equal(verified.status, 201);
    assert.ok(verified.json.token);
  } finally {
    delete process.env.OAUTH_GOOGLE_CLIENT_ID;
    delete process.env.OAUTH_GOOGLE_CLIENT_SECRET;
    delete process.env.OAUTH_GOOGLE_AUTHORIZE_URL;
    delete process.env.OAUTH_GOOGLE_TOKEN_URL;
    delete process.env.OAUTH_GOOGLE_USERINFO_URL;
    delete process.env.OAUTH_GOOGLE_REDIRECT_URI;
    await new Promise((r) => mock.close(r));
  }
});

test('passkeys: explicitly partial — status says so and options returns 501', async () => {
  const status = await req('GET', '/auth/passkeys/status');
  assert.equal(status.status, 200);
  assert.equal(status.json.implemented, false);
  assert.equal(status.json.status, 'partial');
  const options = await req('POST', '/auth/passkeys/register/options', { body: {} });
  assert.equal(options.status, 501);
  assert.equal(options.json.error.code, 'passkeys_not_implemented');
});

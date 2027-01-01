import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../dist/create-app.js';
import { validateEnv, assertValidEnv } from '../dist/env.js';
import { ApiExceptionFilter } from '../dist/error-filter.js';

// Phase 8: API hardening + reliability + Super Admin.
// Admin allowlist is read per request from env; set it before registering
// the platform admin user below.
process.env.PLATFORM_ADMIN_EMAILS = 'platform-admin@example.test';

let app, base, admin, member, workspaceId;
before(async () => {
  app = await createApp();
  await app.listen(0);
  base = `http://127.0.0.1:${app.getHttpServer().address().port}/api/v1`;
});
after(async () => { await app.close(); });

async function req(method, path, { token, body, headers = {}, rawBody } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, json: await res.json().catch(() => ({})) };
}
const uniq = () => Math.random().toString(36).slice(2, 10);
async function makeUser(email) {
  const r = await req('POST', '/auth/register', { body: { name: 'P8', email, password: 'correct-horse-battery' } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return { email, token: r.json.token, id: r.json.user.id };
}

test('security headers, request id echo/generation, no X-Powered-By, no HSTS on plain http', async () => {
  const r = await req('GET', '/health', { headers: { 'x-request-id': 'test-req-123' } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-request-id'), 'test-req-123');
  assert.match(r.headers.get('content-security-policy'), /default-src 'none'/);
  assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
  assert.match(r.headers.get('permissions-policy'), /camera=\(\)/);
  assert.equal(r.headers.get('x-powered-by'), null);
  assert.equal(r.headers.get('strict-transport-security'), null);

  const generated = await req('GET', '/health');
  assert.match(generated.headers.get('x-request-id'),
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  const invalid = await req('GET', '/health', { headers: { 'x-request-id': 'bad id with spaces!!' } });
  assert.notEqual(invalid.headers.get('x-request-id'), 'bad id with spaces!!');
});

test('CORS: allowlisted origin reflected with credentials, others get no ACAO', async () => {
  const ok = await req('GET', '/health', { headers: { origin: 'http://localhost:3000' } });
  assert.equal(ok.headers.get('access-control-allow-origin'), 'http://localhost:3000');
  assert.equal(ok.headers.get('access-control-allow-credentials'), 'true');
  const evil = await req('GET', '/health', { headers: { origin: 'https://evil.example' } });
  assert.equal(evil.headers.get('access-control-allow-origin'), null);
});

test('ready reports store honestly (in-memory: no fake DB check)', async () => {
  const r = await req('GET', '/ready');
  assert.equal(r.status, 200);
  assert.equal(r.json.status, 'ready');
  assert.equal(r.json.store, 'in-memory-dev');
  assert.equal(r.json.checks.database, 'not_applicable_in_memory');
  assert.equal(r.json.maintenance, false);
});

test('env validation: production fails fast without leaking secret values', () => {
  const errors = validateEnv({ NODE_ENV: 'production' });
  const joined = errors.join('\n');
  for (const name of ['JWT_SECRET', 'DATABASE_URL', 'AI_ENCRYPTION_KEY', 'CORS_ORIGINS']) {
    assert.match(joined, new RegExp(name), `missing ${name} error`);
  }
  // Weak/placeholder values are rejected, and messages never echo values.
  const weak = validateEnv({
    NODE_ENV: 'production',
    JWT_SECRET: 'change-me-change-me-change-me-change-me-1234',
    DATABASE_URL: 'mysql://user:sup3rsecretpw@db:3306/app',
    AI_ENCRYPTION_KEY: 'short',
    CORS_ORIGINS: '*',
  }).join('\n');
  assert.match(weak, /JWT_SECRET looks like a placeholder/);
  assert.match(weak, /DATABASE_URL must be a postgres/);
  assert.match(weak, /AI_ENCRYPTION_KEY is invalid/);
  assert.match(weak, /CORS_ORIGINS must not contain "\*"/);
  assert.ok(!weak.includes('sup3rsecretpw'), 'secret value leaked into error');
  assert.ok(!weak.includes('change-me-change-me'), 'secret value leaked into error');

  const valid = {
    NODE_ENV: 'production',
    JWT_SECRET: 'kX9$mQ2!vR8#nL5&pW7@zT3^yH6*uJ4(sD1)fG0-aB',
    DATABASE_URL: 'postgresql://user:pass@db.internal:5432/devpilot',
    AI_ENCRYPTION_KEY: '0123456789abcdef'.repeat(4),
    CORS_ORIGINS: 'https://app.example.com,https://admin.example.com',
  };
  assert.deepEqual(validateEnv(valid), []);
  assert.throws(() => assertValidEnv({ NODE_ENV: 'production' }), /JWT_SECRET/);
  // Development keeps forgiving defaults (local smoke must not break).
  assert.deepEqual(validateEnv({}), []);
  assert.deepEqual(validateEnv({ NODE_ENV: 'development', CORS_ORIGINS: '*' }), []);
});

test('error envelope never leaks stack or internal detail', async () => {
  const notFound = await req('GET', '/definitely-not-a-route');
  assert.equal(notFound.status, 404);
  assert.equal(notFound.json.error.code, 'not_found');
  assert.ok(!JSON.stringify(notFound.json).includes('Cannot GET'));

  const malformed = await req('POST', '/auth/login', { rawBody: '{not json' });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.json.error.code, 'invalid_json');
  assert.ok(!JSON.stringify(malformed.json).match(/SyntaxError|at .*\.js/));

  // Unit-level: unknown exception in production -> generic 500 envelope.
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const filter = new ApiExceptionFilter();
    let status; let payload = '';
    const res = {
      statusCode: 0, headersSent: false,
      setHeader() {}, end(chunk) { payload = chunk; status = this.statusCode; },
    };
    const host = {
      switchToHttp: () => ({
        getRequest: () => ({ method: 'GET', url: '/api/v1/x', headers: {}, requestId: 'r1' }),
        getResponse: () => res,
      }),
    };
    filter.catch(new Error('connect failed password=hunter2 at /srv/secret.js:42'), host);
    assert.equal(status, 500);
    assert.equal(JSON.parse(payload).error.code, 'internal_error');
    assert.ok(!payload.includes('hunter2') && !payload.includes('secret.js'));
  } finally {
    if (prevEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevEnv;
  }
});

test('body limits: general 1mb -> 413, scan path allows up to 6mb', async () => {
  const big = 'x'.repeat(1_100_000);
  const general = await req('POST', '/auth/register', {
    body: { name: big, email: `big-${uniq()}@example.test`, password: 'correct-horse-battery' },
  });
  assert.equal(general.status, 413);
  assert.equal(general.json.error.code, 'payload_too_large');

  // Same size class on a security-scan path passes the parser and reaches
  // auth (401 unauthenticated) instead of dying at the body limit.
  const scan = await req('POST', '/workspaces/ws-1/security/scans/dependencies', {
    body: { filename: 'package-lock.json', content: 'x'.repeat(1_500_000) },
  });
  assert.equal(scan.status, 401, JSON.stringify(scan.json));
});

test('admin allowlist: unauthenticated 401, non-admin 404, admin sees metadata only', async () => {
  admin = await makeUser('platform-admin@example.test');
  member = await makeUser(`member-${uniq()}@example.test`);
  const ws = await req('POST', '/workspaces', { token: member.token, body: { name: 'Admin Visible Co' } });
  assert.equal(ws.status, 201);
  workspaceId = ws.json.workspace.id;
  const proj = await req('POST', '/projects', {
    token: member.token, body: { workspaceId, name: 'TOPSECRET tenant project' },
  });
  assert.equal(proj.status, 201);

  assert.equal((await req('GET', '/admin/summary')).status, 401);
  for (const [method, path, body] of [
    ['GET', '/admin/summary'], ['GET', '/admin/workspaces'],
    ['GET', '/admin/feature-flags'], ['PUT', '/admin/feature-flags/x_flag', { enabled: true }],
    ['GET', '/admin/maintenance'], ['PUT', '/admin/maintenance', { enabled: true }],
    ['GET', '/admin/audit'],
  ]) {
    const r = await req(method, path, { token: member.token, body });
    assert.equal(r.status, 404, `${method} ${path} for non-admin`);
    assert.equal(r.json.error.code, 'not_found');
  }

  const summary = await req('GET', '/admin/summary', { token: admin.token });
  assert.equal(summary.status, 200, JSON.stringify(summary.json));
  assert.equal(summary.json.summary.store, 'in-memory-dev');
  assert.ok(summary.json.summary.counts.workspaces >= 1);
  assert.ok(summary.json.summary.counts.users >= 2);
  assert.ok(summary.json.summary.counts.projects >= 1);
  assert.equal(typeof summary.json.summary.jobs.monitors.total, 'number');
  assert.equal(typeof summary.json.summary.jobs.automations.total, 'number');
  assert.equal(summary.json.summary.errors.scope, 'process');
  assert.equal(summary.json.summary.maintenance.enabled, false);

  const list = await req('GET', '/admin/workspaces', { token: admin.token });
  assert.equal(list.status, 200);
  const row = list.json.workspaces.find((w) => w.id === workspaceId);
  assert.ok(row, 'workspace listed');
  assert.equal(row.name, 'Admin Visible Co');
  assert.equal(row.plan, 'free');
  assert.equal(row.memberCount, 1);
  assert.equal(row.projectCount, 1);
  assert.deepEqual(Object.keys(row).sort(),
    ['createdAt', 'id', 'memberCount', 'name', 'plan', 'projectCount', 'slug']);
  assert.ok(!JSON.stringify(list.json).includes('TOPSECRET'), 'tenant content leaked to admin list');
});

test('feature flags: upsert/toggle/list/delete + validation', async () => {
  const created = await req('PUT', '/admin/feature-flags/beta_reports', {
    token: admin.token, body: { enabled: true, description: 'Beta reports UI' },
  });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  assert.equal(created.json.featureFlag.enabled, true);

  const toggled = await req('PUT', '/admin/feature-flags/beta_reports', {
    token: admin.token, body: { enabled: false },
  });
  assert.equal(toggled.json.featureFlag.enabled, false);
  assert.equal(toggled.json.featureFlag.description, 'Beta reports UI'); // preserved

  const list = await req('GET', '/admin/feature-flags', { token: admin.token });
  assert.ok(list.json.featureFlags.some((f) => f.key === 'beta_reports'));

  assert.equal((await req('PUT', '/admin/feature-flags/Bad%20Key', {
    token: admin.token, body: { enabled: true },
  })).status, 400);
  assert.equal((await req('PUT', '/admin/feature-flags/ok_key', {
    token: admin.token, body: {},
  })).status, 400);

  assert.equal((await req('DELETE', '/admin/feature-flags/beta_reports', { token: admin.token })).status, 200);
  assert.equal((await req('DELETE', '/admin/feature-flags/beta_reports', { token: admin.token })).status, 404);
});

test('maintenance mode: 503 everywhere except health/ready/admin, then recovers', async () => {
  const on = await req('PUT', '/admin/maintenance', {
    token: admin.token, body: { enabled: true, message: 'Upgrading database, back soon.' },
  });
  assert.equal(on.status, 200);
  assert.equal(on.json.maintenance.enabled, true);
  try {
    const blocked = await req('GET', '/workspaces', { token: member.token });
    assert.equal(blocked.status, 503);
    assert.equal(blocked.json.error.code, 'maintenance');
    assert.match(blocked.json.error.message, /Upgrading database/);
    assert.equal(blocked.headers.get('retry-after'), '60');

    assert.equal((await req('GET', '/health')).status, 200);
    const ready = await req('GET', '/ready');
    assert.equal(ready.status, 200);
    assert.equal(ready.json.maintenance, true);
    assert.equal((await req('GET', '/admin/summary', { token: admin.token })).status, 200);
    assert.equal((await req('GET', '/admin/maintenance', { token: admin.token })).json.maintenance.enabled, true);
  } finally {
    const off = await req('PUT', '/admin/maintenance', {
      token: admin.token, body: { enabled: false },
    });
    assert.equal(off.json.maintenance.enabled, false);
  }
  assert.equal((await req('GET', '/workspaces', { token: member.token })).status, 200);
});

test('admin actions are audited', async () => {
  const r = await req('GET', '/admin/audit?limit=50', { token: admin.token });
  assert.equal(r.status, 200);
  const actions = r.json.audit.map((a) => a.action);
  for (const expected of [
    'admin.summary.read', 'admin.workspaces.list', 'admin.feature_flag.upsert',
    'admin.feature_flag.delete', 'admin.maintenance.enable', 'admin.maintenance.disable',
  ]) {
    assert.ok(actions.includes(expected), `audit missing ${expected}: ${actions.join(',')}`);
  }
  assert.ok(r.json.audit.every((a) => a.actorId === admin.id));
});

test('rate limit headers on normal routes; health exempt', async () => {
  const r = await req('GET', '/workspaces', { token: member.token });
  assert.equal(r.status, 200);
  assert.ok(Number(r.headers.get('ratelimit-limit')) > 0);
  assert.ok(r.headers.get('ratelimit-remaining') !== null);
  const health = await req('GET', '/health');
  assert.equal(health.headers.get('ratelimit-limit'), null);
});

test('auth rate limit: strict bucket via env in a separate app instance -> 429 + Retry-After', async () => {
  process.env.RATE_LIMIT_AUTH_MAX = '3';
  process.env.RATE_LIMIT_AUTH_WINDOW_MS = '60000';
  const limited = await createApp();
  try {
    await limited.listen(0);
    const limitedBase = `http://127.0.0.1:${limited.getHttpServer().address().port}/api/v1`;
    const attempt = () => fetch(`${limitedBase}/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'nobody@example.test', password: 'wrong-password-1' }),
    });
    for (let i = 0; i < 3; i++) assert.equal((await attempt()).status, 401);
    const blocked = await attempt();
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) >= 1);
    assert.equal(blocked.headers.get('ratelimit-limit'), '3');
    assert.equal((await blocked.json()).error.code, 'rate_limited');
    // Health stays reachable while auth is throttled.
    assert.equal((await fetch(`${limitedBase}/health`)).status, 200);
  } finally {
    await limited.close();
    delete process.env.RATE_LIMIT_AUTH_MAX;
    delete process.env.RATE_LIMIT_AUTH_WINDOW_MS;
  }
});

test('HSTS header when explicitly enabled via env (separate app instance)', async () => {
  process.env.HSTS_ENABLED = '1';
  const hstsApp = await createApp();
  try {
    await hstsApp.listen(0);
    const res = await fetch(`http://127.0.0.1:${hstsApp.getHttpServer().address().port}/api/v1/health`);
    assert.match(res.headers.get('strict-transport-security'), /max-age=31536000/);
    assert.match(res.headers.get('strict-transport-security'), /includeSubDomains/);
  } finally {
    await hstsApp.close();
    delete process.env.HSTS_ENABLED;
  }
});

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { generateKeyPairSync } from 'node:crypto';
import { deflateSync, deflateRawSync } from 'node:zlib';
import { createApp } from '../dist/create-app.js';

// Phase 9 merge (P1/P2 wiring): email actually sent via EmailService when a
// provider env is configured (log + local mock SMTP here — no real keys),
// AI test-connection, GitHub App status/repos, Expo push test-send, and
// RAG parser uploads through the existing knowledge endpoint. Env is
// mutated between tests; the service rebuilds its email facade when the
// provider env signature changes.
for (const k of ['EMAIL_PROVIDER', 'EMAIL_FROM', 'RESEND_API_KEY', 'SENDGRID_API_KEY', 'SMTP_HOST',
  'GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY', 'GITHUB_APP_ALLOWED_INSTALLATION_IDS',
  'EXPO_ACCESS_TOKEN', 'EXPO_PUSH_ENABLED', 'EXPO_PUSH_BASE_URL']) delete process.env[k];
process.env.AI_ENCRYPTION_KEY = 'b'.repeat(64);
process.env.PLATFORM_ADMIN_EMAILS = 'platform-admin@example.test';
process.env.WEB_URL = 'http://localhost:3000';

let app, base;
before(async () => {
  app = await createApp();
  await app.listen(0);
  base = `http://127.0.0.1:${app.getHttpServer().address().port}/api/v1`;
});
after(async () => { await app.close(); });

async function req(method, path, { token, body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
const uniq = () => Math.random().toString(36).slice(2, 10);
const PW = 'correct-horse-battery';
async function makeUser(label = 'merge') {
  const email = `${label}-${uniq()}@example.test`;
  const r = await req('POST', '/auth/register', { body: { name: 'Merge', email, password: PW } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return { email, ...r.json };
}
async function makeWorkspace(user) {
  const r = await req('POST', '/workspaces', { token: user.token, body: { name: `WS ${uniq()}` } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.workspace;
}
function clearEmailEnv() {
  for (const k of ['EMAIL_PROVIDER', 'EMAIL_FROM', 'RESEND_API_KEY', 'SENDGRID_API_KEY',
    'SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURITY', 'SMTP_USER', 'SMTP_PASS']) delete process.env[k];
}

test('no email provider: previous explicit behaviour preserved (token returned once)', async () => {
  clearEmailEnv();
  const u = await makeUser('noprov');
  assert.equal(u.emailVerification.delivery, 'returned_once_no_email_provider');
  assert.ok(u.emailVerification.token);
  assert.equal(u.welcomeEmail, undefined);
  const ws = await makeWorkspace(u);
  const inv = await req('POST', `/workspaces/${ws.id}/invitations`, {
    token: u.token, body: { email: `inv-${uniq()}@example.test`, role: 'member' },
  });
  assert.equal(inv.status, 201, JSON.stringify(inv.json));
  assert.ok(inv.json.inviteToken);
  assert.equal(inv.json.delivery, 'returned_once_no_email_provider');
});

test('log provider: verification/welcome/reset/invitation actually sent, tokens withheld, delivery log admin-only', async () => {
  clearEmailEnv();
  process.env.EMAIL_PROVIDER = 'log';
  const u = await makeUser('logprov');
  assert.equal(u.emailVerification.delivery, 'sent');
  assert.equal(u.emailVerification.provider, 'log');
  assert.equal(u.emailVerification.token, undefined);
  assert.equal(u.welcomeEmail.delivery, 'sent');

  // Reset: uniform 'sent' for known and unknown, no token either way.
  const known = await req('POST', '/auth/password-reset/request', { body: { email: u.email } });
  const unknown = await req('POST', '/auth/password-reset/request', { body: { email: `ghost-${uniq()}@example.test` } });
  assert.equal(known.json.delivery, 'sent');
  assert.equal(unknown.json.delivery, 'sent');
  assert.equal(known.json.resetToken, undefined);
  assert.equal(unknown.json.resetToken, undefined);

  const ws = await makeWorkspace(u);
  const inv = await req('POST', `/workspaces/${ws.id}/invitations`, {
    token: u.token, body: { email: `inv-${uniq()}@example.test`, role: 'member' },
  });
  assert.equal(inv.json.delivery, 'sent');
  assert.equal(inv.json.inviteToken, undefined);

  // Delivery log: non-admin gets 404 (surface not disclosed).
  const denied = await req('GET', '/admin/email/deliveries', { token: u.token });
  assert.equal(denied.status, 404);
  const admin = await req('POST', '/auth/register', {
    body: { name: 'Admin', email: 'platform-admin@example.test', password: PW },
  });
  assert.equal(admin.status, 201, JSON.stringify(admin.json));
  const log = await req('GET', '/admin/email/deliveries', { token: admin.json.token });
  assert.equal(log.status, 200, JSON.stringify(log.json));
  assert.equal(log.json.configured, true);
  assert.equal(log.json.provider, 'log');
  const sent = log.json.deliveries.filter((d) => d.status === 'sent');
  assert.ok(sent.length >= 4, `expected >=4 sent deliveries, got ${sent.length}`);
  assert.ok(sent.some((d) => d.to.includes(u.email)));
  // Metadata only: no bodies, no raw tokens anywhere in the log payload.
  assert.ok(!JSON.stringify(log.json).includes('verify-email?token='));
  clearEmailEnv();
});

test('mock SMTP: verification email delivered with working link token', async () => {
  const received = { rcpt: [], data: '' };
  const server = createNetServer((socket) => {
    socket.setEncoding('utf8');
    let buffer = ''; let inData = false;
    socket.write('220 mock ESMTP\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk;
      for (;;) {
        if (inData) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end === -1) return;
          received.data += buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          inData = false;
          socket.write('250 queued\r\n');
          continue;
        }
        const nl = buffer.indexOf('\r\n');
        if (nl === -1) return;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 2);
        if (line.startsWith('EHLO') || line.startsWith('HELO')) socket.write('250 mock\r\n');
        else if (line.startsWith('MAIL FROM')) socket.write('250 ok\r\n');
        else if (line.startsWith('RCPT TO')) { received.rcpt.push(line); socket.write('250 ok\r\n'); }
        else if (line === 'DATA') { inData = true; socket.write('354 go ahead\r\n'); }
        else if (line === 'QUIT') { socket.write('221 bye\r\n'); socket.end(); }
        else socket.write('502 unknown\r\n');
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    clearEmailEnv();
    process.env.EMAIL_PROVIDER = 'smtp';
    process.env.EMAIL_FROM = 'no-reply@example.test';
    process.env.SMTP_HOST = '127.0.0.1';
    process.env.SMTP_PORT = String(server.address().port);
    process.env.SMTP_SECURITY = 'none';
    const u = await makeUser('smtp');
    assert.equal(u.emailVerification.delivery, 'sent');
    assert.equal(u.emailVerification.provider, 'smtp');
    assert.equal(u.emailVerification.token, undefined);
    assert.ok(received.rcpt.some((r) => r.includes(u.email)), JSON.stringify(received.rcpt));
    // Bodies are base64 MIME parts; decode and pull the action link token.
    const decoded = received.data.split(/\r\n/)
      .filter((l) => /^[A-Za-z0-9+/=]{20,}$/.test(l))
      .map((l) => Buffer.from(l, 'base64').toString('utf8')).join('\n');
    // MIME base64 wraps at 76 chars, splitting the link; remove whitespace.
    const m = decoded.replace(/\s+/g, '').match(/verify-email\?token=([A-Za-z0-9_-]+)/);
    assert.ok(m, 'verification link present in emailed body');
    const confirm = await req('POST', '/auth/email-verification/confirm', { body: { token: decodeURIComponent(m[1]) } });
    assert.equal(confirm.status, 201, JSON.stringify(confirm.json));
    assert.equal(confirm.json.verified, true);
  } finally {
    clearEmailEnv();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('incomplete email config: explicit email_not_configured with missing names, token withheld', async () => {
  clearEmailEnv();
  process.env.EMAIL_PROVIDER = 'resend';
  process.env.EMAIL_FROM = 'no-reply@example.test';
  const u = await makeUser('incomplete');
  assert.equal(u.emailVerification.delivery, 'email_not_configured');
  assert.ok(u.emailVerification.missing.includes('RESEND_API_KEY'));
  assert.equal(u.emailVerification.token, undefined);
  clearEmailEnv();
});

test('AI test-connection: mock provider ok, viewer 403, outsider 404, key never returned', async () => {
  const mock = createServer((req2, res) => {
    if (req2.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-model' }, { id: 'other' }] }));
    } else { res.writeHead(404); res.end('{}'); }
  });
  await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
  try {
    const owner = await makeUser('aiowner');
    const ws = await makeWorkspace(owner);
    const created = await req('POST', `/workspaces/${ws.id}/ai/providers`, {
      token: owner.token,
      body: {
        name: 'Mock', kind: 'openai-compatible',
        baseUrl: `http://127.0.0.1:${mock.address().port}/v1`,
        apiKey: 'sk-test-merge-secret', models: { chat: 'mock-model' },
      },
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const providerId = created.json.provider.id;
    const ok = await req('POST', `/ai/providers/${providerId}/test-connection`, { token: owner.token, body: {} });
    assert.equal(ok.status, 201, JSON.stringify(ok.json));
    assert.equal(ok.json.ok, true);
    assert.equal(ok.json.modelAvailable, true);
    assert.ok(ok.json.modelsSample.includes('mock-model'));
    assert.ok(!JSON.stringify(ok.json).includes('sk-test-merge-secret'));

    const viewer = await makeUser('aiviewer');
    await req('POST', `/workspaces/${ws.id}/members`, { token: owner.token, body: { email: viewer.email, role: 'viewer' } });
    const forbidden = await req('POST', `/ai/providers/${providerId}/test-connection`, { token: viewer.token, body: {} });
    assert.equal(forbidden.status, 403);
    const outsider = await makeUser('aioutsider');
    const hidden = await req('POST', `/ai/providers/${providerId}/test-connection`, { token: outsider.token, body: {} });
    assert.equal(hidden.status, 404);
    const missing = await req('POST', '/ai/providers/nope/test-connection', { token: owner.token, body: {} });
    assert.equal(missing.status, 404);
  } finally {
    await new Promise((resolve) => mock.close(resolve));
  }
});

test('GitHub App: status explicit when unconfigured, repos 503; configured mock lists repos, RBAC enforced', async () => {
  delete process.env.GITHUB_APP_ID;
  delete process.env.GITHUB_APP_PRIVATE_KEY;
  const owner = await makeUser('ghowner');
  const ws = await makeWorkspace(owner);
  const status = await req('GET', `/workspaces/${ws.id}/integrations/github-app/status`, { token: owner.token });
  assert.equal(status.status, 200, JSON.stringify(status.json));
  assert.equal(status.json.configured, false);
  assert.ok(status.json.missing.includes('GITHUB_APP_ID'));
  const repos503 = await req('GET', `/workspaces/${ws.id}/integrations/github-app/installations/42/repositories`, { token: owner.token });
  assert.equal(repos503.status, 503);
  assert.equal(repos503.json.error.code, 'github_app_not_configured');

  const viewer = await makeUser('ghviewer');
  await req('POST', `/workspaces/${ws.id}/members`, { token: owner.token, body: { email: viewer.email, role: 'viewer' } });
  const viewerRepos = await req('GET', `/workspaces/${ws.id}/integrations/github-app/installations/42/repositories`, { token: viewer.token });
  assert.equal(viewerRepos.status, 403);
  const outsider = await makeUser('ghoutsider');
  const outsiderStatus = await req('GET', `/workspaces/${ws.id}/integrations/github-app/status`, { token: outsider.token });
  assert.equal(outsiderStatus.status, 404);

  // Configured against a local mock GitHub API (real RS256 JWT signing).
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const mock = createServer((req2, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req2.url.includes('/access_tokens')) {
      res.end(JSON.stringify({ token: 'ghs_mock', expires_at: new Date(Date.now() + 3600e3).toISOString(), permissions: {}, repository_selection: 'selected' }));
    } else if (req2.url.startsWith('/installation/repositories')) {
      res.end(JSON.stringify({
        total_count: 1,
        repositories: [{ id: 7, name: 'devpilot-ai', full_name: 'futuremind-ps/devpilot-ai', private: true, default_branch: 'main', html_url: 'https://example.test/r' }],
      }));
    } else res.end('{}');
  });
  await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
  try {
    process.env.GITHUB_APP_ID = '12345';
    process.env.GITHUB_APP_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' });
    process.env.GITHUB_API_BASE_URL = `http://127.0.0.1:${mock.address().port}`;
    const status2 = await req('GET', `/workspaces/${ws.id}/integrations/github-app/status`, { token: owner.token });
    assert.equal(status2.json.configured, true);
    const repos = await req('GET', `/workspaces/${ws.id}/integrations/github-app/installations/42/repositories`, { token: owner.token });
    assert.equal(repos.status, 200, JSON.stringify(repos.json));
    assert.equal(repos.json.repositories[0].fullName, 'futuremind-ps/devpilot-ai');
    assert.ok(!JSON.stringify(repos.json).includes('ghs_mock'), 'installation token never returned');
  } finally {
    delete process.env.GITHUB_APP_ID;
    delete process.env.GITHUB_APP_PRIVATE_KEY;
    delete process.env.GITHUB_API_BASE_URL;
    await new Promise((resolve) => mock.close(resolve));
  }
});

test('push test-send: not_configured without env; mock Expo send ok, token never returned, viewer 403', async () => {
  delete process.env.EXPO_ACCESS_TOKEN;
  delete process.env.EXPO_PUSH_ENABLED;
  const owner = await makeUser('pushowner');
  const ws = await makeWorkspace(owner);
  const deviceToken = 'ExponentPushToken[merge-test-device]';
  const reg = await req('POST', '/devices', { token: owner.token, body: { token: deviceToken, platform: 'ios' } });
  assert.equal(reg.status, 201, JSON.stringify(reg.json));
  const unconfigured = await req('POST', `/workspaces/${ws.id}/integrations/push/test-send`, { token: owner.token, body: {} });
  assert.equal(unconfigured.status, 201, JSON.stringify(unconfigured.json));
  assert.equal(unconfigured.json.status, 'not_configured');
  assert.equal(unconfigured.json.deviceCount, 1);

  const viewer = await makeUser('pushviewer');
  await req('POST', `/workspaces/${ws.id}/members`, { token: owner.token, body: { email: viewer.email, role: 'viewer' } });
  const forbidden = await req('POST', `/workspaces/${ws.id}/integrations/push/test-send`, { token: viewer.token, body: {} });
  assert.equal(forbidden.status, 403);

  const mock = createServer((req2, res) => {
    let body = '';
    req2.on('data', (c) => { body += c; });
    req2.on('end', () => {
      const messages = JSON.parse(body || '[]');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: messages.map(() => ({ status: 'ok', id: 'ticket-1' })) }));
    });
  });
  await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
  try {
    process.env.EXPO_PUSH_ENABLED = '1';
    process.env.EXPO_PUSH_BASE_URL = `http://127.0.0.1:${mock.address().port}`;
    const sent = await req('POST', `/workspaces/${ws.id}/integrations/push/test-send`, {
      token: owner.token, body: { title: 'مرحباً', body: 'اختبار' },
    });
    assert.equal(sent.status, 201, JSON.stringify(sent.json));
    assert.equal(sent.json.status, 'sent');
    assert.equal(sent.json.tickets[0].id, 'ticket-1');
    assert.ok(!JSON.stringify(sent.json).includes(deviceToken), 'raw device token never returned');
  } finally {
    delete process.env.EXPO_PUSH_ENABLED;
    delete process.env.EXPO_PUSH_BASE_URL;
    await new Promise((resolve) => mock.close(resolve));
  }
});

// ------------------------------------------------------------ RAG uploads
function buildPdf(text) {
  const stream = deflateSync(Buffer.from(`BT /F1 24 Tf 72 720 Td (${text}) Tj ET`, 'latin1'));
  return Buffer.concat([
    Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n', 'latin1'),
    Buffer.from(`2 0 obj << /Length ${stream.length} /Filter /FlateDecode >> stream\n`, 'latin1'),
    stream,
    Buffer.from('\nendstream endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n', 'latin1'),
  ]);
}
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function buildDocx(text) {
  const entries = [
    { name: '[Content_Types].xml', data: '<Types/>', deflate: false },
    {
      name: 'word/document.xml', deflate: true,
      data: `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`,
    },
  ];
  const locals = []; const centrals = []; let offset = 0;
  for (const { name, data, deflate } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.from(data, 'utf8');
    const stored = deflate ? deflateRawSync(raw) : raw;
    const method = deflate ? 8 : 0;
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(stored.length, 18); local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, stored);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10); central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(stored.length, 20); central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + stored.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

test('RAG uploads: PDF/DOCX/CSV/JSON/code accepted with warnings; text path unchanged; unsupported 415', async () => {
  const owner = await makeUser('ragowner');
  const ws = await makeWorkspace(owner);
  const docs = `/workspaces/${ws.id}/ai/documents`;

  const text = await req('POST', docs, { token: owner.token, body: { title: 'Plain', content: 'Plain text knowledge about onboarding.' } });
  assert.equal(text.status, 201, JSON.stringify(text.json));
  assert.equal(text.json.format, undefined, 'text path shape unchanged');

  const pdf = await req('POST', docs, {
    token: owner.token,
    body: { title: 'Policy PDF', filename: 'policy.pdf', contentBase64: buildPdf('Refund window is thirty days').toString('base64') },
  });
  assert.equal(pdf.status, 201, JSON.stringify(pdf.json));
  assert.equal(pdf.json.format, 'pdf');
  assert.ok(Array.isArray(pdf.json.warnings));

  const docx = await req('POST', docs, {
    token: owner.token,
    body: { filename: 'handbook.docx', contentBase64: buildDocx('Shipping takes two business days').toString('base64') },
  });
  assert.equal(docx.status, 201, JSON.stringify(docx.json));
  assert.equal(docx.json.format, 'docx');

  const csv = await req('POST', docs, {
    token: owner.token,
    body: { title: 'Rooms', filename: 'rooms.csv', content: 'name,price\nDeluxe,120\nStandard,80\n' },
  });
  assert.equal(csv.status, 201, JSON.stringify(csv.json));
  assert.equal(csv.json.format, 'csv');

  const json = await req('POST', docs, {
    token: owner.token,
    body: { title: 'Config', filename: 'cfg.json', content: JSON.stringify({ hotel: { rooms: 12 } }) },
  });
  assert.equal(json.json.format, 'json');

  const code = await req('POST', docs, {
    token: owner.token,
    body: { title: 'Auth code', filename: 'auth.ts', content: 'export function loginUser() { return true; }\n' },
  });
  assert.equal(code.json.format, 'code');

  // Parsed content is searchable through the existing knowledge endpoint.
  const search = await req('POST', `/workspaces/${ws.id}/ai/knowledge/search`, {
    token: owner.token, body: { query: 'refund window thirty days' },
  });
  assert.equal(search.status, 201, JSON.stringify(search.json));
  assert.ok(search.json.results.some((r) => r.content.includes('Refund')), JSON.stringify(search.json.results));

  const unsupported = await req('POST', docs, {
    token: owner.token,
    body: { title: 'Bin', filename: 'blob.exe', contentBase64: Buffer.from([1, 2, 3]).toString('base64') },
  });
  assert.equal(unsupported.status, 415);

  const viewer = await makeUser('ragviewer');
  await req('POST', `/workspaces/${ws.id}/members`, { token: owner.token, body: { email: viewer.email, role: 'viewer' } });
  const forbidden = await req('POST', docs, {
    token: viewer.token,
    body: { filename: 'x.csv', content: 'a,b\n1,2\n' },
  });
  assert.equal(forbidden.status, 403);
  const outsider = await makeUser('ragoutsider');
  const hidden = await req('POST', docs, {
    token: outsider.token,
    body: { filename: 'x.csv', content: 'a,b\n1,2\n' },
  });
  assert.equal(hidden.status, 404);
});

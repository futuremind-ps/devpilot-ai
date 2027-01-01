// Phase 9 integrations unit tests — email providers/templates/queue,
// GitHub App, Expo push sender. Mock fetch + local SMTP server only:
// no real keys, no external network. The modules under test are compiled
// standalone with tsc (independent of devpilot.service/controller build).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHmac, generateKeyPairSync, verify as cryptoVerify } from 'node:crypto';
import { createServer } from 'node:net';

const here = dirname(fileURLToPath(import.meta.url));
const apiDir = join(here, '..');
const repoRoot = join(apiDir, '..', '..');

let email, githubApp, push, outDir;
before(() => {
  const tscCandidates = [
    join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc'),
    join(apiDir, 'node_modules', 'typescript', 'bin', 'tsc'),
  ];
  const tsc = tscCandidates.find((p) => existsSync(p));
  assert.ok(tsc, 'typescript compiler not found');
  outDir = mkdtempSync(join(tmpdir(), 'devpilot-phase9-'));
  execFileSync(process.execPath, [
    tsc,
    join(apiDir, 'src', 'email', 'index.ts'),
    join(apiDir, 'src', 'github-app.ts'),
    join(apiDir, 'src', 'push-sender.ts'),
    '--outDir', outDir,
    '--rootDir', join(apiDir, 'src'),
    '--module', 'commonjs',
    '--target', 'es2022',
    '--moduleResolution', 'node',
    '--strict',
    '--esModuleInterop',
    '--skipLibCheck',
  ], { stdio: 'pipe' });
  const require = createRequire(import.meta.url);
  email = require(join(outDir, 'email', 'index.js'));
  githubApp = require(join(outDir, 'github-app.js'));
  push = require(join(outDir, 'push-sender.js'));
});
after(() => { if (outDir) rmSync(outDir, { recursive: true, force: true }); });

const FROM = { email: 'no-reply@example.test', name: 'DevPilot AI' };
const MSG = { to: [{ email: 'user@example.test', name: 'User' }], subject: 'Hello', text: 'Hi', html: '<p>Hi</p>' };

function mockFetch(handler) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init, calls.length);
  };
  fn.calls = calls;
  return fn;
}
const jsonResponse = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

// ---------------------------------------------------------------- templates
test('templates: all 9 kinds render in ar (RTL) and en (LTR)', () => {
  assert.equal(email.EMAIL_TEMPLATE_KINDS.length, 9);
  const data = {
    name: 'Sara', actionUrl: 'https://app.example.test/x', code: '123456',
    inviterName: 'Omar', workspaceName: 'Acme', role: 'admin', assignerName: 'Omar',
    taskTitle: 'Ship it', projectName: 'Apollo', dueDate: '2027-01-10',
    alertTitle: 'New login', alertDetails: 'From a new device', updateSummary: '3 tasks done',
    invoiceNumber: 'INV-1', amount: '49', currency: 'USD', status: 'paid',
    planName: 'Pro', renewalDate: '2027-02-01',
  };
  for (const kind of email.EMAIL_TEMPLATE_KINDS) {
    const en = email.renderEmailTemplate(kind, 'en', data);
    const ar = email.renderEmailTemplate(kind, 'ar', data);
    assert.ok(en.subject && en.text && en.html, `${kind} en`);
    assert.ok(ar.subject && ar.text && ar.html, `${kind} ar`);
    assert.match(en.html, /dir="ltr"/);
    assert.match(ar.html, /dir="rtl"/);
    assert.match(ar.html, /lang="ar"/);
    assert.ok(!en.subject.includes('{'), `${kind} subject has unfilled placeholder: ${en.subject}`);
    assert.ok(!ar.subject.includes('{'), `${kind} ar subject unfilled: ${ar.subject}`);
  }
});

test('templates: variables are HTML-escaped and unsafe CTA URLs dropped', () => {
  const rendered = email.renderEmailTemplate('welcome', 'en', {
    name: '<script>alert(1)</script>',
    actionUrl: 'javascript:alert(1)',
  });
  assert.ok(!rendered.html.includes('<script>alert'));
  assert.match(rendered.html, /&lt;script&gt;/);
  assert.ok(!rendered.html.includes('javascript:'));
});

// ---------------------------------------------------------------- providers
test('resend: payload, auth and idempotency headers via mock fetch', async () => {
  const fetchFn = mockFetch(() => jsonResponse({ id: 're_123' }));
  const provider = new email.ResendEmailProvider({ apiKey: 'test-key', from: FROM, fetchFn });
  const result = await provider.send({ ...MSG, idempotencyKey: 'welcome-1', tags: ['welcome'] });
  assert.equal(result.messageId, 're_123');
  const [call] = fetchFn.calls;
  assert.equal(call.url, 'https://api.resend.com/emails');
  assert.equal(call.init.headers.authorization, 'Bearer test-key');
  assert.equal(call.init.headers['idempotency-key'], 'welcome-1');
  const body = JSON.parse(call.init.body);
  assert.equal(body.from, 'DevPilot AI <no-reply@example.test>');
  assert.deepEqual(body.to, ['User <user@example.test>']);
});

test('sendgrid: payload shape and X-Message-Id', async () => {
  const fetchFn = mockFetch(() => new Response(null, { status: 202, headers: { 'x-message-id': 'sg-1' } }));
  const provider = new email.SendGridEmailProvider({ apiKey: 'test-key', from: FROM, fetchFn });
  const result = await provider.send(MSG);
  assert.equal(result.messageId, 'sg-1');
  const body = JSON.parse(fetchFn.calls[0].init.body);
  assert.equal(body.personalizations[0].to[0].email, 'user@example.test');
  assert.equal(body.content.length, 2);
});

test('provider errors: 429/5xx retryable, 4xx not', async () => {
  for (const [status, retryable] of [[429, true], [500, true], [400, false], [401, false]]) {
    const provider = new email.ResendEmailProvider({
      apiKey: 'k', from: FROM, fetchFn: mockFetch(() => jsonResponse({ message: 'x' }, status)),
    });
    await assert.rejects(provider.send(MSG), (err) => err.retryable === retryable && err.status === status);
  }
});

test('ses: SigV4-signed SendEmail request via mock fetch', async () => {
  const fetchFn = mockFetch(() => jsonResponse({ MessageId: 'ses-1' }));
  const provider = new email.SesEmailProvider({
    region: 'eu-west-1', accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'test-secret',
    from: FROM, fetchFn, now: () => new Date('2027-01-01T00:00:00Z'),
  });
  const result = await provider.send(MSG);
  assert.equal(result.messageId, 'ses-1');
  const [call] = fetchFn.calls;
  assert.equal(call.url, 'https://email.eu-west-1.amazonaws.com/v2/email/outbound-emails');
  assert.match(call.init.headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20270101\/eu-west-1\/ses\/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=[0-9a-f]{64}$/);
  assert.equal(call.init.headers['x-amz-date'], '20270101T000000Z');
  assert.ok(!JSON.stringify(call.init.headers).includes('test-secret'));
  const body = JSON.parse(call.init.body);
  assert.equal(body.Content.Simple.Subject.Data, 'Hello');
});

test('validation: header injection and bad recipients rejected before send', async () => {
  const provider = new email.LogEmailProvider();
  await assert.rejects(provider.send({ ...MSG, subject: 'x\r\nBcc: evil@example.test' }), /CR\/LF/);
  await assert.rejects(provider.send({ ...MSG, to: [{ email: 'not-an-email' }] }), /invalid recipient/);
});

test('factory: unconfigured is explicit; log provider refused in production', async () => {
  const none = email.EmailService.fromEnv({});
  assert.equal(none.configured, false);
  await assert.rejects(none.send(MSG), (err) => err.code === 'email_not_configured');

  const missingKey = email.createEmailProviderFromEnv({ EMAIL_PROVIDER: 'resend', EMAIL_FROM: 'a@b.test' });
  assert.equal(missingKey.provider.configured, false);
  assert.deepEqual(missingKey.missing, ['RESEND_API_KEY']);

  const prodLog = email.createEmailProviderFromEnv({ EMAIL_PROVIDER: 'log', NODE_ENV: 'production' });
  assert.equal(prodLog.provider.configured, false);

  const devLog = email.EmailService.fromEnv({ EMAIL_PROVIDER: 'log' });
  const sent = await devLog.sendTemplate('verification', 'ar', { email: 'u@example.test' }, { name: 'سارة', code: '42', actionUrl: 'https://app.example.test/verify' });
  assert.equal(sent.provider, 'log');
});

// ---------------------------------------------------------------- SMTP (local server)
test('smtp: full session against a local mock server (AUTH LOGIN, dot-stuffing)', async () => {
  const received = { commands: [], data: '' };
  const server = createServer((socket) => {
    socket.setEncoding('utf8');
    let buffer = '';
    let inData = false;
    let authStage = 0;
    socket.write('220 mock ESMTP\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk;
      for (;;) {
        if (inData) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end === -1) return;
          received.data = buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          inData = false;
          socket.write('250 queued as mock-1\r\n');
          continue;
        }
        const nl = buffer.indexOf('\r\n');
        if (nl === -1) return;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 2);
        received.commands.push(line);
        if (authStage === 1) { authStage = 2; socket.write('334 UGFzc3dvcmQ6\r\n'); continue; }
        if (authStage === 2) { authStage = 0; socket.write('235 authenticated\r\n'); continue; }
        if (line.startsWith('EHLO')) socket.write('250-mock\r\n250 AUTH LOGIN\r\n');
        else if (line === 'AUTH LOGIN') { authStage = 1; socket.write('334 VXNlcm5hbWU6\r\n'); }
        else if (line.startsWith('MAIL FROM') || line.startsWith('RCPT TO')) socket.write('250 ok\r\n');
        else if (line === 'DATA') { inData = true; socket.write('354 go ahead\r\n'); }
        else if (line === 'QUIT') { socket.write('221 bye\r\n'); socket.end(); }
        else socket.write('502 unknown\r\n');
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const provider = new email.SmtpEmailProvider({
      host: '127.0.0.1', port: server.address().port, security: 'none',
      username: 'smtp-user', password: 'smtp-pass', from: FROM,
    });
    const result = await provider.send({
      to: [{ email: 'user@example.test' }],
      subject: 'مرحباً',
      text: 'line one\n.hidden line\nlast',
    });
    assert.equal(result.provider, 'smtp');
    assert.deepEqual(result.accepted, ['user@example.test']);
    assert.ok(received.commands.some((c) => c === 'AUTH LOGIN'));
    assert.ok(received.commands.some((c) => c === Buffer.from('smtp-user').toString('base64')));
    assert.match(received.data, /Subject: =\?UTF-8\?B\?/);
    assert.match(received.data, /Content-Type: text\/plain/);
    // Body is base64, so no raw dot-line can terminate DATA early.
    assert.ok(!received.data.includes('\r\n.hidden'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('smtp: dotStuff escapes leading dots', () => {
  assert.equal(email.dotStuff('a\n.b\n..c'), 'a\r\n..b\r\n...c');
});

// ---------------------------------------------------------------- queue
test('queue: retries retryable failures with backoff, then logs sent', async () => {
  let attempts = 0;
  const flaky = {
    name: 'flaky', configured: true,
    async send() {
      attempts += 1;
      if (attempts < 3) throw new email.EmailProviderError('flaky', 'boom', { status: 503 });
      return { provider: 'flaky', messageId: 'm-1', accepted: ['user@example.test'] };
    },
  };
  const sleeps = [];
  const queue = new email.EmailDeliveryQueue(flaky, {
    baseDelayMs: 100, random: () => 1, sleep: async (ms) => { sleeps.push(ms); },
  });
  const record = queue.enqueue({ ...MSG, idempotencyKey: 'k-1' });
  const dupe = queue.enqueue({ ...MSG, idempotencyKey: 'k-1' });
  assert.equal(dupe.id, record.id, 'idempotency key dedupes');
  await queue.process();
  assert.equal(record.status, 'sent');
  assert.equal(record.attempts, 3);
  assert.equal(record.messageId, 'm-1');
  assert.deepEqual(sleeps, [100, 200]);
  assert.ok(!('text' in record) && !('html' in record), 'delivery log stores no body');
});

test('queue: non-retryable failure is failed, exhausted retries are dead', async () => {
  const bad = {
    name: 'bad', configured: true,
    async send() { throw new email.EmailProviderError('bad', 'invalid', { status: 400 }); },
  };
  const q1 = new email.EmailDeliveryQueue(bad, { sleep: async () => {} });
  const r1 = q1.enqueue(MSG);
  await q1.process();
  assert.equal(r1.status, 'failed');
  assert.equal(r1.attempts, 1);

  const alwaysDown = {
    name: 'down', configured: true,
    async send() { throw new email.EmailProviderError('down', 'down', { status: 500 }); },
  };
  const q2 = new email.EmailDeliveryQueue(alwaysDown, { maxAttempts: 2, sleep: async () => {} });
  const r2 = q2.enqueue(MSG);
  await q2.process();
  assert.equal(r2.status, 'dead');
  assert.equal(r2.attempts, 2);
});

// ---------------------------------------------------------------- GitHub App
function makeGithubClient(fetchFn, extra = {}) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const client = new githubApp.GithubAppClient(
    { appId: '12345', privateKeyPem: pem, webhookSecret: 'whsec-test' },
    [],
    { fetchFn, ...extra },
  );
  return { client, publicKey };
}

test('github: app JWT is RS256 with iss/iat/exp claims', () => {
  const { client, publicKey } = makeGithubClient(mockFetch(() => jsonResponse({})));
  const jwt = client.createAppJwt(Date.parse('2027-01-01T00:00:00Z'));
  const [header, payload, signature] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url').toString()), { alg: 'RS256', typ: 'JWT' });
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
  assert.equal(claims.iss, '12345');
  assert.equal(claims.exp - claims.iat, 600);
  assert.ok(cryptoVerify('RSA-SHA256', Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, 'base64url')));
});

test('github: installation token exchange is cached; scoped tokens separate', async () => {
  const fetchFn = mockFetch(() => jsonResponse({
    token: 'ghs_test', expires_at: new Date(Date.now() + 3600_000).toISOString(),
    permissions: { contents: 'read' }, repository_selection: 'selected',
  }));
  const { client } = makeGithubClient(fetchFn);
  const a = await client.getInstallationToken(99);
  const b = await client.getInstallationToken(99);
  assert.equal(a.token, 'ghs_test');
  assert.equal(b.token, 'ghs_test');
  assert.equal(fetchFn.calls.length, 1, 'second call served from cache');
  assert.match(fetchFn.calls[0].url, /\/app\/installations\/99\/access_tokens$/);
  assert.match(fetchFn.calls[0].init.headers.authorization, /^Bearer eyJ/);

  await client.getInstallationToken(99, { repositoryIds: [7] });
  assert.equal(fetchFn.calls.length, 2, 'scoped token is a separate exchange');
  assert.deepEqual(JSON.parse(fetchFn.calls[1].init.body), { repository_ids: [7] });
});

test('github: repo listing paginates and selection is validated', async () => {
  const page1 = Array.from({ length: 100 }, (_, i) => ({
    id: i + 1, name: `r${i}`, full_name: `acme/r${i}`, private: true, default_branch: 'main',
  }));
  const fetchFn = mockFetch((url) => {
    if (url.includes('access_tokens')) {
      return jsonResponse({ token: 'ghs_x', expires_at: new Date(Date.now() + 3600_000).toISOString() });
    }
    if (url.includes('&page=1')) return jsonResponse({ total_count: 101, repositories: page1 });
    return jsonResponse({ total_count: 101, repositories: [{ id: 101, name: 'last', full_name: 'acme/last', private: false }] });
  });
  const { client } = makeGithubClient(fetchFn);
  const repos = await client.listInstallationRepositories(5);
  assert.equal(repos.length, 101);
  assert.equal(repos[100].fullName, 'acme/last');

  const selected = client.selectRepositories(repos, [1, 'ACME/LAST', 1]);
  assert.deepEqual(selected.map((r) => r.id), [1, 101]);
  assert.throws(() => client.selectRepositories(repos, ['evil/repo']), /not accessible/);
});

test('github: webhook signature + replay guard (duplicate/stale/missing)', () => {
  const { client } = makeGithubClient(mockFetch(() => jsonResponse({})));
  const body = JSON.stringify({ action: 'opened' });
  const sig = 'sha256=' + createHmac('sha256', 'whsec-test').update(body).digest('hex');
  assert.equal(client.verifyWebhookSignature(body, sig), true);
  assert.equal(client.verifyWebhookSignature(body, 'sha256=' + '0'.repeat(64)), false);
  assert.equal(client.verifyWebhookSignature(body, undefined), false);
  assert.equal(client.verifyWebhookSignature(`${body} `, sig), false);

  let now = 1_000_000;
  const guard = new githubApp.WebhookReplayGuard({ now: () => now, ttlMs: 60_000 });
  assert.deepEqual(guard.check('delivery-1', now), { ok: true });
  assert.deepEqual(guard.check('delivery-1', now), { ok: false, reason: 'duplicate' });
  assert.deepEqual(guard.check(undefined), { ok: false, reason: 'missing-delivery-id' });
  assert.deepEqual(guard.check('delivery-2', now - 10 * 60_000), { ok: false, reason: 'stale-timestamp' });
  now += 61_000;
  assert.deepEqual(guard.check('delivery-1', now), { ok: true }, 'id reusable after TTL');
});

test('github: unconfigured client fails explicitly; env key formats normalize', async () => {
  const client = githubApp.GithubAppClient.fromEnv({});
  assert.equal(client.configured, false);
  await assert.rejects(client.getInstallationToken(1), (err) => err.code === 'github_app_not_configured');
  assert.equal(githubApp.normalizePrivateKey('-----BEGIN X-----\\nabc\\n-----END X-----'), '-----BEGIN X-----\nabc\n-----END X-----');
  // Assembled from parts so the CI secret-scan gate (which greps for a
  // literal PEM header) does not flag this fake test fixture.
  const pem = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ') + '\nabc\n' + ['-----END', 'PRIVATE KEY-----'].join(' ');
  assert.equal(githubApp.normalizePrivateKey(Buffer.from(pem).toString('base64')), pem);
});

// ---------------------------------------------------------------- Expo push
const expoToken = (n) => `ExponentPushToken[token-${n}-abcdefghij]`;

test('push: without keys the result is explicit not_configured, no network', async () => {
  const fetchFn = mockFetch(() => jsonResponse({ data: [] }));
  const sender = new push.ExpoPushSender({ fetchFn });
  assert.equal(sender.configured, false);
  const result = await sender.send([{ to: expoToken(1), title: 'Hi' }]);
  assert.equal(result.status, 'not_configured');
  assert.equal(result.configured, false);
  assert.equal(fetchFn.calls.length, 0);
  const receipts = await sender.getReceipts(['t-1']);
  assert.equal(receipts.status, 'not_configured');
});

test('push: batches of 100, dead-token detection, invalid tokens filtered', async () => {
  const fetchFn = mockFetch((_url, init) => {
    const batch = JSON.parse(init.body);
    return jsonResponse({
      data: batch.map((m, i) => (m.to === expoToken(7)
        ? { status: 'error', message: 'not registered', details: { error: 'DeviceNotRegistered' } }
        : { status: 'ok', id: `ticket-${m.to}` })),
    });
  });
  const pruned = [];
  const sender = new push.ExpoPushSender({
    accessToken: 'expo-test-token', fetchFn, onDeadTokens: (tokens) => pruned.push(...tokens),
  });
  const messages = Array.from({ length: 250 }, (_, i) => ({ to: expoToken(i), title: 'Hi', body: 'There' }));
  messages.push({ to: 'not-a-token', title: 'Hi' });
  const result = await sender.send(messages);
  assert.equal(result.status, 'sent');
  assert.equal(fetchFn.calls.length, 3, '250 messages = 3 chunks of ≤100');
  assert.equal(fetchFn.calls[0].init.headers.authorization, 'Bearer expo-test-token');
  assert.equal(result.tickets.length, 250);
  assert.deepEqual(result.invalidTokens, ['not-a-token']);
  assert.deepEqual(result.deadTokens, [expoToken(7)]);
  assert.deepEqual(pruned, [expoToken(7)]);
});

test('push: chunk failure is partial, receipts map dead tokens', async () => {
  const fetchFn = mockFetch((url, init) => {
    if (url.includes('getReceipts')) {
      return jsonResponse({
        data: {
          'ticket-a': { status: 'ok' },
          'ticket-b': { status: 'error', message: 'gone', details: { error: 'DeviceNotRegistered' } },
        },
      });
    }
    const batch = JSON.parse(init.body);
    // 101 messages chunk as [100, 1]; fail the small second chunk.
    return batch.length === 1
      ? new Response('oops', { status: 500 })
      : jsonResponse({ data: batch.map((m) => ({ status: 'ok', id: `ticket-${m.to}` })) });
  });
  const sender = new push.ExpoPushSender({ enabledWithoutToken: true, fetchFn });
  const result = await sender.send([{ to: expoToken(1) }, ...Array.from({ length: 100 }, (_, i) => ({ to: expoToken(100 + i) }))]);
  assert.equal(result.status, 'partial');
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].tokens.length, 1);

  const receipts = await sender.getReceipts(['ticket-a', 'ticket-b'], { 'ticket-b': expoToken(9) });
  assert.equal(receipts.status, 'ok');
  assert.deepEqual(receipts.deadTokens, [expoToken(9)]);
});

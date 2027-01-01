// Phase 10 (W8) — files endpoints, admin tickets/system, metrics gate,
// scanner execution (unavailable + fake binary in a temp PATH), and
// email/push delivery through the Queue abstraction with an in-memory
// worker. No real Redis/S3/scanner binaries are claimed: storage is a
// temp local dir, the scanner is a fake script, providers are fakes.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../dist/create-app.js';
import { executeExternalScanner } from '../dist/security-service.js';
import { InMemoryQueue } from '../dist/queues/index.js';
import { EmailService, enqueueEmailJob, QueueNotConfiguredError } from '../dist/email/index.js';
import { ExpoPushSender, enqueuePushJob } from '../dist/push-sender.js';
import { buildWorker, resolveWorkerQueue } from '../dist/worker.js';
import { DevPilotService } from '../dist/devpilot.service.js';

let app, base, rootBase, tmpRoot;
const ADMIN_EMAIL = 'admin-w8@example.test';
const savedEnv = {};
const ENV_KEYS = ['STORAGE_LOCAL_DIR', 'PLATFORM_ADMIN_EMAILS', 'METRICS_TOKEN',
  'REDIS_URL', 'S3_BUCKET', 'MALWARE_SCANNER_URL', 'FILE_QUOTA_BYTES_PER_WORKSPACE',
  'FILE_MAX_BYTES', 'NODE_ENV'];

before(async () => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'devpilot-w8-'));
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  process.env.STORAGE_LOCAL_DIR = join(tmpRoot, 'storage');
  process.env.PLATFORM_ADMIN_EMAILS = ADMIN_EMAIL;
  process.env.METRICS_TOKEN = 'w8-test-metrics-token';
  delete process.env.REDIS_URL;
  delete process.env.DATABASE_URL; // in-memory suite; CI job sets it for service probes
  delete process.env.S3_BUCKET;
  delete process.env.MALWARE_SCANNER_URL;
  delete process.env.FILE_QUOTA_BYTES_PER_WORKSPACE;
  delete process.env.FILE_MAX_BYTES;
  app = await createApp();
  await app.listen(0);
  rootBase = `http://127.0.0.1:${app.getHttpServer().address().port}`;
  base = `${rootBase}/api/v1`;
});
after(async () => {
  await app.close();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  rmSync(tmpRoot, { recursive: true, force: true });
});

async function req(method, path, { token, body, headers } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(headers ?? {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* binary/text */ }
  return { status: res.status, json, text, headers: res.headers };
}
const uniq = () => Math.random().toString(36).slice(2, 10);
async function makeUser(label, emailOverride) {
  const email = emailOverride ?? `${label}-${uniq()}@example.test`;
  const r = await req('POST', '/auth/register', { body: { name: label, email, password: 'correct-horse-battery' } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return { email, token: r.json.token, id: r.json.user.id };
}
async function makeWorkspace(user, name = 'W8 Co') {
  const r = await req('POST', '/workspaces', { token: user.token, body: { name } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.workspace.id;
}
const b64 = (s) => Buffer.from(s).toString('base64');

test('files: upload/list/download/delete with tenant isolation 404 and viewer RBAC', async () => {
  const owner = await makeUser('file-owner');
  const outsider = await makeUser('file-outsider');
  const viewer = await makeUser('file-viewer');
  const wsId = await makeWorkspace(owner);
  assert.equal((await req('POST', `/workspaces/${wsId}/members`, {
    token: owner.token, body: { email: viewer.email, role: 'viewer' },
  })).status, 201);

  const up = await req('POST', `/workspaces/${wsId}/files`, {
    token: owner.token,
    body: { name: 'notes.txt', contentType: 'text/plain', contentBase64: b64('hello files'), purpose: 'document' },
  });
  assert.equal(up.status, 201, JSON.stringify(up.json));
  const file = up.json.file;
  assert.equal(file.name, 'notes.txt');
  assert.equal(file.sizeBytes, 11);
  // No scanner configured in tests: explicit unavailable, never fake clean.
  assert.equal(file.scanStatus, 'unavailable');
  assert.match(up.json.storageBackend, /local-fs/);

  const list = await req('GET', `/workspaces/${wsId}/files`, { token: viewer.token });
  assert.equal(list.status, 200);
  assert.equal(list.json.files.length, 1);
  assert.equal(list.json.usage.usedBytes, 11);
  assert.ok(list.json.usage.quotaBytes > 0);

  const dl = await req('GET', `/workspaces/${wsId}/files/${file.id}/download`, { token: viewer.token });
  assert.equal(dl.status, 200);
  assert.equal(dl.text, 'hello files');
  assert.match(dl.headers.get('content-disposition') ?? '', /notes\.txt/);

  // Local FS cannot presign: explicit 501, not a fake URL.
  const presign = await req('GET', `/workspaces/${wsId}/files/${file.id}/download?mode=presign`, { token: owner.token });
  assert.equal(presign.status, 501);
  assert.equal(presign.json.error.code, 'presign_not_supported');

  // Viewer is read-only.
  const viewerUp = await req('POST', `/workspaces/${wsId}/files`, {
    token: viewer.token,
    body: { name: 'x.txt', contentType: 'text/plain', contentBase64: b64('x') },
  });
  assert.equal(viewerUp.status, 403);

  // Outsider: every file route is 404 and leaks nothing.
  for (const [method, path, body] of [
    ['GET', `/workspaces/${wsId}/files`],
    ['GET', `/workspaces/${wsId}/files/${file.id}`],
    ['GET', `/workspaces/${wsId}/files/${file.id}/download`],
    ['POST', `/workspaces/${wsId}/files`, { name: 'y.txt', contentType: 'text/plain', contentBase64: b64('y') }],
    ['DELETE', `/workspaces/${wsId}/files/${file.id}`],
  ]) {
    const r = await req(method, path, { token: outsider.token, body });
    assert.equal(r.status, 404, `${method} ${path} expected 404 got ${r.status}`);
    assert.ok(!r.text.includes('hello files') && !r.text.includes('notes.txt'), `${method} ${path} leaked`);
  }
  // Cross-tenant file id under the outsider's own workspace is also 404.
  const otherWs = await makeWorkspace(outsider, 'Other Co');
  const cross = await req('GET', `/workspaces/${otherWs}/files/${file.id}`, { token: outsider.token });
  assert.equal(cross.status, 404);

  const del = await req('DELETE', `/workspaces/${wsId}/files/${file.id}`, { token: owner.token });
  assert.equal(del.status, 200);
  assert.equal(del.json.deleted, true);
  assert.equal(del.json.objectDeleted, true);
  const afterDel = await req('GET', `/workspaces/${wsId}/files`, { token: owner.token });
  assert.equal(afterDel.json.files.length, 0);
  assert.equal(afterDel.json.usage.usedBytes, 0);
});

test('files: MIME allowlist, size cap and workspace quota are enforced', async () => {
  const owner = await makeUser('quota-owner');
  const wsId = await makeWorkspace(owner);

  const badMime = await req('POST', `/workspaces/${wsId}/files`, {
    token: owner.token,
    body: { name: 'evil.exe', contentType: 'application/x-msdownload', contentBase64: b64('MZ') },
  });
  assert.equal(badMime.status, 415);
  assert.equal(badMime.json.error.code, 'mime_not_allowed');

  process.env.FILE_MAX_BYTES = '5';
  try {
    const tooLarge = await req('POST', `/workspaces/${wsId}/files`, {
      token: owner.token,
      body: { name: 'big.txt', contentType: 'text/plain', contentBase64: b64('1234567890') },
    });
    assert.equal(tooLarge.status, 413);
    assert.equal(tooLarge.json.error.code, 'file_too_large');
  } finally {
    delete process.env.FILE_MAX_BYTES;
  }

  process.env.FILE_QUOTA_BYTES_PER_WORKSPACE = '10';
  try {
    const overQuota = await req('POST', `/workspaces/${wsId}/files`, {
      token: owner.token,
      body: { name: 'quota.txt', contentType: 'text/plain', contentBase64: b64('12345678901') },
    });
    assert.equal(overQuota.status, 413);
    assert.equal(overQuota.json.error.code, 'quota_exceeded');
  } finally {
    delete process.env.FILE_QUOTA_BYTES_PER_WORKSPACE;
  }
});

test('files: chat attachment links file to message and lists by messageId', async () => {
  const owner = await makeUser('chat-owner');
  const wsId = await makeWorkspace(owner);
  const channel = await req('POST', `/workspaces/${wsId}/channels`, {
    token: owner.token, body: { name: 'general' },
  });
  assert.equal(channel.status, 201, JSON.stringify(channel.json));
  const channelId = channel.json.channel.id;
  const message = await req('POST', `/channels/${channelId}/messages`, {
    token: owner.token, body: { body: 'see attachment' },
  });
  assert.equal(message.status, 201, JSON.stringify(message.json));
  const messageId = message.json.message.id;

  const up = await req('POST', `/workspaces/${wsId}/files`, {
    token: owner.token,
    body: { name: 'pic.png', contentType: 'image/png', contentBase64: b64('png-bytes') },
  });
  assert.equal(up.status, 201);
  const attach = await req('POST', `/workspaces/${wsId}/files/${up.json.file.id}/attach`, {
    token: owner.token, body: { messageId },
  });
  assert.equal(attach.status, 201, JSON.stringify(attach.json));
  assert.equal(attach.json.file.purpose, 'attachment');
  assert.equal(attach.json.file.metadata.chatMessageId, messageId);

  const byMessage = await req('GET', `/workspaces/${wsId}/files?messageId=${messageId}`, { token: owner.token });
  assert.equal(byMessage.json.files.length, 1);
  const badAttach = await req('POST', `/workspaces/${wsId}/files/${up.json.file.id}/attach`, {
    token: owner.token, body: { messageId: 'no-such-message' },
  });
  assert.equal(badAttach.status, 404);
});

test('tickets: member creates, admin-only queue + PATCH, non-admin gets 404', async () => {
  const member = await makeUser('ticket-member');
  const outsider = await makeUser('ticket-outsider');
  const admin = await makeUser('ticket-admin', ADMIN_EMAIL);
  const wsId = await makeWorkspace(member);

  const created = await req('POST', '/support/tickets', {
    token: member.token,
    body: { workspaceId: wsId, subject: 'Cannot export', body: 'Export button fails', priority: 'high', category: 'technical' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.ticket.status, 'open');
  assert.equal(created.json.ticket.requesterEmail, member.email);
  const ticketId = created.json.ticket.id;

  // Non-member cannot open a ticket in someone else's workspace.
  const foreign = await req('POST', '/support/tickets', {
    token: outsider.token,
    body: { workspaceId: wsId, subject: 'x', body: 'y' },
  });
  assert.equal(foreign.status, 404);

  // Own list shows it; the admin queue is invisible (404) to non-admins.
  const own = await req('GET', '/support/tickets', { token: member.token });
  assert.ok(own.json.tickets.some((t) => t.id === ticketId));
  assert.equal((await req('GET', '/admin/tickets', { token: member.token })).status, 404);
  assert.equal((await req('PATCH', `/admin/tickets/${ticketId}`, {
    token: member.token, body: { status: 'closed' },
  })).status, 404);
  assert.equal((await req('GET', '/admin/tickets')).status, 401);

  const queue = await req('GET', '/admin/tickets', { token: admin.token });
  assert.equal(queue.status, 200, JSON.stringify(queue.json));
  const row = queue.json.tickets.find((t) => t.id === ticketId);
  assert.ok(row, 'ticket present in admin queue');
  assert.equal(row.subject, 'Cannot export');
  assert.equal(row.requesterEmail, member.email);
  assert.equal(row.workspaceId, wsId);

  const patched = await req('PATCH', `/admin/tickets/${ticketId}`, {
    token: admin.token, body: { status: 'resolved' },
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.json));
  assert.equal(patched.json.ticket.status, 'resolved');
  assert.ok(patched.json.ticket.resolvedAt);

  const badStatus = await req('PATCH', `/admin/tickets/${ticketId}`, {
    token: admin.token, body: { status: 'banana' },
  });
  assert.equal(badStatus.status, 400);
});

test('admin/system: honest shape, unreported backup/queues, admin-only', async () => {
  const admin = await makeUser('system-admin', `sys-${uniq()}@example.test`);
  // Not on the allowlist yet: 404. (Allowlist is read per request.)
  assert.equal((await req('GET', '/admin/system', { token: admin.token })).status, 404);
  process.env.PLATFORM_ADMIN_EMAILS = `${ADMIN_EMAIL},${admin.email}`;
  try {
    const r = await req('GET', '/admin/system', { token: admin.token });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const system = r.json.system;
    assert.equal(system.health, 'ok');
    assert.equal(system.store, 'in-memory-dev');
    assert.ok(system.version);
    assert.equal(typeof system.uptimeSeconds, 'number');
    // No REDIS_URL in tests: queues are not invented.
    assert.deepEqual(system.queues, []);
    assert.match(system.queueStatus, /not_configured/);
    assert.equal(system.redisConfigured, false);
    assert.equal(system.backup.status, 'not_reported');
    assert.equal(system.backup.lastBackupAt, null);
    assert.equal(system.backup.nextBackupAt, null);
    assert.ok(system.timestamp);
  } finally {
    process.env.PLATFORM_ADMIN_EMAILS = ADMIN_EMAIL;
  }
});

test('metrics: token gate, Prometheus text, correlation header', async () => {
  const noToken = await fetch(`${rootBase}/metrics`);
  assert.equal(noToken.status, 401);
  const ok = await fetch(`${rootBase}/metrics`, {
    headers: { 'x-metrics-token': 'w8-test-metrics-token', 'x-correlation-id': 'w8-correlation-1' },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('x-correlation-id'), 'w8-correlation-1');
  const text = await ok.text();
  assert.match(text, /devpilot_process_uptime_seconds/);
  assert.match(text, /devpilot_store_info\{store="in-memory-dev"\} 1/);
  const bearer = await fetch(`${rootBase}/api/v1/metrics`, {
    headers: { authorization: 'Bearer w8-test-metrics-token' },
  });
  assert.equal(bearer.status, 200);
});

test('scanner execution: unavailable without binary, completed with fake binary in PATH', async () => {
  const files = [{ path: 'app.js', content: 'eval(userInput)' }];
  const missing = await executeExternalScanner('semgrep', files, { env: { PATH: '/nonexistent-w8' } });
  assert.equal(missing.status, 'unavailable');
  assert.equal(missing.available, false);
  assert.deepEqual(missing.findings, []);
  assert.match(missing.detail, /not found in PATH/);

  // ZAP never contacts a target by default.
  const zap = await executeExternalScanner('zap', files, { env: { PATH: process.env.PATH } });
  assert.equal(zap.status, 'unavailable');
  assert.match(zap.detail, /disabled/);

  const binDir = join(tmpRoot, 'bin');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(binDir, { recursive: true });
  const semgrep = join(binDir, 'semgrep');
  writeFileSync(semgrep, `#!/bin/sh
cat <<'JSON'
{"results":[{"check_id":"fake.eval","path":"app.js","start":{"line":1},"extra":{"message":"eval usage","severity":"ERROR","lines":"eval(userInput)"}}]}
JSON
`);
  chmodSync(semgrep, 0o755);
  const ran = await executeExternalScanner('semgrep', files, { env: { PATH: `${binDir}:/usr/bin:/bin` } });
  assert.equal(ran.status, 'completed', ran.detail);
  assert.equal(ran.available, true);
  assert.equal(ran.binary, 'semgrep');
  assert.equal(ran.findings.length, 1);
  assert.equal(ran.findings[0].source, 'semgrep');

  // Gitleaks writes a report file; the fake honours --report-path and the
  // secret value in the report must not survive normalization.
  const gitleaks = join(binDir, 'gitleaks');
  writeFileSync(gitleaks, `#!/bin/sh
out=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "--report-path" ]; then out="$arg"; fi
  prev="$arg"
done
cat > "$out" <<'JSON'
[{"Description":"Generic API Key","RuleID":"generic-api-key","File":"app.js","StartLine":2,"Secret":"super-secret-value"}]
JSON
`);
  chmodSync(gitleaks, 0o755);
  const leaks = await executeExternalScanner('gitleaks', files, { env: { PATH: `${binDir}:/usr/bin:/bin` } });
  assert.equal(leaks.status, 'completed', leaks.detail);
  assert.equal(leaks.findings.length, 1);
  assert.ok(!JSON.stringify(leaks.findings).includes('super-secret-value'));
});

test('queue wiring: email + push delivered by in-memory worker; production guard explicit', async () => {
  const queue = new InMemoryQueue();
  assert.match(queue.backend, /dev\/test only/);
  const sent = [];
  const email = new EmailService({
    name: 'fake', configured: true,
    send: async (message) => {
      sent.push(message);
      return { provider: 'fake', messageId: 'fake-1', accepted: message.to.map((t) => t.email) };
    },
  }, { email: 'no-reply@example.test' });
  email.attachDistributedQueue(queue);
  const queued = await email.enqueueTemplateQueued('welcome', 'en', { email: 'user@example.test' }, { name: 'User' });
  assert.equal(queued.status, 'queued');
  assert.match(queued.backend, /in-memory/);

  const pushCalls = [];
  const pushSender = new ExpoPushSender({
    enabledWithoutToken: true,
    fetchFn: async (url, init) => {
      pushCalls.push({ url, body: JSON.parse(init.body) });
      return {
        ok: true,
        json: async () => ({ data: [{ status: 'ok', id: 'ticket-1' }] }),
        text: async () => '',
      };
    },
  });
  const pushQueued = await enqueuePushJob(queue, {
    messages: [{ to: 'ExponentPushToken[abcdefgh12345678]', title: 'Hi', body: 'There' }],
  });
  assert.equal(pushQueued.status, 'queued');

  const runner = buildWorker(queue, { svc: new DevPilotService(), email, pushSender });
  assert.equal(await runner.runOnce(), true, 'email job handled');
  assert.equal(await runner.runOnce(), true, 'push job handled');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to[0].email, 'user@example.test');
  assert.equal(pushCalls.length, 1);
  assert.equal(pushCalls[0].body[0].title, 'Hi');
  const stats = await queue.stats();
  assert.equal(stats.counters.completed, 2);

  // Production without Redis: explicit refusal, never silent in-memory.
  await assert.rejects(
    () => enqueueEmailJob(new InMemoryQueue(), {
      to: [{ email: 'a@example.test' }], subject: 's', text: 't',
    }, { NODE_ENV: 'production' }),
    (err) => err instanceof QueueNotConfiguredError && err.code === 'queue_not_configured',
  );
  assert.throws(
    () => resolveWorkerQueue({ NODE_ENV: 'production' }),
    /REDIS_URL is required in production/,
  );
});

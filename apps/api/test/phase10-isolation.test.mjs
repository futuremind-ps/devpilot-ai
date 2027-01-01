// Phase 10 W1: cross-tenant by-id isolation across every main domain,
// run with RLS_REQUIRE_CONTEXT=1 (strict tenant-context binding) on the
// in-memory store. The context machinery is a no-op in-memory, so this
// proves the strict flag does not break legitimate flows and that every
// by-id surface still answers 404 (never 403/existence leak) to a
// non-member — the same probes that must hold on Postgres+RLS, where the
// Phase 10 lanes (docs/phase10-refactor-rls.md) make them default-deny
// at the database layer too. Real-Postgres verification: phase9-rls suite.
process.env.RLS_REQUIRE_CONTEXT = '1';
process.env.MONITOR_ALLOW_PRIVATE = '1'; // dev-only: local monitor target below
delete process.env.DATABASE_URL;

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const { createApp } = await import('../dist/create-app.js');
const { createServer } = await import('node:http');

let app, base;
const uniq = () => Math.random().toString(36).slice(2, 10);
// Platform-admin allowlist must be set before the app boots (maintenance test).
const adminEmail = `p10-admin-${uniq()}@example.test`;
process.env.PLATFORM_ADMIN_EMAILS = adminEmail;

async function bootApp() {
  app = await createApp();
  await app.listen(0);
  base = `http://127.0.0.1:${app.getHttpServer().address().port}/api/v1`;
}
let targetServer;
after(async () => {
  delete process.env.PLATFORM_ADMIN_EMAILS;
  delete process.env.MONITOR_ALLOW_PRIVATE;
  targetServer?.close();
  await app.close();
});

async function req(method, path, { token, body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

async function makeOwner(label, email) {
  const finalEmail = email ?? `${label}-${uniq()}@example.test`;
  const r = await req('POST', '/auth/register', {
    body: { name: label, email: finalEmail, password: 'correct-horse-battery' },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const ws = await req('POST', '/workspaces', { token: r.json.token, body: { name: `${label} WS ${uniq()}` } });
  assert.equal(ws.status, 201, JSON.stringify(ws.json));
  return {
    token: r.json.token, id: r.json.user.id, name: label, email: finalEmail,
    workspaceId: ws.json.workspace.id, slug: ws.json.workspace.slug,
  };
}

// Shared fixture: tenant A owns one entity per domain; tenant B is a
// legitimate owner of its own workspace but a non-member of A.
let A, B, fx;
before(async () => {
  await bootApp();
  A = await makeOwner('p10alice', adminEmail);
  B = await makeOwner('p10bob');
  const t = A.token, w = A.workspaceId;
  const must = (r, what) => { assert.ok(r.status === 200 || r.status === 201, `${what}: ${r.status} ${JSON.stringify(r.json)}`); return r.json; };

  const project = must(await req('POST', '/projects', { token: t, body: { workspaceId: w, name: 'Secret Project' } }), 'project').project;
  const task = must(await req('POST', '/tasks', { token: t, body: { workspaceId: w, projectId: project.id, title: 'Secret Task' } }), 'task').task;
  const comment = must(await req('POST', `/tasks/${task.id}/comments`, { token: t, body: { body: 'secret comment' } }), 'comment').comment;
  const sprint = must(await req('POST', `/projects/${project.id}/sprints`, { token: t, body: { name: 'S1' } }), 'sprint').sprint;
  const milestone = must(await req('POST', `/projects/${project.id}/milestones`, { token: t, body: { name: 'M1' } }), 'milestone').milestone;
  const label = must(await req('POST', `/workspaces/${w}/labels`, { token: t, body: { name: `lbl-${uniq()}` } }), 'label').label;

  const provider = must(await req('POST', `/workspaces/${w}/ai/providers`, {
    token: t, body: { name: 'P', kind: 'openai', models: { chat: 'm' } },
  }), 'ai provider').provider;
  const review = must(await req('POST', `/workspaces/${w}/ai/code-reviews`, {
    token: t, body: { code: 'const q = "SELECT * FROM t WHERE id=" + id;' },
  }), 'code review').review;
  const document = must(await req('POST', `/workspaces/${w}/ai/documents`, {
    token: t, body: { title: 'Secret Doc', content: 'Tenant A confidential knowledge base content.' },
  }), 'ai document').document;
  const conversation = must(await req('POST', `/workspaces/${w}/ai/conversations`, { token: t, body: {} }), 'ai conversation').conversation;

  const scan = must(await req('POST', `/workspaces/${w}/security/scans/code`, {
    token: t, body: { content: 'eval(userInput); const apiKey = "supersecretvalue123";' },
  }), 'security scan');
  targetServer = createServer((req2, res) => { res.writeHead(200); res.end('nominal'); });
  await new Promise((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
  const targetUrl = `http://127.0.0.1:${targetServer.address().port}/health`;
  const monitor = must(await req('POST', `/workspaces/${w}/monitors`, {
    token: t,
    body: { name: 'Public API', url: targetUrl, isPublic: true, enabled: false, intervalSeconds: 300 },
  }), 'monitor').monitor;
  const privateMonitor = must(await req('POST', `/workspaces/${w}/monitors`, {
    token: t,
    body: { name: 'Internal Only', url: targetUrl, isPublic: false, enabled: false, intervalSeconds: 300 },
  }), 'private monitor').monitor;

  const client = must(await req('POST', `/workspaces/${w}/crm/clients`, { token: t, body: { name: 'Acme Secret' } }), 'crm client').client;
  const invoice = must(await req('POST', `/workspaces/${w}/billing/invoices`, {
    token: t, body: { clientId: client.id, status: 'sent', items: [{ description: 'Work', quantity: 1, unitPrice: 100 }] },
  }), 'invoice').invoice;

  const channel = must(await req('POST', `/workspaces/${w}/channels`, { token: t, body: { name: `chan-${uniq()}` } }), 'channel').channel;
  const message = must(await req('POST', `/channels/${channel.id}/messages`, { token: t, body: { body: 'secret message' } }), 'message').message;

  const automation = must(await req('POST', `/workspaces/${w}/automations`, {
    token: t,
    body: {
      name: 'Notify on task', trigger: { type: 'task.created' },
      actions: [{ type: 'notify', message: 'hi' }],
    },
  }), 'automation').automation;

  fx = {
    project, task, comment, sprint, milestone, label, provider, review,
    document, conversation, scan: scan.scan, findings: scan.findings ?? [],
    monitor, privateMonitor, client, invoice, channel, message, automation,
  };
});

async function expect404(label, probes) {
  for (const [method, path, body] of probes) {
    const r = await req(method, path, { token: B.token, body });
    assert.equal(r.status, 404, `${label}: ${method} ${path} -> ${r.status} ${JSON.stringify(r.json)}`);
    assert.ok(!JSON.stringify(r.json).includes('Secret'), `${label}: ${method} ${path} leaked tenant data`);
  }
}

test('strict context: legitimate owner flow still works end to end', async () => {
  const me = await req('GET', '/auth/me', { token: A.token });
  assert.equal(me.status, 200);
  const dash = await req('GET', `/dashboard/summary?workspaceId=${A.workspaceId}`, { token: A.token });
  assert.equal(dash.status, 200, JSON.stringify(dash.json));
  const proj = await req('GET', `/projects/${fx.project.id}`, { token: A.token });
  assert.equal(proj.status, 200);
  assert.equal(proj.json.project.name, 'Secret Project');
});

test('cross-tenant by-id: workspace + projects/tasks domain -> 404', async () => {
  await expect404('projects/tasks', [
    ['GET', `/workspaces/${A.workspaceId}`],
    ['GET', `/projects/${fx.project.id}`],
    ['PATCH', `/projects/${fx.project.id}`, { name: 'pwned' }],
    ['DELETE', `/projects/${fx.project.id}`],
    ['GET', `/tasks/${fx.task.id}`],
    ['PATCH', `/tasks/${fx.task.id}`, { title: 'pwned' }],
    ['DELETE', `/tasks/${fx.task.id}`],
    ['POST', `/tasks/${fx.task.id}/move`, { status: 'done' }],
    ['GET', `/tasks/${fx.task.id}/comments`],
    ['POST', `/tasks/${fx.task.id}/comments`, { body: 'intrusion' }],
    ['DELETE', `/comments/${fx.comment.id}`],
    ['PATCH', `/sprints/${fx.sprint.id}`, { name: 'pwned' }],
    ['DELETE', `/sprints/${fx.sprint.id}`],
    ['PATCH', `/milestones/${fx.milestone.id}`, { name: 'pwned' }],
    ['DELETE', `/milestones/${fx.milestone.id}`],
    ['PATCH', `/labels/${fx.label.id}`, { name: 'pwned' }],
    ['DELETE', `/labels/${fx.label.id}`],
    ['GET', `/portal/projects/${fx.project.id}`],
    ['POST', `/portal/milestones/${fx.milestone.id}/approve`],
  ]);
});

test('cross-tenant by-id: AI domain (provider/review/document/conversation) -> 404', async () => {
  await expect404('ai', [
    ['PATCH', `/ai/providers/${fx.provider.id}`, { name: 'pwned' }],
    ['DELETE', `/ai/providers/${fx.provider.id}`],
    ['POST', `/ai/providers/${fx.provider.id}/test-connection`, {}],
    ['GET', `/ai/code-reviews/${fx.review.id}`],
    ['DELETE', `/ai/documents/${fx.document.id}`],
    ['GET', `/workspaces/${A.workspaceId}/ai/documents`],
    ['GET', `/ai/conversations/${fx.conversation.id}`],
    ['POST', `/ai/conversations/${fx.conversation.id}/messages`, { content: 'hi' }],
    ['POST', `/workspaces/${A.workspaceId}/ai/knowledge/search`, { query: 'confidential' }],
  ]);
});

test('cross-tenant by-id: security/monitoring domain -> 404', async () => {
  const probes = [
    ['GET', `/security/scans/${fx.scan.id}`],
    ['GET', `/security/scans/${fx.scan.id}/sbom`],
    ['PATCH', `/monitors/${fx.monitor.id}`, { name: 'pwned' }],
    ['DELETE', `/monitors/${fx.monitor.id}`],
    ['POST', `/monitors/${fx.monitor.id}/check`],
    ['GET', `/monitors/${fx.monitor.id}/checks`],
    ['GET', `/workspaces/${A.workspaceId}/incidents`],
  ];
  if (fx.findings.length) {
    probes.push(['PATCH', `/security/findings/${fx.findings[0].id}`, { status: 'resolved' }]);
    probes.push(['POST', `/security/findings/${fx.findings[0].id}/task`, {}]);
  }
  await expect404('security', probes);
});

test('cross-tenant by-id: CRM/billing domain (client/invoice) -> 404', async () => {
  await expect404('crm/billing', [
    ['GET', `/crm/clients/${fx.client.id}`],
    ['PATCH', `/crm/clients/${fx.client.id}`, { notes: 'pwned' }],
    ['DELETE', `/crm/clients/${fx.client.id}`],
    ['GET', `/crm/clients/${fx.client.id}/contacts`],
    ['POST', `/crm/clients/${fx.client.id}/contacts`, { name: 'Eve' }],
    ['GET', `/billing/invoices/${fx.invoice.id}`],
    ['PATCH', `/billing/invoices/${fx.invoice.id}`, { notes: 'pwned' }],
    ['POST', `/billing/invoices/${fx.invoice.id}/payments`, { amount: 100, method: 'manual' }],
    ['GET', `/workspaces/${A.workspaceId}/billing/invoices`],
    ['GET', `/workspaces/${A.workspaceId}/reports/summary`],
  ]);
});

test('cross-tenant by-id: chat/notifications + automation domain -> 404', async () => {
  await expect404('chat/automation', [
    ['GET', `/channels/${fx.channel.id}`],
    ['PATCH', `/channels/${fx.channel.id}`, { topic: 'pwned' }],
    ['DELETE', `/channels/${fx.channel.id}`],
    ['GET', `/channels/${fx.channel.id}/messages`],
    ['POST', `/channels/${fx.channel.id}/messages`, { body: 'intrusion' }],
    ['PATCH', `/messages/${fx.message.id}`, { body: 'pwned' }],
    ['DELETE', `/messages/${fx.message.id}`],
    ['POST', `/messages/${fx.message.id}/reactions`, { emoji: '👍' }],
    ['POST', `/messages/${fx.message.id}/pin`],
    ['GET', `/automations/${fx.automation.id}`],
    ['PATCH', `/automations/${fx.automation.id}`, { name: 'pwned' }],
    ['DELETE', `/automations/${fx.automation.id}`],
    ['GET', `/automations/${fx.automation.id}/executions`],
    ['GET', `/notifications?workspaceId=${A.workspaceId}`],
  ]);
});

test('public status page exposes only public monitors (no auth)', async () => {
  const r = await req('GET', `/status/${A.slug}`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const names = r.json.monitors.map((m) => m.name);
  assert.ok(names.includes('Public API'), JSON.stringify(names));
  assert.ok(!names.includes('Internal Only'), 'private monitor leaked on public status page');
  const missing = await req('GET', '/status/no-such-workspace-xyz');
  assert.equal(missing.status, 404);
});

test('comment author name is visible to a co-member (author-name join)', async () => {
  const member = await makeOwner('p10carol');
  const add = await req('POST', `/workspaces/${A.workspaceId}/members`, {
    token: A.token, body: { email: member.email, role: 'member' },
  });
  assert.ok(add.status === 200 || add.status === 201, JSON.stringify(add.json));
  const comments = await req('GET', `/tasks/${fx.task.id}/comments`, { token: member.token });
  assert.equal(comments.status, 200, JSON.stringify(comments.json));
  assert.equal(comments.json.comments[0].authorName, A.name);
});

test('maintenance gate works under strict context and exempts health/admin', async () => {
  try {
    const on = await req('PUT', '/admin/maintenance', {
      token: A.token, body: { enabled: true, message: 'p10 maintenance' },
    });
    assert.equal(on.status, 200, JSON.stringify(on.json));
    const health = await req('GET', '/health');
    assert.equal(health.status, 200);
    const blocked = await req('GET', `/projects?workspaceId=${A.workspaceId}`, { token: A.token });
    assert.equal(blocked.status, 503, JSON.stringify(blocked.json));
    assert.equal(blocked.json.error.code, 'maintenance');
  } finally {
    const off = await req('PUT', '/admin/maintenance', {
      token: A.token, body: { enabled: false, message: '' },
    });
    assert.equal(off.status, 200, JSON.stringify(off.json));
  }
  const afterOff = await req('GET', `/projects?workspaceId=${A.workspaceId}`, { token: A.token });
  assert.equal(afterOff.status, 200);
});

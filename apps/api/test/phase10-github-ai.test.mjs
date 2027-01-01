// Phase 10 (W7) — GitHub App installation mapping, AI streaming/fallback/
// routing, hybrid search citations, pgvector SQL builders + conditional
// pgvector integration. Local mocks only: no real GitHub/AI keys, no
// external network. A mock pass is NOT live-integration evidence.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHmac, generateKeyPairSync, randomUUID } from 'node:crypto';

let app, base, aiMock, ghMock;
const aiCalls = new Map(); // model -> count
const ghTokenCalls = new Map(); // installationId -> count
let flakyCalls = 0;
const FAKE_KEY = 'sk-test-phase10-fake-key-1234567890';
const WEBHOOK_SECRET = 'phase10-test-webhook-secret';

const countAi = (model) => aiCalls.set(model, (aiCalls.get(model) ?? 0) + 1);

function planJson() {
  return JSON.stringify({
    title: 'Plan', summary: 'Summary.',
    functionalRequirements: ['A'], nonFunctionalRequirements: ['B'],
    phases: [{ name: 'P1', description: 'd', tasks: [
      { title: 'T1', description: 'd', priority: 'high', estimateDaysMin: 1, estimateDaysMax: 2 },
    ] }],
    risks: [{ title: 'R', mitigation: 'M' }], assumptions: ['S'],
    estimate: { daysMin: 1, daysMax: 2, currencyNote: 'range' },
  });
}

before(async () => {
  // ---- mock AI provider (OpenAI-compatible), behaviour keyed by model
  aiMock = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      const json = (data, status = 200) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(data));
      };
      if (req.url === '/v1/embeddings') {
        countAi(body.model);
        const vectors = (body.input ?? []).map((text) => {
          const t = String(text).toLowerCase();
          const v = new Array(256).fill(0);
          v[0] = (t.split('refund').length - 1) * 2;
          v[1] = t.split('policy').length - 1;
          v[2] = t.split('days').length - 1;
          v[3] = 0.05;
          return v;
        });
        return json({ data: vectors.map((embedding) => ({ embedding })), usage: { prompt_tokens: 9 } });
      }
      if (req.url === '/v1/chat/completions') {
        countAi(body.model);
        if (body.model === 'fail-chat' || body.model === 'stream-fail') {
          return json({ error: { message: 'mock provider exploded' } }, 500);
        }
        if (body.model === 'flaky-chat') {
          flakyCalls += 1;
          if (flakyCalls === 1) return json({ error: { message: 'transient' } }, 500);
        }
        if (body.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          const delta = (content) => res.write(
            `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
          if (body.model === 'stream-slow') {
            delta('Partial ');
            return; // hang: client abort must cancel the provider stream
          }
          delta('Hello ');
          delta('streamed ');
          delta('world');
          res.write(`data: ${JSON.stringify({
            choices: [{ delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 11, completion_tokens: 3 },
          })}\n\n`);
          res.write('data: [DONE]\n\n');
          return res.end();
        }
        const system = body.messages?.find((m) => m.role === 'system')?.content ?? '';
        let content = 'Mock assistant reply.';
        if (system.includes('senior code reviewer')) {
          content = JSON.stringify({ summary: 'AI review ok.', findings: [] });
        } else if (system.includes('AI project manager')) {
          content = planJson();
        } else if (system.includes('ONLY from the provided excerpts')) {
          content = 'Refunds are issued within 14 days [1].';
        }
        return json({
          choices: [{ message: { content } }],
          usage: { prompt_tokens: 20, completion_tokens: 5 },
        });
      }
      return json({ error: 'no fixture' }, 404);
    });
  });
  await new Promise((r) => aiMock.listen(0, '127.0.0.1', r));
  aiMock.base = `http://127.0.0.1:${aiMock.address().port}/v1`;

  // ---- mock GitHub API
  const installations = {
    42: { login: 'acme-org', type: 'Organization', accountId: 1001 },
    43: { login: 'other-org', type: 'Organization', accountId: 1002 },
    44: { login: 'acme-org', type: 'Organization', accountId: 1001, suspended: true },
    45: { login: 'acme-org', type: 'Organization', accountId: 1001 },
  };
  ghMock = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const json = (data, status = 200) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(data));
      };
      const instMatch = req.url.match(/^\/app\/installations\/(\d+)$/);
      if (instMatch && req.method === 'GET') {
        const fixture = installations[instMatch[1]];
        if (!fixture) return json({ message: 'Not Found' }, 404);
        return json({
          id: Number(instMatch[1]), app_id: 12345,
          account: { id: fixture.accountId, login: fixture.login, type: fixture.type },
          repository_selection: 'selected',
          suspended_at: fixture.suspended ? new Date().toISOString() : null,
          permissions: { contents: 'read', metadata: 'read' },
          events: ['push', 'installation'],
        });
      }
      const tokenMatch = req.url.match(/^\/app\/installations\/(\d+)\/access_tokens$/);
      if (tokenMatch && req.method === 'POST') {
        const id = tokenMatch[1];
        ghTokenCalls.set(id, (ghTokenCalls.get(id) ?? 0) + 1);
        return json({
          token: `ghs_mock_${id}`, expires_at: new Date(Date.now() + 3600e3).toISOString(),
          permissions: { contents: 'read' }, repository_selection: 'selected',
        }, 201);
      }
      if (req.url.startsWith('/installation/repositories')) {
        if (!String(req.headers.authorization ?? '').startsWith('Bearer ghs_mock_')) {
          return json({ message: 'Bad credentials' }, 401);
        }
        return json({
          total_count: 2,
          repositories: [
            { id: 7, name: 'private-repo', full_name: 'acme-org/private-repo', private: true, default_branch: 'main', html_url: 'https://example.test/private' },
            { id: 8, name: 'public-repo', full_name: 'acme-org/public-repo', private: false, default_branch: 'main', html_url: 'https://example.test/public' },
          ],
        });
      }
      if (req.url.startsWith('/user/installations')) {
        const good = req.headers.authorization === 'Bearer user-token-good';
        return json({ total_count: good ? 1 : 0, installations: good ? [{ id: 45 }] : [] });
      }
      return json({ message: 'no fixture' }, 404);
    });
  });
  await new Promise((r) => ghMock.listen(0, '127.0.0.1', r));

  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  process.env.AI_ENCRYPTION_KEY = 'b'.repeat(64);
  process.env.AI_PROVIDER_MAX_RETRIES = '1';
  process.env.GITHUB_APP_ID = '12345';
  process.env.GITHUB_APP_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' });
  process.env.GITHUB_API_BASE_URL = `http://127.0.0.1:${ghMock.address().port}`;
  process.env.GITHUB_APP_WEBHOOK_SECRET = WEBHOOK_SECRET;
  delete process.env.GITHUB_APP_ALLOWED_INSTALLATION_IDS;
  delete process.env.GITHUB_APP_REQUIRE_USER_TOKEN;

  delete process.env.DATABASE_URL; // in-memory suite; pgvector test uses PHASE10_PGVECTOR_URL
  delete process.env.REDIS_URL;
  const { createApp } = await import('../dist/create-app.js');
  app = await createApp();
  await app.listen(0);
  base = `http://127.0.0.1:${app.getHttpServer().address().port}/api/v1`;
});
after(async () => {
  await app.close();
  aiMock.closeAllConnections?.(); ghMock.closeAllConnections?.();
  aiMock.close(); ghMock.close();
});

async function req(method, path, { token, body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
const uniq = () => Math.random().toString(36).slice(2, 10);
async function makeWorkspace(label) {
  const email = `${label}-${uniq()}@example.test`;
  const reg = await req('POST', '/auth/register', { body: { name: label, email, password: 'correct-horse-battery' } });
  assert.equal(reg.status, 201, JSON.stringify(reg.json));
  const ws = await req('POST', '/workspaces', { token: reg.json.token, body: { name: `${label} ws` } });
  assert.equal(ws.status, 201, JSON.stringify(ws.json));
  return { token: reg.json.token, email, workspaceId: ws.json.workspace.id };
}
async function addProvider(token, workspaceId, models, extra = {}) {
  const r = await req('POST', `/workspaces/${workspaceId}/ai/providers`, {
    token,
    body: {
      name: `P-${uniq()}`, kind: 'openai-compatible', baseUrl: aiMock.base,
      apiKey: FAKE_KEY, models, inputCostPer1k: 1, outputCostPer1k: 2, ...extra,
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.provider;
}
async function webhook(event, payload, deliveryId) {
  const raw = JSON.stringify(payload);
  const signature = 'sha256=' + createHmac('sha256', WEBHOOK_SECRET).update(raw).digest('hex');
  const res = await fetch(`${base}/github/webhook`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json', 'x-github-event': event,
      'x-github-delivery': deliveryId, 'x-hub-signature-256': signature,
    },
    body: raw,
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

// ------------------------------------------------------------------ pgvector SQL
test('pgvector SQL builders: column by dimension, tenant predicate, literal guard', async () => {
  const pg = await import('../dist/rag/pgvector.js');
  assert.equal(pg.embeddingColumnForDimension(256), 'embedding256');
  assert.equal(pg.embeddingColumnForDimension(1536), 'embedding1536');
  assert.equal(pg.embeddingColumnForDimension(3072), null);
  assert.equal(pg.embeddingColumnForDimension(5), null);
  const upsert = pg.buildChunkEmbeddingUpsertSql(768);
  assert.match(upsert, /"embedding768"/);
  assert.match(upsert, /\$7::vector\(768\)/);
  assert.match(upsert, /ON CONFLICT \("chunkId", "embeddingModel"\)/);
  assert.equal(pg.buildChunkEmbeddingUpsertSql(384), null);
  const ann = pg.buildAnnSearchSql(1024);
  assert.match(ann, /e\."workspaceId" = \$2/);
  assert.match(ann, /e\."embeddingModel" = \$3/);
  assert.match(ann, /<=> \$1::vector\(1024\)/);
  assert.match(ann, /LIMIT \$4/);
  assert.equal(pg.vectorLiteral([0.1, -2]), '[0.1,-2]');
  assert.throws(() => pg.vectorLiteral([Number.NaN]));
  assert.throws(() => pg.vectorLiteral([]));
});

test('github token lifecycle: cached, refreshed before expiry', async () => {
  const { GithubAppClient } = await import('../dist/github-app.js');
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  let calls = 0;
  let nowMs = Date.now();
  const client = new GithubAppClient(
    { appId: '1', privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }), apiBaseUrl: 'http://mock.test' },
    [],
    {
      now: () => nowMs,
      fetchFn: async () => {
        calls += 1;
        return new Response(JSON.stringify({
          token: `tok-${calls}`, expires_at: new Date(nowMs + 3600e3).toISOString(),
          permissions: {}, repository_selection: 'selected',
        }), { status: 201, headers: { 'content-type': 'application/json' } });
      },
    },
  );
  const first = await client.getInstallationToken(42);
  const second = await client.getInstallationToken(42);
  assert.equal(calls, 1, 'second call served from cache');
  assert.equal(first.token, second.token);
  nowMs += 3600e3 - 30_000; // inside the 60s refresh window
  const third = await client.getInstallationToken(42);
  assert.equal(calls, 2, 'token refreshed before expiry');
  assert.notEqual(third.token, first.token);
});

// ------------------------------------------------------------------ GitHub mapping
let wsA; let wsB;
test('github installation: verified link, selection persisted, RBAC, 409 cross-tenant', async () => {
  wsA = await makeWorkspace('gha');
  wsB = await makeWorkspace('ghb');
  const linkPath = `/workspaces/${wsA.workspaceId}/integrations/github-app/installations`;

  // Wrong claimed account: verified against GitHub API, rejected, no insert.
  const mismatch = await req('POST', linkPath, {
    token: wsA.token, body: { installationId: 43, accountLogin: 'acme-org' },
  });
  assert.equal(mismatch.status, 422, JSON.stringify(mismatch.json));
  assert.equal(mismatch.json.error.code, 'github_installation_mismatch');

  // Suspended installation cannot link.
  const suspended = await req('POST', linkPath, {
    token: wsA.token, body: { installationId: 44, accountLogin: 'acme-org' },
  });
  assert.equal(suspended.status, 422);
  assert.equal(suspended.json.error.code, 'github_installation_suspended');

  const linked = await req('POST', linkPath, {
    token: wsA.token,
    body: { installationId: 42, accountLogin: 'acme-org', repositoryIds: [7] },
  });
  assert.equal(linked.status, 201, JSON.stringify(linked.json));
  assert.equal(linked.json.installation.installationId, '42');
  assert.equal(linked.json.installation.accountLogin, 'acme-org');
  assert.equal(linked.json.installation.accountType, 'ORGANIZATION');
  assert.equal(linked.json.installation.status, 'ACTIVE');
  assert.deepEqual(linked.json.installation.selectedRepositories.map((r) => r.fullName),
    ['acme-org/private-repo']);
  assert.equal(linked.json.installation.selectedRepositories[0].isPrivate, true);
  assert.ok(!JSON.stringify(linked.json).includes('ghs_mock'), 'installation token never returned');

  // Private repo synced into the workspace, linked to the installation.
  const repos = await req('GET', `/repositories?workspaceId=${wsA.workspaceId}`, { token: wsA.token });
  assert.ok(repos.json.repositories.some((r) => r.fullName === 'acme-org/private-repo' && r.isPrivate));

  // Idempotent re-link in the same workspace.
  const again = await req('POST', linkPath, {
    token: wsA.token, body: { installationId: 42, accountLogin: 'acme-org' },
  });
  assert.equal(again.json.alreadyLinked, true);

  // Another workspace: 409, and nothing about the owning tenant leaks.
  const conflict = await req('POST',
    `/workspaces/${wsB.workspaceId}/integrations/github-app/installations`,
    { token: wsB.token, body: { installationId: 42, accountLogin: 'acme-org' } });
  assert.equal(conflict.status, 409, JSON.stringify(conflict.json));
  assert.equal(conflict.json.error.code, 'github_installation_already_linked');
  assert.ok(!JSON.stringify(conflict.json).includes(wsA.workspaceId));

  // RBAC: viewer 403, outsider 404 on list.
  const viewer = await makeWorkspace('ghviewer');
  await req('POST', `/workspaces/${wsA.workspaceId}/members`,
    { token: wsA.token, body: { email: viewer.email, role: 'viewer' } });
  const viewerList = await req('GET', linkPath, { token: viewer.token });
  assert.equal(viewerList.status, 403);
  const outsiderList = await req('GET', linkPath, { token: wsB.token });
  assert.equal(outsiderList.status, 404);

  // Status reports persisted binding.
  const status = await req('GET',
    `/workspaces/${wsA.workspaceId}/integrations/github-app/status`, { token: wsA.token });
  assert.equal(status.json.installationBinding, 'persisted');
});

test('github installation: user-token ownership proof + unlink', async () => {
  const path = `/workspaces/${wsB.workspaceId}/integrations/github-app/installations`;
  const bad = await req('POST', path, {
    token: wsB.token,
    body: { installationId: 45, accountLogin: 'acme-org', githubUserToken: 'user-token-bad' },
  });
  assert.equal(bad.status, 403);
  assert.equal(bad.json.error.code, 'github_installation_not_owned');
  const good = await req('POST', path, {
    token: wsB.token,
    body: { installationId: 45, accountLogin: 'acme-org', githubUserToken: 'user-token-good' },
  });
  assert.equal(good.status, 201, JSON.stringify(good.json));
  const unlinked = await req('DELETE', `${path}/45`, { token: wsB.token });
  assert.equal(unlinked.status, 200);
  assert.equal(unlinked.json.unlinked, true);
  const list = await req('GET', path, { token: wsB.token });
  assert.equal(list.json.installations.length, 0);
});

test('github installation: sync private repos, token cache, selection update', async () => {
  const basePath = `/workspaces/${wsA.workspaceId}/integrations/github-app/installations/42`;
  const tokensBefore = ghTokenCalls.get('42') ?? 0;
  const sync1 = await req('POST', `${basePath}/sync`, { token: wsA.token, body: {} });
  assert.equal(sync1.status, 201, JSON.stringify(sync1.json));
  const sync2 = await req('POST', `${basePath}/sync`, { token: wsA.token, body: {} });
  assert.equal(sync2.status, 201);
  assert.equal(ghTokenCalls.get('42') ?? 0, tokensBefore,
    'installation token served from cache across syncs');

  const selection = await req('PATCH', basePath, {
    token: wsA.token, body: { repositoryIds: ['acme-org/public-repo'] },
  });
  assert.equal(selection.status, 200, JSON.stringify(selection.json));
  assert.deepEqual(selection.json.installation.selectedRepositories.map((r) => r.fullName),
    ['acme-org/public-repo']);

  const inaccessible = await req('PATCH', basePath, {
    token: wsA.token, body: { repositoryIds: [999] },
  });
  assert.equal(inaccessible.status, 422);

  const restore = await req('PATCH', basePath, {
    token: wsA.token, body: { repositoryIds: [7, 8] },
  });
  assert.equal(restore.json.installation.selectedRepositories.length, 2);
});

test('github webhook: routing to bound workspace, idempotency, removal unlinks', async () => {
  // Bad signature rejected.
  const raw = JSON.stringify({ action: 'deleted', installation: { id: 42 } });
  const badSig = await fetch(`${base}/github/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-github-event': 'installation', 'x-hub-signature-256': 'sha256=deadbeef' },
    body: raw,
  });
  assert.equal(badSig.status, 401);

  // Push routed to wsA (bound) and applied to its repo only.
  const push = await webhook('push', {
    ref: 'refs/heads/main', after: 'abc123',
    installation: { id: 42 },
    repository: { full_name: 'acme-org/private-repo' },
    commits: [{ id: 'sha-phase10', message: 'feat: routed', author: { name: 'A', username: 'a' }, url: 'https://example.test/c', timestamp: new Date().toISOString() }],
  }, 'delivery-push-1');
  assert.equal(push.status, 201, JSON.stringify(push.json));
  assert.equal(push.json.processed, 1);
  const duplicate = await webhook('push', {
    ref: 'refs/heads/main', after: 'abc123', installation: { id: 42 },
    repository: { full_name: 'acme-org/private-repo' }, commits: [],
  }, 'delivery-push-1');
  assert.equal(duplicate.json.duplicate, true);
  assert.equal(duplicate.json.processed, 0);

  const repos = await req('GET', `/repositories?workspaceId=${wsA.workspaceId}`, { token: wsA.token });
  const priv = repos.json.repositories.find((r) => r.fullName === 'acme-org/private-repo');
  const detail = await req('GET', `/repositories/${priv.id}`, { token: wsA.token });
  assert.ok(detail.json.commits.some((c) => c.sha === 'sha-phase10'), 'commit applied in bound workspace');
  const reposB = await req('GET', `/repositories?workspaceId=${wsB.workspaceId}`, { token: wsB.token });
  assert.ok(!reposB.json.repositories.some((r) => r.fullName === 'acme-org/private-repo'),
    'other tenant untouched');

  // installation_repositories removal updates the persisted selection.
  const removedRepo = await webhook('installation_repositories', {
    action: 'removed', installation: { id: 42 }, repository_selection: 'selected',
    repositories_added: [],
    repositories_removed: [{ id: 8, name: 'public-repo', full_name: 'acme-org/public-repo', private: false }],
  }, 'delivery-repos-1');
  assert.equal(removedRepo.json.processed, 1);
  let list = await req('GET',
    `/workspaces/${wsA.workspaceId}/integrations/github-app/installations`, { token: wsA.token });
  assert.deepEqual(list.json.installations[0].selectedRepositories.map((r) => r.fullName),
    ['acme-org/private-repo']);
  assert.ok(list.json.installations[0].lastEventAt, 'lastEventAt updated');

  // Removal: status REMOVED, repos unlinked, sync refused, redelivery deduped.
  const removal = await webhook('installation', {
    action: 'deleted',
    installation: { id: 42, account: { id: 1001, login: 'acme-org', type: 'Organization' } },
  }, 'delivery-removal-1');
  assert.equal(removal.json.processed, 1);
  list = await req('GET',
    `/workspaces/${wsA.workspaceId}/integrations/github-app/installations`, { token: wsA.token });
  assert.equal(list.json.installations[0].status, 'REMOVED');
  assert.ok(list.json.installations[0].removedAt);
  assert.equal(list.json.installations[0].selectedRepositories.length, 0);
  const syncRemoved = await req('POST',
    `/workspaces/${wsA.workspaceId}/integrations/github-app/installations/42/sync`,
    { token: wsA.token, body: {} });
  assert.equal(syncRemoved.status, 409);
  const removalDup = await webhook('installation', {
    action: 'deleted', installation: { id: 42 },
  }, 'delivery-removal-1');
  assert.equal(removalDup.json.duplicate, true);

  // Re-link after removal reactivates the same row.
  const relink = await req('POST',
    `/workspaces/${wsA.workspaceId}/integrations/github-app/installations`,
    { token: wsA.token, body: { installationId: 42, accountLogin: 'acme-org' } });
  assert.equal(relink.status, 201, JSON.stringify(relink.json));
  assert.equal(relink.json.installation.status, 'ACTIVE');
});

// ------------------------------------------------------------------ AI wiring
test('ai stream: SSE deltas, done, server-side persistence, usage', async () => {
  const ws = await makeWorkspace('stream');
  await addProvider(ws.token, ws.workspaceId, { chat: 'stream-chat' });
  const conv = await req('POST', `/workspaces/${ws.workspaceId}/ai/conversations`,
    { token: ws.token, body: { title: 'S' } });
  const conversationId = conv.json.conversation.id;
  const res = await fetch(`${base}/workspaces/${ws.workspaceId}/ai/chat/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${ws.token}` },
    body: JSON.stringify({ conversationId, content: 'Say hello' }),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const text = await res.text();
  const events = text.split('\n\n').filter((l) => l.startsWith('data: '))
    .map((l) => JSON.parse(l.slice(6)));
  const deltas = events.filter((e) => e.delta).map((e) => e.delta).join('');
  assert.equal(deltas, 'Hello streamed world');
  const done = events.find((e) => e.done);
  assert.ok(done, 'terminal done event');
  assert.equal(done.usageEstimated, false, 'provider-reported usage used');

  const loaded = await req('GET', `/ai/conversations/${conversationId}`, { token: ws.token });
  assert.deepEqual(loaded.json.messages.map((m) => [m.role, m.content]),
    [['user', 'Say hello'], ['assistant', 'Hello streamed world']]);
  const providers = await req('GET', `/workspaces/${ws.workspaceId}/ai/providers`, { token: ws.token });
  assert.ok(providers.json.usage.monthTokens >= 14, 'stream usage recorded');
  assert.ok(providers.json.usage.monthCostUsd > 0, 'stream cost recorded');
});

test('ai stream: fallback before first delta; ai_not_configured explicit', async () => {
  const ws = await makeWorkspace('streamfb');
  await addProvider(ws.token, ws.workspaceId, { chat: 'stream-fail' });
  const good = await addProvider(ws.token, ws.workspaceId, { chat: 'stream-chat' });
  const conv = await req('POST', `/workspaces/${ws.workspaceId}/ai/conversations`,
    { token: ws.token, body: {} });
  const res = await fetch(`${base}/workspaces/${ws.workspaceId}/ai/chat/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${ws.token}` },
    body: JSON.stringify({ conversationId: conv.json.conversation.id, content: 'hi' }),
  });
  const text = await res.text();
  assert.match(text, /"delta":"Hello "/);
  const done = text.split('\n\n').filter((l) => l.startsWith('data: '))
    .map((l) => JSON.parse(l.slice(6))).find((e) => e.done);
  assert.equal(done.providerId, good.id, 'second provider served the stream');

  const bare = await makeWorkspace('streamnone');
  const conv2 = await req('POST', `/workspaces/${bare.workspaceId}/ai/conversations`,
    { token: bare.token, body: {} });
  const res2 = await fetch(`${base}/workspaces/${bare.workspaceId}/ai/chat/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${bare.token}` },
    body: JSON.stringify({ conversationId: conv2.json.conversation.id, content: 'hi' }),
  });
  assert.equal(res2.status, 503);
  const body2 = await res2.json();
  assert.equal(body2.error.code, 'ai_not_configured');
  const loaded = await req('GET', `/ai/conversations/${conv2.json.conversation.id}`, { token: bare.token });
  assert.equal(loaded.json.messages.length, 0, 'nothing persisted on ai_not_configured');
});

test('ai stream: client disconnect cancels and persists partial', async () => {
  const ws = await makeWorkspace('streamabort');
  await addProvider(ws.token, ws.workspaceId, { chat: 'stream-slow' });
  const conv = await req('POST', `/workspaces/${ws.workspaceId}/ai/conversations`,
    { token: ws.token, body: {} });
  const conversationId = conv.json.conversation.id;
  const abort = new AbortController();
  const res = await fetch(`${base}/workspaces/${ws.workspaceId}/ai/chat/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${ws.token}` },
    body: JSON.stringify({ conversationId, content: 'slow please' }),
    signal: abort.signal,
  });
  const reader = res.body.getReader();
  const first = await reader.read();
  assert.match(new TextDecoder().decode(first.value), /Partial/);
  abort.abort();
  let loaded;
  for (let i = 0; i < 30; i += 1) {
    await new Promise((r) => setTimeout(r, 200));
    loaded = await req('GET', `/ai/conversations/${conversationId}`, { token: ws.token });
    if (loaded.json.messages.length >= 2) break;
  }
  assert.deepEqual(loaded.json.messages.map((m) => [m.role, m.content]),
    [['user', 'slow please'], ['assistant', 'Partial ']]);
});

test('ai fallback: chat, code review, project draft survive a failing provider; retry works', async () => {
  const ws = await makeWorkspace('fallback');
  await addProvider(ws.token, ws.workspaceId,
    { chat: 'fail-chat', code_review: 'fail-chat', project_manager: 'fail-chat' });
  await addProvider(ws.token, ws.workspaceId,
    { chat: 'mock-chat', code_review: 'mock-review', project_manager: 'mock-pm' });
  const conv = await req('POST', `/workspaces/${ws.workspaceId}/ai/conversations`,
    { token: ws.token, body: {} });
  const sent = await req('POST', `/ai/conversations/${conv.json.conversation.id}/messages`,
    { token: ws.token, body: { content: 'hello' } });
  assert.equal(sent.status, 201, JSON.stringify(sent.json));
  assert.equal(sent.json.assistantMessage.content, 'Mock assistant reply.');

  const review = await req('POST', `/workspaces/${ws.workspaceId}/ai/code-reviews`,
    { token: ws.token, body: { title: 'R', code: 'const x = 1;' } });
  assert.equal(review.status, 201, JSON.stringify(review.json));
  assert.equal(review.json.review.aiUsed, true);

  const draft = await req('POST', `/workspaces/${ws.workspaceId}/ai/project-drafts`,
    { token: ws.token, body: { description: 'Build a thing' } });
  assert.equal(draft.status, 201, JSON.stringify(draft.json));
  assert.equal(draft.json.draft.plan.title, 'Plan');

  const flakyWs = await makeWorkspace('flaky');
  await addProvider(flakyWs.token, flakyWs.workspaceId, { chat: 'flaky-chat' });
  const conv2 = await req('POST', `/workspaces/${flakyWs.workspaceId}/ai/conversations`,
    { token: flakyWs.token, body: {} });
  const sent2 = await req('POST', `/ai/conversations/${conv2.json.conversation.id}/messages`,
    { token: flakyWs.token, body: { content: 'retry me' } });
  assert.equal(sent2.status, 201, JSON.stringify(sent2.json));
  assert.equal(flakyCalls, 2, 'one retry after the transient 500');
});

test('hybrid ask: BM25+cosine citations, retrieval label, tenant isolation', async () => {
  const ws = await makeWorkspace('rag');
  await addProvider(ws.token, ws.workspaceId, { chat: 'mock-chat', embeddings: 'embed-256' });
  const doc = await req('POST', `/workspaces/${ws.workspaceId}/ai/documents`, {
    token: ws.token,
    body: {
      title: 'Refund policy',
      content: 'Refund policy: refunds are issued within 14 days of purchase. '
        + 'The refund policy covers unused subscriptions.',
    },
  });
  assert.equal(doc.status, 201, JSON.stringify(doc.json));
  assert.equal(doc.json.document.embeddingMethod, 'provider');
  assert.equal(doc.json.embeddingBackend, 'in-memory');
  assert.equal(doc.json.embeddingNote, null, 'vectors stored in the in-memory ANN mirror');

  const other = await makeWorkspace('ragother');
  await addProvider(other.token, other.workspaceId, { chat: 'mock-chat', embeddings: 'embed-256' });
  await req('POST', `/workspaces/${other.workspaceId}/ai/documents`, {
    token: other.token,
    body: { title: 'Secret refund policy', content: 'Refund policy secret of another tenant, 99 days.' },
  });

  const ask = await req('POST', `/workspaces/${ws.workspaceId}/ai/knowledge/ask`,
    { token: ws.token, body: { query: 'refund policy days' } });
  assert.equal(ask.status, 201, JSON.stringify(ask.json));
  assert.equal(ask.json.mode, 'ai');
  assert.match(ask.json.answer, /\[1\]/);
  assert.ok(ask.json.citations.length >= 1);
  assert.ok(ask.json.citations.every((c) => c.documentTitle === 'Refund policy'),
    'citations only from the asking tenant');
  assert.ok(ask.json.citations[0].bm25 > 0, 'BM25 component present');
  assert.ok(ask.json.citations[0].cosine > 0, 'cosine component present');
  assert.match(ask.json.retrieval, /ann\+bm25/);

  const searchOther = await req('POST', `/workspaces/${other.workspaceId}/ai/knowledge/search`,
    { token: other.token, body: { query: 'refund policy' } });
  assert.ok(searchOther.json.results.every((c) => c.documentTitle !== 'Refund policy'),
    'search never crosses tenants');
});

// ------------------------------------------------- conditional pgvector integration
test('pgvector integration: ANN tenant-aware on a real pgvector Postgres',
  { skip: !process.env.PHASE10_PGVECTOR_URL && 'PHASE10_PGVECTOR_URL not set (CI pgvector job provides it)' },
  async () => {
    const { PrismaStore, runWithSystemContext } = await import('../dist/prisma-store.js');
    const store = new PrismaStore(process.env.PHASE10_PGVECTOR_URL);
    try {
      assert.equal(await store.chunkEmbeddingBackend(), 'pgvector');
      const userId = randomUUID();
      const workspaceId = randomUUID();
      const otherWorkspaceId = randomUUID();
      await runWithSystemContext(async () => {
        await store.createUser({
          id: userId, email: `pgv-${uniq()}@example.test`, name: 'PGV',
          passwordHash: 'x', createdAt: new Date().toISOString(),
        });
        await store.createWorkspace(
          { id: workspaceId, name: 'PGV', slug: `pgv-${uniq()}`, ownerId: userId, createdAt: new Date().toISOString() },
          { workspaceId, userId, role: 'owner', createdAt: new Date().toISOString() });
      });
      const vector = new Array(256).fill(0); vector[0] = 1;
      const docId = randomUUID(); const chunkId = randomUUID();
      await store.createAiDocument(
        { id: docId, workspaceId, title: 'PGV doc', chunkCount: 1, embeddingMethod: 'local-hash', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
        [{ id: chunkId, workspaceId, documentId: docId, documentTitle: 'PGV doc', chunkIndex: 0, content: 'pgvector tenant chunk', embeddingMethod: 'local-hash', embedding: vector, embeddingModel: 'local-hash-256', embeddingDimension: 256 }]);
      const stored = await store.upsertChunkEmbedding({
        id: randomUUID(), workspaceId, chunkId, embeddingModel: 'local-hash-256',
        embeddingMethod: 'local-hash', dimension: 256, embedding: vector,
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      });
      assert.equal(stored, true);
      const hits = await store.searchChunkEmbeddingsAnn({
        workspaceId, embeddingModel: 'local-hash-256', vector, limit: 5,
      });
      assert.equal(hits.length, 1);
      assert.equal(hits[0].chunkId, chunkId);
      assert.ok(Math.abs(hits[0].cosine - 1) < 1e-6);
      const crossTenant = await store.searchChunkEmbeddingsAnn({
        workspaceId: otherWorkspaceId, embeddingModel: 'local-hash-256', vector, limit: 5,
      });
      assert.equal(crossTenant.length, 0, 'ANN never crosses tenants');
    } finally {
      await store.disconnect();
    }
  });

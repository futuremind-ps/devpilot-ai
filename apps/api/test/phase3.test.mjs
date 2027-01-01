import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';

// Mock GitHub + GitLab servers (fixtures). Env must be set before app import
// is not required (clients read env per request), but set it up front anyway.
let mock, app, base, taskRef;
const GH_SECRET = 'test-webhook-secret';
const GL_SECRET = 'test-gitlab-secret';

function ghRepo(id, name) {
  return {
    id, name, full_name: `futuremind-ps/${name}`, owner: { login: 'futuremind-ps' },
    description: `${name} desc`, language: 'TypeScript', stargazers_count: 3, forks_count: 1,
    open_issues_count: 2, html_url: `https://github.com/futuremind-ps/${name}`,
    default_branch: 'main', private: false,
  };
}

before(async () => {
  mock = createServer((req, res) => {
    const url = new URL(req.url, 'http://mock');
    const json = (data) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
    const p = url.pathname;
    if (p === '/users/futuremind-ps/repos') return json([ghRepo(101, 'safar'), ghRepo(102, 'daftaros')]);
    if (p === '/users/ghost-owner/repos') { res.writeHead(404, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ message: 'Not Found' })); }
    if (p === '/repos/futuremind-ps/safar/branches') return json([{ name: 'main', commit: { sha: 'aaa111' }, protected: true }, { name: 'dev', commit: { sha: 'bbb222' }, protected: false }]);
    if (p === '/repos/futuremind-ps/safar/commits') return json([
      { sha: 'c1'.repeat(20), html_url: 'https://github.com/futuremind-ps/safar/commit/c1', commit: { message: `feat: booking flow DP-${taskRef}`, author: { name: 'Darj', date: '2027-01-01T00:00:00Z' } }, author: { login: 'futuremind-ps' } },
      { sha: 'c2'.repeat(20), html_url: 'https://github.com/futuremind-ps/safar/commit/c2', commit: { message: 'chore: deps', author: { name: 'Darj', date: '2026-12-31T00:00:00Z' } }, author: { login: 'futuremind-ps' } },
    ]);
    if (p === '/repos/futuremind-ps/safar/pulls') return json([
      { number: 7, title: 'Add vouchers', state: 'open', draft: false, merged_at: null, html_url: 'https://github.com/futuremind-ps/safar/pull/7', user: { login: 'futuremind-ps' }, head: { ref: 'feat/vouchers', sha: 'ddd444' }, base: { ref: 'main' }, created_at: '2027-01-01T00:00:00Z', updated_at: '2027-01-01T01:00:00Z' },
    ]);
    if (p === '/repos/futuremind-ps/safar/issues') return json([
      { number: 3, title: 'RTL bug', state: 'open', html_url: 'https://github.com/futuremind-ps/safar/issues/3', user: { login: 'someone' }, labels: [{ name: 'bug' }], created_at: '2027-01-01T00:00:00Z', updated_at: '2027-01-01T00:00:00Z' },
      { number: 7, title: 'Add vouchers', state: 'open', html_url: 'x', user: { login: 'futuremind-ps' }, labels: [], pull_request: { url: 'x' }, created_at: '2027-01-01T00:00:00Z', updated_at: '2027-01-01T00:00:00Z' },
    ]);
    if (p === '/repos/futuremind-ps/safar/releases') return json([{ id: 55, tag_name: 'v1.0.0', name: 'First', html_url: 'https://github.com/futuremind-ps/safar/releases/v1.0.0', published_at: '2027-01-01T00:00:00Z' }]);
    if (p === '/repos/futuremind-ps/safar/commits/main/check-runs') return json({ total_count: 1, check_runs: [{ id: 900, name: 'CI / test', status: 'completed', conclusion: 'success', head_sha: 'aaa111', html_url: 'https://github.com/futuremind-ps/safar/actions/1', started_at: '2027-01-01T00:00:00Z', completed_at: '2027-01-01T00:05:00Z' }] });
    // GitLab fixtures under /gl
    if (p === '/gl/users/gluser/projects') return json([{ id: 201, name: 'glproj', path_with_namespace: 'gluser/glproj', namespace: { path: 'gluser' }, description: 'gl', star_count: 1, forks_count: 0, open_issues_count: 0, web_url: 'https://gitlab.com/gluser/glproj', default_branch: 'main', visibility: 'public' }]);
    if (p.startsWith('/gl/projects/201/')) {
      if (p.endsWith('/repository/branches')) return json([{ name: 'main', commit: { id: 'eee555' }, protected: true }]);
      if (p.endsWith('/repository/commits')) return json([{ id: 'f1'.repeat(20), message: 'init', author_name: 'GL', web_url: 'https://gitlab.com/gluser/glproj/-/commit/f1', committed_date: '2027-01-01T00:00:00Z' }]);
      if (p.endsWith('/merge_requests')) return json([]);
      if (p.endsWith('/issues')) return json([]);
      if (p.endsWith('/releases')) return json([]);
      if (p.endsWith('/pipelines')) return json([{ id: 42, status: 'success', sha: 'eee555', web_url: 'https://gitlab.com/gluser/glproj/-/pipelines/42', created_at: '2027-01-01T00:00:00Z', updated_at: '2027-01-01T00:01:00Z' }]);
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: `mock: no fixture for ${p}` }));
  });
  await new Promise((r) => mock.listen(0, r));
  const mockBase = `http://127.0.0.1:${mock.address().port}`;
  process.env.GITHUB_API_BASE_URL = mockBase;
  process.env.GITLAB_API_BASE_URL = `${mockBase}/gl`;
  process.env.GITHUB_WEBHOOK_SECRET = GH_SECRET;
  process.env.GITLAB_WEBHOOK_SECRET = GL_SECRET;
  const { createApp } = await import('../dist/create-app.js');
  app = await createApp();
  await app.listen(0);
  base = `http://127.0.0.1:${app.getHttpServer().address().port}/api/v1`;
});
after(async () => { await app.close(); mock.close(); });

async function req(method, path, { token, body, headers } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(headers ?? {}) },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
const uniq = () => Math.random().toString(36).slice(2, 10);
async function makeUser(label) {
  const email = `${label}-${uniq()}@example.test`;
  const r = await req('POST', '/auth/register', { body: { name: label, email, password: 'correct-horse-battery' } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return { email, token: r.json.token, id: r.json.user.id };
}
async function setup() {
  const owner = await makeUser('owner');
  const viewer = await makeUser('viewer');
  const outsider = await makeUser('outsider');
  const ws = await req('POST', '/workspaces', { token: owner.token, body: { name: 'Phase3 Co' } });
  const wsId = ws.json.workspace.id;
  await req('POST', `/workspaces/${wsId}/members`, { token: owner.token, body: { email: viewer.email, role: 'viewer' } });
  const proj = await req('POST', '/projects', { token: owner.token, body: { workspaceId: wsId, name: 'Safar' } });
  return { owner, viewer, outsider, wsId, projectId: proj.json.project.id };
}
const ghWebhook = (event, delivery, payload, secret = GH_SECRET) => {
  const body = JSON.stringify(payload);
  const sig = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
  return req('POST', '/webhooks/github', { body, headers: { 'x-github-event': event, 'x-github-delivery': delivery, 'x-hub-signature-256': sig } });
};

test('github import by owner + sync + commit-task link + stats', async () => {
  const { owner, viewer, outsider, wsId, projectId } = await setup();
  const task = await req('POST', '/tasks', { token: owner.token, body: { projectId, title: 'Booking flow' } });
  taskRef = task.json.task.id.slice(0, 8);

  const ghost = await req('POST', `/workspaces/${wsId}/integrations/github/import`, { token: owner.token, body: { owner: 'ghost-owner' } });
  assert.equal(ghost.status, 404);
  const viewerImport = await req('POST', `/workspaces/${wsId}/integrations/github/import`, { token: viewer.token, body: { owner: 'futuremind-ps' } });
  assert.equal(viewerImport.status, 403); // viewer is read-only
  const outsiderImport = await req('POST', `/workspaces/${wsId}/integrations/github/import`, { token: outsider.token, body: { owner: 'futuremind-ps' } });
  assert.equal(outsiderImport.status, 404); // tenant isolation

  const imp = await req('POST', `/workspaces/${wsId}/integrations/github/import`, { token: owner.token, body: { owner: 'futuremind-ps', projectId } });
  assert.equal(imp.status, 201, JSON.stringify(imp.json));
  assert.equal(imp.json.imported, 2);
  const safar = imp.json.repositories.find((r) => r.name === 'safar');
  assert.equal(safar.projectId, projectId);
  assert.equal(safar.language, 'TypeScript');

  // Re-import is an upsert, not duplicates.
  const again = await req('POST', `/workspaces/${wsId}/integrations/github/import`, { token: owner.token, body: { owner: 'futuremind-ps' } });
  assert.equal(again.json.imported, 2);
  const list = await req('GET', `/repositories?workspaceId=${wsId}`, { token: owner.token });
  assert.equal(list.json.repositories.length, 2);
  const outsiderList = await req('GET', `/repositories?workspaceId=${wsId}`, { token: outsider.token });
  assert.equal(outsiderList.status, 404);

  const sync = await req('POST', `/repositories/${safar.id}/sync`, { token: owner.token });
  assert.equal(sync.status, 201, JSON.stringify(sync.json));
  assert.deepEqual(
    [sync.json.synced.branches, sync.json.synced.commits, sync.json.synced.pullRequests, sync.json.synced.issues, sync.json.synced.releases, sync.json.synced.checkRuns],
    [2, 2, 1, 1, 1, 1], // issues excludes the PR entry
  );
  assert.equal(sync.json.synced.linkedTasks, 1); // DP-<prefix> in commit message
  assert.equal(sync.json.repository.ciStatus, 'success');

  const detail = await req('GET', `/repositories/${safar.id}`, { token: viewer.token });
  assert.equal(detail.status, 200);
  assert.equal(detail.json.stats.openPullRequests, 1);
  assert.equal(detail.json.stats.openIssues, 1);
  const linked = detail.json.commits.find((c) => c.taskIds.length > 0);
  assert.deepEqual(linked.taskIds, [task.json.task.id]);
  const outsiderDetail = await req('GET', `/repositories/${safar.id}`, { token: outsider.token });
  assert.equal(outsiderDetail.status, 404);

  // Unlink + relink project, then delete the other repo.
  const unlink = await req('PATCH', `/repositories/${safar.id}`, { token: owner.token, body: { projectId: null } });
  assert.equal(unlink.json.repository.projectId, null);
  const daftaros = list.json.repositories.find((r) => r.name === 'daftaros');
  const del = await req('DELETE', `/repositories/${daftaros.id}`, { token: owner.token });
  assert.equal(del.json.deleted, true);
});

test('github webhook: signature, idempotency, push link, merged PR closes task', async () => {
  const { owner, wsId, projectId } = await setup();
  const imp = await req('POST', `/workspaces/${wsId}/integrations/github/import`, { token: owner.token, body: { owner: 'futuremind-ps', projectId } });
  const safar = imp.json.repositories.find((r) => r.name === 'safar');
  const task = await req('POST', '/tasks', { token: owner.token, body: { projectId, title: 'Ship vouchers' } });
  const ref = task.json.task.id.slice(0, 8);

  const badSig = await ghWebhook('ping', 'del-bad', { repository: { full_name: 'futuremind-ps/safar' } }, 'wrong-secret');
  assert.equal(badSig.status, 401);

  const push = {
    ref: 'refs/heads/main', after: 'fff666',
    repository: { full_name: 'futuremind-ps/safar' },
    commits: [{ id: 'e1'.repeat(20), message: `work on DP-${ref}`, url: 'https://github.com/x', timestamp: '2027-01-01T02:00:00Z', author: { name: 'Darj', username: 'futuremind-ps' } }],
  };
  const first = await ghWebhook('push', 'del-push-1', push);
  assert.equal(first.status, 201, JSON.stringify(first.json));
  assert.ok(first.json.processed >= 1); // same public repo may be imported by earlier test workspace too
  const redelivery = await ghWebhook('push', 'del-push-1', push);
  assert.equal(redelivery.json.duplicate, true);
  assert.equal(redelivery.json.processed, 0);

  let detail = await req('GET', `/repositories/${safar.id}`, { token: owner.token });
  assert.equal(detail.json.commits.length, 1); // not duplicated by redelivery
  assert.deepEqual(detail.json.commits[0].taskIds, [task.json.task.id]);

  const merged = {
    action: 'closed', repository: { full_name: 'futuremind-ps/safar' },
    pull_request: {
      number: 9, title: `Vouchers DP-${ref}`, body: '', state: 'closed', merged_at: '2027-01-01T03:00:00Z',
      html_url: 'https://github.com/futuremind-ps/safar/pull/9', user: { login: 'futuremind-ps' },
      head: { ref: 'feat/vouchers', sha: 'ddd444' }, base: { ref: 'main' },
      created_at: '2027-01-01T00:00:00Z', updated_at: '2027-01-01T03:00:00Z',
    },
  };
  const prHook = await ghWebhook('pull_request', 'del-pr-1', merged);
  assert.ok(prHook.json.processed >= 1);
  const taskAfter = await req('GET', `/tasks/${task.json.task.id}`, { token: owner.token });
  assert.equal(taskAfter.json.task.status, 'done');

  const unknownRepo = await ghWebhook('ping', 'del-ping-unknown', { repository: { full_name: 'nobody/nothing' } });
  assert.equal(unknownRepo.json.ignored, true);
});

test('gitlab import + sync + webhook token verification', async () => {
  const { owner, wsId } = await setup();
  const imp = await req('POST', `/workspaces/${wsId}/integrations/gitlab/import`, { token: owner.token, body: { owner: 'gluser' } });
  assert.equal(imp.status, 201, JSON.stringify(imp.json));
  assert.equal(imp.json.imported, 1);
  const repo = imp.json.repositories[0];
  const sync = await req('POST', `/repositories/${repo.id}/sync`, { token: owner.token });
  assert.equal(sync.status, 201, JSON.stringify(sync.json));
  assert.equal(sync.json.repository.ciStatus, 'success'); // from pipeline
  assert.equal(sync.json.synced.commits, 1);

  const payload = JSON.stringify({ object_kind: 'push', project: { path_with_namespace: 'gluser/glproj' }, commits: [{ id: 'a1'.repeat(20), message: 'gl work', url: 'https://gitlab.com/x', timestamp: '2027-01-01T04:00:00Z', author: { name: 'GL' } }] });
  const bad = await req('POST', '/webhooks/gitlab', { body: payload, headers: { 'x-gitlab-token': 'nope', 'x-gitlab-event': 'Push Hook', 'x-gitlab-event-uuid': 'gl-del-1' } });
  assert.equal(bad.status, 401);
  const ok = await req('POST', '/webhooks/gitlab', { body: payload, headers: { 'x-gitlab-token': GL_SECRET, 'x-gitlab-event': 'Push Hook', 'x-gitlab-event-uuid': 'gl-del-1' } });
  assert.equal(ok.json.processed, 1);
  const dup = await req('POST', '/webhooks/gitlab', { body: payload, headers: { 'x-gitlab-token': GL_SECRET, 'x-gitlab-event': 'Push Hook', 'x-gitlab-event-uuid': 'gl-del-1' } });
  assert.equal(dup.json.duplicate, true);
});

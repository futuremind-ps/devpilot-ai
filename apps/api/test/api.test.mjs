import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../dist/create-app.js';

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
async function makeUser(label) {
  const email = `${label}-${uniq()}@example.test`;
  const r = await req('POST', '/auth/register', { body: { name: label, email, password: 'correct-horse-battery' } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return { email, token: r.json.token, id: r.json.user.id };
}

test('health is public and honest about dev store', async () => {
  const r = await req('GET', '/health');
  assert.equal(r.status, 200);
  assert.equal(r.json.status, 'ok');
  assert.equal(r.json.store, 'in-memory-dev');
});

test('auth: register, duplicate email, login, wrong password, me, no token', async () => {
  const a = await makeUser('alice');
  const dup = await req('POST', '/auth/register', { body: { name: 'x', email: a.email, password: 'correct-horse-battery' } });
  assert.equal(dup.status, 409);
  const weak = await req('POST', '/auth/register', { body: { name: 'x', email: `w-${uniq()}@example.test`, password: 'short' } });
  assert.equal(weak.status, 400);
  const bad = await req('POST', '/auth/login', { body: { email: a.email, password: 'wrong-password-1' } });
  assert.equal(bad.status, 401);
  const ghost = await req('POST', '/auth/login', { body: { email: `ghost-${uniq()}@example.test`, password: 'wrong-password-1' } });
  assert.equal(ghost.status, 401);
  assert.equal(ghost.json.error.code, bad.json.error.code); // no enumeration
  const ok = await req('POST', '/auth/login', { body: { email: a.email, password: 'correct-horse-battery' } });
  assert.equal(ok.status, 201);
  const me = await req('GET', '/auth/me', { token: ok.json.token });
  assert.equal(me.json.user.email, a.email);
  assert.equal((await req('GET', '/auth/me')).status, 401);
  assert.equal((await req('GET', '/auth/me', { token: ok.json.token + 'tamper' })).status, 401);
});

test('tenant isolation: company B cannot read/patch/delete company A data by ID tampering', async () => {
  const a = await makeUser('owner-a');
  const b = await makeUser('outsider-b');
  const ws = await req('POST', '/workspaces', { token: a.token, body: { name: 'Acme A' } });
  assert.equal(ws.status, 201);
  const wsId = ws.json.workspace.id;
  const proj = await req('POST', '/projects', { token: a.token, body: { workspaceId: wsId, name: 'Secret Project' } });
  assert.equal(proj.status, 201);
  const projId = proj.json.project.id;
  const task = await req('POST', '/tasks', { token: a.token, body: { projectId: projId, title: 'Secret task' } });
  assert.equal(task.status, 201);
  const taskId = task.json.task.id;

  for (const [method, path, body] of [
    ['GET', `/workspaces/${wsId}`],
    ['GET', `/projects?workspaceId=${wsId}`],
    ['GET', `/projects/${projId}`],
    ['PATCH', `/projects/${projId}`, { name: 'hacked' }],
    ['DELETE', `/projects/${projId}`],
    ['GET', `/tasks?workspaceId=${wsId}`],
    ['GET', `/tasks?projectId=${projId}`],
    ['PATCH', `/tasks/${taskId}`, { status: 'done' }],
    ['DELETE', `/tasks/${taskId}`],
    ['GET', `/dashboard/summary?workspaceId=${wsId}`],
    ['POST', '/projects', { workspaceId: wsId, name: 'injected' }],
    ['POST', '/tasks', { projectId: projId, title: 'injected' }],
  ]) {
    const r = await req(method, path, { token: b.token, body });
    assert.equal(r.status, 404, `${method} ${path} expected 404 got ${r.status}`);
    assert.ok(!JSON.stringify(r.json).includes('Secret'), `${method} ${path} leaked data`);
  }
  // A's data untouched
  const still = await req('GET', `/projects/${projId}`, { token: a.token });
  assert.equal(still.json.project.name, 'Secret Project');
});

test('RBAC: viewer is read-only, member can write but not delete project/manage members', async () => {
  const owner = await makeUser('rbac-owner');
  const viewer = await makeUser('rbac-viewer');
  const member = await makeUser('rbac-member');
  const ws = await req('POST', '/workspaces', { token: owner.token, body: { name: 'RBAC Co' } });
  const wsId = ws.json.workspace.id;
  assert.equal((await req('POST', `/workspaces/${wsId}/members`, { token: owner.token, body: { email: viewer.email, role: 'viewer' } })).status, 201);
  assert.equal((await req('POST', `/workspaces/${wsId}/members`, { token: owner.token, body: { email: member.email, role: 'member' } })).status, 201);

  const proj = await req('POST', '/projects', { token: member.token, body: { workspaceId: wsId, name: 'Member project' } });
  assert.equal(proj.status, 201);
  const projId = proj.json.project.id;

  assert.equal((await req('GET', `/projects?workspaceId=${wsId}`, { token: viewer.token })).status, 200);
  assert.equal((await req('POST', '/projects', { token: viewer.token, body: { workspaceId: wsId, name: 'nope' } })).status, 403);
  assert.equal((await req('POST', '/tasks', { token: viewer.token, body: { projectId: projId, title: 'nope' } })).status, 403);
  assert.equal((await req('DELETE', `/projects/${projId}`, { token: member.token })).status, 403);
  assert.equal((await req('POST', `/workspaces/${wsId}/members`, { token: member.token, body: { email: viewer.email, role: 'admin' } })).status, 403);
  assert.equal((await req('DELETE', `/projects/${projId}`, { token: owner.token })).status, 200);
});

test('projects/tasks CRUD + dashboard summary + validation', async () => {
  const u = await makeUser('crud');
  const ws = await req('POST', '/workspaces', { token: u.token, body: { name: 'CRUD Co' } });
  const wsId = ws.json.workspace.id;
  assert.equal((await req('POST', '/projects', { token: u.token, body: { workspaceId: wsId } })).status, 400);
  const proj = await req('POST', '/projects', { token: u.token, body: { workspaceId: wsId, name: 'P1', description: 'd' } });
  const projId = proj.json.project.id;
  const patched = await req('PATCH', `/projects/${projId}`, { token: u.token, body: { status: 'completed' } });
  assert.equal(patched.json.project.status, 'completed');
  assert.equal((await req('PATCH', `/projects/${projId}`, { token: u.token, body: { status: 'bogus' } })).status, 400);

  const t1 = await req('POST', '/tasks', { token: u.token, body: { projectId: projId, title: 'T1', priority: 'high' } });
  const t2 = await req('POST', '/tasks', { token: u.token, body: { projectId: projId, title: 'T2' } });
  assert.equal(t1.status, 201); assert.equal(t2.status, 201);
  const done = await req('PATCH', `/tasks/${t1.json.task.id}`, { token: u.token, body: { status: 'done' } });
  assert.equal(done.json.task.status, 'done');
  const list = await req('GET', `/tasks?projectId=${projId}`, { token: u.token });
  assert.equal(list.json.tasks.length, 2);
  const summary = await req('GET', `/dashboard/summary?workspaceId=${wsId}`, { token: u.token });
  assert.equal(summary.json.summary.projects.total, 1);
  assert.equal(summary.json.summary.tasks.done, 1);
  assert.equal(summary.json.summary.tasks.open, 1);
  assert.equal((await req('DELETE', `/tasks/${t2.json.task.id}`, { token: u.token })).status, 200);
  assert.equal((await req('GET', `/tasks?projectId=${projId}`, { token: u.token })).json.tasks.length, 1);
});

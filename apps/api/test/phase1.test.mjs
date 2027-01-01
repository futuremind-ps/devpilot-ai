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
  assert.ok(r.json.refreshToken, 'register issues a refresh token');
  return { email, token: r.json.token, refreshToken: r.json.refreshToken, id: r.json.user.id };
}

test('refresh rotation: new pair issued, old token reuse revokes the family', async () => {
  const u = await makeUser('rotator');
  const r1 = await req('POST', '/auth/refresh', { body: { refreshToken: u.refreshToken } });
  assert.equal(r1.status, 201, JSON.stringify(r1.json));
  assert.ok(r1.json.token && r1.json.refreshToken && r1.json.refreshToken !== u.refreshToken);
  assert.equal((await req('GET', '/auth/me', { token: r1.json.token })).status, 200);
  // Reuse of the rotated token => theft detection, family revoked.
  const reuse = await req('POST', '/auth/refresh', { body: { refreshToken: u.refreshToken } });
  assert.equal(reuse.status, 401);
  assert.equal(reuse.json.error.code, 'refresh_token_reused');
  const after = await req('POST', '/auth/refresh', { body: { refreshToken: r1.json.refreshToken } });
  assert.equal(after.status, 401, 'newest token in family must also be revoked after reuse');
  assert.equal((await req('POST', '/auth/refresh', { body: { refreshToken: 'bogus' } })).status, 401);
  assert.equal((await req('POST', '/auth/refresh', { body: {} })).status, 400);
});

test('logout revokes one session; logout-all revokes every session', async () => {
  const u = await makeUser('logger');
  const login = await req('POST', '/auth/login', { body: { email: u.email, password: 'correct-horse-battery' } });
  assert.equal(login.status, 201);
  assert.equal((await req('POST', '/auth/logout', { body: { refreshToken: u.refreshToken } })).status, 201);
  assert.equal((await req('POST', '/auth/refresh', { body: { refreshToken: u.refreshToken } })).status, 401);
  const all = await req('POST', '/auth/logout-all', { token: login.json.token });
  assert.equal(all.status, 201);
  assert.ok(all.json.revokedSessions >= 1);
  assert.equal((await req('POST', '/auth/refresh', { body: { refreshToken: login.json.refreshToken } })).status, 401);
});

test('invitations: create, wrong-email rejected, accept joins workspace, revoke blocks accept', async () => {
  const owner = await makeUser('inviter');
  const ws = await req('POST', '/workspaces', { token: owner.token, body: { name: 'Invite Co' } });
  const wsId = ws.json.workspace.id;
  const inviteeEmail = `invitee-${uniq()}@example.test`;
  const inv = await req('POST', `/workspaces/${wsId}/invitations`, { token: owner.token, body: { email: inviteeEmail, role: 'member' } });
  assert.equal(inv.status, 201, JSON.stringify(inv.json));
  assert.ok(inv.json.inviteToken);
  assert.equal(inv.json.invitation.status, 'pending');
  // List never exposes token hashes.
  const list = await req('GET', `/workspaces/${wsId}/invitations`, { token: owner.token });
  assert.equal(list.json.invitations.length, 1);
  assert.ok(!JSON.stringify(list.json).includes('tokenHash'));
  // Outsider cannot list invitations (tenant isolation).
  const outsider = await makeUser('outsider');
  assert.equal((await req('GET', `/workspaces/${wsId}/invitations`, { token: outsider.token })).status, 404);
  // Wrong email cannot accept.
  assert.equal((await req('POST', '/invitations/accept', { token: outsider.token, body: { token: inv.json.inviteToken } })).status, 403);
  // Right email registers and accepts.
  const reg = await req('POST', '/auth/register', { body: { name: 'Invitee', email: inviteeEmail, password: 'correct-horse-battery' } });
  const acc = await req('POST', '/invitations/accept', { token: reg.json.token, body: { token: inv.json.inviteToken } });
  assert.equal(acc.status, 201, JSON.stringify(acc.json));
  assert.equal(acc.json.role, 'member');
  const mine = await req('GET', '/workspaces', { token: reg.json.token });
  assert.ok(mine.json.workspaces.some((w) => w.id === wsId));
  // Double-accept rejected.
  assert.equal((await req('POST', '/invitations/accept', { token: reg.json.token, body: { token: inv.json.inviteToken } })).status, 409);
  // Revoked invitation cannot be accepted.
  const email2 = `revoked-${uniq()}@example.test`;
  const inv2 = await req('POST', `/workspaces/${wsId}/invitations`, { token: owner.token, body: { email: email2 } });
  assert.equal((await req('DELETE', `/workspaces/${wsId}/invitations/${inv2.json.invitation.id}`, { token: owner.token })).status, 200);
  const reg2 = await req('POST', '/auth/register', { body: { name: 'Revoked', email: email2, password: 'correct-horse-battery' } });
  assert.equal((await req('POST', '/invitations/accept', { token: reg2.json.token, body: { token: inv2.json.inviteToken } })).status, 409);
});

test('audit log records sensitive events and is admin-only + tenant-isolated', async () => {
  const owner = await makeUser('auditor');
  const ws = await req('POST', '/workspaces', { token: owner.token, body: { name: 'Audit Co' } });
  const wsId = ws.json.workspace.id;
  const proj = await req('POST', '/projects', { token: owner.token, body: { workspaceId: wsId, name: 'Audited' } });
  await req('DELETE', `/projects/${proj.json.project.id}`, { token: owner.token });
  const audit = await req('GET', `/audit?workspaceId=${wsId}`, { token: owner.token });
  assert.equal(audit.status, 200);
  const actions = audit.json.audit.map((a) => a.action);
  assert.ok(actions.includes('workspace.create') && actions.includes('project.create') && actions.includes('project.delete'), actions.join(','));
  const outsider = await makeUser('audit-outsider');
  assert.equal((await req('GET', `/audit?workspaceId=${wsId}`, { token: outsider.token })).status, 404);
});

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createApp } from '../dist/create-app.js';

// Phase 9 close: DELETE /auth/me account deletion + tenant-context binding.
//
// RLS_REQUIRE_CONTEXT=1 is set for the whole file: on the in-memory store it
// must have NO effect (the context is only read by PrismaStore), so the
// basic register -> workspace -> project -> task (by-id) -> dashboard flow
// and account deletion all keep working. On Postgres it turns the bypass
// fallback into default-deny; the service now binds tenant context after
// the membership check (requirePermission) and explicit system context for
// pre-auth/by-id-discovery/admin paths — see docs/phase9-rls.md. Real-DB
// RLS behaviour is covered by phase9-rls.test.mjs (env-gated).
process.env.RLS_REQUIRE_CONTEXT = '1';
delete process.env.EMAIL_PROVIDER;
delete process.env.SMTP_HOST;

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
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
const uniq = () => Math.random().toString(36).slice(2, 10);
const PW = 'correct-horse-battery';
async function makeUser(label) {
  const email = `${label}-${uniq()}@example.test`;
  const r = await req('POST', '/auth/register', { body: { name: label, email, password: PW } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return { email, token: r.json.token, refreshToken: r.json.refreshToken, id: r.json.user.id };
}
async function makeWorkspace(user, name) {
  const r = await req('POST', '/workspaces', { token: user.token, body: { name } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.workspace.id;
}
// Independent TOTP (RFC 6238), same approach as phase9-auth.test.mjs.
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

test('RLS_REQUIRE_CONTEXT=1 does not break the basic flow on in-memory (no-op there)', async () => {
  const u = await makeUser('rlsflow');
  const wsId = await makeWorkspace(u, 'RLS Flow Co');
  const proj = await req('POST', '/projects', { token: u.token, body: { workspaceId: wsId, name: 'P' } });
  assert.equal(proj.status, 201, JSON.stringify(proj.json));
  const task = await req('POST', '/tasks', { token: u.token, body: { projectId: proj.json.project.id, title: 'T' } });
  assert.equal(task.status, 201, JSON.stringify(task.json));
  // by-id paths (tenant context bound after membership check in service)
  assert.equal((await req('GET', `/projects/${proj.json.project.id}`, { token: u.token })).status, 200);
  assert.equal((await req('PATCH', `/tasks/${task.json.task.id}`, { token: u.token, body: { status: 'done' } })).status, 200);
  assert.equal((await req('GET', `/dashboard/summary?workspaceId=${wsId}`, { token: u.token })).status, 200);
  assert.equal((await req('GET', '/workspaces', { token: u.token })).status, 200);
  // cross-tenant by-id still 404
  const other = await makeUser('rlsoutsider');
  assert.equal((await req('GET', `/tasks/${task.json.task.id}`, { token: other.token })).status, 404);
});

test('delete account: unauthenticated 401, missing password 400, wrong password 401, account intact', async () => {
  const u = await makeUser('guard');
  assert.equal((await req('DELETE', '/auth/me', { body: { password: PW } })).status, 401);
  const missing = await req('DELETE', '/auth/me', { token: u.token, body: {} });
  assert.equal(missing.status, 400);
  const wrong = await req('DELETE', '/auth/me', { token: u.token, body: { password: 'wrong-password-1' } });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.json.error.code, 'invalid_credentials');
  const me = await req('GET', '/auth/me', { token: u.token });
  assert.equal(me.status, 200);
  assert.equal(me.json.user.email, u.email);
});

test('delete account: sole-member workspace deleted, shared membership removed, sessions/devices gone, email freed', async () => {
  const owner = await makeUser('shared-owner');
  const deleter = await makeUser('deleter');
  const sharedWs = await makeWorkspace(owner, 'Shared Co');
  const add = await req('POST', `/workspaces/${sharedWs}/members`, {
    token: owner.token, body: { email: deleter.email, role: 'admin' },
  });
  assert.equal(add.status, 201, JSON.stringify(add.json));
  const soloWs = await makeWorkspace(deleter, 'Solo Co');
  const soloProj = await req('POST', '/projects', { token: deleter.token, body: { workspaceId: soloWs, name: 'Solo P' } });
  assert.equal(soloProj.status, 201);
  // Shared task assigned to the deleter -> must be unassigned, not deleted.
  const sharedProj = await req('POST', '/projects', { token: owner.token, body: { workspaceId: sharedWs, name: 'Shared P' } });
  const sharedTask = await req('POST', '/tasks', {
    token: owner.token,
    body: { projectId: sharedProj.json.project.id, title: 'Assigned', assigneeId: deleter.id },
  });
  assert.equal(sharedTask.status, 201, JSON.stringify(sharedTask.json));
  // Push device + second session for the deleter.
  const device = await req('POST', '/devices', {
    token: deleter.token,
    body: { token: `ExponentPushToken[${uniq()}${uniq()}]`, platform: 'ios' },
  });
  assert.equal(device.status, 201, JSON.stringify(device.json));
  const login2 = await req('POST', '/auth/login', { body: { email: deleter.email, password: PW } });
  assert.equal(login2.status, 201);

  const del = await req('DELETE', '/auth/me', { token: deleter.token, body: { password: PW } });
  assert.equal(del.status, 200, JSON.stringify(del.json));
  assert.equal(del.json.deleted, true);
  assert.equal(del.json.deletedWorkspaces, 1);
  assert.equal(del.json.removedMemberships, 1);
  assert.equal(del.json.deletedDevices, 1);
  assert.ok(del.json.revokedSessions >= 2);

  // Immediate effect: access token, refresh token and login all dead.
  assert.equal((await req('GET', '/auth/me', { token: deleter.token })).status, 401);
  assert.equal((await req('GET', '/auth/me', { token: login2.json.token })).status, 401);
  const refresh = await req('POST', '/auth/refresh', { body: { refreshToken: deleter.refreshToken } });
  assert.equal(refresh.status, 401);
  const relogin = await req('POST', '/auth/login', { body: { email: deleter.email, password: PW } });
  assert.equal(relogin.status, 401);

  // Email freed for a fresh registration (new account, no old data).
  const reborn = await req('POST', '/auth/register', { body: { name: 'reborn', email: deleter.email, password: PW } });
  assert.equal(reborn.status, 201, JSON.stringify(reborn.json));
  assert.notEqual(reborn.json.user.id, deleter.id);
  const rebornWs = await req('GET', '/workspaces', { token: reborn.json.token });
  assert.equal(rebornWs.json.workspaces.length, 0);

  // Shared workspace intact for the owner; deleter membership gone;
  // task unassigned; audit row visible to workspace admins, no email in it.
  const wsView = await req('GET', `/workspaces/${sharedWs}`, { token: owner.token });
  assert.equal(wsView.status, 200);
  assert.ok(!wsView.json.members.some((m) => m.userId === deleter.id));
  const taskView = await req('GET', `/tasks/${sharedTask.json.task.id}`, { token: owner.token });
  assert.equal(taskView.status, 200);
  assert.equal(taskView.json.task.assigneeId, null);
  const audit = await req('GET', `/audit?workspaceId=${sharedWs}`, { token: owner.token });
  assert.equal(audit.status, 200, JSON.stringify(audit.json));
  const row = audit.json.audit.find((a) => a.action === 'member.account_deleted');
  assert.ok(row, 'member.account_deleted audit row written before deletion');
  assert.ok(!JSON.stringify(audit.json).includes(deleter.email), 'audit must not retain the deleted email');
  // Solo workspace is gone for everyone.
  assert.equal((await req('GET', `/workspaces/${soloWs}`, { token: owner.token })).status, 404);
});

test('delete account: sole owner with other members -> 409 until another owner exists, then ownership transfers', async () => {
  const owner = await makeUser('sole-owner');
  const member = await makeUser('team-member');
  const wsId = await makeWorkspace(owner, 'Blocked Co');
  const add = await req('POST', `/workspaces/${wsId}/members`, {
    token: owner.token, body: { email: member.email, role: 'member' },
  });
  assert.equal(add.status, 201);

  const blocked = await req('DELETE', '/auth/me', { token: owner.token, body: { password: PW } });
  assert.equal(blocked.status, 409, JSON.stringify(blocked.json));
  assert.equal(blocked.json.error.code, 'account_deletion_blocked_sole_owner');
  assert.match(blocked.json.error.message, /Blocked Co/);
  // Nothing was deleted.
  assert.equal((await req('GET', '/auth/me', { token: owner.token })).status, 200);
  assert.equal((await req('GET', `/workspaces/${wsId}`, { token: member.token })).status, 200);

  // Unblock: promote the member to owner, then deletion transfers ownerId.
  const promote = await req('POST', `/workspaces/${wsId}/members`, {
    token: owner.token, body: { email: member.email, role: 'owner' },
  });
  assert.equal(promote.status, 201, JSON.stringify(promote.json));
  const del = await req('DELETE', '/auth/me', { token: owner.token, body: { password: PW } });
  assert.equal(del.status, 200, JSON.stringify(del.json));
  assert.equal(del.json.transferredWorkspaces, 1);
  assert.equal(del.json.deletedWorkspaces, 0);

  const wsView = await req('GET', `/workspaces/${wsId}`, { token: member.token });
  assert.equal(wsView.status, 200);
  assert.equal(wsView.json.workspace.ownerId, member.id);
  assert.ok(!wsView.json.members.some((m) => m.userId === owner.id));
  // The other account is untouched.
  assert.equal((await req('GET', '/auth/me', { token: member.token })).status, 200);
});

test('delete account: MFA enabled requires a valid code in addition to password', async () => {
  const u = await makeUser('mfa-deleter');
  const setup = await req('POST', '/auth/mfa/totp/setup', { token: u.token, body: {} });
  assert.equal(setup.status, 201, JSON.stringify(setup.json));
  const confirm = await req('POST', '/auth/mfa/totp/confirm', {
    token: u.token, body: { code: totp(setup.json.secret) },
  });
  assert.equal(confirm.status, 201, JSON.stringify(confirm.json));

  const noCode = await req('DELETE', '/auth/me', { token: u.token, body: { password: PW } });
  assert.equal(noCode.status, 401);
  assert.equal(noCode.json.error.code, 'invalid_mfa_code');
  const badCode = await req('DELETE', '/auth/me', { token: u.token, body: { password: PW, mfaCode: '000000' } });
  assert.equal(badCode.status, 401);
  assert.equal((await req('GET', '/auth/me', { token: u.token })).status, 200);

  const del = await req('DELETE', '/auth/me', {
    token: u.token, body: { password: PW, mfaCode: totp(setup.json.secret) },
  });
  assert.equal(del.status, 200, JSON.stringify(del.json));
  assert.equal((await req('GET', '/auth/me', { token: u.token })).status, 401);
  // Login impossible even with password + MFA.
  const relogin = await req('POST', '/auth/login', {
    body: { email: u.email, password: PW, totpCode: totp(setup.json.secret) },
  });
  assert.equal(relogin.status, 401);
});

// Phase 9 P0: PostgreSQL Row-Level Security integration tests.
//
// These run against a REAL Postgres with all migrations applied
// (incl. 20270101021000_phase9_rls) and the API connecting as the
// non-owner `devpilot_app` role. They are skipped — loudly, with the
// reason in the test name — when no database is configured, so the
// default `npm test` (in-memory store) stays green in local CI.
//
// Run for real:
//   PHASE9_RLS_ADMIN_URL=postgresql://<owner>:<pw>@127.0.0.1:55432/devpilot_p9 \
//   PHASE9_RLS_APP_URL=postgresql://devpilot_app:<pw>@127.0.0.1:55432/devpilot_p9 \
//   node --test apps/api/test/phase9-rls.test.mjs
// (after `prisma migrate deploy` as owner + ALTER ROLE devpilot_app LOGIN
// PASSWORD ...; see docs/phase9-rls.md)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { PrismaClient } from '@prisma/client';

const ADMIN_URL = process.env.PHASE9_RLS_ADMIN_URL;
const APP_URL = process.env.PHASE9_RLS_APP_URL;
const SKIP = !ADMIN_URL || !APP_URL
  ? 'skipped: PHASE9_RLS_ADMIN_URL/PHASE9_RLS_APP_URL not set (no Postgres for RLS integration test; see docs/phase9-rls.md)'
  : false;

const sfx = Math.random().toString(36).slice(2, 10);
const U = { a: `rls_u_a_${sfx}`, b: `rls_u_b_${sfx}` };
const WS = { a: `rls_ws_a_${sfx}`, b: `rls_ws_b_${sfx}` };
const P = { a: `rls_p_a_${sfx}`, b: `rls_p_b_${sfx}` };
const now = new Date().toISOString();

let admin; // owner/superuser: seed + cleanup only, never the subject
let app;   // devpilot_app: the role RLS must constrain
let store; // PrismaStore bound to APP_URL
let runWithTenantContext;
let apiApp; let base;

async function rawAs(ctx, sql, ...params) {
  // One transaction = one connection: set_config(is_local=true) then query.
  const [, rows] = await app.$transaction([
    app.$executeRaw`SELECT set_config('app.workspace_id', ${ctx.workspaceId ?? ''}, true),
                          set_config('app.user_id', ${ctx.userId ?? ''}, true),
                          set_config('app.bypass_rls', ${ctx.bypass ? 'on' : 'off'}, true)`,
    app.$queryRawUnsafe(sql, ...params),
  ]);
  return rows;
}
const ids = (rows) => rows.map((r) => r.id).sort();

before(async () => {
  if (SKIP) return;
  admin = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
  app = new PrismaClient({ datasources: { db: { url: APP_URL } } });
  // Fail fast (not skip) when env is set but DB/role/migrations are wrong.
  const [{ current_user: who }] = await app.$queryRaw`SELECT current_user`;
  assert.equal(who, 'devpilot_app', `app URL must connect as devpilot_app, got ${who}`);
  const [{ n }] = await admin.$queryRaw`
    SELECT count(*)::int AS n FROM pg_class c
    JOIN pg_namespace ns ON ns.oid = c.relnamespace
    WHERE ns.nspname = 'public' AND c.relkind = 'r'
      AND c.relrowsecurity AND c.relforcerowsecurity`;
  assert.ok(n >= 77, `expected >=77 RLS+FORCE tables, got ${n} (migrations applied?)`);

  for (const [id, email] of [[U.a, `rls-a-${sfx}@example.test`], [U.b, `rls-b-${sfx}@example.test`]]) {
    await admin.$executeRawUnsafe(
      'INSERT INTO "User"(id,email,name,"createdAt","updatedAt") VALUES($1,$2,$3,now(),now())', id, email, id);
  }
  for (const [ws, owner] of [[WS.a, U.a], [WS.b, U.b]]) {
    await admin.$executeRawUnsafe(
      'INSERT INTO "Workspace"(id,name,slug,"ownerId",settings,"createdAt","updatedAt") VALUES($1,$2,$3,$4,\'{}\',now(),now())',
      ws, ws, ws, owner);
    await admin.$executeRawUnsafe(
      'INSERT INTO "WorkspaceMember"(id,"workspaceId","userId",role,"createdAt","updatedAt") VALUES($1,$2,$3,\'OWNER\',now(),now())',
      `rls_m_${ws}`, ws, owner);
  }
  for (const [p, ws] of [[P.a, WS.a], [P.b, WS.b]]) {
    await admin.$executeRawUnsafe(
      'INSERT INTO "Project"(id,"workspaceId",name,key,"createdAt","updatedAt") VALUES($1,$2,$3,$4,now(),now())',
      p, ws, `Secret ${p}`, `K${p.slice(-6)}`);
  }

  const mod = await import('../dist/prisma-store.js');
  runWithTenantContext = mod.runWithTenantContext;
  store = new mod.PrismaStore(APP_URL);
});

after(async () => {
  if (SKIP) return;
  if (apiApp) await apiApp.close().catch(() => {});
  if (store) await store.disconnect().catch(() => {});
  // Remove everything this run created (seed + API-registered users).
  await admin.$executeRawUnsafe('DELETE FROM "Workspace" WHERE id = ANY($1)', [WS.a, WS.b]).catch(() => {});
  await admin.$executeRawUnsafe(
    'DELETE FROM "Workspace" WHERE "ownerId" IN (SELECT id FROM "User" WHERE email LIKE $1)', `rls-api-%-${sfx}@example.test`).catch(() => {});
  await admin.$executeRawUnsafe('DELETE FROM "User" WHERE email LIKE $1', `%${sfx}@example.test`).catch(() => {});
  await admin.$disconnect();
  await app.$disconnect();
});

test('direct SQL as devpilot_app: no context sees nothing, tenant context sees only its tenant', { skip: SKIP }, async () => {
  assert.deepEqual(ids(await rawAs({}, 'SELECT id FROM "Project" WHERE id = ANY($1)', [P.a, P.b])), []);
  assert.deepEqual(ids(await rawAs({ workspaceId: WS.a }, 'SELECT id FROM "Project" WHERE id = ANY($1)', [P.a, P.b])), [P.a]);
  assert.deepEqual(ids(await rawAs({ workspaceId: WS.b }, 'SELECT id FROM "Project" WHERE id = ANY($1)', [P.a, P.b])), [P.b]);
  // Personal table: user context only.
  assert.deepEqual(ids(await rawAs({ userId: U.a }, 'SELECT id FROM "User" WHERE id = ANY($1)', [U.a, U.b])), [U.a]);
  assert.deepEqual(ids(await rawAs({}, 'SELECT id FROM "User" WHERE id = ANY($1)', [U.a, U.b])), []);
  // Bypass lane is explicit and total (trusted system ops only).
  assert.deepEqual(ids(await rawAs({ bypass: true }, 'SELECT id FROM "Project" WHERE id = ANY($1)', [P.a, P.b])), [P.a, P.b].sort());
});

test('direct SQL cross-tenant write attempts are blocked by RLS', { skip: SKIP }, async () => {
  const ctxA = { workspaceId: WS.a, userId: U.a };
  await assert.rejects(
    rawAs(ctxA, 'INSERT INTO "Project"(id,"workspaceId",name,key,"createdAt","updatedAt") VALUES($1,$2,\'injected\',\'INJ\',now(),now())', `rls_p_x_${sfx}`, WS.b),
    /row-level security/i);
  const upd = await rawAs(ctxA, 'UPDATE "Project" SET name = \'hacked\' WHERE id = $1 RETURNING id', P.b);
  assert.deepEqual(upd, []);
  const del = await rawAs(ctxA, 'DELETE FROM "Project" WHERE id = $1 RETURNING id', P.b);
  assert.deepEqual(del, []);
  // Moving own row into the other tenant is also a WITH CHECK violation.
  await assert.rejects(
    rawAs(ctxA, 'UPDATE "Project" SET "workspaceId" = $1 WHERE id = $2 RETURNING id', WS.b, P.a),
    /row-level security/i);
  const [{ name }] = await rawAs({ bypass: true }, 'SELECT name FROM "Project" WHERE id = $1', P.b);
  assert.equal(name, `Secret ${P.b}`);
});

test('app role has DML only: no DDL, no migration history, not owner/superuser', { skip: SKIP }, async () => {
  const [role] = await admin.$queryRaw`
    SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'devpilot_app'`;
  assert.equal(role.rolsuper, false);
  assert.equal(role.rolbypassrls, false);
  await assert.rejects(rawAs({ bypass: true }, 'SELECT * FROM _prisma_migrations'), /permission denied/i);
  await assert.rejects(app.$executeRawUnsafe(`CREATE TABLE rls_evil_${sfx}(x int)`), /permission denied/i);
});

test('PrismaStore: auto-bound list paths + explicit tenant context isolate reads/writes', { skip: SKIP }, async () => {
  // Auto-bind from workspaceId argument (no ALS context set by caller).
  const listed = await store.listProjects(WS.a);
  assert.deepEqual(listed.map((p) => p.id), [P.a]);
  // Explicit context: by-id read of the other tenant returns undefined
  // (the service turns that into the required 404).
  const cross = await runWithTenantContext({ workspaceId: WS.a, userId: U.a }, () => store.findProject(P.b));
  assert.equal(cross, undefined);
  const own = await runWithTenantContext({ workspaceId: WS.a, userId: U.a }, () => store.findProject(P.a));
  assert.equal(own.id, P.a);
  // Explicit context: cross-tenant create is rejected by WITH CHECK.
  await assert.rejects(
    runWithTenantContext({ workspaceId: WS.a, userId: U.a }, () => store.createProject({
      id: `rls_p_y_${sfx}`, workspaceId: WS.b, clientId: null, name: 'injected', description: '',
      status: 'active', createdBy: U.a, createdAt: now, updatedAt: now,
    })),
    /row-level security/i);
  // Membership/list paths under a user context.
  const mine = await runWithTenantContext({ userId: U.a }, () => store.listWorkspacesForUser(U.a));
  assert.deepEqual(mine.map((m) => m.workspace.id), [WS.a]);
  const member = await store.findMember(WS.b, U.a);
  assert.equal(member, undefined);
});

test('PrismaStore: notification privacy, push-device transfer, recovery codes, workspace creation', { skip: SKIP }, async () => {
  const notifId = `rls_n_${sfx}`;
  await store.createNotification({
    id: notifId, workspaceId: WS.a, userId: U.a, type: 'system', title: 'for A',
    body: '', entityType: null, entityId: null, readAt: null, createdAt: now,
  });
  assert.deepEqual((await store.listNotifications(U.a, WS.a, false)).map((n) => n.id), [notifId]);
  // Same workspace, different user context: recipient-only policy hides it.
  const asOther = await runWithTenantContext(
    { workspaceId: WS.a, userId: U.b }, () => store.listNotifications(U.a, WS.a, false));
  assert.deepEqual(asOther, []);
  assert.equal(await store.markNotificationRead(notifId, U.a, now), true);

  // Ownership transfer of a push token must keep working (bypass lane).
  const token = `ExponentPushToken[rls-${sfx}]`;
  const dev = { id: `rls_d1_${sfx}`, userId: U.a, token, platform: 'ios', deviceName: null, lastSeenAt: now, createdAt: now, updatedAt: now };
  await store.upsertPushDevice(dev);
  const moved = await store.upsertPushDevice({ ...dev, id: `rls_d2_${sfx}`, userId: U.b });
  assert.equal(moved.userId, U.b);
  assert.deepEqual(await store.listPushDevices(U.a), []);
  await store.deletePushDevice(U.b, token);

  // Multi-statement helpers keep atomicity + context (inContext).
  await store.replaceRecoveryCodes(U.a, [
    { id: `rls_rc1_${sfx}`, userId: U.a, codeHash: 'h1', usedAt: null, createdAt: now },
    { id: `rls_rc2_${sfx}`, userId: U.a, codeHash: 'h2', usedAt: null, createdAt: now },
  ]);
  assert.equal((await store.listRecoveryCodes(U.a)).length, 2);
  const wsNew = `rls_ws_new_${sfx}`;
  await store.createWorkspace(
    { id: wsNew, name: 'New', slug: wsNew, ownerId: U.a, createdAt: now },
    { workspaceId: wsNew, userId: U.a, role: 'owner', createdAt: now });
  assert.equal((await store.findMember(wsNew, U.a)).role, 'owner');
  await admin.$executeRawUnsafe('DELETE FROM "Workspace" WHERE id = $1', wsNew);
});

test('RLS_REQUIRE_CONTEXT=1 turns the unbound fallback into default-deny', { skip: SKIP }, async () => {
  process.env.RLS_REQUIRE_CONTEXT = '1';
  try {
    // By-id read with no context and no workspaceId argument: denied.
    assert.equal(await store.findProject(P.a), undefined);
    // Auto-bound path still works.
    assert.deepEqual((await store.listProjects(WS.a)).map((p) => p.id), [P.a]);
  } finally {
    delete process.env.RLS_REQUIRE_CONTEXT;
  }
});

test('API on Prisma store + RLS (devpilot_app): full flow works, cross-tenant is 404', { skip: SKIP }, async () => {
  process.env.DATABASE_URL = APP_URL;
  const { createApp } = await import('../dist/create-app.js');
  apiApp = await createApp();
  await apiApp.listen(0);
  base = `http://127.0.0.1:${apiApp.getHttpServer().address().port}/api/v1`;
  const req = async (method, path, { token, body } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };
  const health = await req('GET', '/health');
  assert.equal(health.json.store, 'postgres-prisma');

  const mk = async (label) => {
    const r = await req('POST', '/auth/register', {
      body: { name: label, email: `rls-api-${label}-${sfx}@example.test`, password: 'correct-horse-battery' },
    });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r.json;
  };
  const a = await mk('a'); const b = await mk('b');
  const ws = await req('POST', '/workspaces', { token: a.token, body: { name: `RLS Co ${sfx}` } });
  assert.equal(ws.status, 201, JSON.stringify(ws.json));
  const wsId = ws.json.workspace.id;
  const proj = await req('POST', '/projects', { token: a.token, body: { workspaceId: wsId, name: 'Secret RLS Project' } });
  assert.equal(proj.status, 201, JSON.stringify(proj.json));
  const projId = proj.json.project.id;
  const task = await req('POST', '/tasks', { token: a.token, body: { projectId: projId, title: 'Secret RLS task' } });
  assert.equal(task.status, 201, JSON.stringify(task.json));

  for (const [method, path, body] of [
    ['GET', `/workspaces/${wsId}`],
    ['GET', `/projects?workspaceId=${wsId}`],
    ['GET', `/projects/${projId}`],
    ['PATCH', `/projects/${projId}`, { name: 'hacked' }],
    ['DELETE', `/projects/${projId}`],
    ['GET', `/tasks?workspaceId=${wsId}`],
    ['POST', '/projects', { workspaceId: wsId, name: 'injected' }],
  ]) {
    const r = await req(method, path, { token: b.token, body });
    assert.equal(r.status, 404, `${method} ${path} expected 404 got ${r.status}: ${JSON.stringify(r.json)}`);
    assert.ok(!JSON.stringify(r.json).includes('Secret RLS'), `${method} ${path} leaked data`);
  }
  const still = await req('GET', `/projects/${projId}`, { token: a.token });
  assert.equal(still.status, 200);
  assert.equal(still.json.project.name, 'Secret RLS Project');
  const login = await req('POST', '/auth/login', {
    body: { email: `rls-api-a-${sfx}@example.test`, password: 'correct-horse-battery' },
  });
  assert.equal(login.status, 201, JSON.stringify(login.json));
});

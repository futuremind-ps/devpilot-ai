#!/usr/bin/env node
/**
 * DevPilot AI — integration smoke against a RUNNING API (used by the CI
 * integration job with real Postgres+Redis services, and usable locally
 * against any instance). Zero dependencies.
 *
 *   BASE_URL=http://127.0.0.1:4000 node scripts/integration-smoke.mjs
 *   EXPECT_STORE=postgres node scripts/integration-smoke.mjs
 *
 * Checks: /health, /ready, register -> workspace -> project -> task ->
 * dashboard summary, and tenant isolation (a second user must get 404,
 * not 403/data, for the first user's workspace). Exits non-zero on the
 * first failed check with the response body for debugging. Creates only
 * throwaway example.test users; never point it at production data.
 */
const base = (process.env.BASE_URL || 'http://127.0.0.1:4000').replace(/\/$/, '');
const expectStore = process.env.EXPECT_STORE || '';

let failures = 0;
function check(label, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

async function req(method, path, { token, body } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* keep text */ }
  return { status: res.status, json, text };
}

const tokenOf = (json) => {
  // Auth endpoints may wrap as { body: {...}, cookies: [] }.
  const j = json?.body && typeof json.body === 'object' ? json.body : json;
  return j?.token || j?.accessToken || j?.tokens?.accessToken || null;
};

async function makeUser(label) {
  const email = `${label}-${Math.random().toString(36).slice(2, 10)}@example.test`;
  const password = 'integration-smoke-password-123';
  let r = await req('POST', '/api/v1/auth/register', { body: { name: label, email, password } });
  let token = tokenOf(r.json);
  if (!token) {
    r = await req('POST', '/api/v1/auth/login', { body: { email, password } });
    token = tokenOf(r.json);
  }
  check(`register/login ${label}`, Boolean(token), `status=${r.status}`);
  return token;
}

const health = await req('GET', '/api/v1/health');
check('GET /health 200', health.status === 200, `status=${health.status} store=${health.json?.store}`);
if (expectStore) {
  check(`store is ${expectStore}`, String(health.json?.store || '').includes(expectStore),
    `store=${health.json?.store}`);
}
const ready = await req('GET', '/api/v1/ready');
check('GET /ready 200', ready.status === 200, `status=${ready.status} ${ready.text.slice(0, 200)}`);

const tokenA = await makeUser('smoke-a');
const ws = await req('POST', '/api/v1/workspaces', { token: tokenA, body: { name: 'Smoke Workspace' } });
const workspaceId = ws.json?.workspace?.id || ws.json?.id;
check('create workspace', Boolean(workspaceId), `status=${ws.status}`);

const proj = await req('POST', '/api/v1/projects', { token: tokenA, body: { workspaceId, name: 'Smoke Project' } });
const projectId = proj.json?.project?.id || proj.json?.id;
check('create project', Boolean(projectId), `status=${proj.status}`);

const task = await req('POST', '/api/v1/tasks', { token: tokenA, body: { projectId, title: 'Smoke task' } });
check('create task', task.status >= 200 && task.status < 300, `status=${task.status}`);

const summary = await req('GET', `/api/v1/dashboard/summary?workspaceId=${workspaceId}`, { token: tokenA });
check('dashboard summary', summary.status === 200, `status=${summary.status}`);

const tokenB = await makeUser('smoke-b');
const cross = await req('GET', `/api/v1/workspaces/${workspaceId}`, { token: tokenB });
check('tenant isolation: non-member gets 404', cross.status === 404, `status=${cross.status}`);
const crossTasks = await req('GET', `/api/v1/tasks?workspaceId=${workspaceId}`, { token: tokenB });
check('tenant isolation: cross-tenant task list 404', crossTasks.status === 404, `status=${crossTasks.status}`);

if (failures > 0) {
  console.error(`integration smoke FAILED (${failures} check(s)) against ${base}`);
  process.exit(1);
}
console.log(`integration smoke passed against ${base}`);

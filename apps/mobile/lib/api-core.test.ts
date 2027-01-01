import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApiClient, ApiError, OfflineError, normalizeApiUrl, groupTasksByStatus, nextStatus } from './api-core.ts';

const mem = () => {
  const m = new Map<string, string>();
  return {
    get: async (k: string) => m.get(k) ?? null,
    set: async (k: string, v: string) => { m.set(k, v); },
    remove: async (k: string) => { m.delete(k); },
  };
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('normalizeApiUrl adds scheme and /api/v1', () => {
  assert.equal(normalizeApiUrl('localhost:4000'), 'http://localhost:4000/api/v1');
  assert.equal(normalizeApiUrl('https://api.example.com/api/v1/'), 'https://api.example.com/api/v1');
  assert.equal(normalizeApiUrl('https://api.example.com'), 'https://api.example.com/api/v1');
});

test('login stores session; 401 triggers one refresh rotation and retry', async () => {
  const calls: string[] = [];
  let refreshed = false;
  const fetchFn = async (url: string, init?: RequestInit) => {
    calls.push(url);
    if (url.endsWith('/auth/login')) return json(201, { token: 'a1', refreshToken: 'r1', user: { id: 'u1', name: 'D', email: 'd@x.ps' } });
    if (url.endsWith('/auth/refresh')) {
      refreshed = true;
      assert.equal(JSON.parse(String(init?.body)).refreshToken, 'r1');
      return json(201, { token: 'a2', refreshToken: 'r2', user: { id: 'u1', name: 'D', email: 'd@x.ps' } });
    }
    const auth = (init?.headers as Record<string, string>).authorization;
    if (auth === 'Bearer a1') return json(401, { error: { code: 'unauthorized', message: 'expired' } });
    assert.equal(auth, 'Bearer a2');
    return json(200, { projects: [] });
  };
  const api = new ApiClient(() => 'http://localhost:4000', mem(), fetchFn);
  await api.login('d@x.ps', 'secret-password');
  const { data } = await api.get('/projects?workspaceId=w1');
  assert.deepEqual(data, { projects: [] });
  assert.equal(refreshed, true);
  assert.equal((await api.session())?.refreshToken, 'r2');
});

test('failed refresh clears session and surfaces 401', async () => {
  const fetchFn = async (url: string) => {
    if (url.endsWith('/auth/login')) return json(201, { token: 'a1', refreshToken: 'r1', user: { id: 'u', name: 'D', email: 'e' } });
    if (url.endsWith('/auth/refresh')) return json(401, { error: { code: 'refresh_token_reused', message: 'reused' } });
    return json(401, { error: { code: 'unauthorized', message: 'expired' } });
  };
  const api = new ApiClient(() => 'http://x', mem(), fetchFn);
  await api.login('e', 'p');
  await assert.rejects(api.get('/projects'), (e: unknown) => e instanceof ApiError && e.status === 401);
  assert.equal(await api.session(), null);
});

test('read cache serves offline fallback; no cache rethrows OfflineError', async () => {
  let online = true;
  const fetchFn = async () => {
    if (!online) throw new TypeError('network down');
    return json(200, { summary: { tasks: { open: 3 } } });
  };
  const api = new ApiClient(() => 'http://x', mem(), fetchFn);
  const first = await api.get('/dashboard/summary?workspaceId=w', true);
  assert.equal(first.cached, false);
  online = false;
  const second = await api.get<{ summary: { tasks: { open: number } } }>('/dashboard/summary?workspaceId=w', true);
  assert.equal(second.cached, true);
  assert.equal(second.data.summary.tasks.open, 3);
  await assert.rejects(api.get('/projects'), (e: unknown) => e instanceof OfflineError);
});

test('kanban grouping sorts by position; nextStatus walks the flow', () => {
  const cols = groupTasksByStatus([
    { id: '1', status: 'todo', position: 2 }, { id: '2', status: 'todo', position: 1 },
    { id: '3', status: 'done', position: 1 }, { id: '4', status: 'weird', position: 9 },
  ]);
  assert.deepEqual(cols.todo.map((x) => x.id), ['2', '1', '4']);
  assert.equal(nextStatus('todo', 1), 'in_progress');
  assert.equal(nextStatus('done', 1), null);
  assert.equal(nextStatus('in_review', -1), 'in_progress');
});

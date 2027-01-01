// DevPilot AI — k6 load definition (primary; node-load.mjs is the
// zero-dependency fallback used when k6 is not installed).
//
//   k6 run scripts/load/k6-api.js
//   BASE_URL=https://staging.example.com k6 run scripts/load/k6-api.js
//
// Safety: defaults to localhost. Pointing this at staging/production
// requires owner approval, a raised rate limit for the test identity,
// and a throwaway workspace (setup registers a fresh user each run).
// Thresholds are engineering targets for a staging-like host, not
// production SLOs — tune after the first real staging run.
import http from 'k6/http';
import { check, group, sleep } from 'k6';

const BASE = __ENV.BASE_URL || 'http://127.0.0.1:4000';
const SEED_TASKS = Number(__ENV.SEED_TASKS || 50);

export const options = {
  scenarios: {
    // Ramp to 50, hold, ramp to 100, hold, ramp down. Closed-loop VUs.
    api_mixed: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '30s', target: 50 },
        { duration: '60s', target: 50 },
        { duration: '30s', target: 100 },
        { duration: '60s', target: 100 },
        { duration: '15s', target: 0 },
      ],
      gracefulRampDown: '10s',
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    'http_req_duration{scenario:api_mixed}': ['p(95)<500', 'p(99)<1000'],
    'http_req_duration{endpoint:health}': ['p(95)<200'],
    checks: ['rate>0.99'],
  },
};

function jsonHeaders(token) {
  return {
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  };
}

export function setup() {
  const uniq = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const email = `k6-${uniq}@example.test`;
  const password = 'k6-load-password-123';
  let res = http.post(`${BASE}/api/v1/auth/register`,
    JSON.stringify({ name: 'k6 Load', email, password }), jsonHeaders());
  let token = res.json('token') || res.json('accessToken') || res.json('body.token') || res.json('body.accessToken');
  if (!token) {
    res = http.post(`${BASE}/api/v1/auth/login`,
      JSON.stringify({ email, password }), jsonHeaders());
    token = res.json('token') || res.json('accessToken') || res.json('body.token') || res.json('body.accessToken');
  }
  if (!token) throw new Error(`setup: no token (status ${res.status})`);

  res = http.post(`${BASE}/api/v1/workspaces`,
    JSON.stringify({ name: 'k6 Workspace' }), jsonHeaders(token));
  const workspaceId = res.json('workspace.id') || res.json('id');
  res = http.post(`${BASE}/api/v1/projects`,
    JSON.stringify({ workspaceId, name: 'k6 Project' }), jsonHeaders(token));
  const projectId = res.json('project.id') || res.json('id');
  if (!workspaceId || !projectId) throw new Error('setup: workspace/project failed');

  for (let i = 0; i < SEED_TASKS; i++) {
    http.post(`${BASE}/api/v1/tasks`,
      JSON.stringify({ projectId, title: `k6 task ${i + 1}` }), jsonHeaders(token));
  }
  return { token, workspaceId };
}

export default function (data) {
  const auth = jsonHeaders(data.token);
  group('health', () => {
    const res = http.get(`${BASE}/api/v1/health`, { tags: { endpoint: 'health' } });
    check(res, { 'health 200': (r) => r.status === 200 });
  });
  group('authenticated reads', () => {
    const routes = [
      `/api/v1/dashboard/summary?workspaceId=${data.workspaceId}`,
      `/api/v1/tasks?workspaceId=${data.workspaceId}`,
      `/api/v1/projects?workspaceId=${data.workspaceId}`,
      '/api/v1/workspaces',
      '/api/v1/auth/me',
    ];
    for (const route of routes) {
      const res = http.get(`${BASE}${route}`, auth);
      check(res, { [`GET ${route.split('?')[0]} 200`]: (r) => r.status === 200 });
    }
  });
  sleep(0.1);
}

export function handleSummary(data) {
  const d = data.metrics.http_req_duration?.values || {};
  const failed = data.metrics.http_req_failed?.values?.rate ?? 0;
  const line =
    `requests=${data.metrics.http_reqs?.values?.count ?? 0} ` +
    `rps=${(data.metrics.http_reqs?.values?.rate ?? 0).toFixed(1)} ` +
    `p50=${(d['p(50)'] ?? 0).toFixed(1)}ms p95=${(d['p(95)'] ?? 0).toFixed(1)}ms ` +
    `p99=${(d['p(99)'] ?? 0).toFixed(1)}ms errorRate=${(failed * 100).toFixed(2)}%\n`;
  return { stdout: line, 'k6-summary.json': JSON.stringify(data, null, 2) };
}

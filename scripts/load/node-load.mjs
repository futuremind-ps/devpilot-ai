#!/usr/bin/env node
/**
 * DevPilot AI — zero-dependency local load runner (fallback when k6 /
 * Artillery are not installed; see k6-api.js / artillery.yml for the
 * primary definitions).
 *
 * Closed-loop model: N workers each issue requests back-to-back until
 * the per-scenario request budget is spent. This measures latency and
 * throughput of THIS box with client+server sharing CPU — it is a
 * regression/smoke signal, NOT a production capacity number.
 *
 * Safety: refuses non-localhost targets unless --allow-remote is given.
 * Never point this at production without owner approval. The API rate
 * limiter must be raised/disabled for the test instance (dev only:
 * RATE_LIMIT_DISABLED=1), otherwise 429s dominate and the run measures
 * the limiter, not the app — the script reports 429s explicitly.
 *
 * Usage:
 *   node scripts/load/node-load.mjs [--base-url http://127.0.0.1:4000]
 *     [--concurrency 50,100] [--requests 2000] [--seed-tasks 50]
 *     [--warmup 200] [--scenarios health,ready,mixed] [--out file.json]
 *     [--allow-remote]
 *
 * Scenarios:
 *   health  GET /api/v1/health            (public)
 *   ready   GET /api/v1/ready             (public)
 *   mixed   authenticated reads rotating over dashboard summary,
 *           task list, project list, workspace list, /auth/me.
 *           Setup registers a throwaway user + workspace + project +
 *           --seed-tasks tasks first (not counted in measurements).
 */
import http from 'node:http';
import https from 'node:https';
import { writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';

function parseArgs(argv) {
  const args = {
    baseUrl: process.env.BASE_URL || 'http://127.0.0.1:4000',
    concurrency: [50, 100],
    requests: 2000,
    seedTasks: 50,
    warmup: 200,
    scenarios: ['health', 'ready', 'mixed'],
    out: '',
    allowRemote: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === '--base-url') args.baseUrl = next();
    else if (a === '--concurrency') args.concurrency = next().split(',').map(Number);
    else if (a === '--requests') args.requests = Number(next());
    else if (a === '--seed-tasks') args.seedTasks = Number(next());
    else if (a === '--warmup') args.warmup = Number(next());
    else if (a === '--scenarios') args.scenarios = next().split(',').map((s) => s.trim());
    else if (a === '--out') args.out = next();
    else if (a === '--allow-remote') args.allowRemote = true;
    else if (a === '-h' || a === '--help') { console.log('See header of this file.'); process.exit(0); }
    else throw new Error(`unknown argument: ${a}`);
  }
  for (const c of args.concurrency) {
    if (!Number.isInteger(c) || c < 1 || c > 1000) throw new Error(`bad concurrency: ${c}`);
  }
  if (!Number.isInteger(args.requests) || args.requests < 1) throw new Error('bad --requests');
  return args;
}

const args = parseArgs(process.argv);
const base = new URL(args.baseUrl);
const isLocal = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(base.hostname);
if (!isLocal && !args.allowRemote) {
  console.error(`refusing non-localhost target ${base.origin} without --allow-remote`);
  process.exit(2);
}
const transport = base.protocol === 'https:' ? https : http;
// One keep-alive agent shared by all workers; sockets >= max concurrency
// so the client is not the bottleneck by connection churn.
const agent = new transport.Agent({
  keepAlive: true,
  maxSockets: Math.max(...args.concurrency) + 16,
  maxFreeSockets: 32,
});

function request(method, path, { token, body } = {}) {
  return new Promise((resolve) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const started = performance.now();
    const req = transport.request(
      {
        agent,
        hostname: base.hostname,
        port: base.port || (base.protocol === 'https:' ? 443 : 80),
        path,
        method,
        headers: {
          ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* non-JSON body */ }
          resolve({ status: res.statusCode, json, text, ms: performance.now() - started, error: null });
        });
      },
    );
    req.on('error', (err) => resolve({ status: 0, json: null, text: '', ms: performance.now() - started, error: String(err.code || err.message) }));
    req.setTimeout(30_000, () => req.destroy(new Error('timeout')));
    if (payload) req.write(payload);
    req.end();
  });
}

function extractToken(json) {
  if (!json || typeof json !== 'object') return null;
  // Auth endpoints may wrap the payload as { body: {...}, cookies: [] }
  // (cookie transport); unwrap one level before looking for the token.
  const j = json.body && typeof json.body === 'object' ? json.body : json;
  return j.token || j.accessToken || j.tokens?.accessToken || j.session?.accessToken || null;
}

async function setup() {
  const uniq = Math.random().toString(36).slice(2, 10);
  const email = `load-${uniq}@example.test`;
  const password = 'load-test-password-123';
  let r = await request('POST', '/api/v1/auth/register', { body: { name: 'Load Test', email, password } });
  let token = extractToken(r.json);
  if (!token) {
    // Registration may require email verification in some builds; fall
    // back to login so the failure mode is explicit either way.
    r = await request('POST', '/api/v1/auth/login', { body: { email, password } });
    token = extractToken(r.json);
  }
  if (!token) throw new Error(`setup: no token from register/login (status ${r.status}): ${r.text.slice(0, 300)}`);
  r = await request('POST', '/api/v1/workspaces', { token, body: { name: 'Load Workspace' } });
  const workspaceId = r.json?.workspace?.id || r.json?.id;
  if (!workspaceId) throw new Error(`setup: workspace failed (${r.status}): ${r.text.slice(0, 300)}`);
  r = await request('POST', '/api/v1/projects', { token, body: { workspaceId, name: 'Load Project' } });
  const projectId = r.json?.project?.id || r.json?.id;
  if (!projectId) throw new Error(`setup: project failed (${r.status}): ${r.text.slice(0, 300)}`);
  for (let i = 0; i < args.seedTasks; i++) {
    const t = await request('POST', '/api/v1/tasks', {
      token,
      body: { projectId, title: `Load task ${i + 1}`, priority: i % 3 === 0 ? 'high' : 'medium' },
    });
    if (t.status >= 300) throw new Error(`setup: task ${i} failed (${t.status}): ${t.text.slice(0, 200)}`);
  }
  return { token, workspaceId, projectId };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  // Nearest-rank.
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

async function runScenario(name, concurrency, total, ctx) {
  const paths = {
    health: () => ({ method: 'GET', path: '/api/v1/health' }),
    ready: () => ({ method: 'GET', path: '/api/v1/ready' }),
    mixed: (i) => {
      const routes = [
        `/api/v1/dashboard/summary?workspaceId=${ctx.workspaceId}`,
        `/api/v1/tasks?workspaceId=${ctx.workspaceId}`,
        `/api/v1/projects?workspaceId=${ctx.workspaceId}`,
        '/api/v1/workspaces',
        '/api/v1/auth/me',
      ];
      return { method: 'GET', path: routes[i % routes.length], token: ctx.token };
    },
  }[name];
  if (!paths) throw new Error(`unknown scenario: ${name}`);

  let issued = 0;
  const latencies = [];
  const statuses = {};
  let errors = 0;
  const started = performance.now();
  async function worker() {
    for (;;) {
      const i = issued++;
      if (i >= total) return;
      const { method, path, token } = paths(i);
      const r = await request(method, path, { token });
      latencies.push(r.ms);
      statuses[r.status] = (statuses[r.status] || 0) + 1;
      if (r.error || r.status >= 400) errors++;
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  const wallMs = performance.now() - started;
  latencies.sort((a, b) => a - b);
  const round = (n) => (n === null ? null : Math.round(n * 10) / 10);
  return {
    scenario: name,
    concurrency,
    requests: total,
    wallSeconds: Math.round((wallMs / 1000) * 100) / 100,
    throughputRps: Math.round((total / (wallMs / 1000)) * 10) / 10,
    latencyMs: {
      min: round(latencies[0]),
      p50: round(percentile(latencies, 50)),
      p95: round(percentile(latencies, 95)),
      p99: round(percentile(latencies, 99)),
      max: round(latencies[latencies.length - 1]),
      mean: round(latencies.reduce((a, b) => a + b, 0) / latencies.length),
    },
    errors,
    errorRatePct: Math.round((errors / total) * 10000) / 100,
    statuses,
  };
}

const health = await request('GET', '/api/v1/health');
if (health.status !== 200) {
  console.error(`target not healthy: GET /api/v1/health -> ${health.status} ${health.error || health.text.slice(0, 200)}`);
  process.exit(1);
}
console.log(`target ${base.origin} health=${JSON.stringify(health.json)} node=${process.version}`);
const ctx = await setup();
console.log(`setup ok: workspace=${ctx.workspaceId} project=${ctx.projectId} seedTasks=${args.seedTasks}`);

if (args.warmup > 0) {
  await runScenario('mixed', Math.min(20, Math.max(...args.concurrency)), args.warmup, ctx);
  console.log(`warmup done (${args.warmup} mixed requests, not measured)`);
}

const results = [];
for (const concurrency of args.concurrency) {
  for (const scenario of args.scenarios) {
    const r = await runScenario(scenario, concurrency, args.requests, ctx);
    results.push(r);
    console.log(
      `${scenario.padEnd(7)} c=${String(concurrency).padStart(3)} n=${r.requests} ` +
      `rps=${r.throughputRps} p50=${r.latencyMs.p50}ms p95=${r.latencyMs.p95}ms ` +
      `p99=${r.latencyMs.p99}ms max=${r.latencyMs.max}ms err=${r.errors} (${r.errorRatePct}%) ` +
      `statuses=${JSON.stringify(r.statuses)}`,
    );
    if (r.statuses['429']) {
      console.log('  WARNING: 429s present — rate limiter is part of this measurement. Raise/disable it on the test instance.');
    }
  }
}

const report = {
  tool: 'scripts/load/node-load.mjs (closed-loop, keep-alive)',
  dateUtc: new Date().toISOString(),
  target: base.origin,
  health: health.json,
  node: process.version,
  requestsPerScenario: args.requests,
  seedTasks: args.seedTasks,
  warmup: args.warmup,
  results,
  caveat: 'Local single-box measurement (client+server share CPU, in-memory store unless health says otherwise). Not a production capacity claim.',
};
if (args.out) {
  writeFileSync(args.out, JSON.stringify(report, null, 2) + '\n');
  console.log(`wrote ${args.out}`);
}
agent.destroy();
process.exit(results.some((r) => r.errorRatePct > 1) ? 1 : 0);

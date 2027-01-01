import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

// Mock OSV server + a toggleable monitor target. No real network is used.
let osv, target, app, base;
let targetMode = 'up';

before(async () => {
  osv = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const json = (data) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
      if (req.url === '/v1/querybatch') {
        const body = JSON.parse(raw || '{}');
        return json({
          results: (body.queries ?? []).map((q) =>
            q.package.name === 'lodash' ? { vulns: [{ id: 'GHSA-test-0001' }] } : {}),
        });
      }
      if (req.url === '/v1/vulns/GHSA-test-0001') {
        return json({
          id: 'GHSA-test-0001', aliases: ['CVE-2021-23337'],
          summary: 'Command injection in lodash',
          details: 'lodash before 4.17.21 is vulnerable to command injection.',
          database_specific: { severity: 'HIGH' },
          affected: [{ ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '4.17.21' }] }] }],
        });
      }
      res.writeHead(404); res.end('{}');
    });
  });
  await new Promise((r) => osv.listen(0, r));
  process.env.OSV_API_BASE_URL = `http://127.0.0.1:${osv.address().port}`;

  target = createServer((req, res) => {
    if (targetMode === 'up') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('all systems nominal'); }
    else { res.writeHead(503, { 'content-type': 'text/plain' }); res.end('down'); }
  });
  await new Promise((r) => target.listen(0, r));
  target.url = `http://127.0.0.1:${target.address().port}/health`;

  process.env.MONITOR_ALLOW_PRIVATE = '1'; // local test target only; NODE_ENV is not production
  const { createApp } = await import('../dist/create-app.js');
  app = await createApp();
  await app.listen(0);
  base = `http://127.0.0.1:${app.getHttpServer().address().port}/api/v1`;
});
after(async () => { await app.close(); osv.close(); target.close(); });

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
  const token = reg.json.token;
  const ws = await req('POST', '/workspaces', { token, body: { name: `${label} ws` } });
  assert.equal(ws.status, 201, JSON.stringify(ws.json));
  return { token, email, workspaceId: ws.json.workspace.id, slug: ws.json.workspace.slug };
}

const LOCKFILE = JSON.stringify({
  name: 'demo-app', version: '1.0.0', lockfileVersion: 3,
  packages: {
    '': { name: 'demo-app', version: '1.0.0' },
    'node_modules/lodash': { version: '4.17.20' },
    'node_modules/express': { version: '4.19.2' },
  },
});

test('dependency scan via OSV mock + SBOM + finding lifecycle + task creation', async () => {
  const { token, workspaceId } = await makeWorkspace('sec');
  const scan = await req('POST', `/workspaces/${workspaceId}/security/scans/dependencies`, {
    token, body: { content: LOCKFILE, filename: 'package-lock.json' },
  });
  assert.equal(scan.status, 201, JSON.stringify(scan.json));
  assert.equal(scan.json.scan.summary.packageCount, 2);
  assert.equal(scan.json.scan.summary.osvError, null);
  assert.equal(scan.json.findings.length, 1);
  const f = scan.json.findings[0];
  assert.equal(f.cveId, 'CVE-2021-23337');
  assert.equal(f.severity, 'high');
  assert.equal(f.packageName, 'lodash');
  assert.equal(f.fixedVersion, '4.17.21');
  assert.equal(f.status, 'open');

  const sbom = await req('GET', `/security/scans/${scan.json.scan.id}/sbom`, { token });
  assert.equal(sbom.status, 200);
  assert.equal(sbom.json.bomFormat, 'CycloneDX');
  assert.equal(sbom.json.components.length, 2);
  assert.ok(sbom.json.components.some((c) => c.purl === 'pkg:npm/lodash@4.17.20'));

  const summary = await req('GET', `/workspaces/${workspaceId}/security/summary`, { token });
  assert.equal(summary.json.openBySeverity.high, 1);
  assert.equal(summary.json.tools.semgrep.available, false);
  assert.equal(summary.json.tools.semgrep.importSupported, true);

  const ack = await req('PATCH', `/security/findings/${f.id}`, { token, body: { status: 'acknowledged' } });
  assert.equal(ack.json.finding.status, 'acknowledged');

  const proj = await req('POST', '/projects', { token, body: { workspaceId, name: 'Hardening' } });
  assert.equal(proj.status, 201, JSON.stringify(proj.json));
  const created = await req('POST', `/security/findings/${f.id}/task`, { token, body: { projectId: proj.json.project.id } });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.match(created.json.task.title, /^\[Security\] lodash/);
  assert.equal(created.json.task.priority, 'high');
  assert.equal(created.json.finding.taskId, created.json.task.id);
  const again = await req('POST', `/security/findings/${f.id}/task`, { token, body: { projectId: proj.json.project.id } });
  assert.equal(again.status, 409);
});

test('OSV failure is explicit, never reported as clean', async () => {
  const { token, workspaceId } = await makeWorkspace('osvdown');
  const saved = process.env.OSV_API_BASE_URL;
  process.env.OSV_API_BASE_URL = 'http://127.0.0.1:1';
  try {
    const scan = await req('POST', `/workspaces/${workspaceId}/security/scans/dependencies`, {
      token, body: { content: LOCKFILE },
    });
    assert.equal(scan.status, 201);
    assert.equal(scan.json.findings.length, 0);
    assert.match(scan.json.scan.summary.osvError, /OSV lookup failed/);
  } finally { process.env.OSV_API_BASE_URL = saved; }
});

test('code scan finds secrets (redacted) + semgrep import + tenant isolation + viewer read-only', async () => {
  const a = await makeWorkspace('alpha');
  const b = await makeWorkspace('beta');
  const code = [
    'const apiKey = "sk-live-1234567890abcdef";',
    'eval(userInput);',
    'const q = "SELECT * FROM users WHERE id=" + id;',
  ].join('\n');
  const scan = await req('POST', `/workspaces/${a.workspaceId}/security/scans/code`, {
    token: a.token, body: { files: [{ path: 'src/app.ts', content: code }] },
  });
  assert.equal(scan.status, 201, JSON.stringify(scan.json));
  assert.ok(scan.json.findings.length >= 2);
  assert.ok(scan.json.findings.some((f) => f.category === 'secret'));
  assert.ok(!JSON.stringify(scan.json.findings).includes('sk-live-1234567890abcdef'), 'secret must be redacted');

  const semgrep = {
    results: [{
      check_id: 'javascript.express.security.audit.xss', path: 'src/view.ts',
      start: { line: 12 }, extra: { message: 'XSS sink', severity: 'ERROR', lines: 'res.send(name)' },
    }],
  };
  const imported = await req('POST', `/workspaces/${a.workspaceId}/security/scans/import`, {
    token: a.token, body: { tool: 'semgrep', report: semgrep },
  });
  assert.equal(imported.status, 201, JSON.stringify(imported.json));
  assert.equal(imported.json.findings[0].source, 'semgrep');
  assert.equal(imported.json.findings[0].severity, 'critical');
  assert.equal(imported.json.findings[0].line, 12);

  const gitleaks = await req('POST', `/workspaces/${a.workspaceId}/security/scans/import`, {
    token: a.token,
    body: { tool: 'gitleaks', report: [{ Description: 'Generic API Key', RuleID: 'generic-api-key', File: 'config.ts', StartLine: 3, Secret: 'should-not-persist' }] },
  });
  assert.equal(gitleaks.status, 201);
  assert.ok(!JSON.stringify(gitleaks.json).includes('should-not-persist'));

  // Tenant isolation: beta cannot see alpha scans/findings.
  const cross = await req('GET', `/security/scans/${scan.json.scan.id}`, { token: b.token });
  assert.equal(cross.status, 404);
  const crossList = await req('GET', `/workspaces/${a.workspaceId}/security/findings`, { token: b.token });
  assert.equal(crossList.status, 404);

  // Viewer is read-only.
  const viewerEmail = `viewer-${uniq()}@example.test`;
  const vreg = await req('POST', '/auth/register', { body: { name: 'Viewer', email: viewerEmail, password: 'correct-horse-battery' } });
  const add = await req('POST', `/workspaces/${a.workspaceId}/members`, { token: a.token, body: { email: viewerEmail, role: 'viewer' } });
  assert.ok([200, 201].includes(add.status), JSON.stringify(add.json));
  const vtoken = vreg.json.token;
  const read = await req('GET', `/workspaces/${a.workspaceId}/security/summary`, { token: vtoken });
  assert.equal(read.status, 200);
  const write = await req('POST', `/workspaces/${a.workspaceId}/security/scans/code`, {
    token: vtoken, body: { content: 'eval(x)' },
  });
  assert.equal(write.status, 403);
});

test('monitor lifecycle: up, incident after consecutive failures, recovery, status page, SSRF guard', async () => {
  const { token, workspaceId, slug } = await makeWorkspace('mon');
  targetMode = 'up';
  const created = await req('POST', `/workspaces/${workspaceId}/monitors`, {
    token,
    body: { name: 'API health', url: target.url, method: 'GET', intervalSeconds: 300, expectedStatus: 200, keyword: 'nominal', isPublic: true },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const monitorId = created.json.monitor.id;

  const check1 = await req('POST', `/monitors/${monitorId}/check`, { token });
  assert.equal(check1.json.check.isUp, true);
  assert.equal(check1.json.monitor.status, 'up');
  assert.equal(check1.json.monitor.uptimePercent, 100);

  targetMode = 'down';
  const fail1 = await req('POST', `/monitors/${monitorId}/check`, { token });
  assert.equal(fail1.json.check.isUp, false);
  let incidents = await req('GET', `/workspaces/${workspaceId}/incidents`, { token });
  assert.equal(incidents.json.incidents.length, 0, 'one failure must not open an incident yet');
  const fail2 = await req('POST', `/monitors/${monitorId}/check`, { token });
  assert.equal(fail2.json.monitor.status, 'down');
  incidents = await req('GET', `/workspaces/${workspaceId}/incidents`, { token });
  assert.equal(incidents.json.incidents.length, 1);
  assert.equal(incidents.json.incidents[0].status, 'open');

  // Public status page: no auth, only public monitors.
  const priv = await req('POST', `/workspaces/${workspaceId}/monitors`, {
    token, body: { name: 'Internal only', url: target.url, isPublic: false },
  });
  assert.equal(priv.status, 201);
  const status = await req('GET', `/status/${slug}`);
  assert.equal(status.status, 200, JSON.stringify(status.json));
  assert.equal(status.json.overall, 'down');
  assert.equal(status.json.monitors.length, 1);
  assert.equal(status.json.monitors[0].name, 'API health');
  const missing = await req('GET', '/status/no-such-workspace-xyz');
  assert.equal(missing.status, 404);

  targetMode = 'up';
  const recovered = await req('POST', `/monitors/${monitorId}/check`, { token });
  assert.equal(recovered.json.check.isUp, true);
  incidents = await req('GET', `/workspaces/${workspaceId}/incidents`, { token });
  assert.equal(incidents.json.incidents[0].status, 'resolved');
  assert.ok(incidents.json.incidents[0].resolvedAt);

  const checks = await req('GET', `/monitors/${monitorId}/checks`, { token });
  assert.equal(checks.json.checks.length, 4);

  // SSRF: metadata always blocked, even with MONITOR_ALLOW_PRIVATE=1.
  const metadata = await req('POST', `/workspaces/${workspaceId}/monitors`, {
    token, body: { name: 'evil', url: 'http://169.254.169.254/latest/meta-data/' },
  });
  assert.equal(metadata.status, 400);
  assert.equal(metadata.json.error.code, 'ssrf_blocked');
  const creds = await req('POST', `/workspaces/${workspaceId}/monitors`, {
    token, body: { name: 'evil2', url: 'http://user:pass@example.com/' },
  });
  assert.equal(creds.status, 400);

  // Private ranges blocked when the dev opt-in is off.
  delete process.env.MONITOR_ALLOW_PRIVATE;
  try {
    const privBlocked = await req('POST', `/workspaces/${workspaceId}/monitors`, {
      token, body: { name: 'lan', url: 'http://192.168.1.10/admin' },
    });
    assert.equal(privBlocked.status, 400);
    assert.equal(privBlocked.json.error.code, 'ssrf_blocked');
  } finally { process.env.MONITOR_ALLOW_PRIVATE = '1'; }
});

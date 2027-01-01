import { randomUUID } from 'node:crypto';
import { connect as tlsConnect } from 'node:tls';
import { HttpException } from '@nestjs/common';
import type {
  ApiMonitor, FindingSeverity, Incident, MonitorCheck, SecurityFinding,
  SecurityFindingStatus, SecurityScan, Task, TaskPriority, WorkspaceRole,
} from '@devpilot/shared';
import { staticCodeReview } from './ai-core';
import {
  assertUrlAllowed, buildSbom, parseExternalReport, parseNpmDependencies,
  queryOsv, type FindingInput,
} from './security-core';
import type { Store, UserRecord } from './store';
import { emitAutomationEvent } from './automation-engine';

function fail(status: number, code: string, message: string): never {
  throw new HttpException({ error: { code, message } }, status);
}
const now = () => new Date().toISOString();
type Gate = (userId: string, workspaceId: string, permission: string) => Promise<WorkspaceRole>;
type Audit = (workspaceId: string | null, actorId: string | null, action: string, entityType: string, entityId: string | null, metadata?: Record<string, unknown>) => Promise<void>;

const MAX_CONTENT = 4_000_000;
const FAILURE_THRESHOLD = 2; // consecutive failures before an incident opens
const MAX_MONITORS_PER_WORKSPACE = 50;
const MAX_TIMERS = 200;

const str = (v: unknown, field: string, max: number): string => {
  if (typeof v !== 'string' || !v.trim() || v.length > max) fail(400, 'validation', `${field} is required (max ${max} chars)`);
  return (v as string).trim();
};
const optInt = (v: unknown, field: string, min: number, max: number, fallback: number): number => {
  if (v === undefined) return fallback;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) fail(400, 'validation', `${field} must be an integer between ${min} and ${max}`);
  return v as number;
};

/** External scanner binaries are not bundled; reports are imported instead. */
const TOOL_AVAILABILITY = {
  semgrep: { available: false, importSupported: true },
  trivy: { available: false, importSupported: true },
  gitleaks: { available: false, importSupported: true },
  zap: { available: false, importSupported: true },
} as const;

/**
 * Phase 5: security center + API monitoring. Honest limits: dependency data
 * comes from OSV at scan time (failure is surfaced, never reported as
 * "clean"), SAST/secret checks reuse the deterministic Phase 4 static engine,
 * external tools are report-import only, and monitors check only URLs the
 * workspace owner configured (SSRF-guarded). No scan proves a system safe.
 */
export class SecurityService {
  private timers = new Map<string, NodeJS.Timeout>();
  private checking = new Set<string>();

  constructor(
    private readonly store: Store,
    private readonly gate: Gate,
    private readonly audit: Audit,
    private readonly assertMonitorEntitlement?: (workspaceId: string, currentCount: number) => Promise<void>,
  ) {
    // Resume scheduled checks for enabled monitors (bounded, unref'd so
    // tests/processes can exit). In-memory store starts empty.
    void this.store.listEnabledMonitors()
      .then((monitors) => { for (const m of monitors.slice(0, MAX_TIMERS)) this.schedule(m); })
      .catch(() => undefined);
  }

  private allowPrivate(): boolean {
    return process.env.MONITOR_ALLOW_PRIVATE === '1' && process.env.NODE_ENV !== 'production';
  }

  private async notifyAdmins(workspaceId: string, actorId: string | null, type: 'security_alert' | 'incident', title: string, body: string, entityId: string) {
    const members = await this.store.listMembers(workspaceId);
    let targets = members.filter((m) => (m.role === 'owner' || m.role === 'admin') && m.userId !== actorId);
    if (!targets.length) targets = members.filter((m) => m.role === 'owner' || m.role === 'admin');
    for (const t of targets) {
      await this.store.createNotification({
        id: randomUUID(), workspaceId, userId: t.userId, type, title, body,
        entityType: type === 'incident' ? 'incident' : 'security_finding', entityId,
        readAt: null, createdAt: now(),
      });
    }
  }

  private async persistScan(
    user: UserRecord, workspaceId: string, scanType: SecurityScan['scanType'], source: string,
    inputs: FindingInput[], summary: Record<string, unknown>, repositoryId: string | null = null,
  ) {
    const ts = now();
    const scan: SecurityScan = {
      id: randomUUID(), workspaceId, repositoryId, scanType, source,
      status: 'completed', summary, createdAt: ts, completedAt: ts,
    };
    const findings: SecurityFinding[] = inputs.map((f) => ({
      id: randomUUID(), workspaceId, scanId: scan.id, status: 'open' as SecurityFindingStatus,
      taskId: null, createdAt: ts, updatedAt: ts, ...f,
    }));
    await this.store.createSecurityScan(scan, findings);
    await this.audit(workspaceId, user.id, 'security.scan', 'security_scan', scan.id,
      { scanType, source, findings: findings.length });
    const critical = findings.filter((f) => f.severity === 'critical');
    if (critical.length) {
      await this.notifyAdmins(workspaceId, user.id, 'security_alert',
        `${critical.length} critical security finding(s)`,
        critical.slice(0, 3).map((f) => f.title).join('; '), scan.id);
      for (const f of critical) {
        void emitAutomationEvent(workspaceId, 'security.critical_finding',
          { entityId: f.id, findingId: f.id, title: f.title, severity: f.severity, projectId: null });
      }
    }
    return { scan, findings };
  }

  async summary(user: UserRecord, workspaceId: string) {
    await this.gate(user.id, workspaceId, 'security:read');
    const findings = await this.store.listSecurityFindings(workspaceId, {});
    const scans = await this.store.listSecurityScans(workspaceId);
    const openBySeverity: Record<FindingSeverity, number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
    const byStatus: Record<SecurityFindingStatus, number> = { open: 0, acknowledged: 0, resolved: 0, false_positive: 0 };
    for (const f of findings) {
      byStatus[f.status] += 1;
      if (f.status === 'open') openBySeverity[f.severity] += 1;
    }
    return {
      openBySeverity, byStatus, totalScans: scans.length,
      criticalOpen: openBySeverity.critical, tools: TOOL_AVAILABILITY,
    };
  }

  /** Fetch package-lock.json/package.json from an imported public GitHub repo. */
  private async fetchRepoManifest(workspaceId: string, repositoryId: string): Promise<string> {
    const repo = await this.store.findRepository(repositoryId);
    if (!repo || repo.workspaceId !== workspaceId) fail(404, 'not_found', 'repository not found');
    if (repo!.provider !== 'github') fail(400, 'validation', 'manifest fetch currently supports imported GitHub repositories; paste the file content instead');
    for (const file of ['package-lock.json', 'package.json']) {
      const url = `https://raw.githubusercontent.com/${repo!.fullName}/${repo!.defaultBranch}/${file}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(15_000), headers: { 'user-agent': 'DevPilotAI/0.1' } });
      if (res.ok) {
        const text = await res.text();
        if (text.length > MAX_CONTENT) fail(413, 'too_large', `${file} exceeds ${MAX_CONTENT} chars`);
        return text;
      }
    }
    return fail(404, 'manifest_not_found', 'no package-lock.json or package.json found at the repository root');
  }

  async scanDependencies(user: UserRecord, workspaceId: string, body: Record<string, unknown>) {
    await this.gate(user.id, workspaceId, 'security:write');
    const repositoryId = typeof body?.repositoryId === 'string' && body.repositoryId ? body.repositoryId : null;
    let content: string;
    if (repositoryId) content = await this.fetchRepoManifest(workspaceId, repositoryId);
    else {
      content = str(body?.content, 'content', MAX_CONTENT);
    }
    let parsed;
    try { parsed = parseNpmDependencies(content); }
    catch (e) { fail(400, 'validation', (e as Error).message); }
    const { packages, kind, rootName } = parsed!;
    let findings: FindingInput[] = [];
    let osvError: string | null = null;
    try {
      findings = await queryOsv(packages);
    } catch (e) {
      // Explicit fallback: the scan is recorded with the error and zero
      // findings must NOT be read as "no vulnerabilities".
      osvError = `OSV lookup failed: ${(e as Error).message}. Findings are incomplete — retry when network/OSV is reachable.`;
    }
    return this.persistScan(user, workspaceId, 'dependencies', 'osv', findings, {
      manifestKind: kind, rootName, packageCount: packages.length,
      packages, osvError, filename: typeof body?.filename === 'string' ? body.filename.slice(0, 200) : null,
    }, repositoryId);
  }

  async scanCode(user: UserRecord, workspaceId: string, body: Record<string, unknown>) {
    await this.gate(user.id, workspaceId, 'security:write');
    const rawFiles = Array.isArray(body?.files) ? body.files : null;
    const files: Array<{ path: string; content: string }> = rawFiles
      ? rawFiles.slice(0, 50).map((f) => {
          const file = f as Record<string, unknown>;
          return { path: str(file?.path, 'files[].path', 300), content: str(file?.content, 'files[].content', 500_000) };
        })
      : [{ path: typeof body?.filename === 'string' ? body.filename.slice(0, 300) : 'pasted-code', content: str(body?.content, 'content', 500_000) }];
    if (!files.length) fail(400, 'validation', 'at least one file is required');
    const inputs: FindingInput[] = [];
    for (const file of files) {
      for (const f of staticCodeReview(file.content, () => randomUUID())) {
        inputs.push({
          source: 'static', category: f.category,
          title: `${f.category}: ${f.explanation}`.slice(0, 300),
          description: `${f.explanation} ${f.suggestion}`,
          severity: f.severity, cveId: null, packageName: null, packageVersion: null,
          fixedVersion: null, filePath: f.filePath ?? file.path, line: f.line, evidence: f.evidence,
        });
      }
    }
    return this.persistScan(user, workspaceId, 'code', 'static', inputs.slice(0, 1000), {
      files: files.map((f) => f.path), engine: 'devpilot-static (deterministic, not a full SAST)',
    });
  }

  async importReport(user: UserRecord, workspaceId: string, body: Record<string, unknown>) {
    await this.gate(user.id, workspaceId, 'security:write');
    const tool = str(body?.tool, 'tool', 30).toLowerCase();
    if (!['semgrep', 'trivy', 'gitleaks', 'zap'].includes(tool)) {
      fail(400, 'validation', 'tool must be one of: semgrep, trivy, gitleaks, zap');
    }
    if (body?.report === undefined) fail(400, 'validation', 'report is required (JSON object or JSON string)');
    let inputs: FindingInput[];
    try { inputs = parseExternalReport(tool, body.report); }
    catch (e) { fail(400, 'validation', `could not parse ${tool} report: ${(e as Error).message}`); }
    return this.persistScan(user, workspaceId, 'import', tool, inputs!, {
      tool, note: `${tool} was not executed by DevPilot; this report was imported and normalized.`,
    });
  }

  async listScans(user: UserRecord, workspaceId: string) {
    await this.gate(user.id, workspaceId, 'security:read');
    return { scans: await this.store.listSecurityScans(workspaceId) };
  }

  async getScan(user: UserRecord, scanId: string) {
    const scan = await this.store.findSecurityScan(scanId);
    if (!scan) fail(404, 'not_found', 'scan not found');
    await this.gate(user.id, scan!.workspaceId, 'security:read');
    const findings = await this.store.listSecurityFindings(scan!.workspaceId, { scanId });
    return { scan, findings };
  }

  async getSbom(user: UserRecord, scanId: string) {
    const scan = await this.store.findSecurityScan(scanId);
    if (!scan) fail(404, 'not_found', 'scan not found');
    await this.gate(user.id, scan!.workspaceId, 'security:read');
    if (scan!.scanType !== 'dependencies') fail(400, 'validation', 'SBOM is only available for dependency scans');
    const packages = (scan!.summary.packages ?? []) as Array<{ name: string; version: string; dev: boolean }>;
    return buildSbom(packages, String(scan!.summary.rootName ?? 'application'), randomUUID());
  }

  async listFindings(user: UserRecord, workspaceId: string, query: Record<string, string | undefined>) {
    await this.gate(user.id, workspaceId, 'security:read');
    const status = query.status && ['open', 'acknowledged', 'resolved', 'false_positive'].includes(query.status) ? query.status : undefined;
    const severity = query.severity && ['critical', 'high', 'medium', 'low', 'info'].includes(query.severity) ? query.severity : undefined;
    return { findings: await this.store.listSecurityFindings(workspaceId, { status, severity }) };
  }

  async updateFinding(user: UserRecord, findingId: string, body: Record<string, unknown>) {
    const finding = await this.store.findSecurityFinding(findingId);
    if (!finding) fail(404, 'not_found', 'finding not found');
    await this.gate(user.id, finding!.workspaceId, 'security:write');
    const status = body?.status;
    if (typeof status !== 'string' || !['open', 'acknowledged', 'resolved', 'false_positive'].includes(status)) {
      fail(400, 'validation', 'status must be one of: open, acknowledged, resolved, false_positive');
    }
    const updated: SecurityFinding = { ...finding!, status: status as SecurityFindingStatus, updatedAt: now() };
    await this.store.updateSecurityFinding(updated);
    await this.audit(finding!.workspaceId, user.id, 'security.finding_status', 'security_finding', findingId,
      { from: finding!.status, to: status, title: finding!.title });
    return { finding: updated };
  }

  async createTaskFromFinding(user: UserRecord, findingId: string, body: Record<string, unknown>) {
    const finding = await this.store.findSecurityFinding(findingId);
    if (!finding) fail(404, 'not_found', 'finding not found');
    await this.gate(user.id, finding!.workspaceId, 'security:write');
    await this.gate(user.id, finding!.workspaceId, 'task:write');
    if (finding!.taskId) fail(409, 'already_linked', 'a task already exists for this finding');
    const projectId = str(body?.projectId, 'projectId', 100);
    const project = await this.store.findProject(projectId);
    if (!project || project.workspaceId !== finding!.workspaceId) fail(404, 'not_found', 'project not found');
    const priority: TaskPriority = finding!.severity === 'critical' ? 'critical'
      : finding!.severity === 'high' ? 'high' : finding!.severity === 'medium' ? 'medium' : 'low';
    const tasks = await this.store.listTasks({ workspaceId: finding!.workspaceId, projectId });
    const ts = now();
    const task: Task = {
      id: randomUUID(), workspaceId: finding!.workspaceId, projectId,
      title: `[Security] ${finding!.title}`.slice(0, 200),
      description: [
        finding!.description,
        finding!.cveId ? `CVE: ${finding!.cveId}` : '',
        finding!.packageName ? `Package: ${finding!.packageName}@${finding!.packageVersion ?? ''}${finding!.fixedVersion ? ` → fix in ${finding!.fixedVersion}` : ''}` : '',
        finding!.filePath ? `Location: ${finding!.filePath}${finding!.line ? `:${finding!.line}` : ''}` : '',
        `Source: ${finding!.source} (finding ${finding!.id})`,
      ].filter(Boolean).join('\n'),
      status: 'todo', priority, assigneeId: null, createdBy: user.id,
      sprintId: null, milestoneId: null, dueDate: null,
      position: tasks.filter((t) => t.status === 'todo').length + 1, version: 1,
      labelIds: [], clientVisible: false, createdAt: ts, updatedAt: ts,
    };
    await this.store.createTask(task);
    const updated: SecurityFinding = { ...finding!, taskId: task.id, status: finding!.status === 'open' ? 'acknowledged' : finding!.status, updatedAt: ts };
    await this.store.updateSecurityFinding(updated);
    await this.audit(finding!.workspaceId, user.id, 'security.finding_task', 'security_finding', findingId, { taskId: task.id, projectId });
    return { task, finding: updated };
  }

  // ------------------------------------------------------------ monitoring
  private schedule(monitor: ApiMonitor) {
    this.unschedule(monitor.id);
    if (!monitor.enabled || this.timers.size >= MAX_TIMERS) return;
    const timer = setInterval(() => { void this.runCheck(monitor.id).catch(() => undefined); },
      Math.max(5, monitor.intervalSeconds) * 1000);
    timer.unref();
    this.timers.set(monitor.id, timer);
  }
  private unschedule(monitorId: string) {
    const t = this.timers.get(monitorId);
    if (t) { clearInterval(t); this.timers.delete(monitorId); }
  }

  private async validateMonitorUrl(url: string) {
    try { await assertUrlAllowed(url, this.allowPrivate()); }
    catch (e) { fail(400, 'ssrf_blocked', (e as Error).message); }
  }

  async createMonitor(user: UserRecord, workspaceId: string, body: Record<string, unknown>) {
    await this.gate(user.id, workspaceId, 'monitor:write');
    const existing = await this.store.listMonitors(workspaceId);
    if (existing.length >= MAX_MONITORS_PER_WORKSPACE) fail(409, 'limit', `monitor limit (${MAX_MONITORS_PER_WORKSPACE}) reached for this workspace`);
    if (this.assertMonitorEntitlement) await this.assertMonitorEntitlement(workspaceId, existing.length);
    const url = str(body?.url, 'url', 2000);
    await this.validateMonitorUrl(url);
    const method = typeof body?.method === 'string' ? body.method.toUpperCase() : 'GET';
    if (!['GET', 'HEAD', 'POST'].includes(method)) fail(400, 'validation', 'method must be GET, HEAD or POST');
    const ts = now();
    const monitor: ApiMonitor = {
      id: randomUUID(), workspaceId,
      name: str(body?.name, 'name', 120), url, method,
      intervalSeconds: optInt(body?.intervalSeconds, 'intervalSeconds', 30, 86400, 300),
      expectedStatus: optInt(body?.expectedStatus, 'expectedStatus', 100, 599, 200),
      timeoutMs: optInt(body?.timeoutMs, 'timeoutMs', 1000, 30000, 10000),
      keyword: typeof body?.keyword === 'string' && body.keyword ? body.keyword.slice(0, 200) : null,
      isPublic: body?.isPublic === true,
      enabled: body?.enabled !== false,
      status: 'unknown', consecutiveFailures: 0, lastCheckedAt: null, sslExpiresAt: null,
      createdAt: ts, updatedAt: ts,
    };
    await this.store.createMonitor(monitor);
    this.schedule(monitor);
    await this.audit(workspaceId, user.id, 'monitor.create', 'monitor', monitor.id, { name: monitor.name, url: monitor.url });
    return { monitor: await this.withStats(monitor) };
  }

  private async withStats(monitor: ApiMonitor) {
    const checks = await this.store.listMonitorChecks(monitor.id, 100);
    const uptimePercent = checks.length ? Math.round((checks.filter((c) => c.isUp).length / checks.length) * 1000) / 10 : null;
    const times = checks.map((c) => c.responseMs).filter((v): v is number => v !== null);
    const avgResponseMs = times.length ? Math.round(times.reduce((a, b) => a + b, 0) / times.length) : null;
    const open = await this.store.findOpenIncident(monitor.id);
    return { ...monitor, uptimePercent, avgResponseMs, openIncidentId: open?.id ?? null, checksRecorded: checks.length };
  }

  async listMonitors(user: UserRecord, workspaceId: string) {
    await this.gate(user.id, workspaceId, 'monitor:read');
    const monitors = await this.store.listMonitors(workspaceId);
    return { monitors: await Promise.all(monitors.map((m) => this.withStats(m))) };
  }

  private async ownedMonitor(user: UserRecord, monitorId: string, permission: string): Promise<ApiMonitor> {
    const monitor = await this.store.findMonitor(monitorId);
    if (!monitor) fail(404, 'not_found', 'monitor not found');
    await this.gate(user.id, monitor!.workspaceId, permission);
    return monitor!;
  }

  async updateMonitor(user: UserRecord, monitorId: string, body: Record<string, unknown>) {
    const monitor = await this.ownedMonitor(user, monitorId, 'monitor:write');
    const next: ApiMonitor = { ...monitor, updatedAt: now() };
    if (body?.name !== undefined) next.name = str(body.name, 'name', 120);
    if (body?.url !== undefined) { next.url = str(body.url, 'url', 2000); await this.validateMonitorUrl(next.url); }
    if (body?.method !== undefined) {
      const method = String(body.method).toUpperCase();
      if (!['GET', 'HEAD', 'POST'].includes(method)) fail(400, 'validation', 'method must be GET, HEAD or POST');
      next.method = method;
    }
    if (body?.intervalSeconds !== undefined) next.intervalSeconds = optInt(body.intervalSeconds, 'intervalSeconds', 30, 86400, next.intervalSeconds);
    if (body?.expectedStatus !== undefined) next.expectedStatus = optInt(body.expectedStatus, 'expectedStatus', 100, 599, next.expectedStatus);
    if (body?.timeoutMs !== undefined) next.timeoutMs = optInt(body.timeoutMs, 'timeoutMs', 1000, 30000, next.timeoutMs);
    if (body?.keyword !== undefined) next.keyword = typeof body.keyword === 'string' && body.keyword ? body.keyword.slice(0, 200) : null;
    if (body?.isPublic !== undefined) next.isPublic = body.isPublic === true;
    if (body?.enabled !== undefined) {
      next.enabled = body.enabled === true;
      if (!next.enabled) next.status = 'paused';
      else if (next.status === 'paused') next.status = 'unknown';
    }
    await this.store.updateMonitor(next);
    this.schedule(next);
    return { monitor: await this.withStats(next) };
  }

  async deleteMonitor(user: UserRecord, monitorId: string) {
    const monitor = await this.ownedMonitor(user, monitorId, 'monitor:write');
    this.unschedule(monitorId);
    await this.store.deleteMonitor(monitorId);
    await this.audit(monitor.workspaceId, user.id, 'monitor.delete', 'monitor', monitorId, { name: monitor.name });
    return { deleted: true };
  }

  async listChecks(user: UserRecord, monitorId: string) {
    await this.ownedMonitor(user, monitorId, 'monitor:read');
    return { checks: await this.store.listMonitorChecks(monitorId, 100) };
  }

  async listIncidents(user: UserRecord, workspaceId: string) {
    await this.gate(user.id, workspaceId, 'monitor:read');
    return { incidents: await this.store.listIncidents(workspaceId) };
  }

  async checkNow(user: UserRecord, monitorId: string) {
    await this.ownedMonitor(user, monitorId, 'monitor:write');
    const check = await this.runCheck(monitorId);
    const monitor = await this.store.findMonitor(monitorId);
    return { check, monitor: monitor ? await this.withStats(monitor) : null };
  }

  private async sslExpiry(url: URL): Promise<string | null> {
    if (url.protocol !== 'https:') return null;
    return new Promise((resolve) => {
      const socket = tlsConnect({
        host: url.hostname, port: Number(url.port || 443), servername: url.hostname,
        timeout: 5000, rejectUnauthorized: false,
      }, () => {
        const cert = socket.getPeerCertificate();
        socket.end();
        const validTo = cert?.valid_to ? new Date(cert.valid_to) : null;
        resolve(validTo && !Number.isNaN(validTo.getTime()) ? validTo.toISOString() : null);
      });
      socket.on('error', () => resolve(null));
      socket.on('timeout', () => { socket.destroy(); resolve(null); });
    });
  }

  /** Execute one check (manual or scheduled). SSRF-validates every hop. */
  async runCheck(monitorId: string): Promise<MonitorCheck> {
    if (this.checking.has(monitorId)) {
      const monitor = await this.store.findMonitor(monitorId);
      return {
        id: randomUUID(), workspaceId: monitor?.workspaceId ?? '', monitorId,
        statusCode: null, responseMs: null, isUp: monitor?.status === 'up',
        error: 'check already in progress', checkedAt: now(),
      };
    }
    this.checking.add(monitorId);
    try {
      const monitor = await this.store.findMonitor(monitorId);
      if (!monitor) fail(404, 'not_found', 'monitor not found');
      const started = Date.now();
      let statusCode: number | null = null;
      let error: string | null = null;
      let bodyText = '';
      try {
        let current = await assertUrlAllowed(monitor!.url, this.allowPrivate());
        for (let hop = 0; hop <= 3; hop++) {
          const res = await fetch(current, {
            method: monitor!.method, redirect: 'manual',
            signal: AbortSignal.timeout(monitor!.timeoutMs),
            headers: { 'user-agent': 'DevPilotAI-Monitor/0.1' },
          });
          statusCode = res.status;
          if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.get('location')) {
            if (hop === 3) { error = 'too many redirects'; break; }
            current = await assertUrlAllowed(new URL(res.headers.get('location')!, current).toString(), this.allowPrivate());
            continue;
          }
          if (monitor!.keyword && monitor!.method !== 'HEAD') {
            bodyText = (await res.text()).slice(0, 262_144);
          } else {
            await res.body?.cancel().catch(() => undefined);
          }
          break;
        }
      } catch (e) {
        error = (e as Error).name === 'TimeoutError' || (e as Error).name === 'AbortError'
          ? `timeout after ${monitor!.timeoutMs}ms` : (e as Error).message.slice(0, 300);
      }
      const responseMs = Date.now() - started;
      let isUp = !error && statusCode === monitor!.expectedStatus;
      if (isUp && monitor!.keyword && !bodyText.includes(monitor!.keyword)) {
        isUp = false;
        error = `keyword not found in response body`;
      }
      const check: MonitorCheck = {
        id: randomUUID(), workspaceId: monitor!.workspaceId, monitorId,
        statusCode, responseMs, isUp, error, checkedAt: now(),
      };
      await this.store.createMonitorCheck(check);

      const sslExpiresAt = isUp ? await this.sslExpiry(new URL(monitor!.url)) : monitor!.sslExpiresAt;
      const updated: ApiMonitor = {
        ...monitor!,
        status: !monitor!.enabled ? 'paused' : isUp ? 'up' : 'down',
        consecutiveFailures: isUp ? 0 : monitor!.consecutiveFailures + 1,
        lastCheckedAt: check.checkedAt, sslExpiresAt, updatedAt: now(),
      };
      await this.store.updateMonitor(updated);

      const open = await this.store.findOpenIncident(monitorId);
      if (!isUp && updated.consecutiveFailures >= FAILURE_THRESHOLD && !open) {
        const incident: Incident = {
          id: randomUUID(), workspaceId: monitor!.workspaceId, monitorId,
          title: `${monitor!.name} is down`,
          description: error ?? `expected HTTP ${monitor!.expectedStatus}, got ${statusCode ?? 'no response'}`,
          severity: 'high', status: 'open', startedAt: now(), resolvedAt: null,
          createdAt: now(), updatedAt: now(),
        };
        await this.store.createIncident(incident);
        await this.notifyAdmins(monitor!.workspaceId, null, 'incident', incident.title, incident.description, incident.id);
        await this.audit(monitor!.workspaceId, null, 'incident.open', 'incident', incident.id, { monitorId, error });
        void emitAutomationEvent(monitor!.workspaceId, 'monitor.incident', { entityId: incident.id, incidentId: incident.id, monitorId, title: incident.title, projectId: null });
      } else if (isUp && open) {
        const resolved: Incident = { ...open, status: 'resolved', resolvedAt: now(), updatedAt: now() };
        await this.store.updateIncident(resolved);
        await this.notifyAdmins(monitor!.workspaceId, null, 'incident', `${monitor!.name} recovered`, 'Monitor checks are passing again.', resolved.id);
        await this.audit(monitor!.workspaceId, null, 'incident.resolve', 'incident', resolved.id, { monitorId });
      }
      return check;
    } finally {
      this.checking.delete(monitorId);
    }
  }

  /** Public status page: only monitors the workspace marked public. */
  async publicStatus(slug: string) {
    const workspace = await this.store.findWorkspaceBySlug(slug);
    if (!workspace) fail(404, 'not_found', 'status page not found');
    const monitors = (await this.store.listMonitors(workspace!.id)).filter((m) => m.isPublic);
    const items = [];
    for (const m of monitors) {
      const stats = await this.withStats(m);
      items.push({
        name: m.name, status: m.status, uptimePercent: stats.uptimePercent,
        avgResponseMs: stats.avgResponseMs, lastCheckedAt: m.lastCheckedAt,
        openIncident: Boolean(stats.openIncidentId),
      });
    }
    const overall = items.some((i) => i.status === 'down') ? 'down'
      : items.length && items.every((i) => i.status === 'up') ? 'up' : 'degraded';
    return { workspace: workspace!.name, slug: workspace!.slug, overall, monitors: items, generatedAt: now() };
  }
}

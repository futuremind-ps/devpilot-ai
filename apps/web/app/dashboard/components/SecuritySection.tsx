'use client';
import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import { useTranslations } from 'next-intl';
import { api } from '../../../lib/api';
import { useLocale } from '../../../lib/i18n';
import type {
  Project, SecurityFinding, SecurityFindingStatus, SecurityScan,
  SecurityScanResult, SecuritySeverity, SecuritySummary, SecurityToolName,
  Task, WorkspaceRole,
} from '../../../lib/types';

const enc = encodeURIComponent;
const SEVERITIES: SecuritySeverity[] = ['critical', 'high', 'medium', 'low', 'info'];
const FINDING_STATUSES: SecurityFindingStatus[] = [
  'open', 'acknowledged', 'resolved', 'false_positive',
];
const TOOLS: SecurityToolName[] = ['semgrep', 'trivy', 'gitleaks', 'zap'];
const SCAN_TYPES = ['dependencies', 'code', 'import'];

const SEVERITY_COLORS: Record<SecuritySeverity, string> = {
  critical: 'var(--error)',
  high: 'var(--error)',
  medium: 'var(--warning)',
  low: 'var(--lavender)',
  info: 'var(--muted)',
};

const preStyle: CSSProperties = {
  whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', overflowX: 'auto',
  background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: 10,
  padding: '10px 12px', fontSize: 13, lineHeight: 1.6, margin: '8px 0',
  maxHeight: 360, overflowY: 'auto',
};
const monoStyle: CSSProperties = {
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 13,
};

type SecurityTab = 'dependencies' | 'code' | 'import' | 'scans' | 'findings';
const TABS: SecurityTab[] = ['dependencies', 'code', 'import', 'scans', 'findings'];

interface CodeFile { path: string; content: string }

interface Props {
  workspaceId: string;
  role?: WorkspaceRole;
}

/**
 * Phase 5 security section: severity summary, dependency/code scans, external
 * report import (Semgrep/Trivy/Gitleaks/ZAP), scan history with SBOM download
 * for dependency scans, and findings with status/severity filters, status
 * changes, and task creation. viewer is read-only. API error messages are
 * shown exactly as the server sends them. Mount with key={workspaceId}.
 */
export default function SecuritySection({ workspaceId, role }: Props) {
  const t = useTranslations();
  const { locale } = useLocale();
  const canWrite = role === 'owner' || role === 'admin' || role === 'member';

  const [tab, setTab] = useState<SecurityTab>('findings');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');

  const [summary, setSummary] = useState<SecuritySummary | null>(null);
  const [scans, setScans] = useState<SecurityScan[]>([]);
  const [findings, setFindings] = useState<SecurityFinding[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);

  // Dependency scan form.
  const [depFilename, setDepFilename] = useState('');
  const [depContent, setDepContent] = useState('');

  // Code scan form (one or more files).
  const [codeFiles, setCodeFiles] = useState<CodeFile[]>([{ path: '', content: '' }]);

  // Import form.
  const [importTool, setImportTool] = useState<SecurityToolName>('semgrep');
  const [importReport, setImportReport] = useState('');

  // Findings filters + task creation.
  const [statusFilter, setStatusFilter] = useState('');
  const [severityFilter, setSeverityFilter] = useState('');
  const [findingsLoading, setFindingsLoading] = useState(false);
  const [taskProjectId, setTaskProjectId] = useState('');

  // Scan detail + SBOM preview.
  const [selectedScan, setSelectedScan] = useState<SecurityScan | null>(null);
  const [selectedScanFindings, setSelectedScanFindings] = useState<SecurityFinding[]>([]);
  const [scanDetailLoading, setScanDetailLoading] = useState(false);
  const [sbomPreview, setSbomPreview] = useState<{ scanId: string; text: string } | null>(null);

  const fmtNum = useCallback(
    (n: number) => new Intl.NumberFormat(locale === 'ar' ? 'ar' : 'en').format(n),
    [locale],
  );
  const fmtDateTime = useCallback((iso: string | null | undefined): string => {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return new Intl.DateTimeFormat(locale === 'ar' ? 'ar' : 'en', {
      dateStyle: 'medium', timeStyle: 'short',
    }).format(d);
  }, [locale]);

  /** Show the server error message exactly as sent. */
  const fail = useCallback((e: unknown) => {
    setError(e instanceof Error ? e.message : t('common.requestFailed'));
  }, [t]);

  const loadFindings = useCallback(async (status: string, severity: string) => {
    const params = new URLSearchParams();
    if (status) params.set('status', status);
    if (severity) params.set('severity', severity);
    const query = params.toString();
    const r = await api<{ findings: SecurityFinding[] }>(
      `/workspaces/${enc(workspaceId)}/security/findings${query ? `?${query}` : ''}`,
    );
    setFindings(r.findings ?? []);
  }, [workspaceId]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    const [sum, scanList, findingList, proj] = await Promise.allSettled([
      api<SecuritySummary>(`/workspaces/${enc(workspaceId)}/security/summary`),
      api<{ scans: SecurityScan[] }>(`/workspaces/${enc(workspaceId)}/security/scans`),
      api<{ findings: SecurityFinding[] }>(
        `/workspaces/${enc(workspaceId)}/security/findings`,
      ),
      api<{ projects: Project[] }>(`/projects?workspaceId=${enc(workspaceId)}`),
    ]);
    if (sum.status === 'fulfilled') setSummary(sum.value);
    if (scanList.status === 'fulfilled') setScans(scanList.value.scans ?? []);
    if (findingList.status === 'fulfilled') setFindings(findingList.value.findings ?? []);
    if (proj.status === 'fulfilled') {
      const list = proj.value.projects ?? [];
      setProjects(list);
      setTaskProjectId((cur) => (list.some((p) => p.id === cur) ? cur : list[0]?.id ?? ''));
    }
    const rejected = [sum, scanList, findingList, proj]
      .filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (rejected.length > 0) fail(rejected[0].reason);
    setLoading(false);
  }, [fail, workspaceId]);

  useEffect(() => { void loadAll(); }, [loadAll]);

  async function refresh() {
    setError('');
    setNotice('');
    setStatusFilter('');
    setSeverityFilter('');
    await loadAll();
  }

  /** After a scan: record it, refresh summary + findings, jump to findings. */
  async function afterScan(result: SecurityScanResult) {
    setScans((ss) => [result.scan, ...ss.filter((s) => s.id !== result.scan.id)]);
    setNotice(t('security.scanDone', { count: (result.findings ?? []).length }));
    setStatusFilter('');
    setSeverityFilter('');
    setTab('findings');
    const [sum] = await Promise.allSettled([
      api<SecuritySummary>(`/workspaces/${enc(workspaceId)}/security/summary`),
      loadFindings('', ''),
    ]);
    if (sum.status === 'fulfilled') setSummary(sum.value);
  }

  /* ---- Scan submissions ---- */

  function onDependencyFile(file: File | undefined) {
    if (!file) return;
    setError('');
    setNotice('');
    const reader = new FileReader();
    reader.onload = () => {
      setDepContent(typeof reader.result === 'string' ? reader.result : '');
      setDepFilename(file.name);
      setNotice(t('security.fileLoaded', { name: file.name }));
    };
    reader.onerror = () => setError(t('security.fileReadError', { name: file.name }));
    reader.readAsText(file);
  }

  async function runDependencyScan() {
    setError('');
    setNotice('');
    if (!depContent.trim()) {
      setError(t('security.dependencyContentRequired'));
      return;
    }
    setBusy('scan-dependencies');
    try {
      const r = await api<SecurityScanResult>(
        `/workspaces/${enc(workspaceId)}/security/scans/dependencies`,
        {
          method: 'POST',
          body: {
            content: depContent,
            ...(depFilename.trim() ? { filename: depFilename.trim() } : {}),
          },
        },
      );
      setDepContent('');
      setDepFilename('');
      await afterScan(r);
    } catch (e) { fail(e); } finally { setBusy(''); }
  }

  async function runCodeScan() {
    setError('');
    setNotice('');
    const files = codeFiles
      .map((f) => ({ path: f.path.trim(), content: f.content }))
      .filter((f) => f.path || f.content.trim());
    if (files.length === 0 || files.some((f) => !f.path || !f.content.trim())) {
      setError(t('security.codeFileRequired'));
      return;
    }
    setBusy('scan-code');
    try {
      const r = await api<SecurityScanResult>(
        `/workspaces/${enc(workspaceId)}/security/scans/code`,
        { method: 'POST', body: { files } },
      );
      setCodeFiles([{ path: '', content: '' }]);
      await afterScan(r);
    } catch (e) { fail(e); } finally { setBusy(''); }
  }

  async function runImport() {
    setError('');
    setNotice('');
    if (!importReport.trim()) {
      setError(t('security.reportRequired'));
      return;
    }
    // Send parsed JSON when possible; the API also accepts a raw text report.
    let report: unknown = importReport;
    try { report = JSON.parse(importReport) as unknown; } catch { /* keep text */ }
    setBusy('scan-import');
    try {
      const r = await api<SecurityScanResult>(
        `/workspaces/${enc(workspaceId)}/security/scans/import`,
        { method: 'POST', body: { tool: importTool, report } },
      );
      setImportReport('');
      await afterScan(r);
    } catch (e) { fail(e); } finally { setBusy(''); }
  }

  /* ---- Scans list, detail, SBOM ---- */

  async function openScan(scan: SecurityScan) {
    setError('');
    setSelectedScan(scan);
    setSelectedScanFindings([]);
    setScanDetailLoading(true);
    try {
      const r = await api<SecurityScanResult>(`/security/scans/${enc(scan.id)}`);
      setSelectedScan(r.scan ?? scan);
      setSelectedScanFindings(r.findings ?? []);
      setScans((ss) => ss.map((s) => (s.id === (r.scan ?? scan).id ? (r.scan ?? scan) : s)));
    } catch (e) { fail(e); } finally { setScanDetailLoading(false); }
  }

  async function fetchSbom(scan: SecurityScan): Promise<string> {
    const sbom = await api<unknown>(`/security/scans/${enc(scan.id)}/sbom`);
    return JSON.stringify(sbom, null, 2);
  }

  async function viewSbom(scan: SecurityScan) {
    setError('');
    setNotice('');
    if (sbomPreview?.scanId === scan.id) {
      setSbomPreview(null);
      return;
    }
    setBusy(`sbom-view:${scan.id}`);
    try {
      setSbomPreview({ scanId: scan.id, text: await fetchSbom(scan) });
    } catch (e) { fail(e); } finally { setBusy(''); }
  }

  async function downloadSbom(scan: SecurityScan) {
    setError('');
    setNotice('');
    setBusy(`sbom-download:${scan.id}`);
    try {
      const text = sbomPreview?.scanId === scan.id ? sbomPreview.text : await fetchSbom(scan);
      const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `sbom-${scan.id}.json`;
      a.click();
      URL.revokeObjectURL(url);
      setNotice(t('security.sbomDownloaded'));
    } catch (e) { fail(e); } finally { setBusy(''); }
  }

  /* ---- Findings ---- */

  async function applyFilters(status: string, severity: string) {
    setStatusFilter(status);
    setSeverityFilter(severity);
    setError('');
    setFindingsLoading(true);
    try {
      await loadFindings(status, severity);
    } catch (e) { fail(e); } finally { setFindingsLoading(false); }
  }

  function replaceFinding(updated: SecurityFinding) {
    setFindings((fs) => fs.map((f) => (f.id === updated.id ? updated : f)));
    setSelectedScanFindings((fs) => fs.map((f) => (f.id === updated.id ? updated : f)));
  }

  async function changeFindingStatus(finding: SecurityFinding, status: SecurityFindingStatus) {
    setError('');
    setNotice('');
    setBusy(`finding-status:${finding.id}`);
    try {
      const r = await api<{ finding: SecurityFinding }>(
        `/security/findings/${enc(finding.id)}`,
        { method: 'PATCH', body: { status } },
      );
      replaceFinding(r.finding);
      setNotice(t('security.findingStatusUpdated', {
        title: r.finding.title,
        status: t(`security.findingStatus.${r.finding.status}`),
      }));
      // Summary counts changed; refresh them without blanking the list.
      api<SecuritySummary>(`/workspaces/${enc(workspaceId)}/security/summary`)
        .then(setSummary)
        .catch(() => {});
    } catch (e) { fail(e); } finally { setBusy(''); }
  }

  async function createTaskFromFinding(finding: SecurityFinding) {
    if (!taskProjectId) {
      setError(t('security.projectRequired'));
      return;
    }
    setError('');
    setNotice('');
    setBusy(`finding-task:${finding.id}`);
    try {
      const r = await api<{ task: Task; finding: SecurityFinding }>(
        `/security/findings/${enc(finding.id)}/task`,
        { method: 'POST', body: { projectId: taskProjectId } },
      );
      replaceFinding(r.finding);
      setNotice(t('security.taskCreated', { title: r.task?.title ?? finding.title }));
    } catch (e) { fail(e); } finally { setBusy(''); }
  }

  /* ---- Render helpers ---- */

  const scanTypeLabel = (scanType: string) => (
    SCAN_TYPES.includes(scanType) ? t(`security.scanType.${scanType}`) : scanType
  );

  const scanSummaryChips = (scan: SecurityScan) => {
    const s = scan.summary;
    if (s == null) return null;
    if (typeof s === 'string') {
      return s ? <span className="chip">{s}</span> : null;
    }
    if (typeof s === 'object' && !Array.isArray(s)) {
      const entries = Object.entries(s as Record<string, unknown>)
        .filter(([, v]) => typeof v === 'number' || typeof v === 'string');
      if (entries.length === 0) return null;
      return (
        <>
          {entries.map(([key, value]) => (
            <span key={key} className="chip">
              <code dir="ltr">{key}</code>: {String(value)}
            </span>
          ))}
        </>
      );
    }
    return null;
  };

  const findingItem = (finding: SecurityFinding, withActions: boolean) => (
    <li key={finding.id} style={{ display: 'block' }}>
      <div className="row" style={{ gap: 6 }}>
        <strong style={{ overflowWrap: 'anywhere' }}>{finding.title}</strong>
        <span
          className="badge"
          style={{ color: SEVERITY_COLORS[finding.severity] ?? 'var(--muted)' }}
        >
          {SEVERITIES.includes(finding.severity)
            ? t(`security.severity.${finding.severity}`) : finding.severity}
        </span>
        <span className="badge">
          {FINDING_STATUSES.includes(finding.status)
            ? t(`security.findingStatus.${finding.status}`) : finding.status}
        </span>
        {finding.cveId && (
          <span className="chip"><code dir="ltr">{finding.cveId}</code></span>
        )}
        {finding.packageName && (
          <span className="chip">
            <code dir="ltr">
              {finding.packageName}
              {finding.packageVersion ? `@${finding.packageVersion}` : ''}
            </code>
          </span>
        )}
        {finding.fixedVersion && (
          <span className="chip">
            {t('security.fixedVersion')}: <code dir="ltr">{finding.fixedVersion}</code>
          </span>
        )}
        {finding.filePath && (
          <span className="chip">
            <code dir="ltr">
              {finding.filePath}
              {finding.line != null ? `:${finding.line}` : ''}
            </code>
          </span>
        )}
        <span className="chip">{fmtDateTime(finding.createdAt)}</span>
        {finding.taskId && (
          <span className="chip">
            {t('security.linkedTask')}: <code dir="ltr">{finding.taskId}</code>
          </span>
        )}
      </div>
      {finding.description && (
        <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: '8px 0 0' }}>
          {finding.description}
        </p>
      )}
      {finding.evidence && (
        <>
          <p className="muted" style={{ margin: '10px 0 0' }}>{t('security.evidence')}</p>
          <pre dir="ltr" style={{ ...preStyle, ...monoStyle }}>{finding.evidence}</pre>
        </>
      )}
      {withActions && canWrite && (
        <div className="row" style={{ marginTop: 10 }}>
          <label htmlFor={`security-finding-status-${finding.id}`} style={{ margin: 0 }}>
            {t('security.changeStatus')}
          </label>
          <select
            id={`security-finding-status-${finding.id}`}
            style={{ width: 'auto' }}
            value={finding.status}
            disabled={busy === `finding-status:${finding.id}`}
            onChange={(e) => void changeFindingStatus(
              finding, e.target.value as SecurityFindingStatus,
            )}
          >
            {FINDING_STATUSES.map((status) => (
              <option key={status} value={status}>
                {t(`security.findingStatus.${status}`)}
              </option>
            ))}
          </select>
          {!finding.taskId && (
            <button
              className="btn secondary small"
              disabled={!taskProjectId || busy === `finding-task:${finding.id}`}
              onClick={() => void createTaskFromFinding(finding)}
            >
              {busy === `finding-task:${finding.id}`
                ? t('security.creatingTask') : t('security.createTask')}
            </button>
          )}
        </div>
      )}
    </li>
  );

  const scanActions = (scan: SecurityScan) => (
    <span className="row" style={{ gap: 6 }}>
      <button
        className="btn secondary small"
        aria-pressed={selectedScan?.id === scan.id}
        onClick={() => void openScan(scan)}
      >
        {t('security.viewScan')}
      </button>
      {scan.scanType === 'dependencies' && (
        <>
          <button
            className="btn secondary small"
            disabled={busy === `sbom-view:${scan.id}`}
            onClick={() => void viewSbom(scan)}
          >
            {sbomPreview?.scanId === scan.id
              ? t('security.hideSbom') : t('security.viewSbom')}
          </button>
          <button
            className="btn secondary small"
            disabled={busy === `sbom-download:${scan.id}`}
            onClick={() => void downloadSbom(scan)}
          >
            {t('security.downloadSbom')}
          </button>
        </>
      )}
    </span>
  );

  return (
    <section className="panel">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h2 style={{ margin: 0 }}>{t('security.title')}</h2>
        <button
          className="btn secondary small"
          disabled={loading}
          onClick={() => void refresh()}
        >
          {t('common.refresh')}
        </button>
      </div>
      <p className="muted">{t('security.subtitle')}</p>
      {!canWrite && <p className="muted">{t('security.viewerReadOnly')}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="notice" role="status">{notice}</p>}
      {loading && <p className="muted">{t('common.loading')}</p>}

      {summary && (
        <>
          <div className="stat-grid">
            {SEVERITIES.map((severity) => (
              <div key={severity} className="stat-card">
                <div className="value" style={{ color: SEVERITY_COLORS[severity] }}>
                  {fmtNum(summary.openBySeverity?.[severity] ?? 0)}
                </div>
                <div className="label">
                  {t('security.openSeverity', { severity: t(`security.severity.${severity}`) })}
                </div>
              </div>
            ))}
            <div className="stat-card">
              <div className="value">{fmtNum(summary.totalScans ?? 0)}</div>
              <div className="label">{t('security.totalScans')}</div>
            </div>
            <div className="stat-card">
              <div
                className="value"
                style={{ color: (summary.criticalOpen ?? 0) > 0 ? 'var(--error)' : 'var(--success)' }}
              >
                {fmtNum(summary.criticalOpen ?? 0)}
              </div>
              <div className="label">{t('security.criticalOpen')}</div>
            </div>
          </div>
          <div className="row" style={{ gap: 6 }}>
            {FINDING_STATUSES.map((status) => (
              <span key={status} className="chip">
                {t(`security.findingStatus.${status}`)}:{' '}
                {fmtNum(summary.byStatus?.[status] ?? 0)}
              </span>
            ))}
          </div>
          <h3>{t('security.toolsTitle')}</h3>
          <div className="row" style={{ gap: 6 }}>
            {TOOLS.map((tool) => {
              const info = summary.tools?.[tool];
              return (
                <span key={tool} className="chip">
                  {t(`security.toolName.${tool}`)}:{' '}
                  {info?.available ? t('security.toolAvailable') : t('security.toolUnavailable')}
                  {' · '}
                  {info?.importSupported
                    ? t('security.toolImportSupported')
                    : t('security.toolImportUnsupported')}
                </span>
              );
            })}
          </div>
        </>
      )}

      <div className="tabs" role="group" aria-label={t('security.title')}>
        {TABS.map((key) => (
          <button
            key={key}
            className="btn secondary"
            type="button"
            aria-pressed={tab === key}
            onClick={() => setTab(key)}
          >
            {t(`security.tabs.${key}`)}
          </button>
        ))}
      </div>

      {tab === 'dependencies' && (
        <div>
          <p className="muted">{t('security.dependenciesHint')}</p>
          {canWrite ? (
            <>
              <label htmlFor="security-dep-file">{t('security.uploadFile')}</label>
              <input
                id="security-dep-file"
                type="file"
                accept=".json,.txt,text/plain,application/json"
                onChange={(e) => {
                  onDependencyFile(e.target.files?.[0]);
                  e.target.value = '';
                }}
              />
              <label htmlFor="security-dep-filename">{t('security.filename')}</label>
              <input
                id="security-dep-filename"
                dir="ltr"
                placeholder={t('security.filenamePlaceholder')}
                value={depFilename}
                onChange={(e) => setDepFilename(e.target.value)}
              />
              <label htmlFor="security-dep-content">{t('security.dependencyContent')}</label>
              <textarea
                id="security-dep-content"
                dir="ltr"
                rows={12}
                style={monoStyle}
                placeholder={t('security.dependencyContentPlaceholder')}
                value={depContent}
                onChange={(e) => setDepContent(e.target.value)}
              />
              <div className="row" style={{ marginTop: 10 }}>
                <button
                  className="btn"
                  disabled={!depContent.trim() || busy === 'scan-dependencies'}
                  onClick={() => void runDependencyScan()}
                >
                  {busy === 'scan-dependencies'
                    ? t('security.scanning') : t('security.runDependencyScan')}
                </button>
              </div>
            </>
          ) : (
            <p className="muted">{t('security.viewerReadOnly')}</p>
          )}
        </div>
      )}

      {tab === 'code' && (
        <div>
          <p className="muted">{t('security.codeHint')}</p>
          {canWrite ? (
            <>
              {codeFiles.map((file, index) => (
                <div key={index} style={{ marginTop: index === 0 ? 0 : 18 }}>
                  <label htmlFor={`security-code-path-${index}`}>
                    {t('security.filePath')}
                  </label>
                  <input
                    id={`security-code-path-${index}`}
                    dir="ltr"
                    placeholder={t('security.filePathPlaceholder')}
                    value={file.path}
                    onChange={(e) => setCodeFiles((fs) => fs.map(
                      (f, i) => (i === index ? { ...f, path: e.target.value } : f),
                    ))}
                  />
                  <label htmlFor={`security-code-content-${index}`}>
                    {t('security.fileContent')}
                  </label>
                  <textarea
                    id={`security-code-content-${index}`}
                    dir="ltr"
                    rows={10}
                    style={monoStyle}
                    placeholder={t('security.fileContentPlaceholder')}
                    value={file.content}
                    onChange={(e) => setCodeFiles((fs) => fs.map(
                      (f, i) => (i === index ? { ...f, content: e.target.value } : f),
                    ))}
                  />
                  {codeFiles.length > 1 && (
                    <div className="row" style={{ marginTop: 8 }}>
                      <button
                        className="btn danger small"
                        onClick={() => setCodeFiles((fs) => fs.filter((_, i) => i !== index))}
                      >
                        {t('security.removeFile')}
                      </button>
                    </div>
                  )}
                </div>
              ))}
              <div className="row" style={{ marginTop: 12 }}>
                <button
                  className="btn secondary"
                  onClick={() => setCodeFiles((fs) => [...fs, { path: '', content: '' }])}
                >
                  {t('security.addFile')}
                </button>
                <button
                  className="btn"
                  disabled={busy === 'scan-code'}
                  onClick={() => void runCodeScan()}
                >
                  {busy === 'scan-code' ? t('security.scanning') : t('security.runCodeScan')}
                </button>
              </div>
            </>
          ) : (
            <p className="muted">{t('security.viewerReadOnly')}</p>
          )}
        </div>
      )}

      {tab === 'import' && (
        <div>
          <p className="muted">{t('security.importHint')}</p>
          {canWrite ? (
            <>
              <label htmlFor="security-import-tool">{t('security.importTool')}</label>
              <select
                id="security-import-tool"
                value={importTool}
                onChange={(e) => setImportTool(e.target.value as SecurityToolName)}
              >
                {TOOLS.map((tool) => (
                  <option key={tool} value={tool}>
                    {t(`security.toolName.${tool}`)}
                    {summary?.tools?.[tool]
                      ? ` (${summary.tools[tool]?.importSupported
                        ? t('security.toolImportSupported')
                        : t('security.toolImportUnsupported')})`
                      : ''}
                  </option>
                ))}
              </select>
              <label htmlFor="security-import-report">{t('security.report')}</label>
              <textarea
                id="security-import-report"
                dir="ltr"
                rows={12}
                style={monoStyle}
                placeholder={t('security.reportPlaceholder')}
                value={importReport}
                onChange={(e) => setImportReport(e.target.value)}
              />
              <div className="row" style={{ marginTop: 10 }}>
                <button
                  className="btn"
                  disabled={!importReport.trim() || busy === 'scan-import'}
                  onClick={() => void runImport()}
                >
                  {busy === 'scan-import' ? t('security.importing') : t('security.runImport')}
                </button>
              </div>
            </>
          ) : (
            <p className="muted">{t('security.viewerReadOnly')}</p>
          )}
        </div>
      )}

      {tab === 'scans' && (
        <div>
          {!loading && scans.length === 0 && !error && (
            <p className="muted">{t('security.emptyScans')}</p>
          )}
          <ul className="clean">
            {scans.map((scan) => (
              <li key={scan.id} style={{ display: 'block' }}>
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <span className="row" style={{ gap: 6 }}>
                    <strong>{scanTypeLabel(scan.scanType)}</strong>
                    <span className="badge">{scan.status}</span>
                    {scan.source && <span className="chip">{scan.source}</span>}
                  </span>
                  {scanActions(scan)}
                </div>
                <div className="row" style={{ gap: 6, marginTop: 6 }}>
                  <span className="chip">
                    {t('security.startedAt')}: {fmtDateTime(scan.createdAt)}
                  </span>
                  <span className="chip">
                    {t('security.completedAt')}: {fmtDateTime(scan.completedAt)}
                  </span>
                  {scanSummaryChips(scan)}
                </div>
                {sbomPreview?.scanId === scan.id && (
                  <pre dir="ltr" style={{ ...preStyle, ...monoStyle }}>{sbomPreview.text}</pre>
                )}
              </li>
            ))}
          </ul>

          {selectedScan && (
            <div style={{ marginTop: 16 }}>
              <h3>
                {t('security.scanDetailTitle', { type: scanTypeLabel(selectedScan.scanType) })}
              </h3>
              <div className="row" style={{ gap: 6 }}>
                <span className="badge">{selectedScan.status}</span>
                {selectedScan.source && <span className="chip">{selectedScan.source}</span>}
                <span className="chip">
                  {t('security.startedAt')}: {fmtDateTime(selectedScan.createdAt)}
                </span>
                <span className="chip">
                  {t('security.completedAt')}: {fmtDateTime(selectedScan.completedAt)}
                </span>
                {scanSummaryChips(selectedScan)}
              </div>
              {scanDetailLoading && <p className="muted">{t('common.loading')}</p>}
              {!scanDetailLoading && selectedScanFindings.length === 0 && (
                <p className="muted">{t('security.noFindings')}</p>
              )}
              <ul className="clean">
                {selectedScanFindings.map((finding) => findingItem(finding, true))}
              </ul>
            </div>
          )}
        </div>
      )}

      {tab === 'findings' && (
        <div>
          <div className="row" style={{ marginTop: 6 }}>
            <span>
              <label htmlFor="security-filter-status">{t('security.filterStatus')}</label>
              <select
                id="security-filter-status"
                style={{ width: 'auto' }}
                value={statusFilter}
                onChange={(e) => void applyFilters(e.target.value, severityFilter)}
              >
                <option value="">{t('security.allStatuses')}</option>
                {FINDING_STATUSES.map((status) => (
                  <option key={status} value={status}>
                    {t(`security.findingStatus.${status}`)}
                  </option>
                ))}
              </select>
            </span>
            <span>
              <label htmlFor="security-filter-severity">{t('security.filterSeverity')}</label>
              <select
                id="security-filter-severity"
                style={{ width: 'auto' }}
                value={severityFilter}
                onChange={(e) => void applyFilters(statusFilter, e.target.value)}
              >
                <option value="">{t('security.allSeverities')}</option>
                {SEVERITIES.map((severity) => (
                  <option key={severity} value={severity}>
                    {t(`security.severity.${severity}`)}
                  </option>
                ))}
              </select>
            </span>
            {canWrite && (
              <span>
                <label htmlFor="security-task-project">{t('security.taskProject')}</label>
                <select
                  id="security-task-project"
                  style={{ width: 'auto' }}
                  value={taskProjectId}
                  onChange={(e) => setTaskProjectId(e.target.value)}
                >
                  {projects.length === 0 && (
                    <option value="">{t('security.noProjects')}</option>
                  )}
                  {projects.map((project) => (
                    <option key={project.id} value={project.id}>{project.name}</option>
                  ))}
                </select>
              </span>
            )}
          </div>
          {canWrite && projects.length === 0 && !loading && (
            <p className="muted">{t('security.noProjectsHint')}</p>
          )}
          {findingsLoading && <p className="muted">{t('common.loading')}</p>}
          {!loading && !findingsLoading && findings.length === 0 && !error && (
            <p className="muted">{t('security.emptyFindings')}</p>
          )}
          <ul className="clean">
            {findings.map((finding) => findingItem(finding, true))}
          </ul>
        </div>
      )}
    </section>
  );
}

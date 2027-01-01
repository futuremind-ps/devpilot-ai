'use client';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { api } from '../../../lib/api';
import { useLocale } from '../../../lib/i18n';
import type {
  Incident, Monitor, MonitorCheck, MonitorInput, MonitorStatus, WorkspaceRole,
} from '../../../lib/types';

const enc = encodeURIComponent;
const METHODS = ['GET', 'POST', 'HEAD'];
const MONITOR_STATUSES: MonitorStatus[] = ['up', 'down', 'degraded', 'paused', 'unknown'];

const STATUS_COLORS: Record<MonitorStatus, string> = {
  up: 'var(--success)',
  down: 'var(--error)',
  degraded: 'var(--warning)',
  paused: 'var(--muted)',
  unknown: 'var(--muted)',
};

interface MonitorForm {
  name: string;
  url: string;
  method: string;
  intervalSeconds: string;
  expectedStatus: string;
  timeoutMs: string;
  keyword: string;
  isPublic: boolean;
  enabled: boolean;
}

const EMPTY_FORM: MonitorForm = {
  name: '',
  url: '',
  method: 'GET',
  intervalSeconds: '300',
  expectedStatus: '200',
  timeoutMs: '10000',
  keyword: '',
  isPublic: false,
  enabled: true,
};

interface Props {
  workspaceId: string;
  role?: WorkspaceRole;
  /** When known, links to the public status page /status/<slug>. */
  workspaceSlug?: string;
}

/**
 * Phase 5 monitoring section: uptime monitors (create, check now,
 * enable/disable, delete, check history), incidents, and a link to the
 * public status page when the workspace slug is known. viewer is read-only.
 * API error messages are shown exactly as the server sends them.
 * Mount with key={workspaceId}.
 */
export default function MonitoringSection({ workspaceId, role, workspaceSlug }: Props) {
  const t = useTranslations();
  const { locale } = useLocale();
  const canWrite = role === 'owner' || role === 'admin' || role === 'member';

  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');

  const [monitors, setMonitors] = useState<Monitor[]>([]);
  const [incidents, setIncidents] = useState<Incident[]>([]);
  const [form, setForm] = useState<MonitorForm>(EMPTY_FORM);

  const [checksMonitorId, setChecksMonitorId] = useState('');
  const [checks, setChecks] = useState<MonitorCheck[]>([]);
  const [checksLoading, setChecksLoading] = useState(false);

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

  const loadAll = useCallback(async () => {
    setLoading(true);
    const [monitorList, incidentList] = await Promise.allSettled([
      api<{ monitors: Monitor[] }>(`/workspaces/${enc(workspaceId)}/monitors`),
      api<{ incidents: Incident[] }>(`/workspaces/${enc(workspaceId)}/incidents`),
    ]);
    if (monitorList.status === 'fulfilled') setMonitors(monitorList.value.monitors ?? []);
    if (incidentList.status === 'fulfilled') setIncidents(incidentList.value.incidents ?? []);
    const rejected = [monitorList, incidentList]
      .filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (rejected.length > 0) fail(rejected[0].reason);
    setLoading(false);
  }, [fail, workspaceId]);

  useEffect(() => { void loadAll(); }, [loadAll]);

  async function refresh() {
    setError('');
    setNotice('');
    await loadAll();
    if (checksMonitorId) await loadChecks(checksMonitorId).catch(fail);
  }

  function replaceMonitor(updated: Monitor) {
    setMonitors((ms) => ms.map((m) => (m.id === updated.id ? updated : m)));
  }

  /* ---- Monitor actions ---- */

  async function createMonitor() {
    setError('');
    setNotice('');
    if (!form.name.trim() || !form.url.trim()) {
      setError(t('monitoring.nameUrlRequired'));
      return;
    }
    const intervalSeconds = Number(form.intervalSeconds);
    const expectedStatus = Number(form.expectedStatus);
    const timeoutMs = Number(form.timeoutMs);
    if (
      !Number.isFinite(intervalSeconds) || intervalSeconds <= 0
      || !Number.isFinite(expectedStatus) || expectedStatus <= 0
      || !Number.isFinite(timeoutMs) || timeoutMs <= 0
    ) {
      setError(t('monitoring.invalidNumber'));
      return;
    }
    const body: MonitorInput = {
      name: form.name.trim(),
      url: form.url.trim(),
      method: form.method,
      intervalSeconds: Math.trunc(intervalSeconds),
      expectedStatus: Math.trunc(expectedStatus),
      timeoutMs: Math.trunc(timeoutMs),
      ...(form.keyword.trim() ? { keyword: form.keyword.trim() } : {}),
      isPublic: form.isPublic,
      enabled: form.enabled,
    };
    setBusy('monitor-create');
    try {
      const r = await api<{ monitor: Monitor }>(
        `/workspaces/${enc(workspaceId)}/monitors`,
        { method: 'POST', body },
      );
      setMonitors((ms) => [r.monitor, ...ms.filter((m) => m.id !== r.monitor.id)]);
      setForm(EMPTY_FORM);
      setNotice(t('monitoring.monitorCreated', { name: r.monitor.name }));
    } catch (e) { fail(e); } finally { setBusy(''); }
  }

  async function checkNow(monitor: Monitor) {
    setError('');
    setNotice('');
    setBusy(`monitor-check:${monitor.id}`);
    try {
      const r = await api<{ check: MonitorCheck; monitor: Monitor }>(
        `/monitors/${enc(monitor.id)}/check`,
        { method: 'POST' },
      );
      if (r.monitor) replaceMonitor(r.monitor);
      if (checksMonitorId === monitor.id && r.check) {
        setChecks((cs) => [r.check, ...cs.filter((c) => c.id !== r.check.id)]);
      }
      setNotice(t(r.check?.isUp ? 'monitoring.checkUp' : 'monitoring.checkDown', {
        name: monitor.name,
        statusCode: r.check?.statusCode ?? '—',
        responseMs: r.check?.responseMs ?? '—',
      }));
      // A check may open/resolve an incident; refresh that list quietly.
      api<{ incidents: Incident[] }>(`/workspaces/${enc(workspaceId)}/incidents`)
        .then((res) => setIncidents(res.incidents ?? []))
        .catch(() => {});
    } catch (e) { fail(e); } finally { setBusy(''); }
  }

  async function toggleMonitor(monitor: Monitor) {
    setError('');
    setNotice('');
    setBusy(`monitor-toggle:${monitor.id}`);
    try {
      const r = await api<{ monitor?: Monitor }>(`/monitors/${enc(monitor.id)}`, {
        method: 'PATCH',
        body: { enabled: !monitor.enabled },
      });
      replaceMonitor(r.monitor ?? { ...monitor, enabled: !monitor.enabled });
      setNotice(t(monitor.enabled ? 'monitoring.monitorDisabled' : 'monitoring.monitorEnabled', {
        name: monitor.name,
      }));
    } catch (e) { fail(e); } finally { setBusy(''); }
  }

  async function deleteMonitor(monitor: Monitor) {
    if (!window.confirm(t('monitoring.deleteConfirm', { name: monitor.name }))) return;
    setError('');
    setNotice('');
    setBusy(`monitor-delete:${monitor.id}`);
    try {
      await api<unknown>(`/monitors/${enc(monitor.id)}`, { method: 'DELETE' });
      setMonitors((ms) => ms.filter((m) => m.id !== monitor.id));
      if (checksMonitorId === monitor.id) {
        setChecksMonitorId('');
        setChecks([]);
      }
      setNotice(t('monitoring.monitorDeleted', { name: monitor.name }));
    } catch (e) { fail(e); } finally { setBusy(''); }
  }

  /* ---- Check history ---- */

  const loadChecks = useCallback(async (monitorId: string) => {
    setChecksLoading(true);
    try {
      const r = await api<{ checks: MonitorCheck[] }>(
        `/monitors/${enc(monitorId)}/checks`,
      );
      setChecks(r.checks ?? []);
    } finally {
      setChecksLoading(false);
    }
  }, []);

  async function toggleChecks(monitor: Monitor) {
    setError('');
    if (checksMonitorId === monitor.id) {
      setChecksMonitorId('');
      setChecks([]);
      return;
    }
    setChecksMonitorId(monitor.id);
    setChecks([]);
    try {
      await loadChecks(monitor.id);
    } catch (e) { fail(e); }
  }

  /* ---- Render helpers ---- */

  const monitorName = (monitorId: string) => (
    monitors.find((m) => m.id === monitorId)?.name ?? monitorId
  );

  const field = (
    id: string, label: string, value: string,
    onChange: (value: string) => void,
    options: { type?: string; placeholder?: string; dir?: 'ltr'; min?: string; step?: string } = {},
  ) => (
    <div>
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        type={options.type ?? 'text'}
        placeholder={options.placeholder}
        dir={options.dir}
        min={options.min}
        step={options.step}
        autoComplete="off"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );

  const checksMonitor = monitors.find((m) => m.id === checksMonitorId);

  return (
    <section className="panel">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h2 style={{ margin: 0 }}>{t('monitoring.title')}</h2>
        <button
          className="btn secondary small"
          disabled={loading}
          onClick={() => void refresh()}
        >
          {t('common.refresh')}
        </button>
      </div>
      <p className="muted">{t('monitoring.subtitle')}</p>
      {!canWrite && <p className="muted">{t('monitoring.viewerReadOnly')}</p>}
      {workspaceSlug ? (
        <p className="muted">
          {t('monitoring.publicStatusPage')}:{' '}
          <Link href={`/status/${enc(workspaceSlug)}`}>
            <code dir="ltr">/status/{workspaceSlug}</code>
          </Link>
          {' — '}{t('monitoring.publicStatusHint')}
        </p>
      ) : (
        <p className="muted">{t('monitoring.publicStatusUnavailable')}</p>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="notice" role="status">{notice}</p>}
      {loading && <p className="muted">{t('common.loading')}</p>}

      {canWrite && (
        <div>
          <h3>{t('monitoring.createTitle')}</h3>
          <div className="form-grid">
            {field('monitoring-name', t('monitoring.name'), form.name,
              (v) => setForm((f) => ({ ...f, name: v })),
              { placeholder: t('monitoring.namePlaceholder') })}
            {field('monitoring-url', t('monitoring.url'), form.url,
              (v) => setForm((f) => ({ ...f, url: v })),
              { placeholder: t('monitoring.urlPlaceholder'), dir: 'ltr' })}
            <div>
              <label htmlFor="monitoring-method">{t('monitoring.method')}</label>
              <select
                id="monitoring-method"
                value={form.method}
                onChange={(e) => setForm((f) => ({ ...f, method: e.target.value }))}
              >
                {METHODS.map((method) => (
                  <option key={method} value={method}>{method}</option>
                ))}
              </select>
            </div>
            {field('monitoring-interval', t('monitoring.intervalSeconds'),
              form.intervalSeconds,
              (v) => setForm((f) => ({ ...f, intervalSeconds: v })),
              { type: 'number', min: '1', step: '1', dir: 'ltr' })}
            {field('monitoring-expected-status', t('monitoring.expectedStatus'),
              form.expectedStatus,
              (v) => setForm((f) => ({ ...f, expectedStatus: v })),
              { type: 'number', min: '100', step: '1', dir: 'ltr' })}
            {field('monitoring-timeout', t('monitoring.timeoutMs'), form.timeoutMs,
              (v) => setForm((f) => ({ ...f, timeoutMs: v })),
              { type: 'number', min: '1', step: '1', dir: 'ltr' })}
            {field('monitoring-keyword', t('monitoring.keyword'), form.keyword,
              (v) => setForm((f) => ({ ...f, keyword: v })),
              { placeholder: t('monitoring.keywordPlaceholder') })}
          </div>
          <label className="check-row">
            <input
              type="checkbox"
              checked={form.isPublic}
              onChange={(e) => setForm((f) => ({ ...f, isPublic: e.target.checked }))}
            />
            {t('monitoring.isPublic')}
          </label>
          <label className="check-row">
            <input
              type="checkbox"
              checked={form.enabled}
              onChange={(e) => setForm((f) => ({ ...f, enabled: e.target.checked }))}
            />
            {t('monitoring.enabled')}
          </label>
          <div className="row" style={{ marginTop: 10 }}>
            <button
              className="btn"
              disabled={!form.name.trim() || !form.url.trim() || busy === 'monitor-create'}
              onClick={() => void createMonitor()}
            >
              {busy === 'monitor-create'
                ? t('monitoring.creating') : t('monitoring.createMonitor')}
            </button>
          </div>
        </div>
      )}

      <h3>{t('monitoring.monitorsTitle')}</h3>
      {!loading && monitors.length === 0 && !error && (
        <p className="muted">{t('monitoring.emptyMonitors')}</p>
      )}
      <ul className="clean">
        {monitors.map((monitor) => (
          <li key={monitor.id} style={{ display: 'block' }}>
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <span className="row" style={{ gap: 6 }}>
                <strong>{monitor.name}</strong>
                <span
                  className="badge"
                  style={{ color: STATUS_COLORS[monitor.status] ?? 'var(--muted)' }}
                >
                  {MONITOR_STATUSES.includes(monitor.status)
                    ? t(`monitoring.monitorStatus.${monitor.status}`) : monitor.status}
                </span>
                <span className="badge">{monitor.method}</span>
                <span className="badge">
                  {monitor.enabled ? t('monitoring.enabled') : t('monitoring.disabled')}
                </span>
                {monitor.isPublic && (
                  <span className="badge">{t('monitoring.public')}</span>
                )}
              </span>
              <span className="row" style={{ gap: 6 }}>
                <button
                  className="btn secondary small"
                  aria-pressed={checksMonitorId === monitor.id}
                  onClick={() => void toggleChecks(monitor)}
                >
                  {checksMonitorId === monitor.id
                    ? t('monitoring.hideChecks') : t('monitoring.viewChecks')}
                </button>
                {canWrite && (
                  <>
                    <button
                      className="btn secondary small"
                      disabled={busy === `monitor-check:${monitor.id}`}
                      onClick={() => void checkNow(monitor)}
                    >
                      {busy === `monitor-check:${monitor.id}`
                        ? t('monitoring.checking') : t('monitoring.checkNow')}
                    </button>
                    <button
                      className="btn secondary small"
                      disabled={busy === `monitor-toggle:${monitor.id}`}
                      onClick={() => void toggleMonitor(monitor)}
                    >
                      {monitor.enabled
                        ? t('monitoring.disable') : t('monitoring.enable')}
                    </button>
                    <button
                      className="btn danger small"
                      disabled={busy === `monitor-delete:${monitor.id}`}
                      onClick={() => void deleteMonitor(monitor)}
                    >
                      {t('common.delete')}
                    </button>
                  </>
                )}
              </span>
            </div>
            <p className="muted" style={{ margin: '6px 0' }}>
              <a href={monitor.url} target="_blank" rel="noreferrer">
                <code dir="ltr">{monitor.url}</code>
              </a>
            </p>
            <div className="row" style={{ gap: 6 }}>
              <span className="chip">
                {t('monitoring.uptime')}:{' '}
                {monitor.uptimePercent == null
                  ? '—' : `${fmtNum(Math.round(monitor.uptimePercent * 100) / 100)}%`}
              </span>
              <span className="chip">
                {t('monitoring.avgResponse')}:{' '}
                {monitor.avgResponseMs == null
                  ? '—' : t('monitoring.ms', { value: fmtNum(Math.round(monitor.avgResponseMs)) })}
              </span>
              <span className="chip">
                {t('monitoring.lastChecked')}: {fmtDateTime(monitor.lastCheckedAt)}
              </span>
              <span className="chip">
                {t('monitoring.intervalSeconds')}: {fmtNum(monitor.intervalSeconds)}
              </span>
              <span className="chip">
                {t('monitoring.expectedStatus')}: {fmtNum(monitor.expectedStatus)}
              </span>
              <span className="chip">
                {t('monitoring.timeoutMs')}: {fmtNum(monitor.timeoutMs)}
              </span>
              {monitor.keyword && (
                <span className="chip">
                  {t('monitoring.keyword')}: {monitor.keyword}
                </span>
              )}
              <span className="chip">
                {t('monitoring.sslExpires')}: {fmtDateTime(monitor.sslExpiresAt)}
              </span>
              <span className="chip">
                {t('monitoring.consecutiveFailures')}:{' '}
                {fmtNum(monitor.consecutiveFailures ?? 0)}
              </span>
              {monitor.openIncidentId && (
                <span className="chip" style={{ color: 'var(--error)' }}>
                  {t('monitoring.openIncident')}:{' '}
                  <code dir="ltr">{monitor.openIncidentId}</code>
                </span>
              )}
            </div>
          </li>
        ))}
      </ul>

      {checksMonitor && (
        <div style={{ marginTop: 16 }}>
          <h3>{t('monitoring.checksTitle', { name: checksMonitor.name })}</h3>
          {checksLoading && <p className="muted">{t('common.loading')}</p>}
          {!checksLoading && checks.length === 0 && (
            <p className="muted">{t('monitoring.emptyChecks')}</p>
          )}
          {checks.length > 0 && (
            <table className="list">
              <thead>
                <tr>
                  <th>{t('monitoring.checkedAt')}</th>
                  <th>{t('monitoring.result')}</th>
                  <th>{t('monitoring.statusCode')}</th>
                  <th>{t('monitoring.responseTime')}</th>
                  <th>{t('monitoring.checkError')}</th>
                </tr>
              </thead>
              <tbody>
                {checks.map((check) => (
                  <tr key={check.id}>
                    <td>{fmtDateTime(check.checkedAt)}</td>
                    <td style={{ color: check.isUp ? 'var(--success)' : 'var(--error)' }}>
                      {check.isUp ? t('monitoring.up') : t('monitoring.down')}
                    </td>
                    <td>{check.statusCode == null ? '—' : fmtNum(check.statusCode)}</td>
                    <td>
                      {check.responseMs == null
                        ? '—'
                        : t('monitoring.ms', { value: fmtNum(Math.round(check.responseMs)) })}
                    </td>
                    <td style={{ overflowWrap: 'anywhere' }}>{check.error ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      <h3>{t('monitoring.incidentsTitle')}</h3>
      {!loading && incidents.length === 0 && !error && (
        <p className="muted">{t('monitoring.emptyIncidents')}</p>
      )}
      <ul className="clean">
        {incidents.map((incident) => (
          <li key={incident.id} style={{ display: 'block' }}>
            <div className="row" style={{ gap: 6 }}>
              <strong style={{ overflowWrap: 'anywhere' }}>{incident.title}</strong>
              <span
                className="badge"
                style={{
                  color: incident.status === 'open' ? 'var(--error)' : 'var(--success)',
                }}
              >
                {incident.status === 'open' || incident.status === 'resolved'
                  ? t(`monitoring.incidentStatus.${incident.status}`) : incident.status}
              </span>
              <span className="chip">{t('monitoring.severity')}: {incident.severity}</span>
              <span className="chip">
                {t('monitoring.monitor')}: {monitorName(incident.monitorId)}
              </span>
            </div>
            <div className="row" style={{ gap: 6, marginTop: 6 }}>
              <span className="chip">
                {t('monitoring.startedAt')}: {fmtDateTime(incident.startedAt)}
              </span>
              <span className="chip">
                {t('monitoring.resolvedAt')}: {fmtDateTime(incident.resolvedAt)}
              </span>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

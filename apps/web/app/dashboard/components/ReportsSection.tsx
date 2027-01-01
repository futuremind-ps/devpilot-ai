'use client';
import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { api } from '../../../lib/api';
import { useLocale } from '../../../lib/i18n';
import type { Project } from '../../../lib/types';

const enc = encodeURIComponent;

interface Props { workspaceId: string; projects: Project[] }

/** Flatten a summary object into [label, numeric value] stat cards. */
function flatten(obj: Record<string, unknown>, prefix = ''): Array<[string, number]> {
  const out: Array<[string, number]> = [];
  for (const [k, v] of Object.entries(obj)) {
    const label = prefix ? `${prefix} · ${k}` : k;
    if (typeof v === 'number') out.push([label, v]);
    else if (v && typeof v === 'object' && !Array.isArray(v)) {
      out.push(...flatten(v as Record<string, unknown>, label));
    }
  }
  return out;
}

function download(filename: string, content: string, type: string) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/**
 * Phase 6 reports: summary cards for a date range / project, with CSV and
 * JSON export downloaded via Blob. Read-only for every internal role.
 * Mount with key={workspaceId}.
 */
export default function ReportsSection({ workspaceId, projects }: Props) {
  const t = useTranslations();
  const { locale } = useLocale();
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [projectId, setProjectId] = useState('');
  const [summary, setSummary] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(false);

  const fail = useCallback((e: unknown) => {
    setError(e instanceof Error ? e.message : t('common.requestFailed'));
  }, [t]);

  const query = useCallback((extra: Record<string, string> = {}) => {
    const params = new URLSearchParams(extra);
    if (from) params.set('from', from);
    if (to) params.set('to', to);
    if (projectId) params.set('projectId', projectId);
    const q = params.toString();
    return q ? `?${q}` : '';
  }, [from, to, projectId]);

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const r = await api<Record<string, unknown>>(
        `/workspaces/${enc(workspaceId)}/reports/summary${query()}`);
      const root = (r ?? {}) as Record<string, unknown>;
      setSummary((root.summary ?? root) as Record<string, unknown>);
    } catch (e) { fail(e); } finally { setLoading(false); }
  }, [workspaceId, query, fail]);

  useEffect(() => { void load(); }, [load]);

  async function exportCsv() {
    setError(''); setNotice('');
    try {
      const r = await api<{ format: string; filename: string; content: string }>(
        `/workspaces/${enc(workspaceId)}/reports/export${query({ format: 'csv' })}`);
      const filename = r.filename || 'report.csv';
      download(filename, r.content ?? '', 'text/csv;charset=utf-8');
      setNotice(t('reports.exported', { filename }));
    } catch (e) { fail(e); }
  }

  async function exportJson() {
    setError(''); setNotice('');
    try {
      const r = await api<Record<string, unknown>>(
        `/workspaces/${enc(workspaceId)}/reports/export${query({ format: 'json' })}`);
      const filename = 'report.json';
      download(filename, JSON.stringify(r, null, 2), 'application/json');
      setNotice(t('reports.exported', { filename }));
    } catch (e) { fail(e); }
  }

  const stats = summary ? flatten(summary) : [];

  return (
    <section className="panel">
      <h2 style={{ marginTop: 0 }}>{t('reports.title')}</h2>
      <p className="muted">{t('reports.subtitle')}</p>
      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="notice" role="status">{notice}</p>}

      <div className="row">
        <label style={{ margin: 0 }}>{t('reports.from')}{' '}
          <input type="date" style={{ width: 'auto' }} value={from} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <label style={{ margin: 0 }}>{t('reports.to')}{' '}
          <input type="date" style={{ width: 'auto' }} value={to} onChange={(e) => setTo(e.target.value)} />
        </label>
        <select aria-label={t('reports.project')} style={{ width: 'auto' }} value={projectId}
          onChange={(e) => setProjectId(e.target.value)}>
          <option value="">{t('reports.allProjects')}</option>
          {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <button className="btn small" disabled={loading} onClick={() => void load()}>{t('reports.load')}</button>
        <button className="btn secondary small" onClick={() => void exportCsv()}>{t('reports.exportCsv')}</button>
        <button className="btn secondary small" onClick={() => void exportJson()}>{t('reports.exportJson')}</button>
      </div>

      {loading && <p className="muted">{t('common.loading')}</p>}
      {stats.length > 0 ? (
        <div className="stat-grid">
          {stats.map(([label, value]) => (
            <div className="stat-card" key={label}>
              <div className="value">
                {new Intl.NumberFormat(locale === 'ar' ? 'ar' : 'en', { maximumFractionDigits: 2 }).format(value)}
              </div>
              <div className="label">{label}</div>
            </div>
          ))}
        </div>
      ) : (
        !loading && <p className="muted">{t('reports.noData')}</p>
      )}
    </section>
  );
}

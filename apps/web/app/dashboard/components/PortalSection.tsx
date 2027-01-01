'use client';
import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { api } from '../../../lib/api';
import { useLocale } from '../../../lib/i18n';
import { useFormatDate } from './shared';

const enc = encodeURIComponent;

/* Local mirrors of the portal payloads (contract in the Phase 6 task). */
interface PortalMilestone {
  id: string; title?: string; name?: string; status?: string;
  dueDate?: string | null; clientApprovedAt?: string | null; approvedAt?: string | null;
}
interface PortalTask { id: string; title: string; status: string; dueDate?: string | null }
interface PortalProject {
  id: string; name: string; status: string;
  progress: { totalTasks: number; doneTasks: number; percent: number };
  milestones?: PortalMilestone[]; tasks?: PortalTask[];
}
interface PortalInvoice {
  id: string; number?: string; status: string; currency: string;
  total: number; amountPaid: number; dueDate: string | null;
}

function pick<T>(payload: unknown, keys: string[]): T[] {
  const root = (payload ?? {}) as Record<string, unknown>;
  for (const k of keys) if (Array.isArray(root[k])) return root[k] as T[];
  return Array.isArray(payload) ? (payload as T[]) : [];
}

/**
 * Phase 6 client portal: the only section a `client` role sees. Shared
 * projects with progress, milestones with approve, a request form, and
 * invoices. Mount with key={workspaceId}.
 */
export default function PortalSection({ workspaceId }: { workspaceId: string }) {
  const t = useTranslations();
  const { locale } = useLocale();
  const fmtDate = useFormatDate();
  const [projects, setProjects] = useState<PortalProject[]>([]);
  const [invoices, setInvoices] = useState<PortalInvoice[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [request, setRequest] = useState({ title: '', body: '' });

  const money = useCallback((n: number, currency: string) => {
    try {
      return new Intl.NumberFormat(locale === 'ar' ? 'ar' : 'en', { style: 'currency', currency }).format(n);
    } catch { return `${n} ${currency}`; }
  }, [locale]);

  const fail = useCallback((e: unknown) => {
    setError(e instanceof Error ? e.message : t('common.requestFailed'));
  }, [t]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    const [p, inv] = await Promise.allSettled([
      api<unknown>(`/workspaces/${enc(workspaceId)}/portal/projects`),
      api<unknown>(`/workspaces/${enc(workspaceId)}/portal/invoices`),
    ]);
    if (p.status === 'fulfilled') {
      const list = pick<PortalProject>(p.value, ['projects']);
      setProjects(list);
      setSelectedId((cur) => (list.some((x) => x.id === cur) ? cur : list[0]?.id ?? ''));
    }
    if (inv.status === 'fulfilled') setInvoices(pick<PortalInvoice>(inv.value, ['invoices']));
    const rejected = [p, inv].find((x) => x.status === 'rejected');
    if (rejected?.status === 'rejected') fail(rejected.reason);
    setLoading(false);
  }, [workspaceId, fail]);

  useEffect(() => { void loadAll(); }, [loadAll]);

  /** Refresh one project's detail (milestones/tasks) from the portal API. */
  const loadDetail = useCallback(async (projectId: string) => {
    const r = await api<{ project?: PortalProject } & Partial<PortalProject>>(
      `/portal/projects/${enc(projectId)}`);
    const detail = (r.project ?? r) as PortalProject;
    if (detail?.id) {
      setProjects((ps) => ps.map((p) => (p.id === detail.id ? { ...p, ...detail } : p)));
    }
  }, []);

  useEffect(() => {
    if (selectedId) loadDetail(selectedId).catch(() => { /* list payload already shown */ });
  }, [selectedId, loadDetail]);

  async function act(fn: () => Promise<void>, ok?: string) {
    setError(''); setNotice(''); setBusy(true);
    try { await fn(); if (ok) setNotice(ok); } catch (e) { fail(e); } finally { setBusy(false); }
  }

  const selected = projects.find((p) => p.id === selectedId) ?? null;
  const isApproved = (m: PortalMilestone) =>
    Boolean(m.clientApprovedAt ?? m.approvedAt) || m.status === 'approved';

  return (
    <section className="panel">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h2 style={{ margin: 0 }}>{t('portal.title')}</h2>
        <button className="btn secondary small" onClick={() => { setError(''); void loadAll(); }}>
          {t('common.refresh')}
        </button>
      </div>
      <p className="muted">{t('portal.subtitle')}</p>
      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="notice" role="status">{notice}</p>}
      {loading && <p className="muted">{t('common.loading')}</p>}

      <h3>{t('portal.projects')}</h3>
      <div className="grid" style={{ marginTop: 0 }}>
        {projects.map((p) => {
          const percent = Math.max(0, Math.min(100, p.progress?.percent ?? 0));
          return (
            <div className="card" key={p.id}>
              <h3>
                <button className="btn secondary small" aria-pressed={p.id === selectedId}
                  onClick={() => setSelectedId(p.id)}>{p.name}</button>{' '}
                <span className="badge">{p.status}</span>
              </h3>
              <div className="progress" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
                <div style={{ width: `${percent}%` }} />
              </div>
              <p style={{ marginTop: 8 }}>
                {t('portal.progress', {
                  done: p.progress?.doneTasks ?? 0,
                  total: p.progress?.totalTasks ?? 0,
                  percent,
                })}
              </p>
            </div>
          );
        })}
      </div>
      {projects.length === 0 && !loading && <p className="muted">{t('portal.noProjects')}</p>}

      {selected ? (
        <>
          <h3>{t('portal.milestones')} — {selected.name}</h3>
          <ul className="clean">
            {(selected.milestones ?? []).map((m) => (
              <li key={m.id}>
                <span>{m.title ?? m.name ?? m.id}
                  {m.dueDate && <span className="muted"> · {fmtDate(m.dueDate)}</span>}
                  {m.status && <span className="badge" style={{ marginInlineStart: 8 }}>{m.status}</span>}
                </span>
                {isApproved(m)
                  ? <span className="badge">{t('portal.approved')}</span>
                  : (
                    <button className="btn small" disabled={busy} onClick={() => act(async () => {
                      await api(`/portal/milestones/${enc(m.id)}/approve`, { method: 'POST', body: {} });
                      await loadAll();
                      await loadDetail(selected.id).catch(() => {});
                    }, t('portal.approved'))}>{t('portal.approve')}</button>
                  )}
              </li>
            ))}
            {(selected.milestones ?? []).length === 0 && <li className="muted">{t('portal.noMilestones')}</li>}
          </ul>

          <h3>{t('portal.tasks')}</h3>
          <ul className="clean">
            {(selected.tasks ?? []).map((task) => (
              <li key={task.id}>
                <span>{task.title}
                  {task.dueDate && <span className="muted"> · {fmtDate(task.dueDate)}</span>}</span>
                <span className="badge">{task.status}</span>
              </li>
            ))}
            {(selected.tasks ?? []).length === 0 && <li className="muted">{t('portal.noTasks')}</li>}
          </ul>

          <h3>{t('portal.sendRequest')}</h3>
          <div className="row">
            <input aria-label={t('portal.requestTitle')} placeholder={t('portal.requestTitle')}
              value={request.title} onChange={(e) => setRequest({ ...request, title: e.target.value })} />
            <input aria-label={t('portal.requestBody')} placeholder={t('portal.requestBody')}
              value={request.body} onChange={(e) => setRequest({ ...request, body: e.target.value })} />
            <button className="btn small" disabled={busy || !request.title.trim()} onClick={() => act(async () => {
              const body: Record<string, unknown> = { title: request.title.trim() };
              if (request.body.trim()) body.body = request.body.trim();
              await api(`/portal/projects/${enc(selected.id)}/requests`, { method: 'POST', body });
              setRequest({ title: '', body: '' });
              await loadDetail(selected.id).catch(() => {});
            }, t('portal.requestSent'))}>{t('portal.sendRequest')}</button>
          </div>
        </>
      ) : (
        !loading && projects.length > 0 && <p className="muted">{t('portal.selectProjectHint')}</p>
      )}

      <h3>{t('portal.invoices')}</h3>
      <ul className="clean">
        {invoices.map((inv) => (
          <li key={inv.id}>
            <span>{inv.number ?? inv.id}
              <span className="muted"> · {t('portal.total')} {money(inv.total, inv.currency)}
                {' · '}{t('portal.amountPaid')} {money(inv.amountPaid, inv.currency)}
                {inv.dueDate && <> · {t('portal.dueDate')} {fmtDate(inv.dueDate)}</>}</span>
            </span>
            <span className="badge">{inv.status}</span>
          </li>
        ))}
        {invoices.length === 0 && !loading && <li className="muted">{t('portal.noInvoices')}</li>}
      </ul>
    </section>
  );
}

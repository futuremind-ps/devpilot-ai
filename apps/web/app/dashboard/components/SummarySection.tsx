'use client';
import { useTranslations } from 'next-intl';
import type { DashboardSummary, Task } from '../../../lib/types';
import { isOverdue, useFormatDate } from './shared';

interface Props {
  summary: DashboardSummary | null;
  /** Current project's tasks, used only as a defensive overdue fallback. */
  tasks: Task[];
}

export default function SummarySection({ summary, tasks }: Props) {
  const t = useTranslations();
  const fmt = useFormatDate();
  if (!summary) return null;

  const overdue = summary.tasks.overdue ?? tasks.filter(isOverdue).length;
  const progress = summary.projectProgress ?? [];
  const activity = summary.recentActivity ?? [];

  return (
    <>
      <section className="stat-grid" aria-label={t('dashboard.title')}>
        <div className="stat-card">
          <div className="value">{summary.tasks.open}</div>
          <div className="label">{t('dashboard.openTasks')}</div>
        </div>
        <div className="stat-card warn">
          <div className="value">{overdue}</div>
          <div className="label">{t('dashboard.overdueTasks')}</div>
        </div>
        <div className="stat-card good">
          <div className="value">{summary.tasks.done}</div>
          <div className="label">{t('dashboard.doneTasks')}</div>
        </div>
        <div className="stat-card">
          <div className="value">{summary.tasks.total}</div>
          <div className="label">{t('dashboard.totalTasks')}</div>
        </div>
        <div className="stat-card">
          <div className="value">{summary.projects.total}</div>
          <div className="label">
            {t('dashboard.projectsCard')} ·{' '}
            {t('dashboard.projectsDetail', { active: summary.projects.active, completed: summary.projects.completed })}
          </div>
        </div>
        <div className="stat-card">
          <div className="value">{summary.members}</div>
          <div className="label">{t('dashboard.members')}</div>
        </div>
      </section>

      <div className="grid" style={{ marginTop: 0 }}>
        <section className="card">
          <h3>{t('dashboard.projectProgress')}</h3>
          {progress.length === 0 && <p className="muted">{t('dashboard.noProgress')}</p>}
          {progress.map((p) => (
            <div key={p.projectId} style={{ marginTop: 14 }}>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <strong>{p.name}</strong>
                <span className="muted">
                  {t('dashboard.progressDetail', { done: p.doneTasks, total: p.totalTasks, percent: Math.round(p.percent) })}
                </span>
              </div>
              <div className="progress" role="progressbar" aria-valuenow={Math.round(p.percent)} aria-valuemin={0} aria-valuemax={100}>
                <div style={{ width: `${Math.min(100, Math.max(0, p.percent))}%` }} />
              </div>
            </div>
          ))}
        </section>
        <section className="card">
          <h3>{t('dashboard.recentActivity')}</h3>
          {activity.length === 0 && <p className="muted">{t('dashboard.noActivity')}</p>}
          <ul className="clean">
            {activity.slice(0, 10).map((a) => (
              <li key={a.id}>
                <span>{a.action} <span className="badge">{a.entityType}</span></span>
                <span className="muted">{fmt(a.createdAt)}</span>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </>
  );
}

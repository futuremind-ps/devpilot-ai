'use client';
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import type { Milestone, MilestoneStatus, Sprint, SprintStatus } from '../../../lib/types';
import { MILESTONE_STATUSES, SPRINT_STATUSES, useFormatDate } from './shared';

export interface SprintInput { name: string; goal: string; startDate: string | null; endDate: string | null }
export interface MilestoneInput { name: string; description: string; dueDate: string | null }

interface Props {
  sprints: Sprint[];
  milestones: Milestone[];
  canWrite: boolean;
  onCreateSprint: (input: SprintInput) => Promise<void>;
  onSprintStatus: (sprint: Sprint, status: SprintStatus) => Promise<void>;
  onDeleteSprint: (sprint: Sprint) => Promise<void>;
  onViewSprintTasks: (sprint: Sprint) => void;
  onCreateMilestone: (input: MilestoneInput) => Promise<void>;
  onMilestoneStatus: (milestone: Milestone, status: MilestoneStatus) => Promise<void>;
  onDeleteMilestone: (milestone: Milestone) => Promise<void>;
}

const toIso = (date: string): string | null => (date ? new Date(`${date}T00:00:00.000Z`).toISOString() : null);

export default function SprintsView(props: Props) {
  const t = useTranslations();
  const fmt = useFormatDate();
  const [error, setError] = useState('');
  const [sName, setSName] = useState('');
  const [sGoal, setSGoal] = useState('');
  const [sStart, setSStart] = useState('');
  const [sEnd, setSEnd] = useState('');
  const [mName, setMName] = useState('');
  const [mDesc, setMDesc] = useState('');
  const [mDue, setMDue] = useState('');

  const run = async (fn: () => Promise<void>) => {
    setError('');
    try { await fn(); } catch (e) { setError(e instanceof Error ? e.message : t('common.requestFailed')); }
  };

  return (
    <>
      {error && <p className="error" role="alert">{error}</p>}
      <section className="panel">
        <h2>{t('sprints.title')}</h2>
        {props.canWrite && (
          <div className="form-grid">
            <div>
              <label htmlFor="sp-name">{t('sprints.name')}</label>
              <input id="sp-name" value={sName} onChange={(e) => setSName(e.target.value)} />
            </div>
            <div>
              <label htmlFor="sp-goal">{t('sprints.goal')}</label>
              <input id="sp-goal" value={sGoal} onChange={(e) => setSGoal(e.target.value)} />
            </div>
            <div>
              <label htmlFor="sp-start">{t('sprints.startDate')}</label>
              <input id="sp-start" type="date" value={sStart} onChange={(e) => setSStart(e.target.value)} />
            </div>
            <div>
              <label htmlFor="sp-end">{t('sprints.endDate')}</label>
              <input id="sp-end" type="date" value={sEnd} onChange={(e) => setSEnd(e.target.value)} />
            </div>
          </div>
        )}
        {props.canWrite && (
          <button
            className="btn"
            style={{ marginTop: 14 }}
            disabled={!sName.trim()}
            onClick={() => run(async () => {
              await props.onCreateSprint({ name: sName.trim(), goal: sGoal, startDate: toIso(sStart), endDate: toIso(sEnd) });
              setSName(''); setSGoal(''); setSStart(''); setSEnd('');
            })}
          >
            {t('sprints.create')}
          </button>
        )}
        <ul className="clean">
          {props.sprints.map((sprint) => (
            <li key={sprint.id}>
              <span>
                <strong>{sprint.name}</strong>
                {sprint.goal ? <span className="muted"> — {sprint.goal}</span> : null}
                <span className="muted"> · {fmt(sprint.startDate)} – {fmt(sprint.endDate)}</span>
              </span>
              <span className="row">
                <span className="badge">{t(`sprintStatus.${sprint.status}`)}</span>
                {props.canWrite && (
                  <select
                    aria-label={t('sprints.status')}
                    value={sprint.status}
                    style={{ width: 'auto' }}
                    onChange={(e) => run(() => props.onSprintStatus(sprint, e.target.value as SprintStatus))}
                  >
                    {SPRINT_STATUSES.map((s) => <option key={s} value={s}>{t(`sprintStatus.${s}`)}</option>)}
                  </select>
                )}
                <button className="btn secondary small" onClick={() => props.onViewSprintTasks(sprint)}>
                  {t('sprints.viewTasks')}
                </button>
                {props.canWrite && (
                  <button
                    className="btn danger small"
                    onClick={() => { if (window.confirm(t('common.confirmDelete'))) void run(() => props.onDeleteSprint(sprint)); }}
                  >
                    {t('common.delete')}
                  </button>
                )}
              </span>
            </li>
          ))}
          {props.sprints.length === 0 && <li className="muted">{t('sprints.empty')}</li>}
        </ul>
      </section>

      <section className="panel">
        <h2>{t('milestones.title')}</h2>
        {props.canWrite && (
          <>
            <div className="form-grid">
              <div>
                <label htmlFor="ms-name">{t('milestones.name')}</label>
                <input id="ms-name" value={mName} onChange={(e) => setMName(e.target.value)} />
              </div>
              <div>
                <label htmlFor="ms-desc">{t('milestones.description')}</label>
                <input id="ms-desc" value={mDesc} onChange={(e) => setMDesc(e.target.value)} />
              </div>
              <div>
                <label htmlFor="ms-due">{t('milestones.dueDate')}</label>
                <input id="ms-due" type="date" value={mDue} onChange={(e) => setMDue(e.target.value)} />
              </div>
            </div>
            <button
              className="btn"
              style={{ marginTop: 14 }}
              disabled={!mName.trim()}
              onClick={() => run(async () => {
                await props.onCreateMilestone({ name: mName.trim(), description: mDesc, dueDate: toIso(mDue) });
                setMName(''); setMDesc(''); setMDue('');
              })}
            >
              {t('milestones.create')}
            </button>
          </>
        )}
        <ul className="clean">
          {props.milestones.map((milestone) => (
            <li key={milestone.id}>
              <span>
                <strong>{milestone.name}</strong>
                {milestone.description ? <span className="muted"> — {milestone.description}</span> : null}
                {milestone.dueDate ? <span className="muted"> · {fmt(milestone.dueDate)}</span> : null}
              </span>
              <span className="row">
                <span className="badge">{t(`milestoneStatus.${milestone.status}`)}</span>
                {props.canWrite && (
                  <select
                    aria-label={t('milestones.status')}
                    value={milestone.status}
                    style={{ width: 'auto' }}
                    onChange={(e) => run(() => props.onMilestoneStatus(milestone, e.target.value as MilestoneStatus))}
                  >
                    {MILESTONE_STATUSES.map((s) => <option key={s} value={s}>{t(`milestoneStatus.${s}`)}</option>)}
                  </select>
                )}
                {props.canWrite && (
                  <button
                    className="btn danger small"
                    onClick={() => { if (window.confirm(t('common.confirmDelete'))) void run(() => props.onDeleteMilestone(milestone)); }}
                  >
                    {t('common.delete')}
                  </button>
                )}
              </span>
            </li>
          ))}
          {props.milestones.length === 0 && <li className="muted">{t('milestones.empty')}</li>}
        </ul>
      </section>
    </>
  );
}

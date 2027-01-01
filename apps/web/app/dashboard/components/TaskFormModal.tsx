'use client';
import { useState, type FormEvent } from 'react';
import { useTranslations } from 'next-intl';
import type { Label, Member, Milestone, Sprint, Task, TaskPriority, TaskStatus } from '../../../lib/types';
import { TASK_PRIORITIES, TASK_STATUSES } from './shared';

export interface TaskFormValues {
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  assigneeId: string | null;
  sprintId: string | null;
  milestoneId: string | null;
  dueDate: string | null;
  labelIds: string[];
}

interface Props {
  initial: Task | null;
  members: Member[];
  sprints: Sprint[];
  milestones: Milestone[];
  labels: Label[];
  onCreateLabel: (name: string, color: string) => Promise<Label>;
  onSubmit: (values: TaskFormValues) => Promise<void>;
  onClose: () => void;
}

const toDateInput = (iso: string | null | undefined): string => (iso ? iso.slice(0, 10) : '');
const toIso = (date: string): string | null => (date ? new Date(`${date}T00:00:00.000Z`).toISOString() : null);

export default function TaskFormModal({ initial, members, sprints, milestones, labels, onCreateLabel, onSubmit, onClose }: Props) {
  const t = useTranslations();
  const [title, setTitle] = useState(initial?.title ?? '');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [status, setStatus] = useState<TaskStatus>(initial?.status ?? 'todo');
  const [priority, setPriority] = useState<TaskPriority>(initial?.priority ?? 'medium');
  const [assigneeId, setAssigneeId] = useState(initial?.assigneeId ?? '');
  const [sprintId, setSprintId] = useState(initial?.sprintId ?? '');
  const [milestoneId, setMilestoneId] = useState(initial?.milestoneId ?? '');
  const [dueDate, setDueDate] = useState(toDateInput(initial?.dueDate));
  const [labelIds, setLabelIds] = useState<string[]>(initial?.labelIds ?? []);
  const [newLabelName, setNewLabelName] = useState('');
  const [newLabelColor, setNewLabelColor] = useState('#852cf5');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function addLabel() {
    if (!newLabelName.trim()) return;
    setError('');
    try {
      const label = await onCreateLabel(newLabelName.trim(), newLabelColor);
      setLabelIds((ids) => [...ids, label.id]);
      setNewLabelName('');
    } catch (e) {
      setError(e instanceof Error ? e.message : t('common.requestFailed'));
    }
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await onSubmit({
        title: title.trim(),
        description,
        status,
        priority,
        assigneeId: assigneeId || null,
        sprintId: sprintId || null,
        milestoneId: milestoneId || null,
        dueDate: toIso(dueDate),
        labelIds,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('common.requestFailed'));
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" onClick={onClose}>
      <form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={submit}>
        <h2>{initial ? t('taskForm.editTitle') : t('taskForm.createTitle')}</h2>
        <label htmlFor="tf-title">{t('taskForm.title')}</label>
        <input id="tf-title" required value={title} onChange={(e) => setTitle(e.target.value)} />
        <label htmlFor="tf-desc">{t('taskForm.description')}</label>
        <textarea id="tf-desc" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />
        <div className="form-grid">
          <div>
            <label htmlFor="tf-status">{t('taskForm.status')}</label>
            <select id="tf-status" value={status} onChange={(e) => setStatus(e.target.value as TaskStatus)}>
              {TASK_STATUSES.map((s) => <option key={s} value={s}>{t(`status.${s}`)}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor="tf-priority">{t('taskForm.priority')}</label>
            <select id="tf-priority" value={priority} onChange={(e) => setPriority(e.target.value as TaskPriority)}>
              {TASK_PRIORITIES.map((p) => <option key={p} value={p}>{t(`priority.${p}`)}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor="tf-assignee">{t('taskForm.assignee')}</label>
            <select id="tf-assignee" value={assigneeId} onChange={(e) => setAssigneeId(e.target.value)}>
              <option value="">{t('board.unassigned')}</option>
              {members.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor="tf-due">{t('taskForm.dueDate')}</label>
            <input id="tf-due" type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
          </div>
          <div>
            <label htmlFor="tf-sprint">{t('taskForm.sprint')}</label>
            <select id="tf-sprint" value={sprintId} onChange={(e) => setSprintId(e.target.value)}>
              <option value="">{t('common.none')}</option>
              {sprints.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor="tf-milestone">{t('taskForm.milestone')}</label>
            <select id="tf-milestone" value={milestoneId} onChange={(e) => setMilestoneId(e.target.value)}>
              <option value="">{t('common.none')}</option>
              {milestones.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select>
          </div>
        </div>

        <p className="muted" id="tf-labels-heading">{t('taskForm.labels')}</p>
        {labels.length === 0 && <p className="muted">{t('taskForm.noLabels')}</p>}
        <div className="flex flex-wrap gap-x-5" role="group" aria-labelledby="tf-labels-heading">
          {labels.map((label) => (
            <label className="check-row" key={label.id}>
              <input
                type="checkbox"
                checked={labelIds.includes(label.id)}
                onChange={(e) =>
                  setLabelIds((ids) => (e.target.checked ? [...ids, label.id] : ids.filter((id) => id !== label.id)))
                }
              />
              <span className="chip"><span className="dot" style={{ background: label.color }} />{label.name}</span>
            </label>
          ))}
        </div>
        <div className="row" style={{ marginTop: 8 }}>
          <input
            aria-label={t('taskForm.newLabelName')}
            placeholder={t('taskForm.newLabelName')}
            value={newLabelName}
            onChange={(e) => setNewLabelName(e.target.value)}
          />
          <input
            type="color"
            aria-label={t('taskForm.labels')}
            value={newLabelColor}
            onChange={(e) => setNewLabelColor(e.target.value)}
          />
          <button type="button" className="btn secondary" disabled={!newLabelName.trim()} onClick={addLabel}>
            {t('taskForm.addLabel')}
          </button>
        </div>

        {error && <p className="error" role="alert">{error}</p>}
        <div className="row" style={{ marginTop: 20 }}>
          <button className="btn" type="submit" disabled={busy || !title.trim()}>
            {busy ? '…' : t('common.save')}
          </button>
          <button className="btn secondary" type="button" onClick={onClose}>{t('common.cancel')}</button>
        </div>
      </form>
    </div>
  );
}

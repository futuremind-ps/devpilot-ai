'use client';
import { useTranslations } from 'next-intl';
import type { Label, Member, Sprint, Task } from '../../../lib/types';
import { LabelChips, isOverdue, memberName, useFormatDate } from './shared';

interface Props {
  tasks: Task[];
  labels: Label[];
  members: Member[];
  sprints: Sprint[];
  canWrite: boolean;
  onOpen: (task: Task) => void;
  onEdit: (task: Task) => void;
}

export default function TaskList({ tasks, labels, members, sprints, canWrite, onOpen, onEdit }: Props) {
  const t = useTranslations();
  const fmt = useFormatDate();
  const sorted = [...tasks].sort(
    (a, b) => a.status.localeCompare(b.status) || (a.position ?? 0) - (b.position ?? 0),
  );
  if (sorted.length === 0) return <p className="muted">{t('board.noTasks')}</p>;
  return (
    <div className="overflow-x-auto">
      <table className="list">
        <thead>
          <tr>
            <th>{t('board.colTitle')}</th>
            <th>{t('board.colStatus')}</th>
            <th>{t('board.colPriority')}</th>
            <th>{t('board.colAssignee')}</th>
            <th>{t('board.colDue')}</th>
            <th>{t('board.colSprint')}</th>
            <th>{t('board.colLabels')}</th>
            <th>{t('board.colActions')}</th>
          </tr>
        </thead>
        <tbody>
          {sorted.map((task) => (
            <tr key={task.id}>
              <td><strong>{task.title}</strong></td>
              <td><span className="badge">{t(`status.${task.status}`)}</span></td>
              <td className={`prio-${task.priority}`}>{t(`priority.${task.priority}`)}</td>
              <td>{memberName(members, task.assigneeId) ?? t('board.unassigned')}</td>
              <td style={isOverdue(task) ? { color: 'var(--error)' } : undefined}>
                {task.dueDate ? fmt(task.dueDate) : '—'}
              </td>
              <td>{sprints.find((s) => s.id === task.sprintId)?.name ?? '—'}</td>
              <td><LabelChips task={task} labels={labels} /></td>
              <td>
                <span className="row" style={{ gap: 6 }}>
                  <button className="btn secondary small" onClick={() => onOpen(task)}>
                    {t('board.openDetails')}
                  </button>
                  {canWrite && (
                    <button className="btn secondary small" onClick={() => onEdit(task)}>
                      {t('common.edit')}
                    </button>
                  )}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

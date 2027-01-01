'use client';
import { useTranslations } from 'next-intl';
import { useLocale } from '../../../lib/i18n';
import type { Label, Member, Task } from '../../../lib/types';

export const TASK_STATUSES = ['todo', 'in_progress', 'in_review', 'done'] as const;
export const TASK_PRIORITIES = ['low', 'medium', 'high', 'critical'] as const;
export const SPRINT_STATUSES = ['planned', 'active', 'completed', 'cancelled'] as const;
export const MILESTONE_STATUSES = ['open', 'completed', 'missed'] as const;

export function useFormatDate() {
  const { locale } = useLocale();
  return (iso: string | null | undefined): string => {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return new Intl.DateTimeFormat(locale === 'ar' ? 'ar' : 'en', { dateStyle: 'medium' }).format(d);
  };
}

export const isOverdue = (task: Task): boolean =>
  !!task.dueDate && task.status !== 'done' && new Date(task.dueDate).getTime() < Date.now();

export const memberName = (members: Member[], id: string | null): string | null =>
  id ? members.find((m) => m.id === id)?.name ?? null : null;

export function LabelChips({ task, labels }: { task: Task; labels: Label[] }) {
  const mine = labels.filter((l) => (task.labelIds ?? []).includes(l.id));
  if (mine.length === 0) return null;
  return (
    <span className="row" style={{ gap: 6 }}>
      {mine.map((l) => (
        <span className="chip" key={l.id}>
          <span className="dot" style={{ background: l.color }} />{l.name}
        </span>
      ))}
    </span>
  );
}

export function TaskMeta({ task, labels, members }: { task: Task; labels: Label[]; members: Member[] }) {
  const t = useTranslations();
  const fmt = useFormatDate();
  const assignee = memberName(members, task.assigneeId);
  return (
    <div className="flex flex-wrap items-center gap-2 text-[13px]">
      <span className={`chip prio-${task.priority}`}>{t(`priority.${task.priority}`)}</span>
      <span className="chip">{assignee ?? t('board.unassigned')}</span>
      {task.dueDate && (
        <span className="chip" style={isOverdue(task) ? { color: 'var(--error)', borderColor: 'var(--error)' } : undefined}>
          {t('board.due')}: {fmt(task.dueDate)}{isOverdue(task) ? ` · ${t('board.overdue')}` : ''}
        </span>
      )}
      <LabelChips task={task} labels={labels} />
    </div>
  );
}

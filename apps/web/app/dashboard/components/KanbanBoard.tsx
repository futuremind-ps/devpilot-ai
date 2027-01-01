'use client';
import { useRef, useState, type DragEvent } from 'react';
import { useTranslations } from 'next-intl';
import type { Label, Member, Task, TaskStatus } from '../../../lib/types';
import { TASK_STATUSES, TaskMeta } from './shared';

interface Props {
  tasks: Task[];
  labels: Label[];
  members: Member[];
  canWrite: boolean;
  onMove: (task: Task, status: TaskStatus, position: number) => void;
  onOpen: (task: Task) => void;
  onEdit: (task: Task) => void;
}

const byPosition = (a: Task, b: Task) =>
  (a.position ?? 0) - (b.position ?? 0) || a.createdAt.localeCompare(b.createdAt);

/** Fractional position between the neighbours at the drop index. */
function positionAt(column: Task[], index: number): number {
  const prev = column[index - 1];
  const next = column[index];
  if (prev && next) return ((prev.position ?? 0) + (next.position ?? 0)) / 2;
  if (prev) return (prev.position ?? 0) + 1024;
  if (next) return (next.position ?? 0) - 1024;
  return 1024;
}

export default function KanbanBoard({ tasks, labels, members, canWrite, onMove, onOpen, onEdit }: Props) {
  const t = useTranslations();
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ status: TaskStatus; index: number } | null>(null);
  const draggedRef = useRef<Task | null>(null);

  const columnTasks = (status: TaskStatus) =>
    tasks.filter((x) => x.status === status).sort(byPosition);

  function insertionIndex(e: DragEvent<HTMLElement>, status: TaskStatus): number {
    const cards = Array.from(
      e.currentTarget.querySelectorAll<HTMLElement>('[data-task-id]'),
    ).filter((el) => el.dataset.taskId !== draggedId);
    for (let i = 0; i < cards.length; i++) {
      const rect = cards[i].getBoundingClientRect();
      if (e.clientY < rect.top + rect.height / 2) return i;
    }
    void status;
    return cards.length;
  }

  function handleDrop(e: DragEvent<HTMLElement>, status: TaskStatus) {
    e.preventDefault();
    const task = draggedRef.current;
    setDropTarget(null);
    setDraggedId(null);
    draggedRef.current = null;
    if (!task || !canWrite) return;
    const column = columnTasks(status).filter((x) => x.id !== task.id);
    const index = insertionIndex(e, status);
    const position = positionAt(column, index);
    if (task.status === status && Math.abs(position - (task.position ?? 0)) < 1e-9) return;
    onMove(task, status, position);
  }

  return (
    <div className="board">
      {TASK_STATUSES.map((status) => {
        const column = columnTasks(status);
        return (
          <section
            key={status}
            className={`column${dropTarget?.status === status ? ' drop-active' : ''}`}
            aria-label={t(`status.${status}`)}
            onDragOver={(e) => {
              if (!canWrite || !draggedId) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = 'move';
              setDropTarget({ status, index: insertionIndex(e, status) });
            }}
            onDragLeave={() => setDropTarget((cur) => (cur?.status === status ? null : cur))}
            onDrop={(e) => handleDrop(e, status)}
          >
            <h3>
              {t(`status.${status}`)}
              <span className="badge">{column.length}</span>
            </h3>
            {column.map((task) => (
              <article
                key={task.id}
                data-task-id={task.id}
                className={`task-card${draggedId === task.id ? ' dragging' : ''}`}
                draggable={canWrite}
                onDragStart={(e) => {
                  draggedRef.current = task;
                  setDraggedId(task.id);
                  e.dataTransfer.effectAllowed = 'move';
                  e.dataTransfer.setData('text/plain', task.id);
                }}
                onDragEnd={() => { setDraggedId(null); setDropTarget(null); draggedRef.current = null; }}
                onClick={() => onOpen(task)}
              >
                <div className="title">{task.title}</div>
                <TaskMeta task={task} labels={labels} members={members} />
                {canWrite && (
                  <div className="mt-2">
                    <button
                      className="btn secondary small"
                      onClick={(e) => { e.stopPropagation(); onEdit(task); }}
                    >
                      {t('common.edit')}
                    </button>
                  </div>
                )}
              </article>
            ))}
            {column.length === 0 && <p className="muted">{t('board.emptyColumn')}</p>}
          </section>
        );
      })}
    </div>
  );
}

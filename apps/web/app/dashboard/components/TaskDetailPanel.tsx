'use client';
import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { api } from '../../../lib/api';
import type { Label, Member, Task, TaskComment, TaskDependency } from '../../../lib/types';
import { TaskMeta, useFormatDate } from './shared';

interface Props {
  task: Task;
  currentUserId: string;
  labels: Label[];
  members: Member[];
  canWrite: boolean;
  onClose: () => void;
  onEdit: (task: Task) => void;
  onDelete: (task: Task) => Promise<void>;
}

export default function TaskDetailPanel({ task, currentUserId, labels, members, canWrite, onClose, onEdit, onDelete }: Props) {
  const t = useTranslations();
  const fmt = useFormatDate();
  const [comments, setComments] = useState<TaskComment[]>([]);
  const [dependencies, setDependencies] = useState<TaskDependency[]>([]);
  const [projectTasks, setProjectTasks] = useState<Task[]>([]);
  const [commentBody, setCommentBody] = useState('');
  const [dependsOnId, setDependsOnId] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const fail = (e: unknown) => setError(e instanceof Error ? e.message : t('common.requestFailed'));

  const load = useCallback(async () => {
    const [c, d, all] = await Promise.allSettled([
      api<{ comments: TaskComment[] }>(`/tasks/${task.id}/comments`),
      api<{ dependencies: TaskDependency[] }>(`/tasks/${task.id}/dependencies`),
      api<{ tasks: Task[] }>(`/tasks?projectId=${task.projectId}`),
    ]);
    if (c.status === 'fulfilled') setComments(c.value.comments ?? []);
    if (d.status === 'fulfilled') setDependencies(d.value.dependencies ?? []);
    if (all.status === 'fulfilled') setProjectTasks(all.value.tasks ?? []);
    const rejected = [c, d, all].find((r) => r.status === 'rejected');
    if (rejected && rejected.status === 'rejected') fail(rejected.reason);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task.id, task.projectId]);

  useEffect(() => { void load(); }, [load]);

  async function addComment() {
    if (!commentBody.trim()) return;
    setBusy(true); setError('');
    try {
      const r = await api<{ comment: TaskComment }>(`/tasks/${task.id}/comments`, {
        method: 'POST', body: { body: commentBody.trim() },
      });
      setComments((cs) => [...cs, r.comment]);
      setCommentBody('');
    } catch (e) { fail(e); } finally { setBusy(false); }
  }

  async function deleteComment(comment: TaskComment) {
    setError('');
    try {
      await api(`/comments/${comment.id}`, { method: 'DELETE' });
      setComments((cs) => cs.filter((c) => c.id !== comment.id));
    } catch (e) { fail(e); }
  }

  async function addDependency() {
    if (!dependsOnId) return;
    setBusy(true); setError('');
    try {
      const r = await api<{ dependency: TaskDependency }>(`/tasks/${task.id}/dependencies`, {
        method: 'POST', body: { dependsOnId },
      });
      setDependencies((ds) => [...ds, r.dependency]);
      setDependsOnId('');
    } catch (e) {
      // Includes the 409 dependency-cycle error from the API.
      fail(e);
    } finally { setBusy(false); }
  }

  async function deleteDependency(dep: TaskDependency) {
    setError('');
    try {
      await api(`/tasks/${task.id}/dependencies/${dep.id}`, { method: 'DELETE' });
      setDependencies((ds) => ds.filter((d) => d.id !== dep.id));
    } catch (e) { fail(e); }
  }

  const titleOf = (id: string) =>
    projectTasks.find((x) => x.id === id)?.title ?? t('detail.unknownTask');
  const candidates = projectTasks.filter(
    (x) => x.id !== task.id && !dependencies.some((d) => d.dependsOnId === x.id),
  );

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <span className="badge">{t(`status.${task.status}`)}</span>
          <button className="btn secondary small" onClick={onClose}>{t('common.close')}</button>
        </div>
        <h2>{task.title}</h2>
        {task.description && <p className="muted" style={{ whiteSpace: 'pre-wrap' }}>{task.description}</p>}
        <TaskMeta task={task} labels={labels} members={members} />
        {canWrite && (
          <div className="row" style={{ marginTop: 14 }}>
            <button className="btn secondary small" onClick={() => onEdit(task)}>{t('common.edit')}</button>
            <button
              className="btn danger small"
              onClick={async () => {
                if (!window.confirm(t('common.confirmDelete'))) return;
                try { await onDelete(task); onClose(); } catch (e) { fail(e); }
              }}
            >
              {t('detail.deleteTask')}
            </button>
          </div>
        )}
        {error && <p className="error" role="alert">{error}</p>}

        <h3 style={{ marginTop: 26 }}>{t('detail.dependencies')}</h3>
        <ul className="clean">
          {dependencies.map((dep) => (
            <li key={dep.id}>
              <span>{titleOf(dep.dependsOnId)}</span>
              {canWrite && (
                <button className="btn danger small" onClick={() => deleteDependency(dep)}>
                  {t('common.delete')}
                </button>
              )}
            </li>
          ))}
          {dependencies.length === 0 && <li className="muted">{t('detail.noDependencies')}</li>}
        </ul>
        {canWrite && (
          <div className="row" style={{ marginTop: 10 }}>
            <select
              aria-label={t('detail.selectTask')}
              value={dependsOnId}
              onChange={(e) => setDependsOnId(e.target.value)}
              style={{ flex: 1, width: 'auto' }}
            >
              <option value="">{t('detail.selectTask')}</option>
              {candidates.map((x) => <option key={x.id} value={x.id}>{x.title}</option>)}
            </select>
            <button className="btn" disabled={!dependsOnId || busy} onClick={addDependency}>
              {t('detail.addDependency')}
            </button>
          </div>
        )}

        <h3 style={{ marginTop: 26 }}>{t('detail.comments')}</h3>
        {comments.map((comment) => (
          <div className="comment" key={comment.id}>
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <strong>{comment.authorName}</strong>
              <span className="muted">{fmt(comment.createdAt)}</span>
            </div>
            <p style={{ whiteSpace: 'pre-wrap', margin: '6px 0' }}>{comment.body}</p>
            {comment.authorId === currentUserId && (
              <button className="btn danger small" onClick={() => deleteComment(comment)}>
                {t('common.delete')}
              </button>
            )}
          </div>
        ))}
        {comments.length === 0 && <p className="muted">{t('detail.noComments')}</p>}
        {canWrite && (
          <div style={{ marginTop: 12 }}>
            <textarea
              aria-label={t('detail.commentPlaceholder')}
              placeholder={t('detail.commentPlaceholder')}
              rows={3}
              value={commentBody}
              onChange={(e) => setCommentBody(e.target.value)}
            />
            <button
              className="btn"
              style={{ marginTop: 10 }}
              disabled={!commentBody.trim() || busy}
              onClick={addComment}
            >
              {t('detail.addComment')}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

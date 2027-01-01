'use client';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { ApiError, api, logoutEverywhere, restoreSession } from '../../lib/api';
import { useLocale } from '../../lib/i18n';
import {
  EMPTY_FILTERS,
  type AppNotification, type DashboardSummary, type Label, type Member,
  type Milestone, type MilestoneStatus, type Project, type PublicUser,
  type Sprint, type SprintStatus, type Task, type TaskFilters, type TaskStatus,
  type Workspace,
} from '../../lib/types';
import AccountSecuritySection from './components/AccountSecuritySection';
import AiSection from './components/AiSection';
import AutomationSection from './components/AutomationSection';
import BillingSection from './components/BillingSection';
import ChatSection from './components/ChatSection';
import DeleteAccountSection from './components/DeleteAccountSection';
import CrmSection from './components/CrmSection';
import KanbanBoard from './components/KanbanBoard';
import MonitoringSection from './components/MonitoringSection';
import NotificationsCenter from './components/NotificationsCenter';
import PortalSection from './components/PortalSection';
import ReportsSection from './components/ReportsSection';
import RepositoriesSection from './components/RepositoriesSection';
import SecuritySection from './components/SecuritySection';
import SprintsView, { type MilestoneInput, type SprintInput } from './components/SprintsView';
import SummarySection from './components/SummarySection';
import TaskDetailPanel from './components/TaskDetailPanel';
import TaskFormModal, { type TaskFormValues } from './components/TaskFormModal';
import TaskList from './components/TaskList';
import { TASK_PRIORITIES, TASK_STATUSES } from './components/shared';

const enc = encodeURIComponent;

/** GET /workspaces/:id returns members; normalize defensively across shapes. */
function normalizeMembers(payload: unknown): Member[] {
  const root = (payload ?? {}) as Record<string, unknown>;
  const nested = (root.workspace ?? {}) as Record<string, unknown>;
  const raw = (root.members ?? nested.members ?? []) as unknown[];
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    const m = (entry ?? {}) as Record<string, unknown>;
    const user = (m.user ?? {}) as Record<string, unknown>;
    const id = (m.userId ?? m.id ?? user.id) as string | undefined;
    if (!id) return [];
    const name = (m.name ?? user.name ?? m.email ?? user.email ?? id) as string;
    const email = (m.email ?? user.email) as string | undefined;
    const role = m.role as string | undefined;
    return [{ id, name, email, role }];
  });
}

export default function Dashboard() {
  const t = useTranslations();
  const { toggleLocale } = useLocale();
  const [health, setHealth] = useState('…');
  const [user, setUser] = useState<PublicUser | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [workspaceId, setWorkspaceId] = useState('');
  const [members, setMembers] = useState<Member[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState('');
  const [tasks, setTasks] = useState<Task[]>([]);
  const [sprints, setSprints] = useState<Sprint[]>([]);
  const [milestones, setMilestones] = useState<Milestone[]>([]);
  const [labels, setLabels] = useState<Label[]>([]);
  const [summary, setSummary] = useState<DashboardSummary | null>(null);
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [tab, setTab] = useState<'board' | 'sprints'>('board');
  const [boardMode, setBoardMode] = useState<'kanban' | 'list'>('kanban');
  const [filters, setFilters] = useState<TaskFilters>(EMPTY_FILTERS);
  const [form, setForm] = useState<{ open: boolean; task: Task | null }>({ open: false, task: null });
  const [detailTask, setDetailTask] = useState<Task | null>(null);
  const [newWorkspace, setNewWorkspace] = useState('');
  const [newProject, setNewProject] = useState('');
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteLink, setInviteLink] = useState('');
  const [acceptToken, setAcceptToken] = useState('');

  const fail = useCallback(
    (e: unknown) => setError(e instanceof Error ? e.message : t('common.requestFailed')),
    [t],
  );
  const role = workspaces.find((w) => w.id === workspaceId)?.role;
  const isClient = role === 'client';
  const canWrite = role === 'owner' || role === 'admin' || role === 'member';
  const canManage = role === 'owner' || role === 'admin';

  const loadSummary = useCallback(async (wsId: string) => {
    const r = await api<{ summary: DashboardSummary }>(`/dashboard/summary?workspaceId=${enc(wsId)}`);
    setSummary(r.summary);
  }, []);

  const loadNotifications = useCallback(async (wsId: string) => {
    const r = await api<{ notifications: AppNotification[]; unreadCount: number }>(
      `/notifications?workspaceId=${enc(wsId)}`,
    );
    setNotifications(r.notifications ?? []);
    setUnreadCount(r.unreadCount ?? (r.notifications ?? []).filter((n) => !n.readAt).length);
  }, []);

  const loadTasks = useCallback(async () => {
    if (!projectId) { setTasks([]); return; }
    const params = new URLSearchParams({ projectId });
    if (filters.q.trim()) params.set('q', filters.q.trim());
    if (filters.status) params.set('status', filters.status);
    if (filters.priority) params.set('priority', filters.priority);
    if (filters.sprintId) params.set('sprintId', filters.sprintId);
    const r = await api<{ tasks: Task[] }>(`/tasks?${params.toString()}`);
    setTasks(r.tasks ?? []);
  }, [projectId, filters]);

  // Initial: health + session + workspaces.
  useEffect(() => {
    api<{ status: string; store: string }>('/health', { auth: false })
      .then((h) => setHealth(`${h.status} (${h.store})`))
      .catch(() => setHealth(t('dashboard.apiUnreachable')));
    // Phase 9 merge: access token is memory-only, so after a reload it is
    // gone — restore it from the HttpOnly refresh cookie before gating.
    (async () => {
      try {
        if (!(await restoreSession())) return;
        const me = await api<{ user: PublicUser }>('/auth/me');
        setUser(me.user);
        const ws = await api<{ workspaces: Workspace[] }>('/workspaces');
        setWorkspaces(ws.workspaces);
        if (ws.workspaces[0]) setWorkspaceId(ws.workspaces[0].id);
      } catch (e) { fail(e); }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Workspace-scoped data; new Phase 2 endpoints fail soft into a notice.
  useEffect(() => {
    if (!user || !workspaceId) return;
    if (isClient) {
      // Client portal role: internal endpoints would 403; show only the portal.
      setMembers([]); setProjects([]); setProjectId(''); setSummary(null);
      setLabels([]); setNotifications([]); setUnreadCount(0); setError(''); setNotice('');
      return;
    }
    let cancelled = false;
    (async () => {
      const [detail, proj, sum, lab, notif] = await Promise.allSettled([
        api<unknown>(`/workspaces/${enc(workspaceId)}`),
        api<{ projects: Project[] }>(`/projects?workspaceId=${enc(workspaceId)}`),
        api<{ summary: DashboardSummary }>(`/dashboard/summary?workspaceId=${enc(workspaceId)}`),
        api<{ labels: Label[] }>(`/workspaces/${enc(workspaceId)}/labels`),
        api<{ notifications: AppNotification[]; unreadCount: number }>(`/notifications?workspaceId=${enc(workspaceId)}`),
      ]);
      if (cancelled) return;
      if (detail.status === 'fulfilled') setMembers(normalizeMembers(detail.value));
      if (proj.status === 'fulfilled') {
        setProjects(proj.value.projects);
        setProjectId((cur) =>
          proj.value.projects.some((p) => p.id === cur) ? cur : proj.value.projects[0]?.id ?? '',
        );
      }
      if (sum.status === 'fulfilled') setSummary(sum.value.summary);
      if (lab.status === 'fulfilled') setLabels(lab.value.labels ?? []);
      if (notif.status === 'fulfilled') {
        setNotifications(notif.value.notifications ?? []);
        setUnreadCount(notif.value.unreadCount ?? 0);
      }
      const coreError = [detail, proj, sum].find((r) => r.status === 'rejected');
      if (coreError?.status === 'rejected') fail(coreError.reason);
      const softError = [lab, notif].find((r) => r.status === 'rejected');
      if (softError?.status === 'rejected') {
        setNotice(softError.reason instanceof Error ? softError.reason.message : t('common.requestFailed'));
      }
    })();
    return () => { cancelled = true; };
  }, [user, workspaceId, isClient, fail, t]);

  // Project-scoped sprints/milestones.
  useEffect(() => {
    if (!projectId) { setSprints([]); setMilestones([]); return; }
    let cancelled = false;
    (async () => {
      const [sp, ms] = await Promise.allSettled([
        api<{ sprints: Sprint[] }>(`/projects/${enc(projectId)}/sprints`),
        api<{ milestones: Milestone[] }>(`/projects/${enc(projectId)}/milestones`),
      ]);
      if (cancelled) return;
      if (sp.status === 'fulfilled') setSprints(sp.value.sprints ?? []);
      if (ms.status === 'fulfilled') setMilestones(ms.value.milestones ?? []);
      const rejected = [sp, ms].find((r) => r.status === 'rejected');
      if (rejected?.status === 'rejected') {
        setNotice(rejected.reason instanceof Error ? rejected.reason.message : t('common.requestFailed'));
      }
    })();
    return () => { cancelled = true; };
  }, [projectId, t]);

  // Tasks, debounced for text search; filters go to the API.
  useEffect(() => {
    const id = window.setTimeout(() => { loadTasks().catch(fail); }, filters.q ? 300 : 0);
    return () => window.clearTimeout(id);
  }, [loadTasks, filters.q, fail]);

  // Refresh notifications periodically while a workspace is open.
  useEffect(() => {
    if (!workspaceId || isClient) return;
    const id = window.setInterval(() => { loadNotifications(workspaceId).catch(() => {}); }, 60_000);
    return () => window.clearInterval(id);
  }, [workspaceId, isClient, loadNotifications]);

  async function createWorkspace() {
    try {
      const r = await api<{ workspace: Workspace }>('/workspaces', { method: 'POST', body: { name: newWorkspace } });
      setWorkspaces((w) => [...w, r.workspace]);
      setNewWorkspace('');
      setProjectId('');
      setWorkspaceId(r.workspace.id);
    } catch (e) { fail(e); }
  }

  async function createProject() {
    try {
      const r = await api<{ project: Project }>('/projects', { method: 'POST', body: { workspaceId, name: newProject } });
      setProjects((p) => [...p, r.project]);
      setNewProject('');
      setProjectId(r.project.id);
      await loadSummary(workspaceId).catch(() => {});
    } catch (e) { fail(e); }
  }

  async function createInvitation() {
    try {
      const r = await api<{ inviteToken: string }>(`/workspaces/${enc(workspaceId)}/invitations`, {
        method: 'POST', body: { email: inviteEmail, role: 'member' },
      });
      setInviteLink(r.inviteToken);
      setInviteEmail('');
    } catch (e) { fail(e); }
  }

  async function acceptInvitation() {
    try {
      const r = await api<{ workspace: Workspace | null }>('/invitations/accept', {
        method: 'POST', body: { token: acceptToken.trim() },
      });
      setAcceptToken('');
      const ws = await api<{ workspaces: Workspace[] }>('/workspaces');
      setWorkspaces(ws.workspaces);
      if (r.workspace) { setProjectId(''); setWorkspaceId(r.workspace.id); }
    } catch (e) { fail(e); }
  }

  /** Kanban drop: optimistic, POST move with version; 409 reloads + notice. */
  async function moveTask(task: Task, status: TaskStatus, position: number) {
    setError('');
    setNotice('');
    setTasks((ts) => ts.map((x) => (x.id === task.id ? { ...x, status, position } : x)));
    try {
      const r = await api<{ task: Task }>(`/tasks/${enc(task.id)}/move`, {
        method: 'POST', body: { status, position, version: task.version },
      });
      setTasks((ts) => ts.map((x) => (x.id === task.id ? r.task : x)));
      await loadSummary(workspaceId).catch(() => {});
      await loadNotifications(workspaceId).catch(() => {});
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) setNotice(t('board.conflict'));
      else fail(e);
      await loadTasks().catch(fail);
    }
  }

  async function submitTaskForm(values: TaskFormValues) {
    if (form.task) {
      const r = await api<{ task: Task }>(`/tasks/${enc(form.task.id)}`, { method: 'PATCH', body: values });
      if (detailTask?.id === form.task.id && r.task) setDetailTask(r.task);
    } else {
      await api<{ task: Task }>('/tasks', { method: 'POST', body: { projectId, ...values } });
    }
    await loadTasks();
    await loadSummary(workspaceId).catch(() => {});
    await loadNotifications(workspaceId).catch(() => {});
  }

  async function deleteTask(task: Task) {
    await api(`/tasks/${enc(task.id)}`, { method: 'DELETE' });
    await loadTasks();
    await loadSummary(workspaceId).catch(() => {});
  }

  async function createLabel(name: string, color: string): Promise<Label> {
    const r = await api<{ label: Label }>(`/workspaces/${enc(workspaceId)}/labels`, {
      method: 'POST', body: { name, color },
    });
    setLabels((ls) => [...ls, r.label]);
    return r.label;
  }

  async function createSprint(input: SprintInput) {
    const r = await api<{ sprint: Sprint }>(`/projects/${enc(projectId)}/sprints`, { method: 'POST', body: input });
    setSprints((ss) => [...ss, r.sprint]);
  }
  async function sprintStatus(sprint: Sprint, status: SprintStatus) {
    const r = await api<{ sprint: Sprint }>(`/sprints/${enc(sprint.id)}`, { method: 'PATCH', body: { status } });
    setSprints((ss) => ss.map((s) => (s.id === sprint.id ? r.sprint : s)));
  }
  async function deleteSprint(sprint: Sprint) {
    await api(`/sprints/${enc(sprint.id)}`, { method: 'DELETE' });
    setSprints((ss) => ss.filter((s) => s.id !== sprint.id));
    if (filters.sprintId === sprint.id) setFilters((f) => ({ ...f, sprintId: '' }));
  }
  async function createMilestone(input: MilestoneInput) {
    const r = await api<{ milestone: Milestone }>(`/projects/${enc(projectId)}/milestones`, { method: 'POST', body: input });
    setMilestones((ms) => [...ms, r.milestone]);
  }
  async function milestoneStatus(milestone: Milestone, status: MilestoneStatus) {
    const r = await api<{ milestone: Milestone }>(`/milestones/${enc(milestone.id)}`, { method: 'PATCH', body: { status } });
    setMilestones((ms) => ms.map((m) => (m.id === milestone.id ? r.milestone : m)));
  }
  async function deleteMilestone(milestone: Milestone) {
    await api(`/milestones/${enc(milestone.id)}`, { method: 'DELETE' });
    setMilestones((ms) => ms.filter((m) => m.id !== milestone.id));
  }

  async function markNotificationRead(n: AppNotification) {
    await api(`/notifications/${enc(n.id)}/read`, { method: 'POST' });
    await loadNotifications(workspaceId);
  }
  async function markAllNotificationsRead() {
    await api('/notifications/read-all', { method: 'POST', body: { workspaceId } });
    await loadNotifications(workspaceId);
  }

  async function logout() {
    await logoutEverywhere();
    setUser(null); setWorkspaces([]); setWorkspaceId(''); setMembers([]);
    setProjects([]); setProjectId(''); setTasks([]); setSprints([]);
    setMilestones([]); setLabels([]); setSummary(null);
    setNotifications([]); setUnreadCount(0); setDetailTask(null);
  }

  const filtersActive = Object.values(filters).some(Boolean);
  const detail = detailTask ? tasks.find((x) => x.id === detailTask.id) ?? detailTask : null;

  return (
    <main className="wrap wrap-wide" id="main" tabIndex={-1}>
      <a className="skip-link" href="#main">{t('marketing.nav.skip')}</a>
      <nav className="nav" aria-label={t('dashboard.title')}>
        <Link className="logo" href="/">DevPilot <span>AI</span></Link>
        <span className="row">
          <span className="badge">API: {health}</span>
          {user && workspaceId && !isClient && (
            <NotificationsCenter
              notifications={notifications}
              unreadCount={unreadCount}
              onMarkRead={markNotificationRead}
              onMarkAllRead={markAllNotificationsRead}
              onRefresh={() => loadNotifications(workspaceId)}
            />
          )}
          <button className="btn secondary" type="button" onClick={toggleLocale} lang={t('common.toggleLanguage') === 'English' ? 'en' : 'ar'}>{t('common.toggleLanguage')}</button>
          {user
            ? <button className="btn secondary" onClick={logout}>{t('common.logout')} ({user.name})</button>
            : <Link className="btn" href="/login">{t('common.login')}</Link>}
        </span>
      </nav>
      <h1>{t('dashboard.title')}</h1>
      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="notice" role="status">{notice}</p>}
      {!user && (
        <p className="muted">
          {t('dashboard.signInPrompt')}{' '}
          <Link href="/register">{t('common.register')}</Link>
        </p>
      )}
      {user && (
        <>
          <section className="panel">
            <h2>{t('dashboard.workspaces')}</h2>
            <div className="row">
              <select
                aria-label={t('dashboard.workspace')}
                value={workspaceId}
                style={{ width: 'auto', flex: 1 }}
                onChange={(e) => { setProjectId(''); setFilters(EMPTY_FILTERS); setWorkspaceId(e.target.value); }}
              >
                {workspaces.length === 0 && <option value="">{t('dashboard.noWorkspaces')}</option>}
                {workspaces.map((w) => <option key={w.id} value={w.id}>{w.name} ({w.role})</option>)}
              </select>
              {!isClient && (<>
              <input
                aria-label={t('dashboard.newWorkspace')}
                placeholder={t('dashboard.newWorkspace')}
                value={newWorkspace}
                onChange={(e) => setNewWorkspace(e.target.value)}
              />
              <button className="btn" disabled={!newWorkspace.trim()} onClick={createWorkspace}>
                {t('dashboard.createWorkspace')}
              </button>
              </>)}
            </div>
            {role === 'viewer' && workspaceId && <p className="muted">{t('dashboard.viewerReadOnly')}</p>}
          </section>

          <AccountSecuritySection onCurrentSessionRevoked={logout} />

          <DeleteAccountSection onDeleted={logout} />

          {workspaceId && !isClient && <SummarySection summary={summary} tasks={tasks} />}

          {workspaceId && isClient && (
            <PortalSection key={`portal-${workspaceId}`} workspaceId={workspaceId} />
          )}

          {!isClient && (
          <section className="panel">
            <h2>{t('dashboard.invitations')}</h2>
            {workspaceId && (
              <div className="row">
                <input
                  aria-label={t('dashboard.inviteEmail')}
                  placeholder={t('dashboard.inviteEmail')}
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                />
                <button className="btn" disabled={!inviteEmail.trim()} onClick={createInvitation}>
                  {t('dashboard.createInvite')}
                </button>
              </div>
            )}
            {inviteLink && (
              <p className="muted">{t('dashboard.inviteTokenNote')} <code>{inviteLink}</code></p>
            )}
            <div className="row">
              <input
                aria-label={t('dashboard.acceptTokenPlaceholder')}
                placeholder={t('dashboard.acceptTokenPlaceholder')}
                value={acceptToken}
                onChange={(e) => setAcceptToken(e.target.value)}
              />
              <button className="btn secondary" disabled={!acceptToken.trim()} onClick={acceptInvitation}>
                {t('dashboard.acceptInvite')}
              </button>
            </div>
          </section>

          )}

          {workspaceId && !isClient && (
            <section className="panel">
              <h2>{t('dashboard.projects')}</h2>
              {canWrite && (
                <div className="row">
                  <input
                    aria-label={t('dashboard.newProject')}
                    placeholder={t('dashboard.newProject')}
                    value={newProject}
                    onChange={(e) => setNewProject(e.target.value)}
                  />
                  <button className="btn" disabled={!newProject.trim()} onClick={createProject}>
                    {t('dashboard.createProject')}
                  </button>
                </div>
              )}
              <ul className="clean">
                {projects.map((p) => (
                  <li key={p.id}>
                    <button
                      className="btn secondary"
                      aria-pressed={p.id === projectId}
                      onClick={() => { setProjectId(p.id); setFilters(EMPTY_FILTERS); }}
                    >
                      {p.name}
                    </button>
                    <span className="badge">{p.status}</span>
                  </li>
                ))}
                {projects.length === 0 && <li className="muted">{t('dashboard.noProjects')}</li>}
              </ul>
            </section>
          )}

          {workspaceId && !isClient && (
            <RepositoriesSection workspaceId={workspaceId} projects={projects} canWrite={canWrite} />
          )}

          {workspaceId && !isClient && (
            <AiSection
              key={workspaceId}
              workspaceId={workspaceId}
              role={workspaces.find((w) => w.id === workspaceId)?.role}
            />
          )}

          {workspaceId && !isClient && (
            <SecuritySection
              key={`security-${workspaceId}`}
              workspaceId={workspaceId}
              role={workspaces.find((w) => w.id === workspaceId)?.role}
            />
          )}

          {workspaceId && !isClient && (
            <MonitoringSection
              key={`monitoring-${workspaceId}`}
              workspaceId={workspaceId}
              role={workspaces.find((w) => w.id === workspaceId)?.role}
              workspaceSlug={workspaces.find((w) => w.id === workspaceId)?.slug}
            />
          )}

          {workspaceId && !isClient && (
            <CrmSection key={`crm-${workspaceId}`} workspaceId={workspaceId} canWrite={canWrite} members={members} />
          )}

          {workspaceId && !isClient && (
            <BillingSection key={`billing-${workspaceId}`} workspaceId={workspaceId} canManage={canManage} />
          )}

          {workspaceId && !isClient && (
            <ChatSection
              key={`chat-${workspaceId}`}
              workspaceId={workspaceId}
              canWrite={canWrite}
              members={members}
              projects={projects}
              currentUserId={user.id}
            />
          )}

          {workspaceId && !isClient && (
            <AutomationSection
              key={`automation-${workspaceId}`}
              workspaceId={workspaceId}
              canManage={canManage}
              projects={projects}
            />
          )}

          {workspaceId && !isClient && (
            <ReportsSection key={`reports-${workspaceId}`} workspaceId={workspaceId} projects={projects} />
          )}

          {workspaceId && !isClient && projectId && (
            <>
              <div className="tabs" role="group" aria-label={t('dashboard.boardTab')}>
                <button className="btn secondary" type="button" aria-pressed={tab === 'board'} onClick={() => setTab('board')}>
                  {t('dashboard.boardTab')}
                </button>
                <button className="btn secondary" type="button" aria-pressed={tab === 'sprints'} onClick={() => setTab('sprints')}>
                  {t('dashboard.sprintsTab')}
                </button>
              </div>

              {tab === 'board' && (
                <section className="panel">
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <h2 style={{ margin: 0 }}>{t('board.tasks')}</h2>
                    <span className="row">
                      <button className="btn secondary small" aria-pressed={boardMode === 'kanban'} onClick={() => setBoardMode('kanban')}>
                        {t('board.kanban')}
                      </button>
                      <button className="btn secondary small" aria-pressed={boardMode === 'list'} onClick={() => setBoardMode('list')}>
                        {t('board.list')}
                      </button>
                      {canWrite && (
                        <button className="btn small" onClick={() => setForm({ open: true, task: null })}>
                          {t('board.newTask')}
                        </button>
                      )}
                    </span>
                  </div>
                  <div className="row" style={{ margin: '14px 0' }}>
                    <input
                      type="search"
                      aria-label={t('board.searchPlaceholder')}
                      placeholder={t('board.searchPlaceholder')}
                      value={filters.q}
                      onChange={(e) => setFilters((f) => ({ ...f, q: e.target.value }))}
                    />
                    <select
                      aria-label={t('board.allStatuses')}
                      value={filters.status}
                      style={{ width: 'auto' }}
                      onChange={(e) => setFilters((f) => ({ ...f, status: e.target.value }))}
                    >
                      <option value="">{t('board.allStatuses')}</option>
                      {TASK_STATUSES.map((s) => <option key={s} value={s}>{t(`status.${s}`)}</option>)}
                    </select>
                    <select
                      aria-label={t('board.allPriorities')}
                      value={filters.priority}
                      style={{ width: 'auto' }}
                      onChange={(e) => setFilters((f) => ({ ...f, priority: e.target.value }))}
                    >
                      <option value="">{t('board.allPriorities')}</option>
                      {TASK_PRIORITIES.map((p) => <option key={p} value={p}>{t(`priority.${p}`)}</option>)}
                    </select>
                    <select
                      aria-label={t('board.allSprints')}
                      value={filters.sprintId}
                      style={{ width: 'auto' }}
                      onChange={(e) => setFilters((f) => ({ ...f, sprintId: e.target.value }))}
                    >
                      <option value="">{t('board.allSprints')}</option>
                      {sprints.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                    </select>
                    <button
                      className="btn secondary small"
                      disabled={!filtersActive}
                      onClick={() => setFilters(EMPTY_FILTERS)}
                    >
                      {t('board.clearFilters')}
                    </button>
                  </div>
                  {boardMode === 'kanban' ? (
                    <KanbanBoard
                      tasks={tasks}
                      labels={labels}
                      members={members}
                      canWrite={canWrite}
                      onMove={moveTask}
                      onOpen={setDetailTask}
                      onEdit={(task) => setForm({ open: true, task })}
                    />
                  ) : (
                    <TaskList
                      tasks={tasks}
                      labels={labels}
                      members={members}
                      sprints={sprints}
                      canWrite={canWrite}
                      onOpen={setDetailTask}
                      onEdit={(task) => setForm({ open: true, task })}
                    />
                  )}
                </section>
              )}

              {tab === 'sprints' && (
                <SprintsView
                  sprints={sprints}
                  milestones={milestones}
                  canWrite={canWrite}
                  onCreateSprint={createSprint}
                  onSprintStatus={sprintStatus}
                  onDeleteSprint={deleteSprint}
                  onViewSprintTasks={(sprint) => {
                    setFilters({ ...EMPTY_FILTERS, sprintId: sprint.id });
                    setTab('board');
                  }}
                  onCreateMilestone={createMilestone}
                  onMilestoneStatus={milestoneStatus}
                  onDeleteMilestone={deleteMilestone}
                />
              )}
            </>
          )}
        </>
      )}

      {form.open && !isClient && (
        <TaskFormModal
          initial={form.task}
          members={members}
          sprints={sprints}
          milestones={milestones}
          labels={labels}
          onCreateLabel={createLabel}
          onSubmit={submitTaskForm}
          onClose={() => setForm({ open: false, task: null })}
        />
      )}
      {detail && user && !isClient && (
        <TaskDetailPanel
          task={detail}
          currentUserId={user.id}
          labels={labels}
          members={members}
          canWrite={canWrite}
          onClose={() => setDetailTask(null)}
          onEdit={(task) => setForm({ open: true, task })}
          onDelete={deleteTask}
        />
      )}
    </main>
  );
}

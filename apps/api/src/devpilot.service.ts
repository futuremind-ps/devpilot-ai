import { HttpException, Injectable } from '@nestjs/common';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { hasPermission, type AppNotification, type Label, type Milestone, type MilestoneStatus, type NotificationType, type Integration, type Project, type ProjectStatus, type PublicUser, type RepoProvider, type Repository, type Sprint, type SprintStatus, type Task, type TaskComment, type TaskDependency, type TaskPriority, type TaskStatus, type WorkspaceRole } from '@devpilot/shared';
import { InMemoryStore, type InvitationRecord, type PushDeviceRecord, type PushPlatform, type SessionRecord, type Store, type UserRecord, type WebhookEventRecord } from './store';
import { clientFor, GitHubClient, GitLabClient, SourceControlError } from './source-control-client';
import { PrismaStore } from './prisma-store';
import { AiService } from './ai-service';
import { SecurityService } from './security-service';
import { BusinessService } from './business-service';
import { CollabService } from './collab-service';
import { emitAutomationEvent } from './automation-engine';
import { PlatformService } from './platform-service';
import { logJson } from './hardening';
import { hashOpaqueToken, hashPassword, newOpaqueToken, signToken, verifyPassword, verifyToken } from './security';

export function fail(status: number, code: string, message: string): never {
  throw new HttpException({ error: { code, message } }, status);
}
const now = () => new Date().toISOString();
const isEmail = (v: unknown): v is string => typeof v === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const str = (v: unknown, field: string, max = 200): string => {
  if (typeof v !== 'string' || v.trim().length === 0 || v.length > max) fail(400, 'validation', `${field} is required (max ${max} chars)`);
  return (v as string).trim();
};
const optStr = (v: unknown, max = 2000): string => (typeof v === 'string' ? v.slice(0, max) : '');
const oneOf = <T extends string>(v: unknown, allowed: readonly T[], fallback: T, field: string): T => {
  if (v === undefined) return fallback;
  if (typeof v === 'string' && (allowed as readonly string[]).includes(v)) return v as T;
  return fail(400, 'validation', `${field} must be one of: ${allowed.join(', ')}`);
};
const publicUser = (u: UserRecord): PublicUser => ({ id: u.id, email: u.email, name: u.name, createdAt: u.createdAt });
const optId = (v: unknown): string | null | undefined => (v === undefined ? undefined : typeof v === 'string' && v ? v : null);
const optDate = (v: unknown, field: string): string | null | undefined => {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  const d = typeof v === 'string' ? new Date(v) : new Date(NaN);
  if (Number.isNaN(d.getTime())) fail(400, 'validation', `${field} must be a valid ISO date`);
  return d.toISOString();
};
const optLabelIds = (v: unknown): string[] | undefined => {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) fail(400, 'validation', 'labelIds must be an array of strings');
  return [...new Set(v as string[])].slice(0, 50);
};

@Injectable()
export class DevPilotService {
  readonly store: Store = process.env.DATABASE_URL ? new PrismaStore(process.env.DATABASE_URL) : new InMemoryStore();
  /** Phase 4 AI layer; shares this service's tenant/RBAC gate and audit log. */
  readonly ai: AiService = new AiService(
    this.store,
    (userId, workspaceId, permission) => this.requirePermission(userId, workspaceId, permission),
    (workspaceId, actorId, action, entityType, entityId, metadata) => this.audit(workspaceId, actorId, action, entityType, entityId, metadata),
  );
  /** Phase 5 security center + monitoring; shares tenant/RBAC gate and audit. */
  readonly security: SecurityService = new SecurityService(
    this.store,
    (userId, workspaceId, permission) => this.requirePermission(userId, workspaceId, permission),
    (workspaceId, actorId, action, entityType, entityId, metadata) => this.audit(workspaceId, actorId, action, entityType, entityId, metadata),
    (workspaceId, currentCount) => this.business.assertEntitlement(workspaceId, 'monitors', currentCount),
  );
  /** Phase 6 business: CRM, client portal, billing, reports. */
  readonly business: BusinessService = new BusinessService(
    this.store,
    (userId, workspaceId, permission) => this.requirePermission(userId, workspaceId, permission),
    (workspaceId, actorId, action, entityType, entityId, metadata) => this.audit(workspaceId, actorId, action, entityType, entityId, metadata),
  );
  /** Phase 6 collaboration: chat channels/DMs/SSE + automation rules. */
  readonly collab: CollabService = new CollabService(
    this.store,
    (userId, workspaceId, permission) => this.requirePermission(userId, workspaceId, permission),
    (workspaceId, actorId, action, entityType, entityId, metadata) => this.audit(workspaceId, actorId, action, entityType, entityId, metadata),
  );
  private authAttempts = new Map<string, { count: number; resetAt: number }>();
  /** Phase 8 platform / Super Admin (allowlist, feature flags, maintenance). */
  readonly platform: PlatformService = new PlatformService(
    this.store,
    fail,
    (workspaceId, actorId, action, entityType, entityId, metadata) => this.audit(workspaceId, actorId, action, entityType, entityId, metadata),
  );

  health() {
    return { status: 'ok', service: 'devpilot-api', version: '0.1.0', store: this.store.kind, timestamp: now(), uptimeSeconds: Math.round(process.uptime()) };
  }

  /**
   * Readiness (Phase 8): actually probes the backing store (SELECT 1 on
   * Postgres, 2s budget). In-memory has nothing external to probe and says
   * so explicitly instead of pretending to be production-ready.
   */
  async ready(): Promise<{ ready: boolean; body: Record<string, unknown> }> {
    const maintenance = await this.platform.maintenanceState();
    if (this.store.kind === 'in-memory-dev') {
      return {
        ready: true,
        body: {
          status: 'ready', service: 'devpilot-api', store: this.store.kind,
          checks: { database: 'not_applicable_in_memory' },
          maintenance: maintenance.enabled, timestamp: now(),
        },
      };
    }
    try {
      await Promise.race([
        this.store.ping(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('ping_timeout')), 2000)),
      ]);
      return {
        ready: true,
        body: {
          status: 'ready', service: 'devpilot-api', store: this.store.kind,
          checks: { database: 'ok' },
          maintenance: maintenance.enabled, timestamp: now(),
        },
      };
    } catch (err) {
      logJson('error', {
        msg: 'readiness_check_failed', store: this.store.kind,
        error: err instanceof Error ? err.message : String(err),
      });
      return {
        ready: false,
        body: {
          status: 'not_ready', service: 'devpilot-api', store: this.store.kind,
          checks: { database: 'error' },
          maintenance: maintenance.enabled, timestamp: now(),
          error: { code: 'not_ready', message: 'database check failed' },
        },
      };
    }
  }

  /** Graceful shutdown hook: release the Prisma pool when present. */
  async shutdown(): Promise<void> {
    const store = this.store as { disconnect?: () => Promise<void> };
    if (store.disconnect) await store.disconnect();
  }

  private rateLimit(key: string) {
    const t = Date.now();
    const rec = this.authAttempts.get(key);
    if (!rec || rec.resetAt < t) { this.authAttempts.set(key, { count: 1, resetAt: t + 15 * 60_000 }); return; }
    rec.count += 1;
    if (rec.count > 30) fail(429, 'rate_limited', 'Too many auth attempts, try again later');
  }

  async register(body: Record<string, unknown>) {
    const emailRaw = body?.email;
    if (!isEmail(emailRaw)) fail(400, 'validation', 'valid email is required');
    const email = (emailRaw as string).toLowerCase();
    this.rateLimit(`register:${email}`);
    const name = str(body?.name, 'name', 120);
    const password = body?.password;
    if (typeof password !== 'string' || password.length < 10) fail(400, 'validation', 'password must be at least 10 characters');
    if (await this.store.findUserByEmail(email)) fail(409, 'email_taken', 'email already registered');
    const user: UserRecord = { id: randomUUID(), email, name, passwordHash: await hashPassword(password), createdAt: now() };
    await this.store.createUser(user);
    return this.issueTokens(user);
  }

  async login(body: Record<string, unknown>) {
    const emailRaw = body?.email;
    if (!isEmail(emailRaw) || typeof body?.password !== 'string') fail(400, 'validation', 'email and password are required');
    const email = (emailRaw as string).toLowerCase();
    this.rateLimit(`login:${email}`);
    const user = await this.store.findUserByEmail(email);
    // Same error for unknown email and wrong password (no account enumeration).
    if (!user || !(await verifyPassword(body.password as string, user.passwordHash))) fail(401, 'invalid_credentials', 'invalid email or password');
    return this.issueTokens(user!);
  }

  async requireUser(authHeader: string | undefined): Promise<UserRecord> {
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : '';
    const payload = token ? verifyToken(token) : null;
    const user = payload ? await this.store.findUserById(payload.sub) : undefined;
    if (!user) fail(401, 'unauthorized', 'valid Bearer token required');
    return user!;
  }

  me(user: UserRecord) { return { user: publicUser(user) }; }

  /**
   * Tenant isolation + RBAC gate. Non-members get 404 (existence of another
   * tenant's workspace is not leaked); members without the permission get 403.
   */
  private async requirePermission(userId: string, workspaceId: string, permission: string): Promise<WorkspaceRole> {
    const workspace = await this.store.findWorkspace(workspaceId);
    const member = workspace ? await this.store.findMember(workspaceId, userId) : undefined;
    if (!workspace || !member) fail(404, 'not_found', 'workspace not found');
    if (!hasPermission(member!.role, permission)) fail(403, 'forbidden', `role ${member!.role} lacks ${permission}`);
    return member!.role;
  }

  async createWorkspace(user: UserRecord, body: Record<string, unknown>) {
    const name = str(body?.name, 'name', 120);
    const slugBase = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'workspace';
    const workspace = { id: randomUUID(), name, slug: `${slugBase}-${randomUUID().slice(0, 6)}`, ownerId: user.id, createdAt: now() };
    await this.store.createWorkspace(workspace, { workspaceId: workspace.id, userId: user.id, role: 'owner', createdAt: now() });
    await this.audit(workspace.id, user.id, 'workspace.create', 'workspace', workspace.id, { name: workspace.name });
    return { workspace: { ...workspace, role: 'owner' as WorkspaceRole } };
  }

  async listWorkspaces(user: UserRecord) {
    return { workspaces: (await this.store.listWorkspacesForUser(user.id)).map(({ workspace, role }) => ({ ...workspace, role })) };
  }

  async getWorkspace(user: UserRecord, id: string) {
    const role = await this.requirePermission(user.id, id, 'workspace:read');
    const workspace = (await this.store.findWorkspace(id))!;
    const members = await Promise.all((await this.store.listMembers(id)).map(async (m) => {
      const u = await this.store.findUserById(m.userId);
      return { userId: m.userId, email: u?.email ?? '', name: u?.name ?? '', role: m.role };
    }));
    return { workspace: { ...workspace, role }, members };
  }

  async addMember(user: UserRecord, workspaceId: string, body: Record<string, unknown>) {
    const actorRole = await this.requirePermission(user.id, workspaceId, 'members:manage');
    if (!isEmail(body?.email)) fail(400, 'validation', 'valid email is required');
    const role = oneOf<WorkspaceRole>(body?.role, ['owner', 'admin', 'member', 'viewer', 'client'], 'member', 'role');
    if (role === 'owner' && actorRole !== 'owner') fail(403, 'forbidden', 'only the owner can grant owner role');
    const target = await this.store.findUserByEmail((body.email as string).toLowerCase());
    if (!target) fail(404, 'user_not_found', 'no registered user with that email (use POST /workspaces/:id/invitations to invite)');
    if (!(await this.store.findMember(workspaceId, target!.id))) {
      await this.business.assertEntitlement(workspaceId, 'members', (await this.store.listMembers(workspaceId)).length);
    }
    await this.store.upsertMember({ workspaceId, userId: target!.id, role, createdAt: now() });
    await this.audit(workspaceId, user.id, 'member.add', 'user', target!.id, { email: target!.email, role });
    return { member: { userId: target!.id, email: target!.email, name: target!.name, role } };
  }

  async createProject(user: UserRecord, body: Record<string, unknown>) {
    const workspaceId = str(body?.workspaceId, 'workspaceId', 80);
    await this.requirePermission(user.id, workspaceId, 'project:write');
    await this.business.assertEntitlement(workspaceId, 'projects', (await this.store.listProjects(workspaceId)).length);
    const project: Project = {
      id: randomUUID(), workspaceId, clientId: typeof body?.clientId === 'string' && body.clientId ? body.clientId : null, name: str(body?.name, 'name', 160),
      description: optStr(body?.description),
      status: oneOf<ProjectStatus>(body?.status, ['active', 'on_hold', 'completed', 'archived'], 'active', 'status'),
      createdBy: user.id, createdAt: now(), updatedAt: now(),
    };
    await this.store.createProject(project);
    await this.audit(project.workspaceId, user.id, 'project.create', 'project', project.id, { name: project.name });
    return { project };
  }

  async listProjects(user: UserRecord, workspaceId: string | undefined) {
    if (!workspaceId) fail(400, 'validation', 'workspaceId query parameter is required');
    await this.requirePermission(user.id, workspaceId!, 'project:read');
    return { projects: await this.store.listProjects(workspaceId!) };
  }

  private async projectFor(user: UserRecord, id: string, permission: string): Promise<Project> {
    const project = await this.store.findProject(id);
    if (!project) fail(404, 'not_found', 'project not found');
    // Cross-tenant ID tampering lands here: non-member => 404, no data leaked.
    await this.requirePermission(user.id, project!.workspaceId, permission);
    return project!;
  }

  async getProject(user: UserRecord, id: string) { return { project: await this.projectFor(user, id, 'project:read') }; }

  async updateProject(user: UserRecord, id: string, body: Record<string, unknown>) {
    const project = await this.projectFor(user, id, 'project:write');
    const updated: Project = {
      ...project,
      name: body?.name === undefined ? project.name : str(body.name, 'name', 160),
      description: body?.description === undefined ? project.description : optStr(body.description),
      status: oneOf<ProjectStatus>(body?.status, ['active', 'on_hold', 'completed', 'archived'], project.status, 'status'),
      clientId: body?.clientId === undefined ? project.clientId : (typeof body.clientId === 'string' && body.clientId ? body.clientId : null),
      updatedAt: now(),
    };
    await this.store.updateProject(updated);
    return { project: updated };
  }

  async deleteProject(user: UserRecord, id: string) {
    const project = await this.projectFor(user, id, 'project:delete');
    await this.store.deleteProject(project.id);
    await this.audit(project.workspaceId, user.id, 'project.delete', 'project', project.id, { name: project.name });
    return { deleted: true, id: project.id };
  }

  /** Validate sprint/milestone/label references belong to this workspace/project. */
  private async validateTaskRefs(workspaceId: string, projectId: string, refs: { sprintId?: string | null; milestoneId?: string | null; labelIds?: string[] }) {
    if (refs.sprintId) {
      const sp = await this.store.findSprint(refs.sprintId);
      if (!sp || sp.workspaceId !== workspaceId || sp.projectId !== projectId) fail(400, 'validation', 'sprintId must belong to this project');
    }
    if (refs.milestoneId) {
      const m = await this.store.findMilestone(refs.milestoneId);
      if (!m || m.workspaceId !== workspaceId || m.projectId !== projectId) fail(400, 'validation', 'milestoneId must belong to this project');
    }
    for (const labelId of refs.labelIds ?? []) {
      const l = await this.store.findLabel(labelId);
      if (!l || l.workspaceId !== workspaceId) fail(400, 'validation', 'labelIds must belong to this workspace');
    }
  }

  private async notify(workspaceId: string, userIds: Array<string | null>, actorId: string, type: NotificationType, title: string, body: string, entityId: string) {
    const recipients = [...new Set(userIds.filter((u): u is string => Boolean(u) && u !== actorId))];
    for (const userId of recipients) {
      const n: AppNotification = { id: randomUUID(), workspaceId, userId, type, title, body, entityType: 'task', entityId, readAt: null, createdAt: now() };
      await this.store.createNotification(n);
    }
  }

  async createTask(user: UserRecord, body: Record<string, unknown>) {
    const projectId = str(body?.projectId, 'projectId', 80);
    const project = await this.projectFor(user, projectId, 'task:write');
    const status = oneOf<TaskStatus>(body?.status, ['todo', 'in_progress', 'in_review', 'done'], 'todo', 'status');
    const siblings = (await this.store.listTasks({ projectId: project.id })).filter((t) => t.status === status);
    const task: Task = {
      id: randomUUID(), workspaceId: project.workspaceId, projectId: project.id,
      title: str(body?.title, 'title', 240), description: optStr(body?.description),
      status,
      priority: oneOf<TaskPriority>(body?.priority, ['low', 'medium', 'high', 'critical'], 'medium', 'priority'),
      assigneeId: typeof body?.assigneeId === 'string' && body.assigneeId ? body.assigneeId : null,
      createdBy: user.id,
      sprintId: optId(body?.sprintId) ?? null,
      milestoneId: optId(body?.milestoneId) ?? null,
      dueDate: optDate(body?.dueDate, 'dueDate') ?? null,
      position: typeof body?.position === 'number' && Number.isFinite(body.position) ? body.position : (siblings.length ? Math.max(...siblings.map((t) => t.position)) + 1000 : 1000),
      version: 1,
      labelIds: optLabelIds(body?.labelIds) ?? [],
      clientVisible: body?.clientVisible === true,
      createdAt: now(), updatedAt: now(),
    };
    if (task.assigneeId && !(await this.store.findMember(project.workspaceId, task.assigneeId))) {
      fail(400, 'validation', 'assigneeId must be a workspace member');
    }
    await this.validateTaskRefs(project.workspaceId, project.id, task);
    await this.store.createTask(task);
    await this.audit(task.workspaceId, user.id, 'task.create', 'task', task.id, { title: task.title, projectId: project.id });
    if (task.assigneeId) await this.notify(task.workspaceId, [task.assigneeId], user.id, 'task_assigned', `Assigned: ${task.title}`, `${user.name} assigned you a task`, task.id);
    void emitAutomationEvent(task.workspaceId, 'task.created', { taskId: task.id, entityId: task.id, projectId: task.projectId, title: task.title, status: task.status, priority: task.priority, assigneeId: task.assigneeId });
    return { task };
  }

  async listTasks(user: UserRecord, workspaceId: string | undefined, projectId: string | undefined, filters: Record<string, string | undefined> = {}) {
    let tasks: Task[];
    if (projectId) {
      const project = await this.projectFor(user, projectId, 'task:read');
      tasks = await this.store.listTasks({ projectId: project.id });
    } else {
      if (!workspaceId) fail(400, 'validation', 'workspaceId or projectId query parameter is required');
      await this.requirePermission(user.id, workspaceId!, 'task:read');
      tasks = await this.store.listTasks({ workspaceId });
    }
    const q = filters.q?.trim().toLowerCase();
    if (q) tasks = tasks.filter((t) => t.title.toLowerCase().includes(q) || t.description.toLowerCase().includes(q));
    if (filters.status) tasks = tasks.filter((t) => t.status === filters.status);
    if (filters.priority) tasks = tasks.filter((t) => t.priority === filters.priority);
    if (filters.assigneeId) tasks = tasks.filter((t) => t.assigneeId === filters.assigneeId);
    if (filters.sprintId) tasks = tasks.filter((t) => t.sprintId === filters.sprintId);
    if (filters.milestoneId) tasks = tasks.filter((t) => t.milestoneId === filters.milestoneId);
    if (filters.labelId) tasks = tasks.filter((t) => t.labelIds.includes(filters.labelId!));
    if (filters.overdue === '1' || filters.overdue === 'true') {
      const t = Date.now();
      tasks = tasks.filter((x) => x.status !== 'done' && x.dueDate && new Date(x.dueDate).getTime() < t);
    }
    tasks.sort((a, b) => a.position - b.position || a.createdAt.localeCompare(b.createdAt));
    return { tasks };
  }

  private async taskFor(user: UserRecord, id: string, permission: string): Promise<Task> {
    const task = await this.store.findTask(id);
    if (!task) fail(404, 'not_found', 'task not found');
    await this.requirePermission(user.id, task!.workspaceId, permission);
    return task!;
  }

  async getTask(user: UserRecord, id: string) { return { task: await this.taskFor(user, id, 'task:read') }; }

  async updateTask(user: UserRecord, id: string, body: Record<string, unknown>) {
    const task = await this.taskFor(user, id, 'task:write');
    if (body?.version !== undefined && body.version !== task.version) {
      fail(409, 'version_conflict', `task was modified (current version ${task.version}); reload and retry`);
    }
    const updated: Task = {
      ...task,
      title: body?.title === undefined ? task.title : str(body.title, 'title', 240),
      description: body?.description === undefined ? task.description : optStr(body.description),
      status: oneOf<TaskStatus>(body?.status, ['todo', 'in_progress', 'in_review', 'done'], task.status, 'status'),
      priority: oneOf<TaskPriority>(body?.priority, ['low', 'medium', 'high', 'critical'], task.priority, 'priority'),
      assigneeId: body?.assigneeId === undefined ? task.assigneeId : (typeof body.assigneeId === 'string' && body.assigneeId ? body.assigneeId : null),
      sprintId: optId(body?.sprintId) === undefined ? task.sprintId : optId(body?.sprintId)!,
      milestoneId: optId(body?.milestoneId) === undefined ? task.milestoneId : optId(body?.milestoneId)!,
      dueDate: optDate(body?.dueDate, 'dueDate') === undefined ? task.dueDate : optDate(body?.dueDate, 'dueDate')!,
      position: typeof body?.position === 'number' && Number.isFinite(body.position) ? body.position : task.position,
      labelIds: optLabelIds(body?.labelIds) ?? task.labelIds,
      clientVisible: typeof body?.clientVisible === 'boolean' ? body.clientVisible : task.clientVisible,
      version: task.version + 1,
      updatedAt: now(),
    };
    if (updated.assigneeId && !(await this.store.findMember(task.workspaceId, updated.assigneeId))) {
      fail(400, 'validation', 'assigneeId must be a workspace member');
    }
    await this.validateTaskRefs(task.workspaceId, task.projectId, updated);
    await this.store.updateTask(updated);
    if (updated.assigneeId && updated.assigneeId !== task.assigneeId) {
      await this.notify(task.workspaceId, [updated.assigneeId], user.id, 'task_assigned', `Assigned: ${updated.title}`, `${user.name} assigned you a task`, task.id);
    }
    if (updated.status !== task.status) {
      await this.audit(task.workspaceId, user.id, 'task.status_change', 'task', task.id, { from: task.status, to: updated.status, title: updated.title });
      await this.notify(task.workspaceId, [updated.assigneeId, updated.createdBy], user.id, 'task_status_changed', `${updated.title}: ${task.status} -> ${updated.status}`, `${user.name} changed the task status`, task.id);
      void emitAutomationEvent(task.workspaceId, 'task.status_changed', { taskId: task.id, entityId: task.id, projectId: task.projectId, title: updated.title, from: task.status, to: updated.status, status: updated.status, priority: updated.priority });
    }
    return { task: updated };
  }

  /** Kanban move: status + fractional position, guarded by optimistic version. */
  async moveTask(user: UserRecord, id: string, body: Record<string, unknown>) {
    const task = await this.taskFor(user, id, 'task:write');
    if (typeof body?.version !== 'number') fail(400, 'validation', 'version is required for move');
    if (body.version !== task.version) {
      fail(409, 'version_conflict', `task was modified (current version ${task.version}); reload and retry`);
    }
    const status = oneOf<TaskStatus>(body?.status, ['todo', 'in_progress', 'in_review', 'done'], task.status, 'status');
    if (typeof body?.position !== 'number' || !Number.isFinite(body.position)) fail(400, 'validation', 'position (number) is required');
    const updated: Task = { ...task, status, position: body.position as number, version: task.version + 1, updatedAt: now() };
    await this.store.updateTask(updated);
    if (status !== task.status) {
      await this.audit(task.workspaceId, user.id, 'task.status_change', 'task', task.id, { from: task.status, to: status, title: updated.title });
      await this.notify(task.workspaceId, [updated.assigneeId, updated.createdBy], user.id, 'task_status_changed', `${updated.title}: ${task.status} -> ${status}`, `${user.name} moved the task`, task.id);
      void emitAutomationEvent(task.workspaceId, 'task.status_changed', { taskId: task.id, entityId: task.id, projectId: task.projectId, title: updated.title, from: task.status, to: status, status, priority: updated.priority });
    }
    return { task: updated };
  }

  async deleteTask(user: UserRecord, id: string) {
    const task = await this.taskFor(user, id, 'task:delete');
    await this.store.deleteTask(task.id);
    await this.audit(task.workspaceId, user.id, 'task.delete', 'task', task.id, { title: task.title });
    return { deleted: true, id: task.id };
  }

  // ---- Sprints
  async createSprint(user: UserRecord, projectId: string, body: Record<string, unknown>) {
    const project = await this.projectFor(user, projectId, 'project:write');
    const sprint: Sprint = {
      id: randomUUID(), workspaceId: project.workspaceId, projectId: project.id,
      name: str(body?.name, 'name', 160), goal: optStr(body?.goal),
      status: oneOf<SprintStatus>(body?.status, ['planned', 'active', 'completed', 'cancelled'], 'planned', 'status'),
      startDate: optDate(body?.startDate, 'startDate') ?? null,
      endDate: optDate(body?.endDate, 'endDate') ?? null,
      createdAt: now(), updatedAt: now(),
    };
    if (sprint.startDate && sprint.endDate && sprint.endDate < sprint.startDate) fail(400, 'validation', 'endDate must be after startDate');
    await this.store.createSprint(sprint);
    await this.audit(project.workspaceId, user.id, 'sprint.create', 'sprint', sprint.id, { name: sprint.name, projectId: project.id });
    return { sprint };
  }
  async listSprints(user: UserRecord, projectId: string) {
    const project = await this.projectFor(user, projectId, 'project:read');
    const sprints = await this.store.listSprints(project.id);
    const tasks = await this.store.listTasks({ projectId: project.id });
    return { sprints: sprints.map((sp) => ({ ...sp, taskCount: tasks.filter((t) => t.sprintId === sp.id).length, doneCount: tasks.filter((t) => t.sprintId === sp.id && t.status === 'done').length })) };
  }
  private async sprintFor(user: UserRecord, id: string, permission: string): Promise<Sprint> {
    const sprint = await this.store.findSprint(id);
    if (!sprint) fail(404, 'not_found', 'sprint not found');
    await this.requirePermission(user.id, sprint!.workspaceId, permission);
    return sprint!;
  }
  async updateSprint(user: UserRecord, id: string, body: Record<string, unknown>) {
    const sprint = await this.sprintFor(user, id, 'project:write');
    const updated: Sprint = {
      ...sprint,
      name: body?.name === undefined ? sprint.name : str(body.name, 'name', 160),
      goal: body?.goal === undefined ? sprint.goal : optStr(body.goal),
      status: oneOf<SprintStatus>(body?.status, ['planned', 'active', 'completed', 'cancelled'], sprint.status, 'status'),
      startDate: optDate(body?.startDate, 'startDate') === undefined ? sprint.startDate : optDate(body?.startDate, 'startDate')!,
      endDate: optDate(body?.endDate, 'endDate') === undefined ? sprint.endDate : optDate(body?.endDate, 'endDate')!,
      updatedAt: now(),
    };
    if (updated.startDate && updated.endDate && updated.endDate < updated.startDate) fail(400, 'validation', 'endDate must be after startDate');
    await this.store.updateSprint(updated);
    return { sprint: updated };
  }
  async deleteSprint(user: UserRecord, id: string) {
    const sprint = await this.sprintFor(user, id, 'project:delete');
    await this.store.deleteSprint(sprint.id);
    await this.audit(sprint.workspaceId, user.id, 'sprint.delete', 'sprint', sprint.id, { name: sprint.name });
    return { deleted: true, id: sprint.id };
  }

  // ---- Milestones
  async createMilestone(user: UserRecord, projectId: string, body: Record<string, unknown>) {
    const project = await this.projectFor(user, projectId, 'project:write');
    const milestone: Milestone = {
      id: randomUUID(), workspaceId: project.workspaceId, projectId: project.id,
      name: str(body?.name, 'name', 160), description: optStr(body?.description),
      status: oneOf<MilestoneStatus>(body?.status, ['open', 'completed', 'missed'], 'open', 'status'),
      dueDate: optDate(body?.dueDate, 'dueDate') ?? null, clientApprovedAt: null, clientApprovedById: null,
      createdAt: now(), updatedAt: now(),
    };
    await this.store.createMilestone(milestone);
    await this.audit(project.workspaceId, user.id, 'milestone.create', 'milestone', milestone.id, { name: milestone.name, projectId: project.id });
    return { milestone };
  }
  async listMilestones(user: UserRecord, projectId: string) {
    const project = await this.projectFor(user, projectId, 'project:read');
    return { milestones: await this.store.listMilestones(project.id) };
  }
  private async milestoneFor(user: UserRecord, id: string, permission: string): Promise<Milestone> {
    const milestone = await this.store.findMilestone(id);
    if (!milestone) fail(404, 'not_found', 'milestone not found');
    await this.requirePermission(user.id, milestone!.workspaceId, permission);
    return milestone!;
  }
  async updateMilestone(user: UserRecord, id: string, body: Record<string, unknown>) {
    const milestone = await this.milestoneFor(user, id, 'project:write');
    const updated: Milestone = {
      ...milestone,
      name: body?.name === undefined ? milestone.name : str(body.name, 'name', 160),
      description: body?.description === undefined ? milestone.description : optStr(body.description),
      status: oneOf<MilestoneStatus>(body?.status, ['open', 'completed', 'missed'], milestone.status, 'status'),
      dueDate: optDate(body?.dueDate, 'dueDate') === undefined ? milestone.dueDate : optDate(body?.dueDate, 'dueDate')!,
      updatedAt: now(),
    };
    await this.store.updateMilestone(updated);
    return { milestone: updated };
  }
  async deleteMilestone(user: UserRecord, id: string) {
    const milestone = await this.milestoneFor(user, id, 'project:delete');
    await this.store.deleteMilestone(milestone.id);
    await this.audit(milestone.workspaceId, user.id, 'milestone.delete', 'milestone', milestone.id, { name: milestone.name });
    return { deleted: true, id: milestone.id };
  }

  // ---- Labels
  async createLabel(user: UserRecord, workspaceId: string, body: Record<string, unknown>) {
    await this.requirePermission(user.id, workspaceId, 'task:write');
    const name = str(body?.name, 'name', 60);
    const color = typeof body?.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(body.color) ? body.color : '#7025D9';
    const existing = (await this.store.listLabels(workspaceId)).find((l) => l.name.toLowerCase() === name.toLowerCase());
    if (existing) fail(409, 'label_exists', 'a label with that name already exists in this workspace');
    const label: Label = { id: randomUUID(), workspaceId, name, color, createdAt: now(), updatedAt: now() };
    await this.store.createLabel(label);
    return { label };
  }
  async listLabels(user: UserRecord, workspaceId: string) {
    await this.requirePermission(user.id, workspaceId, 'task:read');
    return { labels: await this.store.listLabels(workspaceId) };
  }
  private async labelFor(user: UserRecord, id: string, permission: string): Promise<Label> {
    const label = await this.store.findLabel(id);
    if (!label) fail(404, 'not_found', 'label not found');
    await this.requirePermission(user.id, label!.workspaceId, permission);
    return label!;
  }
  async updateLabel(user: UserRecord, id: string, body: Record<string, unknown>) {
    const label = await this.labelFor(user, id, 'task:write');
    const name = body?.name === undefined ? label.name : str(body.name, 'name', 60);
    const clash = (await this.store.listLabels(label.workspaceId)).find((l) => l.id !== id && l.name.toLowerCase() === name.toLowerCase());
    if (clash) fail(409, 'label_exists', 'a label with that name already exists in this workspace');
    const updated: Label = { ...label, name, color: typeof body?.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(body.color) ? body.color : label.color, updatedAt: now() };
    await this.store.updateLabel(updated);
    return { label: updated };
  }
  async deleteLabel(user: UserRecord, id: string) {
    const label = await this.labelFor(user, id, 'task:delete');
    await this.store.deleteLabel(label.id);
    return { deleted: true, id: label.id };
  }

  // ---- Comments
  async createComment(user: UserRecord, taskId: string, body: Record<string, unknown>) {
    const task = await this.taskFor(user, taskId, 'task:write');
    const comment: TaskComment = {
      id: randomUUID(), workspaceId: task.workspaceId, taskId: task.id,
      authorId: user.id, authorName: user.name, body: str(body?.body, 'body', 5000),
      createdAt: now(), updatedAt: now(),
    };
    await this.store.createComment(comment);
    await this.audit(task.workspaceId, user.id, 'task.comment', 'task', task.id, { title: task.title });
    await this.notify(task.workspaceId, [task.assigneeId, task.createdBy], user.id, 'task_comment', `Comment on ${task.title}`, comment.body.slice(0, 200), task.id);
    return { comment };
  }
  async listComments(user: UserRecord, taskId: string) {
    const task = await this.taskFor(user, taskId, 'task:read');
    return { comments: await this.store.listComments(task.id) };
  }
  async deleteComment(user: UserRecord, commentId: string) {
    const comment = await this.store.findComment(commentId);
    if (!comment) fail(404, 'not_found', 'comment not found');
    const role = await this.requirePermission(user.id, comment!.workspaceId, 'task:read');
    if (comment!.authorId !== user.id && role !== 'owner' && role !== 'admin') {
      fail(403, 'forbidden', 'only the author or a workspace admin can delete this comment');
    }
    await this.store.deleteComment(comment!.id);
    return { deleted: true, id: comment!.id };
  }

  // ---- Dependencies (cycle-safe)
  async createDependency(user: UserRecord, taskId: string, body: Record<string, unknown>) {
    const task = await this.taskFor(user, taskId, 'task:write');
    const dependsOnId = str(body?.dependsOnId, 'dependsOnId', 80);
    if (dependsOnId === task.id) fail(400, 'validation', 'a task cannot depend on itself');
    const target = await this.store.findTask(dependsOnId);
    // Cross-tenant or missing target: 404, no existence leak.
    if (!target || target.workspaceId !== task.workspaceId) fail(404, 'not_found', 'dependsOn task not found');
    const all = await this.store.listWorkspaceDependencies(task.workspaceId);
    if (all.some((d) => d.taskId === task.id && d.dependsOnId === dependsOnId)) {
      fail(409, 'dependency_exists', 'this dependency already exists');
    }
    // Cycle check: following dependsOn edges from the target must not reach task.
    const edges = new Map<string, string[]>();
    for (const d of all) edges.set(d.taskId, [...(edges.get(d.taskId) ?? []), d.dependsOnId]);
    const stack = [dependsOnId];
    const seen = new Set<string>();
    while (stack.length) {
      const cur = stack.pop()!;
      if (cur === task.id) fail(409, 'dependency_cycle', 'this dependency would create a cycle');
      if (seen.has(cur)) continue;
      seen.add(cur);
      stack.push(...(edges.get(cur) ?? []));
    }
    const dependency: TaskDependency = { id: randomUUID(), workspaceId: task.workspaceId, taskId: task.id, dependsOnId, createdAt: now() };
    await this.store.createDependency(dependency);
    return { dependency };
  }
  async listDependencies(user: UserRecord, taskId: string) {
    const task = await this.taskFor(user, taskId, 'task:read');
    return { dependencies: await this.store.listDependencies(task.id) };
  }
  async deleteDependency(user: UserRecord, taskId: string, dependencyId: string) {
    const task = await this.taskFor(user, taskId, 'task:write');
    const dep = (await this.store.listDependencies(task.id)).find((d) => d.id === dependencyId);
    if (!dep) fail(404, 'not_found', 'dependency not found');
    await this.store.deleteDependency(dep!.id);
    return { deleted: true, id: dep!.id };
  }

  // ---- Notifications (own inbox only)
  async listNotifications(user: UserRecord, workspaceId: string | undefined, unreadOnly: boolean) {
    if (!workspaceId) fail(400, 'validation', 'workspaceId query parameter is required');
    await this.requirePermission(user.id, workspaceId!, 'workspace:read');
    const notifications = await this.store.listNotifications(user.id, workspaceId!, unreadOnly);
    const all = unreadOnly ? await this.store.listNotifications(user.id, workspaceId!, false) : notifications;
    return { notifications, unreadCount: all.filter((n) => !n.readAt).length };
  }
  async markNotificationRead(user: UserRecord, id: string) {
    const ok = await this.store.markNotificationRead(id, user.id, now());
    if (!ok) fail(404, 'not_found', 'notification not found');
    return { read: true, id };
  }
  async markAllNotificationsRead(user: UserRecord, body: Record<string, unknown>) {
    const workspaceId = str(body?.workspaceId, 'workspaceId', 80);
    await this.requirePermission(user.id, workspaceId, 'workspace:read');
    const updated = await this.store.markAllNotificationsRead(user.id, workspaceId, now());
    return { read: true, updated };
  }

  // ---- Push devices (Phase 7 mobile; own devices only, token never returned)
  private publicPushDevice(d: PushDeviceRecord) {
    return {
      id: d.id, platform: d.platform, deviceName: d.deviceName,
      lastSeenAt: d.lastSeenAt, createdAt: d.createdAt, updatedAt: d.updatedAt,
    };
  }
  async registerPushDevice(user: UserRecord, body: Record<string, unknown>) {
    const token = body?.token;
    // Expo push tokens: ExponentPushToken[...] or ExpoPushToken[...].
    if (typeof token !== 'string' || !/^(?:ExponentPushToken|ExpoPushToken)\[[^\s\[\]]{8,255}\]$/.test(token)) {
      fail(400, 'validation', 'token must be an Expo push token (ExponentPushToken[...] or ExpoPushToken[...])');
    }
    if (body?.platform === undefined) fail(400, 'validation', 'platform must be one of: ios, android, web');
    const platform = oneOf<PushPlatform>(body?.platform, ['ios', 'android', 'web'], 'ios', 'platform');
    let deviceName: string | null = null;
    if (body?.deviceName !== undefined && body?.deviceName !== null) {
      if (typeof body.deviceName !== 'string' || body.deviceName.length > 120) {
        fail(400, 'validation', 'deviceName must be a string (max 120 chars)');
      }
      deviceName = (body.deviceName as string).trim() || null;
    }
    const at = now();
    const device = await this.store.upsertPushDevice({
      id: randomUUID(), userId: user.id, token: token as string, platform,
      deviceName, lastSeenAt: at, createdAt: at, updatedAt: at,
    });
    // Audit without the raw token (it is a credential-like identifier).
    await this.audit(null, user.id, 'device.register', 'push_device', device.id, { platform });
    return { device: this.publicPushDevice(device) };
  }
  async listPushDevices(user: UserRecord) {
    const devices = await this.store.listPushDevices(user.id);
    return { devices: devices.map((d) => this.publicPushDevice(d)) };
  }
  async deletePushDevice(user: UserRecord, id: string) {
    const ok = await this.store.deletePushDevice(user.id, id);
    // Someone else's device id is indistinguishable from unknown (404).
    if (!ok) fail(404, 'not_found', 'device not found');
    await this.audit(null, user.id, 'device.delete', 'push_device', id, {});
    return { deleted: true, id };
  }

  async dashboardSummary(user: UserRecord, workspaceId: string | undefined) {
    if (!workspaceId) fail(400, 'validation', 'workspaceId query parameter is required');
    await this.requirePermission(user.id, workspaceId!, 'workspace:read');
    const projects = await this.store.listProjects(workspaceId!);
    const tasks = await this.store.listTasks({ workspaceId });
    const t = Date.now();
    const overdue = tasks.filter((x) => x.status !== 'done' && x.dueDate && new Date(x.dueDate).getTime() < t);
    const projectProgress = projects.map((p) => {
      const pt = tasks.filter((x) => x.projectId === p.id);
      const done = pt.filter((x) => x.status === 'done').length;
      return { projectId: p.id, name: p.name, status: p.status, totalTasks: pt.length, doneTasks: done, percent: pt.length ? Math.round((done / pt.length) * 100) : 0 };
    });
    // Recent activity for any member: project/task/sprint/milestone events only
    // (member/invitation/auth audit stays admin-only via GET /audit).
    const recentActivity = (await this.store.listAudit(workspaceId!, 50))
      .filter((a) => /^(project|task|sprint|milestone)\./.test(a.action))
      .slice(0, 10)
      .map((a) => ({ id: a.id, action: a.action, entityType: a.entityType, entityId: a.entityId, actorId: a.actorId, metadata: a.metadata, createdAt: a.createdAt }));
    return {
      summary: {
        workspaceId,
        projects: { total: projects.length, active: projects.filter((p) => p.status === 'active').length, completed: projects.filter((p) => p.status === 'completed').length },
        tasks: {
          total: tasks.length,
          open: tasks.filter((x) => x.status !== 'done').length,
          done: tasks.filter((x) => x.status === 'done').length,
          overdue: overdue.length,
          byStatus: Object.fromEntries(['todo', 'in_progress', 'in_review', 'done'].map((st) => [st, tasks.filter((x) => x.status === st).length])),
          byPriority: Object.fromEntries(['low', 'medium', 'high', 'critical'].map((pr) => [pr, tasks.filter((x) => x.priority === pr && x.status !== 'done').length])),
        },
        members: (await this.store.listMembers(workspaceId!)).length,
        projectProgress,
        recentActivity,
      },
    };
  }

  private async audit(workspaceId: string | null, actorId: string | null, action: string, entityType: string, entityId: string | null, metadata: Record<string, unknown> = {}) {
    await this.store.createAudit({ id: randomUUID(), workspaceId, actorId, action, entityType, entityId, metadata, createdAt: now() });
  }

  /** Access JWT (15m) + opaque refresh token (30d, hashed at rest, rotated). */
  private async issueTokens(user: UserRecord, familyId: string = randomUUID()) {
    const refreshToken = newOpaqueToken();
    const session: SessionRecord = {
      id: randomUUID(), userId: user.id, tokenHash: hashOpaqueToken(refreshToken), familyId,
      replacedById: null, rotatedAt: null, revokedAt: null,
      expiresAt: new Date(Date.now() + 30 * 24 * 3600_000).toISOString(), createdAt: now(),
    };
    await this.store.createSession(session);
    return { user: publicUser(user), token: signToken(user.id, user.email), refreshToken, sessionId: session.id };
  }

  async refresh(body: Record<string, unknown>) {
    const raw = typeof body?.refreshToken === 'string' ? body.refreshToken : '';
    if (!raw) fail(400, 'validation', 'refreshToken is required');
    const session = await this.store.findSessionByTokenHash(hashOpaqueToken(raw));
    if (!session) fail(401, 'invalid_refresh_token', 'refresh token is invalid');
    if (session!.rotatedAt || session!.revokedAt) {
      // Reuse of an already-rotated/revoked token: treat as theft, kill family.
      await this.store.revokeSessionFamily(session!.familyId, now());
      await this.audit(null, session!.userId, 'auth.refresh_reuse_detected', 'session', session!.id, { familyId: session!.familyId });
      fail(401, 'refresh_token_reused', 'refresh token reuse detected; all sessions in this family were revoked');
    }
    if (new Date(session!.expiresAt).getTime() < Date.now()) fail(401, 'refresh_token_expired', 'refresh token expired');
    const user = await this.store.findUserById(session!.userId);
    if (!user) fail(401, 'invalid_refresh_token', 'refresh token is invalid');
    const issued = await this.issueTokens(user!, session!.familyId);
    await this.store.updateSession({ ...session!, rotatedAt: now(), replacedById: issued.sessionId });
    return issued;
  }

  async logout(body: Record<string, unknown>) {
    const raw = typeof body?.refreshToken === 'string' ? body.refreshToken : '';
    if (raw) {
      const session = await this.store.findSessionByTokenHash(hashOpaqueToken(raw));
      if (session && !session.revokedAt) await this.store.updateSession({ ...session, revokedAt: now() });
    }
    return { loggedOut: true };
  }

  async logoutAll(user: UserRecord) {
    const revoked = await this.store.revokeAllSessions(user.id, now());
    await this.audit(null, user.id, 'auth.logout_all', 'user', user.id, { revoked });
    return { loggedOut: true, revokedSessions: revoked };
  }

  private publicInvitation(i: InvitationRecord) {
    const expired = i.status === 'pending' && new Date(i.expiresAt).getTime() < Date.now();
    return { id: i.id, workspaceId: i.workspaceId, email: i.email, role: i.role, status: expired ? 'expired' : i.status, expiresAt: i.expiresAt, acceptedAt: i.acceptedAt, createdAt: i.createdAt };
  }

  async createInvitation(user: UserRecord, workspaceId: string, body: Record<string, unknown>) {
    const actorRole = await this.requirePermission(user.id, workspaceId, 'members:manage');
    if (!isEmail(body?.email)) fail(400, 'validation', 'valid email is required');
    const email = (body.email as string).toLowerCase();
    const role = oneOf<WorkspaceRole>(body?.role, ['admin', 'member', 'viewer', 'client'], 'member', 'role');
    if (role === 'admin' && actorRole !== 'owner' && actorRole !== 'admin') fail(403, 'forbidden', 'insufficient role to invite an admin');
    const existing = await this.store.findUserByEmail(email);
    if (existing && await this.store.findMember(workspaceId, existing.id)) fail(409, 'already_member', 'that user is already a workspace member');
    const token = newOpaqueToken();
    const invitation: InvitationRecord = {
      id: randomUUID(), workspaceId, email, role, status: 'pending',
      tokenHash: hashOpaqueToken(token), invitedById: user.id,
      expiresAt: new Date(Date.now() + 7 * 24 * 3600_000).toISOString(), acceptedAt: null, createdAt: now(),
    };
    await this.store.createInvitation(invitation);
    await this.audit(workspaceId, user.id, 'invitation.create', 'invitation', invitation.id, { email, role });
    // Raw token returned once to the inviter (email delivery is a later phase;
    // the inviter shares the link). Only its hash is stored.
    return { invitation: this.publicInvitation(invitation), inviteToken: token };
  }

  async listInvitations(user: UserRecord, workspaceId: string) {
    await this.requirePermission(user.id, workspaceId, 'members:manage');
    return { invitations: (await this.store.listInvitations(workspaceId)).map((i) => this.publicInvitation(i)) };
  }

  async revokeInvitation(user: UserRecord, workspaceId: string, invitationId: string) {
    await this.requirePermission(user.id, workspaceId, 'members:manage');
    const inv = (await this.store.listInvitations(workspaceId)).find((i) => i.id === invitationId);
    if (!inv) fail(404, 'not_found', 'invitation not found');
    if (inv!.status === 'pending') await this.store.updateInvitation({ ...inv!, status: 'revoked' });
    await this.audit(workspaceId, user.id, 'invitation.revoke', 'invitation', invitationId, { email: inv!.email });
    return { revoked: true, id: invitationId };
  }

  async acceptInvitation(user: UserRecord, body: Record<string, unknown>) {
    const raw = typeof body?.token === 'string' ? body.token : '';
    if (!raw) fail(400, 'validation', 'token is required');
    const inv = await this.store.findInvitationByTokenHash(hashOpaqueToken(raw));
    if (!inv) fail(404, 'not_found', 'invitation not found');
    if (inv!.status !== 'pending') fail(409, 'invitation_not_pending', `invitation is ${inv!.status}`);
    if (new Date(inv!.expiresAt).getTime() < Date.now()) {
      await this.store.updateInvitation({ ...inv!, status: 'expired' });
      fail(410, 'invitation_expired', 'invitation has expired');
    }
    if (inv!.email !== user.email.toLowerCase()) fail(403, 'forbidden', 'this invitation was issued to a different email address');
    await this.store.upsertMember({ workspaceId: inv!.workspaceId, userId: user.id, role: inv!.role, createdAt: now() });
    await this.store.updateInvitation({ ...inv!, status: 'accepted', acceptedAt: now() });
    await this.audit(inv!.workspaceId, user.id, 'invitation.accept', 'invitation', inv!.id, { email: inv!.email, role: inv!.role });
    const workspace = await this.store.findWorkspace(inv!.workspaceId);
    return { workspace: workspace ? { ...workspace, role: inv!.role } : null, role: inv!.role };
  }

  async listAudit(user: UserRecord, workspaceId: string | undefined) {
    if (!workspaceId) fail(400, 'validation', 'workspaceId query parameter is required');
    await this.requirePermission(user.id, workspaceId!, 'members:manage');
    return { audit: await this.store.listAudit(workspaceId!, 100) };
  }

  /* ------------------------------------------------ Phase 3: source control
   * Read-only sync from GitHub/GitLab. Public repos import by owner name with
   * no credentials; private-repo access needs a GitHub App / server token
   * configured by the operator (env only, never from API clients).
   * Task references in commit/PR text: DP-<task-id-prefix> (first 8+ chars
   * of the task UUID, case-insensitive), e.g. "fix login DP-3f9a1c2e".
   * A merged PR referencing a task moves it to done.
   */
  private taskRefs(text: string): string[] {
    return [...new Set([...text.matchAll(/\bDP-([a-z0-9][a-z0-9-]{5,35})/gi)].map((m) => m[1].toLowerCase()))];
  }
  private async tasksForRefs(workspaceId: string, refs: string[]): Promise<Task[]> {
    if (refs.length === 0) return [];
    const tasks = await this.store.listTasks({ workspaceId });
    const out: Task[] = [];
    for (const ref of refs) {
      const matches = tasks.filter((t) => t.id.toLowerCase() === ref || t.id.toLowerCase().startsWith(ref));
      if (matches.length === 1 && !out.some((t) => t.id === matches[0].id)) out.push(matches[0]);
    }
    return out;
  }
  private async linkCommitToTasks(repo: Repository, commitId: string, message: string): Promise<number> {
    const tasks = await this.tasksForRefs(repo.workspaceId, this.taskRefs(message));
    let linked = 0;
    for (const t of tasks) if (await this.store.linkCommitTask(commitId, t.id, repo.workspaceId)) linked++;
    return linked;
  }
  private async closeTasksFromText(repo: Repository, text: string): Promise<number> {
    const tasks = await this.tasksForRefs(repo.workspaceId, this.taskRefs(text));
    let closed = 0;
    for (const t of tasks) {
      if (t.status !== 'done') {
        await this.store.updateTask({ ...t, status: 'done', version: t.version + 1, updatedAt: now() });
        await this.audit(repo.workspaceId, null, 'task.done_via_pr', 'task', t.id, { repository: repo.fullName });
        closed++;
        void emitAutomationEvent(repo.workspaceId, 'repo.pr_merged', { taskId: t.id, entityId: t.id, projectId: t.projectId, title: t.title, repository: repo.fullName, status: 'done' });
      }
    }
    return closed;
  }

  async importRepositories(user: UserRecord, workspaceId: string, provider: RepoProvider, body: Record<string, unknown>) {
    await this.requirePermission(user.id, workspaceId, 'repo:write');
    const owner = str(body?.owner, 'owner', 120);
    if (!/^[A-Za-z0-9][A-Za-z0-9_.\/-]*$/.test(owner)) fail(400, 'validation', 'owner must be a GitHub/GitLab user or organization name');
    const projectId = optId(body?.projectId) ?? null;
    if (projectId) {
      const project = await this.store.findProject(projectId);
      if (!project || project.workspaceId !== workspaceId) fail(400, 'validation', 'projectId must belong to this workspace');
    }
    let remote;
    try {
      remote = await clientFor(provider).listOwnerRepos(owner);
    } catch (e) {
      if (e instanceof SourceControlError) fail(e.status, e.code, e.message);
      throw e;
    }
    const integration = await this.store.upsertIntegration({
      id: randomUUID(), workspaceId, provider, owner, status: 'connected',
      lastSyncedAt: now(), createdAt: now(), updatedAt: now(),
    });
    const repositories: Repository[] = [];
    for (const r of remote!) {
      repositories.push(await this.store.upsertRepository({
        id: randomUUID(), workspaceId, integrationId: integration.id, projectId,
        provider, externalId: r.externalId, owner: r.owner, name: r.name, fullName: r.fullName,
        description: r.description, language: r.language, stars: r.stars, forks: r.forks,
        openIssues: r.openIssues, url: r.url, defaultBranch: r.defaultBranch, isPrivate: r.isPrivate,
        ciStatus: 'unknown', lastSyncedAt: null, createdAt: now(), updatedAt: now(),
      }));
    }
    await this.audit(workspaceId, user.id, 'integration.import', 'integration', integration.id, { provider, owner, imported: repositories.length });
    return { integration, repositories, imported: repositories.length };
  }

  async listIntegrations(user: UserRecord, workspaceId: string) {
    await this.requirePermission(user.id, workspaceId, 'repo:read');
    return { integrations: await this.store.listIntegrations(workspaceId) };
  }

  async listRepositories(user: UserRecord, workspaceId: string | undefined) {
    if (!workspaceId) fail(400, 'validation', 'workspaceId query parameter is required');
    await this.requirePermission(user.id, workspaceId!, 'repo:read');
    return { repositories: await this.store.listRepositories(workspaceId!) };
  }

  private async repositoryFor(user: UserRecord, id: string, permission: string): Promise<Repository> {
    const repo = await this.store.findRepository(id);
    if (!repo) fail(404, 'not_found', 'repository not found');
    await this.requirePermission(user.id, repo!.workspaceId, permission);
    return repo!;
  }

  private async repoStats(repo: Repository) {
    const [branches, commits, pullRequests, issues, releases, checkRuns] = await Promise.all([
      this.store.listBranches(repo.id), this.store.listCommits(repo.id), this.store.listPullRequests(repo.id),
      this.store.listRepoIssues(repo.id), this.store.listReleases(repo.id), this.store.listCheckRuns(repo.id),
    ]);
    return {
      branches, commits, pullRequests, issues, releases, checkRuns,
      stats: {
        branches: branches.length, commits: commits.length,
        openPullRequests: pullRequests.filter((p) => p.state === 'open' || p.state === 'draft').length,
        openIssues: issues.filter((i) => i.state === 'open').length,
        releases: releases.length, ciStatus: repo.ciStatus,
      },
    };
  }

  async getRepository(user: UserRecord, id: string) {
    const repository = await this.repositoryFor(user, id, 'repo:read');
    return { repository, ...(await this.repoStats(repository)) };
  }

  async syncRepository(user: UserRecord, id: string) {
    const repo = await this.repositoryFor(user, id, 'repo:write');
    let data;
    try {
      data = repo.provider === 'github'
        ? await new GitHubClient().syncRepo(repo.owner, repo.name, repo.defaultBranch)
        : await new GitLabClient().syncRepo(repo.externalId);
    } catch (e) {
      if (e instanceof SourceControlError) fail(e.status, e.code, e.message);
      throw e;
    }
    let linkedTasks = 0;
    for (const b of data!.branches) await this.store.upsertBranch({ id: randomUUID(), workspaceId: repo.workspaceId, repositoryId: repo.id, ...b });
    for (const c of data!.commits) {
      const saved = await this.store.upsertCommit({ id: randomUUID(), workspaceId: repo.workspaceId, repositoryId: repo.id, ...c });
      linkedTasks += await this.linkCommitToTasks(repo, saved.id, c.message);
    }
    for (const pr of data!.pullRequests) {
      await this.store.upsertPullRequest({ id: randomUUID(), workspaceId: repo.workspaceId, repositoryId: repo.id, ...pr });
      if (pr.state === 'merged') await this.closeTasksFromText(repo, pr.title);
    }
    for (const i of data!.issues) await this.store.upsertRepoIssue({ id: randomUUID(), workspaceId: repo.workspaceId, repositoryId: repo.id, ...i });
    for (const r of data!.releases) await this.store.upsertRelease({ id: randomUUID(), workspaceId: repo.workspaceId, repositoryId: repo.id, ...r });
    for (const c of data!.checkRuns) await this.store.upsertCheckRun({ id: randomUUID(), workspaceId: repo.workspaceId, repositoryId: repo.id, ...c });
    const updated: Repository = { ...repo, ciStatus: data!.ciStatus, lastSyncedAt: now(), updatedAt: now() };
    await this.store.updateRepository(updated);
    await this.audit(repo.workspaceId, user.id, 'repository.sync', 'repository', repo.id, { fullName: repo.fullName, commits: data!.commits.length, linkedTasks });
    const { stats } = await this.repoStats(updated);
    return {
      repository: updated, stats,
      synced: {
        branches: data!.branches.length, commits: data!.commits.length, pullRequests: data!.pullRequests.length,
        issues: data!.issues.length, releases: data!.releases.length, checkRuns: data!.checkRuns.length, linkedTasks,
      },
    };
  }

  async updateRepository(user: UserRecord, id: string, body: Record<string, unknown>) {
    const repo = await this.repositoryFor(user, id, 'repo:write');
    const projectId = optId(body?.projectId);
    if (projectId === undefined) fail(400, 'validation', 'projectId is required (null to unlink)');
    if (projectId) {
      const project = await this.store.findProject(projectId);
      if (!project || project.workspaceId !== repo.workspaceId) fail(400, 'validation', 'projectId must belong to this workspace');
    }
    const updated = { ...repo, projectId: projectId ?? null, updatedAt: now() };
    await this.store.updateRepository(updated);
    return { repository: updated };
  }

  async deleteRepository(user: UserRecord, id: string) {
    const repo = await this.repositoryFor(user, id, 'repo:write');
    await this.store.deleteRepository(repo.id);
    await this.audit(repo.workspaceId, user.id, 'repository.delete', 'repository', repo.id, { fullName: repo.fullName });
    return { deleted: true, id: repo.id };
  }

  /* Webhooks: HMAC/secret verified, delivery-id idempotent per workspace.
   * A delivery for a repo imported by several workspaces is applied to each;
   * a redelivery of the same id is acknowledged without reprocessing. */
  private async processWebhook(provider: RepoProvider, eventType: string, deliveryId: string, payload: Record<string, unknown>, fullName: string | null, apply: (repo: Repository) => Promise<void>) {
    const repos = fullName ? await this.store.findRepositoriesByFullName(provider, fullName) : [];
    if (repos.length === 0) {
      const existing = await this.store.findWebhookEvent(provider, deliveryId, null);
      if (!existing) {
        await this.store.createWebhookEvent({ id: randomUUID(), workspaceId: null, integrationId: null, provider, eventType, deliveryId, status: 'ignored', payload, error: 'repository not imported by any workspace', processedAt: now(), createdAt: now() });
      }
      return { received: true, duplicate: Boolean(existing), processed: 0, ignored: true };
    }
    let processed = 0; let duplicates = 0;
    for (const repo of repos) {
      const existing = await this.store.findWebhookEvent(provider, deliveryId, repo.workspaceId);
      if (existing) { duplicates++; continue; }
      const event: WebhookEventRecord = { id: randomUUID(), workspaceId: repo.workspaceId, integrationId: repo.integrationId, provider, eventType, deliveryId, status: 'received', payload, error: null, processedAt: null, createdAt: now() };
      await this.store.createWebhookEvent(event);
      try {
        await apply(repo);
        await this.store.updateWebhookEvent({ ...event, status: 'processed', processedAt: now() });
        processed++;
      } catch (e) {
        await this.store.updateWebhookEvent({ ...event, status: 'failed', error: (e as Error).message, processedAt: now() });
        throw e;
      }
    }
    return { received: true, duplicate: duplicates > 0 && processed === 0, processed };
  }

  async handleGithubWebhook(rawBody: Buffer, headers: Record<string, string | undefined>) {
    const secret = process.env.GITHUB_WEBHOOK_SECRET;
    if (!secret) fail(503, 'webhook_not_configured', 'GITHUB_WEBHOOK_SECRET is not configured on the server');
    const signature = headers['x-hub-signature-256'] ?? '';
    const expected = 'sha256=' + createHmac('sha256', secret!).update(rawBody).digest('hex');
    const a = Buffer.from(signature); const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) fail(401, 'invalid_signature', 'webhook signature verification failed');
    let payload: Record<string, any>;
    try { payload = JSON.parse(rawBody.toString('utf8')); } catch { fail(400, 'validation', 'webhook body must be JSON'); }
    const eventType = headers['x-github-event'] ?? 'unknown';
    const deliveryId = headers['x-github-delivery'] ?? hashOpaqueToken(rawBody.toString('utf8'));
    const fullName: string | null = payload!.repository?.full_name ?? null;
    return this.processWebhook('github', eventType, deliveryId, payload!, fullName, async (repo) => {
      const p = payload!;
      if (eventType === 'push') {
        for (const c of (p.commits ?? []) as Array<Record<string, any>>) {
          const saved = await this.store.upsertCommit({
            id: randomUUID(), workspaceId: repo.workspaceId, repositoryId: repo.id,
            sha: c.id, message: c.message ?? '', authorName: c.author?.name ?? '',
            authorLogin: c.author?.username ?? null, url: c.url ?? '', committedAt: c.timestamp ?? null,
          });
          await this.linkCommitToTasks(repo, saved.id, c.message ?? '');
        }
        const branch = typeof p.ref === 'string' ? p.ref.replace('refs/heads/', '') : null;
        if (branch && p.after) await this.store.upsertBranch({ id: randomUUID(), workspaceId: repo.workspaceId, repositoryId: repo.id, name: branch, sha: p.after, protected: false });
      } else if (eventType === 'pull_request' && p.pull_request) {
        const pr = p.pull_request;
        const merged = Boolean(pr.merged_at);
        await this.store.upsertPullRequest({
          id: randomUUID(), workspaceId: repo.workspaceId, repositoryId: repo.id, number: pr.number, title: pr.title ?? '',
          state: merged ? 'merged' : pr.draft && pr.state === 'open' ? 'draft' : pr.state === 'open' ? 'open' : 'closed',
          authorLogin: pr.user?.login ?? null, sourceBranch: pr.head?.ref ?? null, targetBranch: pr.base?.ref ?? null,
          url: pr.html_url ?? null, headSha: pr.head?.sha ?? null, mergedAt: pr.merged_at ?? null,
          createdAt: pr.created_at ?? now(), updatedAt: pr.updated_at ?? now(),
        });
        if (merged) await this.closeTasksFromText(repo, `${pr.title ?? ''}\n${pr.body ?? ''}`);
      } else if (eventType === 'issues' && p.issue) {
        const i = p.issue;
        await this.store.upsertRepoIssue({
          id: randomUUID(), workspaceId: repo.workspaceId, repositoryId: repo.id, number: i.number, title: i.title ?? '',
          state: i.state === 'closed' ? 'closed' : 'open', authorLogin: i.user?.login ?? null, url: i.html_url ?? null,
          labels: (i.labels ?? []).map((l: any) => (typeof l === 'string' ? l : l.name)),
          createdAt: i.created_at ?? now(), updatedAt: i.updated_at ?? now(),
        });
      } else if (eventType === 'workflow_run' && p.workflow_run) {
        const w = p.workflow_run;
        await this.store.upsertCheckRun({
          id: randomUUID(), workspaceId: repo.workspaceId, repositoryId: repo.id, externalId: String(w.id),
          name: w.name ?? 'workflow', status: w.status ?? 'queued', conclusion: w.conclusion ?? null,
          headSha: w.head_sha ?? null, url: w.html_url ?? null, createdAt: w.created_at ?? now(), updatedAt: w.updated_at ?? now(),
        });
        const ciStatus = w.status !== 'completed' ? 'pending' : w.conclusion === 'success' ? 'success' : 'failure';
        await this.store.updateRepository({ ...repo, ciStatus: ciStatus as Repository['ciStatus'], updatedAt: now() });
      }
      // ping and other events: recorded as processed, no state change.
    });
  }

  async handleGitlabWebhook(rawBody: Buffer, headers: Record<string, string | undefined>) {
    const secret = process.env.GITLAB_WEBHOOK_SECRET;
    if (!secret) fail(503, 'webhook_not_configured', 'GITLAB_WEBHOOK_SECRET is not configured on the server');
    const provided = Buffer.from(hashOpaqueToken(headers['x-gitlab-token'] ?? ''));
    const expected = Buffer.from(hashOpaqueToken(secret!));
    if (!timingSafeEqual(provided, expected)) fail(401, 'invalid_signature', 'webhook token verification failed');
    let payload: Record<string, any>;
    try { payload = JSON.parse(rawBody.toString('utf8')); } catch { fail(400, 'validation', 'webhook body must be JSON'); }
    const eventType = headers['x-gitlab-event'] ?? payload!.object_kind ?? 'unknown';
    const deliveryId = headers['x-gitlab-event-uuid'] ?? hashOpaqueToken(rawBody.toString('utf8'));
    const fullName: string | null = payload!.project?.path_with_namespace ?? null;
    return this.processWebhook('gitlab', eventType, deliveryId, payload!, fullName, async (repo) => {
      const p = payload!;
      if (p.object_kind === 'push') {
        for (const c of (p.commits ?? []) as Array<Record<string, any>>) {
          const saved = await this.store.upsertCommit({
            id: randomUUID(), workspaceId: repo.workspaceId, repositoryId: repo.id,
            sha: c.id, message: c.message ?? '', authorName: c.author?.name ?? '',
            authorLogin: null, url: c.url ?? '', committedAt: c.timestamp ?? null,
          });
          await this.linkCommitToTasks(repo, saved.id, c.message ?? '');
        }
      } else if (p.object_kind === 'merge_request' && p.object_attributes) {
        const mr = p.object_attributes;
        const merged = mr.state === 'merged';
        await this.store.upsertPullRequest({
          id: randomUUID(), workspaceId: repo.workspaceId, repositoryId: repo.id, number: mr.iid, title: mr.title ?? '',
          state: merged ? 'merged' : mr.state === 'opened' ? 'open' : 'closed',
          authorLogin: p.user?.username ?? null, sourceBranch: mr.source_branch ?? null, targetBranch: mr.target_branch ?? null,
          url: mr.url ?? null, headSha: mr.last_commit?.id ?? null, mergedAt: merged ? now() : null,
          createdAt: mr.created_at ?? now(), updatedAt: mr.updated_at ?? now(),
        });
        if (merged) await this.closeTasksFromText(repo, `${mr.title ?? ''}\n${mr.description ?? ''}`);
      } else if (p.object_kind === 'issue' && p.object_attributes) {
        const i = p.object_attributes;
        await this.store.upsertRepoIssue({
          id: randomUUID(), workspaceId: repo.workspaceId, repositoryId: repo.id, number: i.iid, title: i.title ?? '',
          state: i.state === 'closed' ? 'closed' : 'open', authorLogin: p.user?.username ?? null,
          url: i.url ?? null, labels: [], createdAt: i.created_at ?? now(), updatedAt: i.updated_at ?? now(),
        });
      } else if (p.object_kind === 'pipeline' && p.object_attributes) {
        const pl = p.object_attributes;
        await this.store.upsertCheckRun({
          id: randomUUID(), workspaceId: repo.workspaceId, repositoryId: repo.id, externalId: String(pl.id),
          name: `pipeline #${pl.id}`, status: ['success', 'failed', 'canceled'].includes(pl.status) ? 'completed' : 'in_progress',
          conclusion: pl.status === 'success' ? 'success' : pl.status === 'failed' ? 'failure' : pl.status,
          headSha: pl.sha ?? null, url: null, createdAt: pl.created_at ?? now(), updatedAt: pl.finished_at ?? now(),
        });
        const ciStatus = pl.status === 'success' ? 'success' : pl.status === 'failed' ? 'failure' : 'pending';
        await this.store.updateRepository({ ...repo, ciStatus: ciStatus as Repository['ciStatus'], updatedAt: now() });
      }
    });
  }
}

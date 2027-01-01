import { HttpException, Injectable } from '@nestjs/common';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { hasPermission, type AppNotification, type Label, type Milestone, type MilestoneStatus, type NotificationType, type Integration, type Project, type ProjectStatus, type PublicUser, type RepoProvider, type Repository, type Sprint, type SprintStatus, type Task, type TaskComment, type TaskDependency, type TaskPriority, type TaskStatus, type WorkspaceRole } from '@devpilot/shared';
import { InMemoryStore, type AuthTokenPurpose, type InvitationRecord, type OAuthProviderName, type PasskeyCredentialRecord, type PushDeviceRecord, type PushPlatform, type SessionRecord, type Store, type UserRecord, type WebhookEventRecord } from './store';
import {
  PasskeyError, b64url, fromB64url, newChallenge, parseClientData,
  verifyAssertion, verifyRegistration, webAuthnConfig, type WebAuthnConfig,
} from './passkeys';
import { clientFor, GitHubClient, GitLabClient, SourceControlError } from './source-control-client';
import { PrismaStore, enterTenantContext, getTenantContext, runWithSystemContext, runWithTenantContext } from './prisma-store';
import { AiService } from './ai-service';
import { SecurityService } from './security-service';
import { BusinessService } from './business-service';
import { CollabService } from './collab-service';
import { emitAutomationEvent } from './automation-engine';
import { PlatformService } from './platform-service';
import { logJson } from './hardening';
import { EmailService, InMemoryDeliveryLogStore, type EmailLocale, type EmailTemplateData, type EmailTemplateKind } from './email';
import { GithubAppClient, GithubAppError, GithubAppNotConfiguredError } from './github-app';
import { ExpoPushSender } from './push-sender';
import { testProviderConnection } from './ai-routing';
import { decryptApiKey } from './ai-core';
import { parseDocument, detectFormat, RagParseError } from './rag';
import {
  authEncryptionConfigured, decryptSecret, encryptSecret, hashOpaqueToken, hashPassword,
  hashRecoveryCode, newOpaqueToken, newRecoveryCodes, newTotpSecret, otpauthUri,
  parseCookies, serializeCookie, signPurposeToken, signToken, timingSafeStringEqual,
  verifyPassword, verifyPurposeToken, verifyToken, verifyTotp,
} from './security';

/** Phase 9: per-request auth context built by the controller from headers.
 *  `client: 'web'` (x-devpilot-client header) selects HttpOnly-cookie refresh
 *  transport + CSRF double-submit; anything else (mobile/API) keeps the
 *  Bearer + refresh-token-in-body transport. */
export interface AuthContext {
  ipAddress?: string | null;
  userAgent?: string | null;
  client?: string | null;
  cookieHeader?: string;
  csrfHeader?: string;
}
/** Service result for token-issuing endpoints: JSON body + Set-Cookie values
 *  for the controller to emit (empty for Bearer/mobile transport). */
export interface AuthHttpResult { body: Record<string, unknown>; cookies: string[] }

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
const publicUser = (u: UserRecord): PublicUser & { emailVerified: boolean; emailVerifiedAt: string | null; mfaEnabled: boolean } => ({
  id: u.id, email: u.email, name: u.name, createdAt: u.createdAt,
  emailVerified: Boolean(u.emailVerifiedAt), emailVerifiedAt: u.emailVerifiedAt ?? null,
  mfaEnabled: Boolean(u.totpEnabledAt),
});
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
  /** Phase 9 merge: email facade rebuilt when provider env changes (ops/tests);
   *  the delivery-log store survives rebuilds. Log is metadata-only. */
  private emailCache: { signature: string; service: EmailService } | null = null;
  private readonly emailDeliveryLog = new InMemoryDeliveryLogStore();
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
    const maintenance = await runWithSystemContext(() => this.platform.maintenanceState());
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

  /** Pre-auth: lookups by email/token hash have no tenant yet -> system lane (RLS bypass), see docs/phase9-rls.md. */
  async register(body: Record<string, unknown>, ctx: AuthContext = {}): Promise<AuthHttpResult> {
    return runWithSystemContext(() => this.registerInner(body, ctx));
  }
  private async registerInner(body: Record<string, unknown>, ctx: AuthContext = {}): Promise<AuthHttpResult> {
    const emailRaw = body?.email;
    if (!isEmail(emailRaw)) fail(400, 'validation', 'valid email is required');
    const email = (emailRaw as string).toLowerCase();
    this.rateLimit(`register:${email}`);
    const name = str(body?.name, 'name', 120);
    const password = body?.password;
    if (typeof password !== 'string' || password.length < 10) fail(400, 'validation', 'password must be at least 10 characters');
    if (await this.store.findUserByEmail(email)) fail(409, 'email_taken', 'email already registered');
    const user: UserRecord = {
      id: randomUUID(), email, name, passwordHash: await hashPassword(password), createdAt: now(),
      emailVerifiedAt: null, failedLoginCount: 0, lockoutLevel: 0, lockedUntil: null,
      totpSecretEnc: null, totpEnabledAt: null, lastLoginAt: now(),
    };
    await this.store.createUser(user);
    await this.recordLogin(user, email, true, 'register', ctx, false);
    const locale = this.emailLocale(body?.locale);
    const verification = await this.issueAuthToken(user, 'email_verification', locale);
    const issued = await this.issueTokens(user, randomUUID(), ctx);
    const result = this.shapeAuth(user, issued, ctx);
    result.body.emailVerification = verification;
    // Welcome mail only when a provider is actually configured; without one
    // the response shape is unchanged (nothing claims a send).
    if (this.email().configured) {
      result.body.welcomeEmail = await this.sendTemplatedEmail('welcome', locale, email, {
        name, actionUrl: `${this.webBaseUrl()}/dashboard`,
      }, user.id, 'welcome');
    }
    return result;
  }

  async login(body: Record<string, unknown>, ctx: AuthContext = {}): Promise<AuthHttpResult> {
    return runWithSystemContext(() => this.loginInner(body, ctx));
  }
  private async loginInner(body: Record<string, unknown>, ctx: AuthContext = {}): Promise<AuthHttpResult> {
    const emailRaw = body?.email;
    if (!isEmail(emailRaw) || typeof body?.password !== 'string') fail(400, 'validation', 'email and password are required');
    const email = (emailRaw as string).toLowerCase();
    this.rateLimit(`login:${email}`);
    const user = await this.store.findUserByEmail(email);
    // Account lockout (Phase 9): progressive temporary lock after consecutive
    // failures. Checked before password verification; the lock state itself
    // is only revealed to a caller who already knows the account exists is
    // NOT assumed — locked response is identical shape for any email that
    // reaches this branch, and unknown emails never lock.
    if (user?.lockedUntil && new Date(user.lockedUntil).getTime() > Date.now()) {
      await this.recordLogin(user, email, false, 'account_locked', ctx, false);
      const retryAfterSeconds = Math.ceil((new Date(user.lockedUntil).getTime() - Date.now()) / 1000);
      // Error envelope is {code,message} only, so retry timing rides in the message.
      fail(429, 'account_locked', `account temporarily locked after repeated failed logins; retry in ${retryAfterSeconds}s`);
    }
    // Same error for unknown email and wrong password (no account enumeration).
    const passwordOk = user ? await verifyPassword(body.password as string, user.passwordHash) : false;
    if (!user || !passwordOk) {
      if (user) await this.registerFailedLogin(user, email, ctx);
      else await this.recordLogin(null, email, false, 'invalid_credentials', ctx, false);
      fail(401, 'invalid_credentials', 'invalid email or password');
    }
    // Password correct: clear failure counters (lockout level resets too).
    if ((user!.failedLoginCount ?? 0) > 0 || (user!.lockoutLevel ?? 0) > 0 || user!.lockedUntil) {
      user!.failedLoginCount = 0; user!.lockoutLevel = 0; user!.lockedUntil = null;
      await this.store.updateUser(user!);
    }
    // TOTP second step (Phase 9): either inline code or mfaToken challenge.
    if (user!.totpEnabledAt) {
      const inlineCode = typeof body?.totpCode === 'string' ? body.totpCode : typeof body?.mfaCode === 'string' ? body.mfaCode : '';
      if (!inlineCode) {
        return {
          body: {
            mfaRequired: true, methods: ['totp', 'recovery_code'],
            mfaToken: signPurposeToken(user!.id, 'mfa_login', 5 * 60),
            expiresInSeconds: 300,
          },
          cookies: [],
        };
      }
      if (!(await this.verifyMfaCode(user!, inlineCode))) {
        await this.registerFailedLogin(user!, email, ctx, 'mfa_failed');
        fail(401, 'invalid_mfa_code', 'invalid MFA code');
      }
    }
    return this.completeLogin(user!, email, 'password', ctx);
  }

  async requireUser(authHeader: string | undefined): Promise<UserRecord> {
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : '';
    const payload = token ? verifyToken(token) : null;
    // RLS: User is self-only, so bind { userId } from the verified token for
    // the lookup, then for the rest of the request (personal tables).
    // requirePermission rebinds to { workspaceId, userId } after its check.
    const user = payload
      ? await runWithTenantContext({ userId: payload.sub }, () => this.store.findUserById(payload.sub))
      : undefined;
    if (!user || user!.deletedAt) fail(401, 'unauthorized', 'valid Bearer token required');
    enterTenantContext({ userId: user!.id });
    return user!;
  }

  me(user: UserRecord) { return { user: publicUser(user) }; }

  /**
   * Tenant isolation + RBAC gate. Non-members get 404 (existence of another
   * tenant's workspace is not leaked); members without the permission get 403.
   */
  private async requirePermission(userId: string, workspaceId: string, permission: string): Promise<WorkspaceRole> {
    // Membership check itself runs under a user-only context (Workspace is
    // readable by members, WorkspaceMember own rows are readable), so a
    // non-member probe is denied by RLS as well as by this check.
    const { workspace, member } = await runWithTenantContext({ userId }, async () => {
      const ws = await this.store.findWorkspace(workspaceId);
      const mem = ws ? await this.store.findMember(workspaceId, userId) : undefined;
      return { workspace: ws, member: mem };
    });
    if (!workspace || !member) fail(404, 'not_found', 'workspace not found');
    if (!hasPermission(member!.role, permission)) fail(403, 'forbidden', `role ${member!.role} lacks ${permission}`);
    // Phase 9 RLS binding: from here on, every store operation in this
    // request — by-id find/update/delete included, and the ai/business/
    // collab/security sub-services that share this gate — runs with
    // app.workspace_id/app.user_id bound, so PostgreSQL policies enforce
    // the same tenant boundary as the checks above. On the in-memory
    // store this is a no-op (context is only read by PrismaStore).
    enterTenantContext({ workspaceId, userId });
    return member!.role;
  }

  /** Initial by-id lookup to discover an entity's workspace, before the
   *  membership check can bind a tenant context. Trusted system lane; the
   *  caller must immediately gate on the discovered workspaceId (404 for
   *  non-members) before exposing anything. */
  private async byId<T>(fn: () => Promise<T>): Promise<T> {
    return runWithSystemContext(fn);
  }

  async createWorkspace(user: UserRecord, body: Record<string, unknown>) {
    const name = str(body?.name, 'name', 120);
    const slugBase = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'workspace';
    const workspace = { id: randomUUID(), name, slug: `${slugBase}-${randomUUID().slice(0, 6)}`, ownerId: user.id, createdAt: now() };
    await runWithTenantContext({ workspaceId: workspace.id, userId: user.id }, () =>
      this.store.createWorkspace(workspace, { workspaceId: workspace.id, userId: user.id, role: 'owner', createdAt: now() }));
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
      const u = await runWithSystemContext(() => this.store.findUserById(m.userId));
      return { userId: m.userId, email: u?.email ?? '', name: u?.name ?? '', role: m.role };
    }));
    return { workspace: { ...workspace, role }, members };
  }

  async addMember(user: UserRecord, workspaceId: string, body: Record<string, unknown>) {
    const actorRole = await this.requirePermission(user.id, workspaceId, 'members:manage');
    if (!isEmail(body?.email)) fail(400, 'validation', 'valid email is required');
    const role = oneOf<WorkspaceRole>(body?.role, ['owner', 'admin', 'member', 'viewer', 'client'], 'member', 'role');
    if (role === 'owner' && actorRole !== 'owner') fail(403, 'forbidden', 'only the owner can grant owner role');
    const target = await runWithSystemContext(() => this.store.findUserByEmail((body.email as string).toLowerCase()));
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
    const project = await this.byId(() => this.store.findProject(id));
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
    const task = await this.byId(() => this.store.findTask(id));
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
    const sprint = await this.byId(() => this.store.findSprint(id));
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
    const milestone = await this.byId(() => this.store.findMilestone(id));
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
    const label = await this.byId(() => this.store.findLabel(id));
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
    const comment = await this.byId(() => this.store.findComment(commentId));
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
    const ok = await runWithSystemContext(() => this.store.markNotificationRead(id, user.id, now()));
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
    const device = await runWithSystemContext(() => this.store.upsertPushDevice({
      id: randomUUID(), userId: user.id, token: token as string, platform,
      deviceName, lastSeenAt: at, createdAt: at, updatedAt: at,
    }));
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
    const row = { id: randomUUID(), workspaceId, actorId, action, entityType, entityId, metadata, createdAt: now() };
    // AuditLog RLS: workspace rows need that tenant bound, platform rows
    // (workspaceId null) are bypass-only. Already-system callers stay system.
    const ctx = getTenantContext();
    if (ctx?.bypass) return this.store.createAudit(row);
    if (workspaceId) {
      return runWithTenantContext({ workspaceId, userId: actorId ?? ctx?.userId }, () => this.store.createAudit(row));
    }
    return runWithSystemContext(() => this.store.createAudit(row));
  }

  // ---------------------------------------------------------- Phase 9 auth
  /** Email facade from env (Phase 9 merge). Rebuilt when provider env
   *  changes so ops/tests can reconfigure without a restart; the delivery
   *  log store is shared across rebuilds. Unconfigured stays explicit. */
  private email(): EmailService {
    const keys = ['EMAIL_PROVIDER', 'EMAIL_FROM', 'EMAIL_FROM_NAME', 'RESEND_API_KEY', 'SENDGRID_API_KEY',
      'RESEND_BASE_URL', 'SENDGRID_BASE_URL', 'AWS_SES_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY',
      'AWS_SESSION_TOKEN', 'AWS_SES_BASE_URL', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURITY', 'SMTP_USER', 'SMTP_PASS', 'NODE_ENV'];
    const signature = keys.map((k) => process.env[k] ?? '').join('\u0000');
    if (!this.emailCache || this.emailCache.signature !== signature) {
      this.emailCache = {
        signature,
        service: EmailService.fromEnv(process.env, { queue: { store: this.emailDeliveryLog } }),
      };
    }
    return this.emailCache.service;
  }
  /** True when the operator attempted email config (any provider env set),
   *  even if incomplete — then tokens are withheld and the gap is named,
   *  instead of silently falling back to returning raw tokens. */
  private emailConfigAttempted(): boolean {
    return Boolean(process.env.EMAIL_PROVIDER || process.env.SMTP_HOST
      || process.env.RESEND_API_KEY || process.env.SENDGRID_API_KEY);
  }
  private emailLocale(v: unknown): EmailLocale {
    if (v === 'en' || v === 'ar') return v;
    return process.env.EMAIL_LOCALE === 'en' ? 'en' : 'ar';
  }
  private webBaseUrl(): string {
    return (process.env.WEB_URL || process.env.APP_WEB_URL || process.env.OAUTH_REDIRECT_BASE
      || 'http://localhost:3000').replace(/\/$/, '');
  }

  /**
   * Send one templated email through the configured provider and record it
   * in the delivery log (queue log, metadata only) + AuthDeliveryLog.
   * Awaits the queue drain so the caller learns the real outcome
   * ('sent' | 'failed'); retryable provider errors retry with backoff
   * inside the queue. Never throws for provider failures.
   */
  private async sendTemplatedEmail(
    kind: EmailTemplateKind, locale: EmailLocale, toEmail: string,
    data: EmailTemplateData, userId: string | null, purpose: string,
  ): Promise<{ delivery: 'sent' | 'failed'; provider: string; messageId: string | null; error?: string }> {
    const email = this.email();
    const record = email.enqueueTemplate(kind, locale, { email: toEmail }, data, {
      idempotencyKey: `${kind}:${randomUUID()}`,
    });
    await email.queue.process();
    const final = this.emailDeliveryLog.get(record.id) ?? record;
    const delivery = final.status === 'sent' ? 'sent' as const : 'failed' as const;
    await this.store.createAuthDelivery({
      id: randomUUID(), userId,
      // DB column is a plain String; the TS union only names auth purposes.
      purpose: purpose as AuthTokenPurpose,
      channel: `email:${email.provider.name}`,
      status: delivery === 'sent' ? 'sent' : `failed:${final.status}`,
      createdAt: now(),
    });
    if (delivery === 'failed') {
      logJson('error', { msg: 'email_delivery_failed', kind, provider: email.provider.name, error: final.lastError });
    }
    return {
      delivery, provider: email.provider.name, messageId: final.messageId,
      ...(delivery === 'failed' ? { error: (final.lastError ?? 'delivery failed').slice(0, 200) } : {}),
    };
  }

  /**
   * Issue a one-time auth token (hash stored, previous outstanding tokens of
   * the same purpose invalidated) and deliver it:
   * - provider configured -> actually emailed (verification/reset template
   *   with action link); raw token is NOT returned. On send failure the
   *   verification token is returned once to its authenticated owner so the
   *   account is not stuck; a reset token is never returned to the
   *   unauthenticated requester.
   * - provider env attempted but incomplete -> 'email_not_configured' with
   *   the missing env names; token withheld (operator must fix config).
   * - no provider env at all -> previous explicit behaviour: raw token
   *   returned once with 'returned_once_no_email_provider'.
   */
  private async issueAuthToken(user: UserRecord, purpose: AuthTokenPurpose, locale: EmailLocale = this.emailLocale(undefined)) {
    const ttlMs = purpose === 'email_verification' ? 24 * 3600_000 : 3600_000;
    await this.store.invalidateAuthTokens(user.id, purpose, now());
    const token = newOpaqueToken();
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();
    await this.store.createAuthToken({
      id: randomUUID(), userId: user.id, purpose, tokenHash: hashOpaqueToken(token),
      expiresAt, usedAt: null, createdAt: now(),
    });
    const required = purpose === 'email_verification' ? !user.emailVerifiedAt : undefined;
    const email = this.email();
    if (email.configured) {
      const isVerify = purpose === 'email_verification';
      const sent = await this.sendTemplatedEmail(
        isVerify ? 'verification' : 'reset', locale, user.email,
        {
          name: user.name, code: token,
          actionUrl: `${this.webBaseUrl()}${isVerify ? '/verify-email' : '/reset-password'}?token=${encodeURIComponent(token)}`,
          expiresIn: isVerify ? (locale === 'ar' ? '24 ساعة' : '24 hours') : (locale === 'ar' ? 'ساعة واحدة' : '1 hour'),
        },
        user.id, purpose,
      );
      return {
        required, delivery: sent.delivery, provider: sent.provider, expiresAt,
        ...(sent.delivery === 'failed' && isVerify ? { token, error: sent.error } : {}),
        ...(sent.delivery === 'failed' && !isVerify ? { error: sent.error } : {}),
      };
    }
    if (this.emailConfigAttempted()) {
      await this.store.createAuthDelivery({
        id: randomUUID(), userId: user.id, purpose,
        channel: 'email_provider', status: 'email_not_configured', createdAt: now(),
      });
      return { required, delivery: 'email_not_configured', missing: email.missing, expiresAt };
    }
    await this.store.createAuthDelivery({
      id: randomUUID(), userId: user.id, purpose,
      channel: 'returned_once', status: 'returned_once_no_email_provider', createdAt: now(),
    });
    return { required, delivery: 'returned_once_no_email_provider', token, expiresAt };
  }

  async requestEmailVerification(user: UserRecord, body: Record<string, unknown> = {}) {
    if (user.emailVerifiedAt) return { alreadyVerified: true, emailVerifiedAt: user.emailVerifiedAt };
    this.rateLimit(`verify:${user.id}`);
    const issued = await this.issueAuthToken(user, 'email_verification', this.emailLocale(body?.locale));
    await this.audit(null, user.id, 'auth.email_verification_requested', 'user', user.id, { delivery: issued.delivery });
    return { alreadyVerified: false, ...issued };
  }

  async confirmEmailVerification(body: Record<string, unknown>) {
    return runWithSystemContext(() => this.confirmEmailVerificationInner(body));
  }
  private async confirmEmailVerificationInner(body: Record<string, unknown>) {
    const raw = typeof body?.token === 'string' ? body.token : '';
    if (!raw) fail(400, 'validation', 'token is required');
    const record = await this.store.findAuthTokenByHash(hashOpaqueToken(raw));
    if (!record || record.purpose !== 'email_verification' || record.usedAt) {
      fail(400, 'invalid_token', 'verification token is invalid or already used');
    }
    if (new Date(record!.expiresAt).getTime() < Date.now()) fail(410, 'token_expired', 'verification token has expired');
    const user = await this.store.findUserById(record!.userId);
    if (!user) fail(400, 'invalid_token', 'verification token is invalid or already used');
    await this.store.updateAuthToken({ ...record!, usedAt: now() });
    if (!user!.emailVerifiedAt) {
      user!.emailVerifiedAt = now();
      await this.store.updateUser(user!);
    }
    await this.audit(null, user!.id, 'auth.email_verified', 'user', user!.id, {});
    return { verified: true, emailVerifiedAt: user!.emailVerifiedAt };
  }

  /**
   * Password-reset request with a uniform response whether or not the
   * account exists (no enumeration). With a provider configured the reset
   * link is actually emailed and no token is returned. Without any provider
   * env and outside production, a `resetToken` field is included for BOTH
   * cases — the real token for an existing account, an indistinguishable
   * dummy otherwise — so local/dev flows can complete without leaking
   * existence.
   */
  async requestPasswordReset(body: Record<string, unknown>) {
    return runWithSystemContext(() => this.requestPasswordResetInner(body));
  }
  private async requestPasswordResetInner(body: Record<string, unknown>) {
    const emailRaw = body?.email;
    if (!isEmail(emailRaw)) fail(400, 'validation', 'valid email is required');
    const email = (emailRaw as string).toLowerCase();
    this.rateLimit(`reset:${email}`);
    const user = await this.store.findUserByEmail(email);
    const configured = this.email().configured;
    const attempted = this.emailConfigAttempted();
    let resetToken: string | undefined;
    if (user) {
      const issued = await this.issueAuthToken(user, 'password_reset', this.emailLocale(body?.locale));
      resetToken = 'token' in issued ? issued.token : undefined;
      await this.audit(null, user.id, 'auth.password_reset_requested', 'user', user.id, { delivery: issued.delivery });
    } else {
      await this.store.createAuthDelivery({
        id: randomUUID(), userId: null, purpose: 'password_reset',
        channel: configured || attempted ? 'email_provider' : 'returned_once',
        status: configured ? 'sent' : attempted ? 'email_not_configured' : 'returned_once_no_email_provider',
        createdAt: now(),
      });
      resetToken = newOpaqueToken(); // dummy, never stored; shape parity only
    }
    // Uniform delivery label for known/unknown accounts (anti-enumeration);
    // the truthful per-send outcome lives in the delivery log. The message
    // is conditional ("if an account exists...") for the same reason.
    const exposeToken = !configured && !attempted && process.env.NODE_ENV !== 'production';
    return {
      ok: true,
      message: 'If an account exists for that email, password reset instructions have been prepared.',
      delivery: configured ? 'sent' : attempted ? 'email_not_configured' : 'returned_once_no_email_provider',
      ...(exposeToken ? { resetToken } : {}),
    };
  }

  async confirmPasswordReset(body: Record<string, unknown>, ctx: AuthContext = {}) {
    return runWithSystemContext(() => this.confirmPasswordResetInner(body, ctx));
  }
  private async confirmPasswordResetInner(body: Record<string, unknown>, ctx: AuthContext = {}) {
    const raw = typeof body?.token === 'string' ? body.token : '';
    const newPassword = body?.newPassword ?? body?.password;
    if (!raw) fail(400, 'validation', 'token is required');
    if (typeof newPassword !== 'string' || newPassword.length < 10) {
      fail(400, 'validation', 'newPassword must be at least 10 characters');
    }
    const record = await this.store.findAuthTokenByHash(hashOpaqueToken(raw));
    if (!record || record.purpose !== 'password_reset' || record.usedAt) {
      fail(400, 'invalid_token', 'reset token is invalid or already used');
    }
    if (new Date(record!.expiresAt).getTime() < Date.now()) fail(410, 'token_expired', 'reset token has expired');
    const user = await this.store.findUserById(record!.userId);
    if (!user) fail(400, 'invalid_token', 'reset token is invalid or already used');
    await this.store.updateAuthToken({ ...record!, usedAt: now() });
    user!.passwordHash = await hashPassword(newPassword as string);
    user!.failedLoginCount = 0; user!.lockoutLevel = 0; user!.lockedUntil = null;
    await this.store.updateUser(user!);
    // Every existing session dies with the password change.
    const revoked = await this.store.revokeAllSessions(user!.id, now());
    await this.audit(null, user!.id, 'auth.password_reset', 'user', user!.id, { revokedSessions: revoked });
    await this.recordLogin(user!, user!.email, true, 'password_reset', ctx, false);
    return { reset: true, revokedSessions: revoked };
  }

  // --- Login history, lockout, suspicious-login detection
  private async recordLogin(
    user: UserRecord | null, email: string, success: boolean, reason: string,
    ctx: AuthContext, suspicious: boolean,
  ) {
    await this.store.createLoginEvent({
      id: randomUUID(), userId: user?.id ?? null, email, success, reason,
      ipAddress: ctx.ipAddress ?? null, userAgent: ctx.userAgent ?? null,
      suspicious, createdAt: now(),
    });
  }

  /** Progressive lockout: threshold consecutive failures -> lock for
   *  base * 2^level seconds (capped 1h). Env-tunable for tests/ops. */
  private async registerFailedLogin(user: UserRecord, email: string, ctx: AuthContext, reason = 'invalid_credentials') {
    const threshold = Math.max(1, Number(process.env.AUTH_LOCKOUT_THRESHOLD) || 5);
    const baseSeconds = Math.max(1, Number(process.env.AUTH_LOCKOUT_BASE_SECONDS) || 60);
    user.failedLoginCount = (user.failedLoginCount ?? 0) + 1;
    let locked = false;
    if (user.failedLoginCount >= threshold) {
      const seconds = Math.min(3600, baseSeconds * 2 ** (user.lockoutLevel ?? 0));
      user.lockedUntil = new Date(Date.now() + seconds * 1000).toISOString();
      user.lockoutLevel = (user.lockoutLevel ?? 0) + 1;
      user.failedLoginCount = 0;
      locked = true;
    }
    await this.store.updateUser(user);
    await this.recordLogin(user, email, false, locked ? 'account_locked' : reason, ctx, false);
    if (locked) {
      await this.audit(null, user.id, 'auth.account_locked', 'user', user.id, {
        lockedUntil: user.lockedUntil, lockoutLevel: user.lockoutLevel,
      });
    }
  }

  /** New IP or user-agent vs previous successful logins -> suspicious:
   *  audit + in-app security notification (first workspace, if any) +
   *  flag on the login response/history. First-ever login is not flagged. */
  private async completeLogin(user: UserRecord, email: string, reason: string, ctx: AuthContext): Promise<AuthHttpResult> {
    const prior = (await this.store.listLoginEvents(user.id, 50)).filter((e) => e.success);
    const suspicious = prior.length > 0 && (
      (ctx.ipAddress != null && prior.every((e) => e.ipAddress !== ctx.ipAddress)) ||
      (ctx.userAgent != null && prior.every((e) => e.userAgent !== ctx.userAgent))
    );
    user.lastLoginAt = now();
    await this.store.updateUser(user);
    await this.recordLogin(user, email, true, reason, ctx, suspicious);
    if (suspicious) {
      await this.audit(null, user.id, 'auth.suspicious_login', 'user', user.id, {
        ipAddress: ctx.ipAddress ?? null, userAgent: ctx.userAgent ?? null, method: reason,
      });
      const workspaces = await this.store.listWorkspacesForUser(user.id);
      if (workspaces.length > 0) {
        await this.store.createNotification({
          id: randomUUID(), workspaceId: workspaces[0].workspace.id, userId: user.id,
          type: 'security_alert', title: 'New sign-in detected',
          body: `A sign-in from a new device or network was recorded (${ctx.ipAddress ?? 'unknown IP'}). Review your login history if this was not you.`,
          entityType: 'user', entityId: user.id, readAt: null, createdAt: now(),
        });
      }
    }
    const issued = await this.issueTokens(user, randomUUID(), ctx);
    const result = this.shapeAuth(user, issued, ctx);
    if (suspicious) result.body.suspiciousLogin = true;
    return result;
  }

  async loginHistory(user: UserRecord) {
    const events = await this.store.listLoginEvents(user.id, 50);
    return {
      events: events.map((e) => ({
        id: e.id, success: e.success, reason: e.reason, ipAddress: e.ipAddress,
        userAgent: e.userAgent, suspicious: e.suspicious, createdAt: e.createdAt,
      })),
    };
  }

  // --- TOTP MFA
  async mfaStatus(user: UserRecord) {
    const codes = await this.store.listRecoveryCodes(user.id);
    const oauth = await this.store.listOAuthAccounts(user.id);
    return {
      totpEnabled: Boolean(user.totpEnabledAt), totpEnabledAt: user.totpEnabledAt ?? null,
      recoveryCodesRemaining: codes.filter((c) => !c.usedAt).length,
      emailVerified: Boolean(user.emailVerifiedAt), emailVerifiedAt: user.emailVerifiedAt ?? null,
      oauthProviders: oauth.map((a) => a.provider),
      passkeys: {
        implemented: true,
        status: this.passkeysStatus().status,
        count: (await this.store.listPasskeyCredentials(user.id)).length,
      },
    };
  }

  async setupTotp(user: UserRecord) {
    if (user.totpEnabledAt) fail(409, 'mfa_already_enabled', 'TOTP MFA is already enabled; disable it before re-enrolling');
    if (!authEncryptionConfigured()) fail(503, 'auth_encryption_not_configured', 'AUTH_ENCRYPTION_KEY (or AI_ENCRYPTION_KEY) is required to store MFA secrets');
    const secret = newTotpSecret();
    user.totpSecretEnc = encryptSecret(secret);
    user.totpEnabledAt = null;
    await this.store.updateUser(user);
    await this.audit(null, user.id, 'auth.mfa_setup_started', 'user', user.id, {});
    // Secret is shown once for enrollment; at rest it is AES-256-GCM only.
    return { secret, otpauthUri: otpauthUri(secret, user.email), issuer: 'DevPilot AI', account: user.email, digits: 6, period: 30 };
  }

  async confirmTotp(user: UserRecord, body: Record<string, unknown>) {
    if (user.totpEnabledAt) fail(409, 'mfa_already_enabled', 'TOTP MFA is already enabled');
    if (!user.totpSecretEnc) fail(400, 'mfa_not_setup', 'call POST /auth/mfa/totp/setup first');
    const code = typeof body?.code === 'string' ? body.code : '';
    let secret: string;
    try { secret = decryptSecret(user.totpSecretEnc!); } catch { return fail(503, 'auth_encryption_not_configured', 'MFA secret cannot be decrypted with the configured key'); }
    if (!verifyTotp(secret!, code)) fail(401, 'invalid_mfa_code', 'invalid MFA code');
    user.totpEnabledAt = now();
    await this.store.updateUser(user);
    const recoveryCodes = newRecoveryCodes(10);
    await this.store.replaceRecoveryCodes(user.id, recoveryCodes.map((c) => ({
      id: randomUUID(), userId: user.id, codeHash: hashRecoveryCode(c), usedAt: null, createdAt: now(),
    })));
    await this.audit(null, user.id, 'auth.mfa_enabled', 'user', user.id, {});
    // Recovery codes are returned exactly once; only hashes are stored.
    return { enabled: true, totpEnabledAt: user.totpEnabledAt, recoveryCodes };
  }

  /** TOTP code, or a single-use recovery code (consumed on success). */
  private async verifyMfaCode(user: UserRecord, code: string): Promise<boolean> {
    const trimmed = code.trim();
    if (/^\d{6}$/.test(trimmed) && user.totpSecretEnc) {
      try { return verifyTotp(decryptSecret(user.totpSecretEnc), trimmed); } catch { return false; }
    }
    const hash = hashRecoveryCode(trimmed);
    const match = (await this.store.listRecoveryCodes(user.id))
      .find((c) => !c.usedAt && timingSafeStringEqual(c.codeHash, hash));
    if (!match) return false;
    await this.store.updateRecoveryCode({ ...match, usedAt: now() });
    await this.audit(null, user.id, 'auth.mfa_recovery_code_used', 'user', user.id, {});
    return true;
  }

  async verifyMfaLogin(body: Record<string, unknown>, ctx: AuthContext = {}): Promise<AuthHttpResult> {
    return runWithSystemContext(() => this.verifyMfaLoginInner(body, ctx));
  }
  private async verifyMfaLoginInner(body: Record<string, unknown>, ctx: AuthContext = {}): Promise<AuthHttpResult> {
    const mfaToken = typeof body?.mfaToken === 'string' ? body.mfaToken : '';
    const code = typeof body?.code === 'string' ? body.code : typeof body?.totpCode === 'string' ? body.totpCode : '';
    const payload = mfaToken ? verifyPurposeToken(mfaToken, 'mfa_login') : null;
    if (!payload) fail(401, 'invalid_mfa_token', 'MFA challenge is invalid or expired; log in again');
    const user = await this.store.findUserById(payload!.sub);
    if (!user || !user.totpEnabledAt) fail(401, 'invalid_mfa_token', 'MFA challenge is invalid or expired; log in again');
    this.rateLimit(`mfa:${user!.id}`);
    if (!code || !(await this.verifyMfaCode(user!, code))) {
      await this.registerFailedLogin(user!, user!.email, ctx, 'mfa_failed');
      fail(401, 'invalid_mfa_code', 'invalid MFA code');
    }
    return this.completeLogin(user!, user!.email, 'password+mfa', ctx);
  }

  async disableTotp(user: UserRecord, body: Record<string, unknown>) {
    if (!user.totpEnabledAt) fail(400, 'mfa_not_enabled', 'TOTP MFA is not enabled');
    const password = typeof body?.password === 'string' ? body.password : '';
    const code = typeof body?.code === 'string' ? body.code : '';
    if (!password || !(await verifyPassword(password, user.passwordHash))) {
      fail(401, 'invalid_credentials', 'password confirmation is required to disable MFA');
    }
    if (!code || !(await this.verifyMfaCode(user, code))) fail(401, 'invalid_mfa_code', 'a valid MFA code is required to disable MFA');
    user.totpSecretEnc = null; user.totpEnabledAt = null;
    await this.store.updateUser(user);
    await this.store.replaceRecoveryCodes(user.id, []);
    await this.audit(null, user.id, 'auth.mfa_disabled', 'user', user.id, {});
    return { enabled: false };
  }

  // --- Session / device management
  async listSessions(user: UserRecord, currentSessionId?: string) {
    const sessions = await this.store.listSessions(user.id);
    const current = currentSessionId ? sessions.find((s) => s.id === currentSessionId && s.userId === user.id) : undefined;
    const active = sessions.filter((s) => !s.revokedAt && !s.rotatedAt && new Date(s.expiresAt).getTime() > Date.now());
    return {
      sessions: active.map((s) => ({
        id: s.id, userAgent: s.userAgent ?? null, ipAddress: s.ipAddress ?? null,
        createdAt: s.createdAt, lastUsedAt: s.lastUsedAt ?? null, expiresAt: s.expiresAt,
        current: Boolean(current && s.familyId === current.familyId),
      })),
    };
  }

  async revokeSession(user: UserRecord, sessionId: string) {
    const session = await this.store.findSessionById(sessionId);
    if (!session || session.userId !== user.id) fail(404, 'not_found', 'session not found');
    const revoked = await this.store.revokeSessionFamily(session!.familyId, now());
    await this.audit(null, user.id, 'auth.session_revoked', 'session', sessionId, { revoked });
    return { revoked: true, id: sessionId };
  }

  async revokeOtherSessions(user: UserRecord, body: Record<string, unknown>, currentSessionId?: string) {
    const id = typeof body?.currentSessionId === 'string' ? body.currentSessionId : currentSessionId;
    if (!id) fail(400, 'validation', 'currentSessionId is required (or x-devpilot-session header)');
    const current = await this.store.findSessionById(id!);
    if (!current || current.userId !== user.id) fail(404, 'not_found', 'session not found');
    const revoked = await this.store.revokeOtherSessions(user.id, current!.familyId, now());
    await this.audit(null, user.id, 'auth.other_sessions_revoked', 'user', user.id, { revoked });
    return { revokedSessions: revoked };
  }

  // --- OAuth (Google / GitHub / Microsoft), env-configured, PKCE + state
  private oauthConfig(provider: string) {
    const name = provider.toLowerCase() as OAuthProviderName;
    if (!['google', 'github', 'microsoft'].includes(name)) fail(404, 'not_found', 'unknown OAuth provider');
    const P = name.toUpperCase();
    const tenant = process.env.OAUTH_MICROSOFT_TENANT || 'common';
    const defaults: Record<OAuthProviderName, { authorize: string; token: string; userinfo: string; emails?: string; scope: string }> = {
      google: {
        authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
        token: 'https://oauth2.googleapis.com/token',
        userinfo: 'https://openidconnect.googleapis.com/v1/userinfo',
        scope: 'openid email profile',
      },
      github: {
        authorize: 'https://github.com/login/oauth/authorize',
        token: 'https://github.com/login/oauth/access_token',
        userinfo: 'https://api.github.com/user',
        emails: 'https://api.github.com/user/emails',
        scope: 'read:user user:email',
      },
      microsoft: {
        authorize: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`,
        token: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
        userinfo: 'https://graph.microsoft.com/v1.0/me',
        scope: 'openid email profile User.Read',
      },
    };
    const clientId = process.env[`OAUTH_${P}_CLIENT_ID`];
    const clientSecret = process.env[`OAUTH_${P}_CLIENT_SECRET`];
    if (!clientId || !clientSecret) {
      fail(503, 'oauth_not_configured', `OAuth provider ${name} is not configured (set OAUTH_${P}_CLIENT_ID and OAUTH_${P}_CLIENT_SECRET)`);
    }
    const d = defaults[name];
    return {
      name, clientId: clientId!, clientSecret: clientSecret!,
      authorizeUrl: process.env[`OAUTH_${P}_AUTHORIZE_URL`] || d.authorize,
      tokenUrl: process.env[`OAUTH_${P}_TOKEN_URL`] || d.token,
      userinfoUrl: process.env[`OAUTH_${P}_USERINFO_URL`] || d.userinfo,
      emailsUrl: process.env[`OAUTH_${P}_EMAILS_URL`] || d.emails,
      scope: process.env[`OAUTH_${P}_SCOPE`] || d.scope,
      redirectUri: process.env[`OAUTH_${P}_REDIRECT_URI`]
        || `${(process.env.OAUTH_REDIRECT_BASE || 'http://localhost:3000').replace(/\/$/, '')}/auth/oauth/${name}/callback`,
    };
  }

  oauthProviders() {
    return {
      providers: (['google', 'github', 'microsoft'] as OAuthProviderName[]).map((name) => ({
        provider: name,
        configured: Boolean(process.env[`OAUTH_${name.toUpperCase()}_CLIENT_ID`] && process.env[`OAUTH_${name.toUpperCase()}_CLIENT_SECRET`]),
      })),
    };
  }

  oauthAuthorize(provider: string, linkUser?: UserRecord) {
    const cfg = this.oauthConfig(provider);
    const verifier = newOpaqueToken() + newOpaqueToken();
    // RFC 7636 S256: plain SHA-256 of the verifier, base64url-encoded.
    const codeChallenge = createHash('sha256').update(verifier).digest('base64url');
    const state = signPurposeToken(linkUser?.id ?? 'anonymous', 'oauth_state', 10 * 60, {
      provider: cfg.name, linkUserId: linkUser?.id ?? null,
      verifierEnc: encryptSecret(verifier),
    });
    const url = new URL(cfg.authorizeUrl);
    url.searchParams.set('client_id', cfg.clientId);
    url.searchParams.set('redirect_uri', cfg.redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', cfg.scope);
    url.searchParams.set('state', state);
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    return { provider: cfg.name, authorizationUrl: url.toString(), state, expiresInSeconds: 600 };
  }

  async oauthCallback(provider: string, body: Record<string, unknown>, ctx: AuthContext = {}): Promise<AuthHttpResult> {
    return runWithSystemContext(() => this.oauthCallbackInner(provider, body, ctx));
  }
  private async oauthCallbackInner(provider: string, body: Record<string, unknown>, ctx: AuthContext = {}): Promise<AuthHttpResult> {
    const cfg = this.oauthConfig(provider);
    const code = typeof body?.code === 'string' ? body.code : '';
    const state = typeof body?.state === 'string' ? body.state : '';
    if (!code || !state) fail(400, 'validation', 'code and state are required');
    const payload = verifyPurposeToken(state, 'oauth_state');
    if (!payload || payload.data?.provider !== cfg.name) fail(400, 'invalid_oauth_state', 'OAuth state is invalid or expired');
    let verifier = '';
    try { verifier = decryptSecret(String(payload!.data?.verifierEnc ?? '')); } catch { fail(400, 'invalid_oauth_state', 'OAuth state is invalid or expired'); }
    // Exchange the authorization code (form-encoded, PKCE verifier included).
    let tokenJson: Record<string, unknown>;
    try {
      const res = await fetch(cfg.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({
          grant_type: 'authorization_code', code, redirect_uri: cfg.redirectUri,
          client_id: cfg.clientId, client_secret: cfg.clientSecret, code_verifier: verifier,
        }).toString(),
      });
      tokenJson = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok || typeof tokenJson.access_token !== 'string') {
        fail(502, 'oauth_exchange_failed', `OAuth token exchange failed (${String(tokenJson.error ?? res.status)})`);
      }
    } catch (err) {
      if (err instanceof HttpException) throw err;
      fail(502, 'oauth_exchange_failed', 'OAuth token exchange failed (provider unreachable)');
    }
    const accessToken = tokenJson!.access_token as string;
    let profile: Record<string, unknown>;
    try {
      const res = await fetch(cfg.userinfoUrl, {
        headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json', 'user-agent': 'DevPilot-AI' },
      });
      profile = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) fail(502, 'oauth_userinfo_failed', 'OAuth userinfo request failed');
    } catch (err) {
      if (err instanceof HttpException) throw err;
      fail(502, 'oauth_userinfo_failed', 'OAuth userinfo request failed (provider unreachable)');
    }
    const providerAccountId = String(profile!.sub ?? profile!.id ?? '');
    if (!providerAccountId) fail(502, 'oauth_userinfo_failed', 'OAuth profile has no account id');
    let email = typeof profile!.email === 'string' ? profile!.email.toLowerCase()
      : typeof profile!.mail === 'string' ? (profile!.mail as string).toLowerCase()
      : typeof profile!.userPrincipalName === 'string' && isEmail(profile!.userPrincipalName)
        ? (profile!.userPrincipalName as string).toLowerCase() : null;
    let emailVerified = profile!.email_verified === true;
    if (cfg.name === 'github' && cfg.emailsUrl && (!email || !emailVerified)) {
      try {
        const res = await fetch(cfg.emailsUrl, {
          headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json', 'user-agent': 'DevPilot-AI' },
        });
        const emails = (await res.json().catch(() => [])) as Array<{ email?: string; primary?: boolean; verified?: boolean }>;
        const primary = Array.isArray(emails) ? emails.find((e) => e.primary) ?? emails[0] : undefined;
        if (primary?.email) { email = primary.email.toLowerCase(); emailVerified = primary.verified === true; }
      } catch { /* email stays as reported by /user */ }
    }
    const displayName = typeof profile!.name === 'string' && profile!.name
      ? profile!.name as string
      : typeof profile!.displayName === 'string' && profile!.displayName
        ? profile!.displayName as string
        : typeof profile!.login === 'string' ? profile!.login as string
        : email ? email.split('@')[0] : 'DevPilot user';

    const linkUserId = typeof payload!.data?.linkUserId === 'string' ? payload!.data.linkUserId : null;
    const existingLink = await this.store.findOAuthAccount(cfg.name, providerAccountId);
    let user: UserRecord | undefined;
    let action = 'oauth.login';
    if (linkUserId) {
      user = await this.store.findUserById(linkUserId);
      if (!user) fail(400, 'invalid_oauth_state', 'OAuth state is invalid or expired');
      if (existingLink && existingLink.userId !== user!.id) {
        fail(409, 'oauth_account_linked_elsewhere', 'this OAuth account is already linked to another user');
      }
      action = 'oauth.link';
    } else if (existingLink) {
      user = await this.store.findUserById(existingLink.userId);
      if (!user) fail(502, 'oauth_userinfo_failed', 'linked account no longer exists');
    } else if (email) {
      const byEmail = await this.store.findUserByEmail(email);
      if (byEmail) {
        // Auto-link only on a provider-verified email; otherwise an attacker
        // could pre-register the victim's email at the provider.
        if (!emailVerified) fail(409, 'oauth_email_unverified', 'provider email is not verified; log in with your password and link the account from settings');
        user = byEmail;
        action = 'oauth.link';
      }
    }
    if (!user) {
      if (!email) fail(502, 'oauth_userinfo_failed', 'OAuth profile has no email address');
      user = {
        id: randomUUID(), email: email!, name: displayName, passwordHash: '', createdAt: now(),
        emailVerifiedAt: emailVerified ? now() : null,
        failedLoginCount: 0, lockoutLevel: 0, lockedUntil: null,
        totpSecretEnc: null, totpEnabledAt: null, lastLoginAt: null,
      };
      await this.store.createUser(user);
      action = 'oauth.register';
    }
    if (!existingLink) {
      await this.store.createOAuthAccount({
        id: randomUUID(), userId: user!.id, provider: cfg.name, providerAccountId,
        email, createdAt: now(), updatedAt: now(),
      });
    }
    await this.audit(null, user!.id, action, 'oauth_account', providerAccountId, { provider: cfg.name });
    if (linkUserId) {
      return { body: { linked: true, provider: cfg.name, user: publicUser(user!) }, cookies: [] };
    }
    // OAuth must not bypass MFA or lockout.
    if (user!.lockedUntil && new Date(user!.lockedUntil).getTime() > Date.now()) {
      fail(429, 'account_locked', 'account temporarily locked after repeated failed logins');
    }
    if (user!.totpEnabledAt) {
      return {
        body: {
          mfaRequired: true, methods: ['totp', 'recovery_code'],
          mfaToken: signPurposeToken(user!.id, 'mfa_login', 5 * 60), expiresInSeconds: 300,
        },
        cookies: [],
      };
    }
    return this.completeLogin(user!, user!.email, `oauth_${cfg.name}`, ctx);
  }

  async listOAuthAccounts(user: UserRecord) {
    const accounts = await this.store.listOAuthAccounts(user.id);
    return {
      accounts: accounts.map((a) => ({
        provider: a.provider, email: a.email, createdAt: a.createdAt,
      })),
      providers: this.oauthProviders().providers,
    };
  }

  // --- Passkeys/WebAuthn (Phase 10, docs/phase10-passkeys.md)
  // Verification is real (node:crypto, attestation "none", ES256/RS256 —
  // see passkeys.ts). Challenges are random, 5-minute TTL, atomically
  // consumed exactly once, and bound to user + purpose. Registration/list/
  // delete run under the caller's { userId } RLS context (requireUser);
  // pre-auth login runs on the explicit system lane like password login.
  private static readonly PASSKEY_CHALLENGE_TTL_MS = 5 * 60_000;
  private static readonly PASSKEY_MAX_PER_USER = 20;

  private passkeyConfig(): WebAuthnConfig {
    try { return webAuthnConfig(); } catch (err) {
      if (err instanceof PasskeyError) return fail(err.status, err.code, err.message);
      throw err;
    }
  }
  private passkeyFail(err: unknown): never {
    if (err instanceof PasskeyError) return fail(err.status, err.code, err.message);
    throw err;
  }
  private publicPasskey(c: PasskeyCredentialRecord) {
    // Metadata only: the stored public key never leaves the server.
    return {
      id: c.id, name: c.name ?? c.deviceName ?? 'Passkey', credentialId: c.credentialId,
      transports: c.transports ?? [], deviceType: c.deviceType, backedUp: c.backedUp,
      backupEligible: c.backupEligible, aaguid: c.aaguid,
      publicKeyAlgorithm: c.publicKeyAlgorithm,
      createdAt: c.createdAt, lastUsedAt: c.lastUsedAt,
    };
  }
  private passkeyName(body: Record<string, unknown>): string | null {
    if (body?.name === undefined || body?.name === null || body?.name === '') return null;
    if (typeof body.name !== 'string' || body.name.trim().length > 80) {
      fail(400, 'validation', 'name must be a string (max 80 chars)');
    }
    return (body.name as string).trim();
  }
  private credentialBody(body: Record<string, unknown>): Record<string, unknown> {
    const credential = body?.credential;
    if (!credential || typeof credential !== 'object' || Array.isArray(credential)) {
      fail(400, 'validation', 'credential (Registration/AuthenticationResponseJSON) is required');
    }
    return credential as Record<string, unknown>;
  }
  /** Extract the issued challenge from clientDataJSON so it can be consumed
   *  atomically BEFORE signature verification (a failed attempt burns it). */
  private challengeFromCredential(credential: Record<string, unknown>): string {
    try {
      const response = (credential.response ?? {}) as Record<string, unknown>;
      return parseClientData(fromB64url(response.clientDataJSON, 'response.clientDataJSON')).challenge;
    } catch (err) { return this.passkeyFail(err); }
  }
  private async issuePasskeyChallenge(userId: string | null, purpose: 'registration' | 'authentication') {
    await this.store.prunePasskeyChallenges(now());
    const challenge = newChallenge();
    await this.store.createPasskeyChallenge({
      id: randomUUID(), userId, challenge, purpose, credentialId: null,
      expiresAt: new Date(Date.now() + DevPilotService.PASSKEY_CHALLENGE_TTL_MS).toISOString(),
      usedAt: null, createdAt: now(),
    });
    return challenge;
  }

  passkeysStatus() {
    try {
      const cfg = webAuthnConfig();
      return {
        implemented: true, configured: true, status: 'available', rpId: cfg.rpId,
        detail: 'Passkey registration and login are available (attestation "none", ES256/RS256).',
      };
    } catch (err) {
      if (err instanceof PasskeyError) {
        return { implemented: true, configured: false, status: 'not_configured', detail: err.message };
      }
      throw err;
    }
  }

  async passkeyRegisterOptions(user: UserRecord, body: Record<string, unknown>) {
    const cfg = this.passkeyConfig();
    this.passkeyName(body ?? {}); // validate early; the name rides verify too
    const existing = await this.store.listPasskeyCredentials(user.id);
    if (existing.length >= DevPilotService.PASSKEY_MAX_PER_USER) {
      fail(409, 'passkey_limit', `at most ${DevPilotService.PASSKEY_MAX_PER_USER} passkeys per account`);
    }
    const challenge = await this.issuePasskeyChallenge(user.id, 'registration');
    return {
      options: {
        rp: { id: cfg.rpId, name: cfg.rpName },
        user: { id: b64url(Buffer.from(user.id, 'utf8')), name: user.email, displayName: user.name },
        challenge,
        pubKeyCredParams: [
          { type: 'public-key', alg: -7 },   // ES256
          { type: 'public-key', alg: -257 }, // RS256
        ],
        timeout: DevPilotService.PASSKEY_CHALLENGE_TTL_MS,
        attestation: 'none',
        authenticatorSelection: {
          residentKey: 'preferred', requireResidentKey: false, userVerification: 'required',
        },
        excludeCredentials: existing.map((c) => ({
          id: c.credentialId, type: 'public-key', transports: c.transports ?? undefined,
        })),
      },
    };
  }

  async passkeyRegisterVerify(user: UserRecord, body: Record<string, unknown>) {
    const cfg = this.passkeyConfig();
    const name = this.passkeyName(body ?? {});
    const credential = this.credentialBody(body ?? {});
    const challenge = this.challengeFromCredential(credential);
    const consumed = await this.store.consumePasskeyChallenge(
      challenge, 'registration', user.id, false, now());
    if (!consumed) {
      fail(400, 'passkey_challenge_invalid', 'challenge is unknown, expired, already used, or bound to another user/purpose');
    }
    let verified;
    try { verified = verifyRegistration(credential, challenge, cfg); } catch (err) { return this.passkeyFail(err); }
    // Global credentialId uniqueness spans users; RLS would hide another
    // user's row under this caller's context, so the existence check is a
    // narrow system-lane lookup that exposes nothing but the conflict.
    const clash = await runWithSystemContext(
      () => this.store.findPasskeyCredentialByCredentialId(verified!.credentialId));
    if (clash) fail(409, 'passkey_already_registered', 'this passkey is already registered');
    const record: PasskeyCredentialRecord = {
      id: randomUUID(), userId: user.id, credentialId: verified!.credentialId,
      publicKey: verified!.publicKey, counter: verified!.counter,
      transports: verified!.transports.length ? verified!.transports : null,
      name: name ?? 'Passkey', deviceName: null, aaguid: verified!.aaguid,
      deviceType: verified!.deviceType, backedUp: verified!.backedUp,
      backupEligible: verified!.backupEligible, publicKeyAlgorithm: verified!.algorithm,
      lastUsedAt: null, createdAt: now(), updatedAt: now(),
    };
    try {
      await this.store.createPasskeyCredential(record);
    } catch (err) {
      // Lost a registration race on the unique credentialId.
      const raced = await runWithSystemContext(
        () => this.store.findPasskeyCredentialByCredentialId(record.credentialId));
      if (raced) fail(409, 'passkey_already_registered', 'this passkey is already registered');
      throw err;
    }
    await this.audit(null, user.id, 'auth.passkey_registered', 'passkey', record.id, {
      name: record.name, deviceType: record.deviceType, backedUp: record.backedUp,
      algorithm: record.publicKeyAlgorithm,
    });
    return { passkey: this.publicPasskey(record) };
  }

  async passkeyList(user: UserRecord) {
    const rows = await this.store.listPasskeyCredentials(user.id);
    return { passkeys: rows.map((c) => this.publicPasskey(c)) };
  }

  async passkeyDelete(user: UserRecord, id: string) {
    const deleted = await this.store.deletePasskeyCredential(user.id, id);
    if (!deleted) fail(404, 'not_found', 'passkey not found');
    await this.audit(null, user.id, 'auth.passkey_revoked', 'passkey', id, {});
    return { deleted: true, id };
  }

  /** Pre-auth: email narrows allowCredentials when it matches an account;
   *  unknown/absent email still returns discoverable-credential options with
   *  an unbound challenge, so the response does not enumerate accounts. */
  async passkeyLoginOptions(body: Record<string, unknown>) {
    const cfg = this.passkeyConfig();
    return runWithSystemContext(async () => {
      const emailRaw = body?.email;
      const user = isEmail(emailRaw)
        ? await this.store.findUserByEmail((emailRaw as string).toLowerCase())
        : undefined;
      const credentials = user && !user.deletedAt
        ? await this.store.listPasskeyCredentials(user.id)
        : [];
      const challenge = await this.issuePasskeyChallenge(
        credentials.length ? user!.id : null, 'authentication');
      return {
        options: {
          challenge, rpId: cfg.rpId,
          timeout: DevPilotService.PASSKEY_CHALLENGE_TTL_MS,
          userVerification: 'required',
          allowCredentials: credentials.map((c) => ({
            id: c.credentialId, type: 'public-key', transports: c.transports ?? undefined,
          })),
        },
      };
    });
  }

  async passkeyLoginVerify(body: Record<string, unknown>, ctx: AuthContext = {}): Promise<AuthHttpResult> {
    const cfg = this.passkeyConfig();
    return runWithSystemContext(async () => {
      const credential = this.credentialBody(body ?? {});
      const credentialId = typeof credential.id === 'string' ? credential.id
        : typeof credential.rawId === 'string' ? credential.rawId : '';
      this.rateLimit(`passkey-login:${ctx.ipAddress ?? 'unknown'}:${credentialId.slice(0, 32)}`);
      const stored = credentialId
        ? await this.store.findPasskeyCredentialByCredentialId(credentialId)
        : undefined;
      if (!stored) fail(401, 'passkey_not_recognized', 'this passkey is not registered');
      const challenge = this.challengeFromCredential(credential);
      const consumed = await this.store.consumePasskeyChallenge(
        challenge, 'authentication', stored!.userId, true, now());
      if (!consumed) {
        fail(400, 'passkey_challenge_invalid', 'challenge is unknown, expired, already used, or bound to another user/purpose');
      }
      let assertion;
      try {
        assertion = verifyAssertion(credential, challenge, {
          credentialId: stored!.credentialId, publicKey: stored!.publicKey,
          algorithm: stored!.publicKeyAlgorithm, counter: stored!.counter,
        }, cfg);
      } catch (err) {
        await this.audit(null, stored!.userId, 'auth.passkey_login_failed', 'passkey', stored!.id, {
          code: err instanceof PasskeyError ? err.code : 'error',
        });
        return this.passkeyFail(err);
      }
      const response = (credential.response ?? {}) as Record<string, unknown>;
      if (typeof response.userHandle === 'string' && response.userHandle) {
        let handle = '';
        try { handle = fromB64url(response.userHandle, 'response.userHandle').toString('utf8'); }
        catch (err) { return this.passkeyFail(err); }
        if (handle !== stored!.userId) fail(401, 'passkey_not_recognized', 'this passkey is not registered');
      }
      // Counter compare-and-swap: a cloned/replayed assertion racing this
      // one loses here even if both passed the counter check above.
      const updated = await this.store.updatePasskeyCredentialUse(
        stored!.id, stored!.counter, assertion!.counter, assertion!.backedUp, now());
      if (!updated) fail(401, 'passkey_counter_replay', 'signature counter did not increase (possible cloned authenticator)');
      const user = await this.store.findUserById(stored!.userId);
      if (!user || user.deletedAt) fail(401, 'passkey_not_recognized', 'this passkey is not registered');
      if (user!.lockedUntil && new Date(user!.lockedUntil).getTime() > Date.now()) {
        await this.recordLogin(user!, user!.email, false, 'account_locked', ctx, false);
        fail(429, 'account_locked', 'account temporarily locked after repeated failed logins');
      }
      await this.audit(null, user!.id, 'auth.passkey_login', 'passkey', stored!.id, {
        deviceType: stored!.deviceType, backedUp: assertion!.backedUp,
      });
      // User verification was required and checked, so the passkey is
      // possession + biometric/PIN: no separate TOTP step (unlike OAuth).
      return this.completeLogin(user!, user!.email, 'passkey', ctx);
    });
  }

  /**
   * GET /auth/me/export (Phase 10): the caller's own personal data as one
   * JSON document. Contract (docs/phase10-web-mobile.md) is a plain
   * authenticated GET — no password re-entry — so the access token is the
   * gate, the export is audit-logged, and every section is scoped to the
   * caller: personal tables by userId, workspace sections by binding each
   * membership's tenant context in turn. Secrets never leave: no password/
   * TOTP/recovery hashes, no session or push tokens, no passkey public keys.
   */
  async exportMyData(user: UserRecord) {
    this.rateLimit(`data-export:${user.id}`);
    const memberships = await this.store.listWorkspacesForUser(user.id);
    const sessions = await this.store.listSessions(user.id);
    const loginEvents = await this.store.listLoginEvents(user.id, 500);
    const passkeys = await this.store.listPasskeyCredentials(user.id);
    const devices = await this.store.listPushDevices(user.id);
    const oauth = await this.store.listOAuthAccounts(user.id);
    const recoveryCodes = await this.store.listRecoveryCodes(user.id);
    const notifications: unknown[] = [];
    const aiConversations: unknown[] = [];
    for (const { workspace } of memberships) {
      const ctx = { workspaceId: workspace.id, userId: user.id };
      const wsNotifications = await runWithTenantContext(ctx,
        () => this.store.listNotifications(user.id, workspace.id, false));
      notifications.push(...wsNotifications.filter((n) => n.userId === user.id));
      const conversations = await runWithTenantContext(ctx,
        () => this.store.listAiConversations(workspace.id, user.id));
      for (const conversation of conversations.filter((c) => c.userId === user.id)) {
        const messages = await runWithTenantContext(ctx,
          () => this.store.listAiMessages(conversation.id));
        aiConversations.push({
          ...conversation,
          messages: messages.map((m) => ({
            id: m.id, role: m.role, content: m.content, createdAt: m.createdAt,
          })),
        });
      }
    }
    enterTenantContext({ userId: user.id });
    const result = {
      format: 'devpilot-data-export', version: 1, exportedAt: now(),
      profile: { ...publicUser(user), lastLoginAt: user.lastLoginAt ?? null },
      memberships: memberships.map(({ workspace, role }) => ({
        workspace: {
          id: workspace.id, name: workspace.name, slug: workspace.slug,
          ownerId: workspace.ownerId, createdAt: workspace.createdAt,
        },
        role,
      })),
      sessions: sessions.map((s) => ({
        id: s.id, userAgent: s.userAgent ?? null, ipAddress: s.ipAddress ?? null,
        createdAt: s.createdAt, lastUsedAt: s.lastUsedAt ?? null, expiresAt: s.expiresAt,
        revokedAt: s.revokedAt, rotatedAt: s.rotatedAt,
      })),
      loginHistory: loginEvents.map((e) => ({
        id: e.id, success: e.success, reason: e.reason, ipAddress: e.ipAddress,
        userAgent: e.userAgent, suspicious: e.suspicious, createdAt: e.createdAt,
      })),
      passkeys: passkeys.map((c) => this.publicPasskey(c)),
      notifications,
      aiConversations,
      devices: devices.map((d) => this.publicPushDevice(d)),
      oauthAccounts: oauth.map((a) => ({
        provider: a.provider, providerAccountId: a.providerAccountId,
        email: a.email, createdAt: a.createdAt, updatedAt: a.updatedAt,
      })),
      security: {
        emailVerified: Boolean(user.emailVerifiedAt),
        emailVerifiedAt: user.emailVerifiedAt ?? null,
        totpEnabled: Boolean(user.totpEnabledAt),
        recoveryCodesRemaining: recoveryCodes.filter((c) => !c.usedAt).length,
      },
      limits: {
        loginHistory: 'most recent 500 events',
        notifications: 'most recent 100 per workspace',
        aiConversations: 'most recent 50 per workspace, 200 messages each',
      },
    };
    await this.audit(null, user.id, 'auth.data_exported', 'user', user.id, {
      memberships: result.memberships.length, sessions: result.sessions.length,
      passkeys: result.passkeys.length, notifications: notifications.length,
      aiConversations: aiConversations.length,
    });
    return result;
  }

  /** CSRF token bound to the refresh session: HMAC over the token hash, so
   *  the server can verify the double-submit header against the cookie
   *  without storing extra state. Rotates together with the refresh token. */
  private csrfFor(refreshToken: string): string {
    return createHmac('sha256', 'devpilot-csrf').update(hashOpaqueToken(refreshToken)).digest('base64url');
  }

  private shapeAuth(
    user: UserRecord,
    issued: { token: string; refreshToken: string; sessionId: string },
    ctx: AuthContext,
    extra: Record<string, unknown> = {},
  ): AuthHttpResult {
    if (ctx.client === 'web') {
      // Web transport: refresh token only in an HttpOnly cookie, CSRF token
      // in a JS-readable cookie + response body (API may be cross-origin, so
      // the web app keeps it in memory and echoes it as x-csrf-token).
      const csrfToken = this.csrfFor(issued.refreshToken);
      return {
        body: {
          user: publicUser(user), token: issued.token, sessionId: issued.sessionId,
          csrfToken, authTransport: 'cookie', ...extra,
        },
        cookies: [
          serializeCookie('devpilot_refresh', issued.refreshToken, { httpOnly: true, maxAgeSeconds: 30 * 24 * 3600, path: '/api/v1/auth' }),
          serializeCookie('devpilot_csrf', csrfToken, { httpOnly: false, maxAgeSeconds: 30 * 24 * 3600, path: '/api/v1/auth' }),
        ],
      };
    }
    return {
      body: {
        user: publicUser(user), token: issued.token, refreshToken: issued.refreshToken,
        sessionId: issued.sessionId, authTransport: 'bearer', ...extra,
      },
      cookies: [],
    };
  }

  /**
   * CSRF bootstrap for the web app after a page reload: the access/CSRF
   * tokens live in memory only, so the client re-derives the CSRF token from
   * its HttpOnly refresh cookie. Safe because the response is only readable
   * by CORS-allowlisted origins and SameSite=Lax keeps the cookie off
   * cross-site fetches; the token alone is useless without the cookie.
   */
  async csrfBootstrap(ctx: AuthContext = {}) {
    return runWithSystemContext(() => this.csrfBootstrapInner(ctx));
  }
  private async csrfBootstrapInner(ctx: AuthContext = {}) {
    const raw = parseCookies(ctx.cookieHeader).devpilot_refresh ?? '';
    if (!raw) fail(401, 'unauthorized', 'no refresh cookie present');
    const session = await this.store.findSessionByTokenHash(hashOpaqueToken(raw));
    if (!session || session.revokedAt || session.rotatedAt
      || new Date(session.expiresAt).getTime() < Date.now()) {
      fail(401, 'invalid_refresh_token', 'refresh token is invalid');
    }
    return { csrfToken: this.csrfFor(raw), sessionId: session!.id };
  }

  clearAuthCookies(): string[] {
    return [
      serializeCookie('devpilot_refresh', '', { httpOnly: true, maxAgeSeconds: 0, path: '/api/v1/auth' }),
      serializeCookie('devpilot_csrf', '', { httpOnly: false, maxAgeSeconds: 0, path: '/api/v1/auth' }),
    ];
  }

  /** Access JWT (15m) + opaque refresh token (30d, hashed at rest, rotated). */
  private async issueTokens(user: UserRecord, familyId: string = randomUUID(), ctx: AuthContext = {}) {
    const refreshToken = newOpaqueToken();
    const session: SessionRecord = {
      id: randomUUID(), userId: user.id, tokenHash: hashOpaqueToken(refreshToken), familyId,
      replacedById: null, rotatedAt: null, revokedAt: null,
      userAgent: ctx.userAgent ?? null, ipAddress: ctx.ipAddress ?? null, lastUsedAt: now(),
      expiresAt: new Date(Date.now() + 30 * 24 * 3600_000).toISOString(), createdAt: now(),
    };
    await this.store.createSession(session);
    return { user: publicUser(user), token: signToken(user.id, user.email), refreshToken, sessionId: session.id };
  }

  async refresh(body: Record<string, unknown>, ctx: AuthContext = {}): Promise<AuthHttpResult> {
    return runWithSystemContext(() => this.refreshInner(body, ctx));
  }
  private async refreshInner(body: Record<string, unknown>, ctx: AuthContext = {}): Promise<AuthHttpResult> {
    const cookies = parseCookies(ctx.cookieHeader);
    const bodyToken = typeof body?.refreshToken === 'string' ? body.refreshToken : '';
    const cookieToken = cookies.devpilot_refresh ?? '';
    const raw = bodyToken || cookieToken;
    if (!raw) fail(400, 'validation', 'refreshToken is required');
    const viaCookie = !bodyToken && Boolean(cookieToken);
    if (viaCookie) {
      // Cookie-authenticated mutation: CSRF double-submit is mandatory.
      const header = ctx.csrfHeader ?? (typeof body?.csrfToken === 'string' ? body.csrfToken : '');
      if (!header || !timingSafeStringEqual(header, this.csrfFor(raw))
        || (cookies.devpilot_csrf && !timingSafeStringEqual(header, cookies.devpilot_csrf))) {
        fail(403, 'csrf_failed', 'missing or invalid CSRF token');
      }
    }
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
    const issued = await this.issueTokens(user!, session!.familyId, {
      ...ctx,
      userAgent: ctx.userAgent ?? session!.userAgent ?? null,
      ipAddress: ctx.ipAddress ?? session!.ipAddress ?? null,
    });
    await this.store.updateSession({ ...session!, rotatedAt: now(), replacedById: issued.sessionId, lastUsedAt: now() });
    // Cookie transport is sticky: a cookie refresh stays cookie-based even
    // without the web client header.
    return this.shapeAuth(user!, issued, viaCookie ? { ...ctx, client: 'web' } : ctx);
  }

  async logout(body: Record<string, unknown>, ctx: AuthContext = {}) {
    return runWithSystemContext(() => this.logoutInner(body, ctx));
  }
  private async logoutInner(body: Record<string, unknown>, ctx: AuthContext = {}) {
    const cookies = parseCookies(ctx.cookieHeader);
    const bodyToken = typeof body?.refreshToken === 'string' ? body.refreshToken : '';
    const cookieToken = cookies.devpilot_refresh ?? '';
    const raw = bodyToken || cookieToken;
    if (!bodyToken && cookieToken) {
      const header = ctx.csrfHeader ?? '';
      if (!header || !timingSafeStringEqual(header, this.csrfFor(raw))) {
        fail(403, 'csrf_failed', 'missing or invalid CSRF token');
      }
    }
    if (raw) {
      const session = await this.store.findSessionByTokenHash(hashOpaqueToken(raw));
      if (session && !session.revokedAt) {
        await this.store.updateSession({ ...session, revokedAt: now() });
        await this.audit(null, session.userId, 'auth.logout', 'session', session.id, {});
      }
    }
    return { loggedOut: true };
  }

  async logoutAll(user: UserRecord) {
    const revoked = await this.store.revokeAllSessions(user.id, now());
    await this.audit(null, user.id, 'auth.logout_all', 'user', user.id, { revoked });
    return { loggedOut: true, revokedSessions: revoked };
  }

  /**
   * Account deletion (Phase 9 close; App Store 5.1.1(v) / Play requirement).
   * DELETE /api/v1/auth/me — only ever deletes the authenticated caller.
   *
   * Policy (documented, enforced here):
   * - Re-authentication: current password required; TOTP/recovery code also
   *   required when MFA is enabled. OAuth-only accounts (no password hash)
   *   must send confirmation: "DELETE" instead (plus MFA when enabled).
   * - Sole-member workspaces are deleted with the account (all tenant data).
   * - Workspaces where the caller is the sole owner but other members exist
   *   BLOCK deletion with 409 account_deletion_blocked_sole_owner naming the
   *   workspaces: transfer ownership or delete the workspace first. (There
   *   is no workspace-delete/transfer endpoint yet — adding an owner member
   *   via members management is the current unblock path.)
   * - If another owner member exists, workspace ownerId transfers to the
   *   earliest-joined other owner automatically.
   * - Remaining memberships are removed. Sessions, push devices, auth
   *   tokens, recovery codes, OAuth links, login history and private AI
   *   conversations are erased; the email is freed for re-registration.
   * - The user row becomes a pseudonymized tombstone (name "Deleted user",
   *   email deleted+<id>@deleted.invalid, password/MFA erased, deletedAt
   *   set) instead of a hard delete, because shared-workspace content
   *   (Task.createdById is onDelete: Restrict), billing records and the
   *   append-only audit log keep a stable actor reference. Audit rows are
   *   retained with the real email scrubbed from metadata. Authored
   *   shared content stays, attributed to the tombstone; tasks are
   *   unassigned and chat/comment display names pseudonymized.
   * - Audit is written BEFORE the deletion executes (global row + one row
   *   per remaining shared workspace so its admins can see the departure).
   * - Immediate effect: access tokens stop working (requireUser rejects
   *   tombstones), refresh sessions are deleted, login is impossible.
   */
  async deleteAccount(user: UserRecord, body: Record<string, unknown>) {
    this.rateLimit(`delete-account:${user.id}`);
    if (user.deletedAt) fail(401, 'unauthorized', 'account already deleted');
    if (user.passwordHash) {
      const password = typeof body?.password === 'string' ? body.password : '';
      if (!password) fail(400, 'validation', 'password is required to delete your account');
      if (!(await verifyPassword(password, user.passwordHash))) {
        fail(401, 'invalid_credentials', 'password confirmation failed');
      }
    } else if (body?.confirmation !== 'DELETE') {
      fail(400, 'validation', 'confirmation "DELETE" is required to delete an OAuth-only account');
    }
    // Whole operation on the system lane: it spans every workspace the user
    // belongs to plus personal tables; no single tenant context applies.
    // Authorization is the re-authentication above + caller-only scope.
    return runWithSystemContext(async () => {
      if (user.totpEnabledAt) {
        const code = typeof body?.mfaCode === 'string' ? body.mfaCode
          : typeof body?.totpCode === 'string' ? body.totpCode
          : typeof body?.code === 'string' ? body.code : '';
        if (!code || !(await this.verifyMfaCode(user, code))) {
          fail(401, 'invalid_mfa_code', 'a valid MFA code is required to delete your account');
        }
      }
      const memberships = await this.store.listWorkspacesForUser(user.id);
      const soleWorkspaceIds: string[] = [];
      const ownershipTransfers: Array<{ workspaceId: string; newOwnerId: string }> = [];
      const sharedWorkspaceIds: string[] = [];
      const blocked: string[] = [];
      for (const { workspace, role } of memberships) {
        const members = await this.store.listMembers(workspace.id);
        if (members.length <= 1) { soleWorkspaceIds.push(workspace.id); continue; }
        sharedWorkspaceIds.push(workspace.id);
        const otherOwners = members
          .filter((m) => m.userId !== user.id && m.role === 'owner')
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        if (workspace.ownerId === user.id) {
          if (otherOwners.length) {
            ownershipTransfers.push({ workspaceId: workspace.id, newOwnerId: otherOwners[0].userId });
          } else {
            blocked.push(workspace.name);
          }
        } else if (role === 'owner' && !otherOwners.length) {
          // Sole owner-role member even though ownerId points elsewhere.
          blocked.push(workspace.name);
        }
      }
      if (blocked.length) {
        fail(409, 'account_deletion_blocked_sole_owner',
          `you are the sole owner of workspace(s) with other members: ${blocked.join(', ')}. ` +
          'Transfer ownership (add another owner) or delete the workspace first, then delete your account.');
      }
      // Audit BEFORE deletion (no email/name in metadata: pseudonymized).
      await this.audit(null, user.id, 'auth.account_deleted', 'user', user.id, {
        deletedWorkspaces: soleWorkspaceIds,
        removedMemberships: sharedWorkspaceIds.length,
        transferredWorkspaces: ownershipTransfers.map((t) => t.workspaceId),
      });
      for (const workspaceId of sharedWorkspaceIds) {
        await this.audit(workspaceId, user.id, 'member.account_deleted', 'user', user.id, {});
      }
      const result = await this.store.deleteAccount(user.id, {
        soleWorkspaceIds,
        ownershipTransfers,
        anonymizedEmail: `deleted+${user.id}@deleted.invalid`,
        originalEmail: user.email.toLowerCase(),
        at: now(),
      });
      return { deleted: true, emailFreed: true, ...result };
    });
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
    const existing = await runWithSystemContext(() => this.store.findUserByEmail(email));
    if (existing && await this.store.findMember(workspaceId, existing.id)) fail(409, 'already_member', 'that user is already a workspace member');
    const token = newOpaqueToken();
    const invitation: InvitationRecord = {
      id: randomUUID(), workspaceId, email, role, status: 'pending',
      tokenHash: hashOpaqueToken(token), invitedById: user.id,
      expiresAt: new Date(Date.now() + 7 * 24 * 3600_000).toISOString(), acceptedAt: null, createdAt: now(),
    };
    await this.store.createInvitation(invitation);
    await this.audit(workspaceId, user.id, 'invitation.create', 'invitation', invitation.id, { email, role });
    // Phase 9 merge: with an email provider configured the invitation is
    // actually emailed and the raw token is not returned. On send failure
    // (or with no provider) the token is returned once to the inviter —
    // the previous explicit behaviour — so the invite is never stuck.
    // Only the token hash is stored either way.
    if (this.email().configured) {
      const workspace = await this.store.findWorkspace(workspaceId);
      const sent = await this.sendTemplatedEmail('invitation', this.emailLocale(body?.locale), email, {
        name: email.split('@')[0], inviterName: user.name,
        workspaceName: workspace?.name ?? workspaceId, role,
        actionUrl: `${this.webBaseUrl()}/invitations/accept?token=${encodeURIComponent(token)}`,
        expiresIn: this.emailLocale(body?.locale) === 'ar' ? '7 أيام' : '7 days',
      }, existing?.id ?? null, 'invitation');
      await this.audit(workspaceId, user.id, 'invitation.email', 'invitation', invitation.id,
        { email, delivery: sent.delivery, provider: sent.provider });
      return {
        invitation: this.publicInvitation(invitation), delivery: sent.delivery, provider: sent.provider,
        ...(sent.delivery === 'failed' ? { inviteToken: token, error: sent.error } : {}),
      };
    }
    return { invitation: this.publicInvitation(invitation), inviteToken: token, delivery: 'returned_once_no_email_provider' };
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

  /** Joining a workspace the user is not a member of yet: token-hash lookup
   *  + membership insert run on the system lane (documented RLS gap). */
  async acceptInvitation(user: UserRecord, body: Record<string, unknown>) {
    return runWithSystemContext(() => this.acceptInvitationInner(user, body));
  }
  private async acceptInvitationInner(user: UserRecord, body: Record<string, unknown>) {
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

  // ------------------------------------------- Phase 9 merge: integrations

  /** Platform-admin gate for the email delivery log (same allowlist and
   *  404-for-non-admins posture as platform-service). */
  private requirePlatformAdmin(user: UserRecord) {
    const allow = (process.env.PLATFORM_ADMIN_EMAILS ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
    if (!allow.includes(user.email.toLowerCase())) fail(404, 'not_found', 'not found');
  }

  /** Delivery log (metadata only: recipient/subject/status, never bodies
   *  or tokens) + provider configuration state. Platform admin only. */
  async emailDeliveries(user: UserRecord, limitRaw?: string) {
    this.requirePlatformAdmin(user);
    const email = this.email();
    const limit = Math.min(200, Math.max(1, Number(limitRaw) || 100));
    return {
      configured: email.configured, provider: email.provider.name, missing: email.missing,
      deliveries: this.emailDeliveryLog.list(limit),
    };
  }

  /** AI provider test-connection (ai-routing): models probe by default,
   *  optional one-token chat probe. ai:manage (owner/admin); non-members
   *  get 404 via requirePermission. The stored key is decrypted server-side
   *  and never returned. */
  async testAiProviderConnection(user: UserRecord, providerId: string, body: Record<string, unknown> = {}) {
    const record = await this.byId(() => this.store.findAiProvider(providerId));
    if (!record) fail(404, 'not_found', 'AI provider not found');
    await this.requirePermission(user.id, record!.workspaceId, 'ai:manage');
    const probe = oneOf(body?.probe, ['models', 'chat'] as const, 'models', 'probe');
    let apiKey: string | null = null;
    if (record!.apiKeyEnc) {
      try { apiKey = decryptApiKey(record!.apiKeyEnc); }
      catch { fail(503, 'ai_key_decrypt_failed', 'Stored AI API key cannot be decrypted (check AI_ENCRYPTION_KEY)'); }
    }
    const result = await testProviderConnection({
      id: record!.id, kind: record!.kind, baseUrl: record!.baseUrl, apiKey,
      models: record!.models, temperature: record!.temperature, maxTokens: record!.maxTokens,
      isActive: record!.isActive, monthlyTokenLimit: record!.monthlyTokenLimit,
    }, { probe });
    await this.audit(record!.workspaceId, user.id, 'ai.provider.test_connection', 'ai_provider', record!.id,
      { kind: record!.kind, probe, ok: result.ok, errorCode: result.errorCode, latencyMs: result.latencyMs });
    return { providerId: record!.id, kind: record!.kind, name: record!.name, ...result };
  }

  /** GitHub App configuration status for a workspace. Members may read it;
   *  without app keys the state is explicit (configured:false + missing
   *  env names) rather than an error, so UIs can render setup guidance. */
  async githubAppStatus(user: UserRecord, workspaceId: string) {
    await this.requirePermission(user.id, workspaceId, 'workspace:read');
    const client = GithubAppClient.fromEnv();
    return {
      configured: client.configured,
      appId: process.env.GITHUB_APP_ID ?? null,
      webhookSecretConfigured: Boolean(process.env.GITHUB_APP_WEBHOOK_SECRET),
      missing: client.configured ? [] : ['GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY'].filter((k) => !process.env[k]),
      // Honest limit: installation->workspace binding needs a schema table
      // (owned by the schema/RLS worker); until then repo listing is
      // owner/admin-only, audited, and optionally env-allowlisted.
      installationBinding: 'not_persisted_yet',
    };
  }

  /** Repositories visible to a GitHub App installation. Owner/admin only
   *  (members:manage), audited. No app keys -> 503 github_app_not_configured.
   *  If GITHUB_APP_ALLOWED_INSTALLATION_IDS is set, only those ids are
   *  accepted (404 otherwise) until installation binding is persisted. */
  async githubAppInstallationRepos(user: UserRecord, workspaceId: string, installationIdRaw: string) {
    await this.requirePermission(user.id, workspaceId, 'members:manage');
    const installationId = Number(installationIdRaw);
    if (!Number.isInteger(installationId) || installationId <= 0) {
      fail(400, 'validation', 'installationId must be a positive integer');
    }
    const allow = (process.env.GITHUB_APP_ALLOWED_INSTALLATION_IDS ?? '')
      .split(',').map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n > 0);
    if (allow.length && !allow.includes(installationId)) fail(404, 'not_found', 'installation not found');
    const client = GithubAppClient.fromEnv();
    try {
      const repositories = await client.listInstallationRepositories(installationId);
      await this.audit(workspaceId, user.id, 'github_app.installation_repos', 'github_installation',
        String(installationId), { count: repositories.length });
      return { installationId, repositories };
    } catch (err) {
      if (err instanceof GithubAppNotConfiguredError) {
        fail(503, 'github_app_not_configured', `GitHub App is not configured (missing: ${err.missing.join(', ')})`);
      }
      if (err instanceof GithubAppError) fail(502, 'github_app_error', err.message.slice(0, 300));
      throw err;
    }
  }

  /** Push test-send for a workspace owner/admin: sends to the caller's own
   *  registered devices only. Without Expo config -> explicit
   *  not_configured (no network call). Raw device tokens never returned;
   *  DeviceNotRegistered tokens are pruned from the caller's devices. */
  async pushTestSend(user: UserRecord, workspaceId: string, body: Record<string, unknown> = {}) {
    await this.requirePermission(user.id, workspaceId, 'members:manage');
    const devices = await this.store.listPushDevices(user.id);
    const sender = ExpoPushSender.fromEnv(process.env, {
      onDeadTokens: async (tokens) => {
        for (const d of devices) if (tokens.includes(d.token)) await this.store.deletePushDevice(user.id, d.id);
      },
    });
    if (!sender.configured) {
      return { status: 'not_configured', configured: false, deviceCount: devices.length,
        detail: 'Set EXPO_ACCESS_TOKEN (or EXPO_PUSH_ENABLED=1 for dev) to enable push sending.' };
    }
    if (!devices.length) return { status: 'no_devices', configured: true, deviceCount: 0 };
    const title = typeof body?.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 120) : 'DevPilot AI';
    const text = typeof body?.body === 'string' && body.body.trim() ? body.body.trim().slice(0, 500)
      : 'Test push from DevPilot AI';
    const result = await sender.send(devices.map((d) => ({
      to: d.token, title, body: text, data: { kind: 'test', workspaceId }, priority: 'high' as const,
    })));
    await this.audit(workspaceId, user.id, 'push.test_send', 'push_device', null,
      { status: result.status, devices: devices.length, deadTokens: result.deadTokens.length });
    return {
      status: result.status, configured: result.configured, deviceCount: devices.length,
      tickets: result.tickets.map((t) => ({ status: t.status, id: t.id, errorCode: t.errorCode, message: t.message })),
      invalidTokenCount: result.invalidTokens.length,
      deadTokenCount: result.deadTokens.length,
      failures: result.failures.map((f) => ({ count: f.tokens.length, error: f.error })),
    };
  }

  /**
   * Knowledge-base document ingest (Phase 9 merge): the existing text path
   * is unchanged; binary/structured uploads are parsed by rag/parsers first
   * (PDF/DOCX via contentBase64, CSV/JSON/code/OpenAPI via content+filename
   * or base64) and the extracted text goes through the same chunk/embed/
   * persist path. Parser warnings are surfaced, never silent. The old 415
   * for PDF becomes acceptance (422 only when no text could be extracted).
   */
  async createAiDocument(user: UserRecord, workspaceId: string, body: Record<string, unknown>) {
    const filename = typeof body?.filename === 'string' && body.filename.trim()
      ? body.filename.trim().slice(0, 300) : null;
    const mimeType = typeof body?.mimeType === 'string' ? body.mimeType.slice(0, 200) : null;
    const content = typeof body?.content === 'string' ? body.content : '';
    const base64 = typeof body?.contentBase64 === 'string' ? body.contentBase64 : null;
    const format = filename ? detectFormat(filename, mimeType) : null;
    const isBinaryUpload = Boolean(base64) || content.startsWith('%PDF')
      || (format !== null && format !== 'txt' && format !== 'markdown' && format !== 'text');
    if (!isBinaryUpload) return this.ai.createDocument(user, workspaceId, body);

    let data: Buffer;
    if (base64) {
      if (base64.length > 7_500_000) fail(413, 'payload_too_large', 'contentBase64 exceeds the 5MB document cap');
      data = Buffer.from(base64, 'base64');
      if (!data.length) fail(400, 'validation', 'contentBase64 did not decode to any bytes');
    } else if (content.startsWith('%PDF')) {
      data = Buffer.from(content, 'latin1');
    } else {
      data = Buffer.from(content, 'utf8');
    }
    let parsed;
    try {
      parsed = parseDocument(
        { filename: filename ?? (content.startsWith('%PDF') ? 'document.pdf' : 'document.txt'), mimeType, data },
        { maxBytes: 5 * 1024 * 1024 },
      );
    } catch (err) {
      if (err instanceof RagParseError) {
        const status = err.code === 'too_large' ? 413 : err.code === 'unsupported_format' ? 415 : 422;
        fail(status, err.code, err.message);
      }
      throw err;
    }
    if (!parsed!.text.trim()) {
      fail(422, 'document_no_text',
        `no extractable text in ${filename ?? 'document'} (warnings: ${parsed!.warnings.join(', ') || 'none'}); scanned/image PDFs need OCR, which is not implemented`);
    }
    const title = typeof body?.title === 'string' && body.title.trim()
      ? body.title.trim() : (parsed!.title ?? filename ?? 'Document');
    const created = await this.ai.createDocument(user, workspaceId, { title, content: parsed!.text.slice(0, 500_000) });
    return {
      ...created,
      format: parsed!.format,
      warnings: [
        ...parsed!.warnings,
        ...(parsed!.text.length > 500_000 ? ['extracted_text_truncated_to_500000_chars'] : []),
      ],
      sections: parsed!.sections.length,
    };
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
    const repo = await this.byId(() => this.store.findRepository(id));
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

  /** Webhook ingestion has no tenant session: system lane; the workspace is
   *  resolved from the signed payload inside. */
  async handleGithubWebhook(rawBody: Buffer, headers: Record<string, string | undefined>) {
    return runWithSystemContext(() => this.handleGithubWebhookInner(rawBody, headers));
  }
  private async handleGithubWebhookInner(rawBody: Buffer, headers: Record<string, string | undefined>) {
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
    return runWithSystemContext(() => this.handleGitlabWebhookInner(rawBody, headers));
  }
  private async handleGitlabWebhookInner(rawBody: Buffer, headers: Record<string, string | undefined>) {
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

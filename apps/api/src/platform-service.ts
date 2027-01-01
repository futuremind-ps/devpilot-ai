import { randomUUID } from 'node:crypto';
import { parseAdminEmails } from './env';
import { enterTenantContext, runWithSystemContext, runWithTenantContext } from './prisma-store';
import { errorMetrics, logJson, type MaintenanceState } from './hardening';
import { queueFromEnv } from './queues/worker';
import type {
  FeatureFlagRecord, Store, SupportTicketPriority, SupportTicketRecord,
  SupportTicketStatus, UserRecord,
} from './store';

/**
 * Phase 8 platform / Super Admin.
 *
 * Access model: a valid user JWT whose email is on the PLATFORM_ADMIN_EMAILS
 * allowlist (comma-separated env). Authenticated non-allowlisted users get
 * 404 — the admin surface does not disclose its existence, consistent with
 * tenant isolation. Unauthenticated requests get the usual 401 from
 * requireUser before this check. Empty allowlist = admin surface disabled.
 *
 * Every mutating admin action writes an audit row (workspaceId=null,
 * action "admin.*"); reads of the workspace list/summary are audited too
 * because they cross tenant boundaries (metadata only, never content).
 */

export const MAINTENANCE_FLAG_KEY = 'maintenance_mode';
const FLAG_KEY_RE = /^[a-z][a-z0-9_.-]{1,79}$/;

type Fail = (status: number, code: string, message: string) => never;
type Audit = (
  workspaceId: string | null, actorId: string | null, action: string,
  entityType: string, entityId: string | null, metadata?: Record<string, unknown>,
) => Promise<void>;

const now = () => new Date().toISOString();

export class PlatformService {
  private maintenanceCache: { state: MaintenanceState; expiresAt: number } | null = null;

  constructor(
    private readonly store: Store,
    private readonly fail: Fail,
    private readonly audit: Audit,
  ) {}

  /** Throws 404 for authenticated users who are not platform admins. */
  requirePlatformAdmin(user: UserRecord): void {
    const allowlist = parseAdminEmails(process.env.PLATFORM_ADMIN_EMAILS);
    if (!allowlist.includes(user.email.toLowerCase())) {
      this.fail(404, 'not_found', 'route not found');
    }
  }

  // ------------------------------------------------------------- maintenance

  /**
   * Maintenance state for the hardening gate. Cached briefly (default 5s,
   * MAINTENANCE_CACHE_MS) so the gate does not query the DB per request;
   * admin toggles update the cache immediately in this process. Other
   * replicas converge within the cache TTL. Read failures are cached as
   * "off" for the TTL and rethrown only via the log — the gate fails open.
   */
  async maintenanceState(): Promise<MaintenanceState> {
    const ttl = Number(process.env.MAINTENANCE_CACHE_MS ?? 5000);
    if (this.maintenanceCache && this.maintenanceCache.expiresAt > Date.now()) {
      return this.maintenanceCache.state;
    }
    let state: MaintenanceState = { enabled: false, message: '' };
    try {
      // Phase 10: explicit narrow system lane. The hardening middleware
      // calls this pre-auth on (almost) every request, so there is no
      // tenant/user context to bind; the row is the single global
      // maintenance flag (workspaceId=null, bypass-only under RLS) and
      // only its enabled/message are read. Without this lane, strict
      // RLS_REQUIRE_CONTEXT would deny the read and maintenance mode
      // would silently read as "off" exactly when an operator enables it.
      const flag = await runWithSystemContext(() => this.store.getFeatureFlag(MAINTENANCE_FLAG_KEY));
      if (flag) state = { enabled: flag.enabled, message: flag.description };
    } catch (err) {
      logJson('warn', {
        msg: 'maintenance_state_read_failed',
        error: err instanceof Error ? err.message : String(err),
      });
    }
    this.maintenanceCache = { state, expiresAt: Date.now() + (Number.isFinite(ttl) && ttl >= 0 ? ttl : 5000) };
    return state;
  }

  private setMaintenanceCache(state: MaintenanceState): void {
    const ttl = Number(process.env.MAINTENANCE_CACHE_MS ?? 5000);
    this.maintenanceCache = { state, expiresAt: Date.now() + (Number.isFinite(ttl) && ttl >= 0 ? ttl : 5000) };
  }

  async getMaintenance(user: UserRecord) {
    this.requirePlatformAdmin(user);
    const state = await this.maintenanceState();
    return { maintenance: state };
  }

  async setMaintenance(user: UserRecord, body: Record<string, unknown>) {
    this.requirePlatformAdmin(user);
    if (typeof body?.enabled !== 'boolean') {
      this.fail(400, 'validation', 'enabled (boolean) is required');
    }
    const enabled = body.enabled as boolean;
    const message = typeof body?.message === 'string' ? body.message.slice(0, 500) : '';
    const flag = await this.store.upsertFeatureFlag({
      key: MAINTENANCE_FLAG_KEY, enabled, description: message,
      createdAt: now(), updatedAt: now(),
    });
    this.setMaintenanceCache({ enabled: flag.enabled, message: flag.description });
    await this.audit(null, user.id, enabled ? 'admin.maintenance.enable' : 'admin.maintenance.disable',
      'feature_flag', MAINTENANCE_FLAG_KEY, { message });
    return { maintenance: { enabled: flag.enabled, message: flag.description } };
  }

  // ------------------------------------------------------------ feature flags

  async listFeatureFlags(user: UserRecord) {
    this.requirePlatformAdmin(user);
    return { featureFlags: await this.store.listFeatureFlags() };
  }

  async upsertFeatureFlag(user: UserRecord, key: string, body: Record<string, unknown>) {
    this.requirePlatformAdmin(user);
    if (!FLAG_KEY_RE.test(key)) {
      this.fail(400, 'validation', 'flag key must match ^[a-z][a-z0-9_.-]{1,79}$');
    }
    if (typeof body?.enabled !== 'boolean') {
      this.fail(400, 'validation', 'enabled (boolean) is required');
    }
    const existing = await this.store.getFeatureFlag(key);
    const description = typeof body?.description === 'string'
      ? body.description.slice(0, 500)
      : existing?.description ?? '';
    const flag: FeatureFlagRecord = await this.store.upsertFeatureFlag({
      key, enabled: body.enabled as boolean, description,
      createdAt: existing?.createdAt ?? now(), updatedAt: now(),
    });
    if (key === MAINTENANCE_FLAG_KEY) {
      this.setMaintenanceCache({ enabled: flag.enabled, message: flag.description });
    }
    await this.audit(null, user.id, 'admin.feature_flag.upsert', 'feature_flag', key,
      { enabled: flag.enabled, description: flag.description });
    return { featureFlag: flag };
  }

  async deleteFeatureFlag(user: UserRecord, key: string) {
    this.requirePlatformAdmin(user);
    if (!FLAG_KEY_RE.test(key)) {
      this.fail(400, 'validation', 'flag key must match ^[a-z][a-z0-9_.-]{1,79}$');
    }
    if (!(await this.store.deleteFeatureFlag(key))) {
      this.fail(404, 'not_found', 'feature flag not found');
    }
    if (key === MAINTENANCE_FLAG_KEY) this.setMaintenanceCache({ enabled: false, message: '' });
    await this.audit(null, user.id, 'admin.feature_flag.delete', 'feature_flag', key, {});
    return { deleted: true, key };
  }

  // --------------------------------------------------------------- reporting

  /**
   * Metadata-only workspace list across tenants: id/name/slug/plan/member
   * and project counts/created date. No tenant content (projects, tasks,
   * messages, CRM, billing detail) is exposed here. `plan` is the billing
   * subscription plan slug when a subscription exists, else the workspace
   * plan tier (Postgres) or "free" (in-memory default).
   */
  async listWorkspaces(user: UserRecord, limitRaw?: string, offsetRaw?: string) {
    this.requirePlatformAdmin(user);
    const limit = Math.min(100, Math.max(1, Number(limitRaw ?? 50) || 50));
    const offset = Math.max(0, Number(offsetRaw ?? 0) || 0);
    const { rows, total } = await this.store.platformWorkspaces(limit, offset);
    const workspaces = await Promise.all(rows.map(async (row) => {
      let plan: string | null = row.planTier;
      try {
        const subscriptions = await this.store.listBusinessEntities('subscription', row.id);
        const current = subscriptions
          .filter((s) => s.status !== 'cancelled')
          .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
        if (current && typeof current.planId === 'string') {
          const planRow = await this.store.getBusinessEntity('plan', current.planId);
          if (planRow && typeof planRow.slug === 'string') plan = planRow.slug;
        }
      } catch { /* plan lookup is best-effort metadata */ }
      return {
        id: row.id, name: row.name, slug: row.slug, plan: plan ?? 'free',
        memberCount: row.memberCount, projectCount: row.projectCount,
        createdAt: row.createdAt,
      };
    }));
    await this.audit(null, user.id, 'admin.workspaces.list', 'workspace', null,
      { limit, offset, returned: workspaces.length, total });
    return { workspaces, total, limit, offset };
  }

  async summary(user: UserRecord) {
    this.requirePlatformAdmin(user);
    const [counts, flags, maintenance] = await Promise.all([
      this.store.platformCounts(),
      this.store.listFeatureFlags(),
      this.maintenanceState(),
    ]);
    await this.audit(null, user.id, 'admin.summary.read', 'platform', null, {});
    return {
      summary: {
        store: this.store.kind,
        counts: {
          workspaces: counts.workspaces, users: counts.users, projects: counts.projects,
        },
        jobs: {
          monitors: { total: counts.monitors, enabled: counts.monitorsEnabled },
          automations: { total: counts.automations, active: counts.automationsActive },
        },
        featureFlags: { total: flags.length, enabled: flags.filter((f) => f.enabled).length },
        maintenance,
        errors: errorMetrics.snapshot(),
        uptimeSeconds: Math.round(process.uptime()),
        timestamp: now(),
      },
    };
  }

  async listAudit(user: UserRecord, limitRaw?: string) {
    this.requirePlatformAdmin(user);
    const limit = Math.min(200, Math.max(1, Number(limitRaw ?? 50) || 50));
    return { audit: await this.store.listAdminAudit(limit) };
  }

  // ------------------------------------------------- support tickets (W8)
  // Contract: docs/phase10-web-mobile.md (admin tickets/system). Admin
  // reads/updates run on the platform system lane (controller wraps) and
  // are audited; non-allowlisted users get 404 from requirePlatformAdmin.

  private ticketShape(t: SupportTicketRecord, requesterEmail: string | null) {
    return {
      id: t.id, subject: t.subject, body: t.body, status: t.status,
      priority: t.priority, category: t.category, source: t.source, tags: t.tags,
      requesterId: t.requesterId, requesterEmail, assigneeId: t.assigneeId,
      workspaceId: t.workspaceId, firstResponseAt: t.firstResponseAt,
      lastReplyAt: t.lastReplyAt, slaDueAt: t.slaDueAt, resolvedAt: t.resolvedAt,
      closedAt: t.closedAt, createdAt: t.createdAt, updatedAt: t.updatedAt,
    };
  }

  /** Authenticated member opens a ticket in a workspace they belong to
   *  (any role, incl. viewer/client — support is not a write on tenant
   *  content). Non-members get 404, consistent with tenant isolation. */
  async createSupportTicket(user: UserRecord, body: Record<string, unknown>) {
    const workspaceId = typeof body?.workspaceId === 'string' ? body.workspaceId : '';
    const subject = typeof body?.subject === 'string' ? body.subject.trim() : '';
    const text = typeof body?.body === 'string' ? body.body.trim() : '';
    if (!workspaceId || !subject || subject.length > 200) {
      this.fail(400, 'validation', 'workspaceId and subject (max 200 chars) are required');
    }
    if (!text || text.length > 10_000) {
      this.fail(400, 'validation', 'body is required (max 10000 chars)');
    }
    const priorities: SupportTicketPriority[] = ['low', 'medium', 'high', 'urgent'];
    const priority = body?.priority === undefined ? 'medium'
      : priorities.includes(body.priority as SupportTicketPriority)
        ? body.priority as SupportTicketPriority
        : this.fail(400, 'validation', `priority must be one of: ${priorities.join(', ')}`);
    const category = typeof body?.category === 'string' && body.category.trim()
      ? body.category.trim().slice(0, 60) : null;
    const member = await runWithTenantContext({ userId: user.id },
      () => this.store.findMember(workspaceId, user.id));
    if (!member) this.fail(404, 'not_found', 'workspace not found');
    enterTenantContext({ workspaceId, userId: user.id });
    const ts = now();
    const ticket: SupportTicketRecord = {
      id: randomUUID(), workspaceId, requesterId: user.id, assigneeId: null,
      subject, body: text, status: 'open', priority: priority as SupportTicketPriority,
      category, source: 'web', tags: [], firstResponseAt: null, lastReplyAt: null,
      slaDueAt: null, resolvedAt: null, closedAt: null, createdAt: ts, updatedAt: ts,
    };
    await this.store.createSupportTicket(ticket);
    await this.audit(workspaceId, user.id, 'support.ticket.create', 'support_ticket',
      ticket.id, { subject, priority: ticket.priority, category });
    return { ticket: this.ticketShape(ticket, user.email) };
  }

  /** The caller's own tickets across workspaces (requester-filtered; the
   *  system lane is narrow here because RLS scopes ticket rows per
   *  workspace and this list spans the caller's own memberships only). */
  async listOwnSupportTickets(user: UserRecord) {
    const tickets = await runWithSystemContext(
      () => this.store.listSupportTickets({ requesterId: user.id, limit: 100 }));
    return { tickets: tickets.map((t) => this.ticketShape(t, user.email)) };
  }

  async listAdminTickets(user: UserRecord, statusRaw?: string, limitRaw?: string) {
    this.requirePlatformAdmin(user);
    const statuses: SupportTicketStatus[] = ['open', 'in_progress', 'waiting', 'resolved', 'closed'];
    const status = statusRaw === undefined || statusRaw === '' ? undefined
      : statuses.includes(statusRaw as SupportTicketStatus)
        ? statusRaw as SupportTicketStatus
        : this.fail(400, 'validation', `status must be one of: ${statuses.join(', ')}`);
    const limit = Math.min(200, Math.max(1, Number(limitRaw ?? 100) || 100));
    const tickets = await this.store.listSupportTickets({
      status: status as SupportTicketStatus | undefined, limit,
    });
    const shaped = await Promise.all(tickets.map(async (t) => {
      const requester = await this.store.findUserById(t.requesterId).catch(() => undefined);
      return this.ticketShape(t, requester?.email ?? null);
    }));
    await this.audit(null, user.id, 'admin.tickets.list', 'support_ticket', null,
      { status: status ?? null, returned: shaped.length });
    return { tickets: shaped };
  }

  async updateAdminTicket(user: UserRecord, ticketId: string, body: Record<string, unknown>) {
    this.requirePlatformAdmin(user);
    const ticket = await this.store.findSupportTicket(ticketId);
    if (!ticket) this.fail(404, 'not_found', 'ticket not found');
    const next: SupportTicketRecord = { ...ticket!, updatedAt: now() };
    const statuses: SupportTicketStatus[] = ['open', 'in_progress', 'waiting', 'resolved', 'closed'];
    if (body?.status !== undefined) {
      if (!statuses.includes(body.status as SupportTicketStatus)) {
        this.fail(400, 'validation', `status must be one of: ${statuses.join(', ')}`);
      }
      next.status = body.status as SupportTicketStatus;
      if (next.status === 'resolved' && !next.resolvedAt) next.resolvedAt = next.updatedAt;
      if (next.status === 'closed') {
        next.closedAt = next.updatedAt;
        if (!next.resolvedAt) next.resolvedAt = next.updatedAt;
      }
      if (next.status === 'open' || next.status === 'in_progress' || next.status === 'waiting') {
        next.closedAt = null;
        next.resolvedAt = null;
      }
    }
    const priorities: SupportTicketPriority[] = ['low', 'medium', 'high', 'urgent'];
    if (body?.priority !== undefined) {
      if (!priorities.includes(body.priority as SupportTicketPriority)) {
        this.fail(400, 'validation', `priority must be one of: ${priorities.join(', ')}`);
      }
      next.priority = body.priority as SupportTicketPriority;
    }
    if (body?.assigneeId !== undefined) {
      if (body.assigneeId === null || body.assigneeId === '') next.assigneeId = null;
      else if (typeof body.assigneeId === 'string') {
        const assignee = await this.store.findUserById(body.assigneeId).catch(() => undefined);
        if (!assignee) this.fail(400, 'validation', 'assigneeId does not match a registered user');
        next.assigneeId = body.assigneeId;
      } else this.fail(400, 'validation', 'assigneeId must be a user id or null');
    }
    if (typeof body?.category === 'string') next.category = body.category.trim().slice(0, 60) || null;
    await this.store.updateSupportTicket(next);
    await this.audit(null, user.id, 'admin.ticket.update', 'support_ticket', ticketId, {
      from: ticket!.status, to: next.status, priority: next.priority,
      assigneeId: next.assigneeId, workspaceId: next.workspaceId,
    });
    const requester = await this.store.findUserById(next.requesterId).catch(() => undefined);
    return { ticket: this.ticketShape(next, requester?.email ?? null) };
  }

  // ------------------------------------------------------- system (W8)
  /** GET /admin/system contract (W3 UI): health/store/version/uptime,
   *  queues, backup. Fields that are not actually measured are reported
   *  as such ('not_reported', nulls, empty queues + queueStatus) — never
   *  invented numbers. */
  async system(user: UserRecord) {
    this.requirePlatformAdmin(user);
    const maintenance = await this.maintenanceState();
    const redisConfigured = Boolean(process.env.REDIS_URL);
    const isProduction = process.env.NODE_ENV === 'production';
    let queues: Array<{ name: string; waiting: number; active: number; failed: number; completed: number }> = [];
    let queueStatus: string;
    let queueBackend: string | null = null;
    if (redisConfigured) {
      const queue = queueFromEnv(process.env);
      queueBackend = queue.backend;
      try {
        const stats = await Promise.race([
          queue.stats(),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('queue_stats_timeout')), 2000)),
        ]);
        queues = [{
          name: 'jobs (all types)',
          waiting: stats.waiting + stats.delayed,
          active: stats.active,
          failed: stats.dead,
          completed: stats.counters.completed,
        }];
        queueStatus = 'ok';
      } catch (err) {
        queueStatus = `unavailable: ${err instanceof Error ? err.message : String(err)}`.slice(0, 200);
      } finally {
        await queue.close().catch(() => undefined);
      }
    } else {
      // In-memory queue is dev/test only and per-process: reporting its
      // (empty, API-local) numbers as platform queue depth would be fake.
      queueStatus = isProduction
        ? 'not_configured: REDIS_URL is required in production for queues/worker'
        : 'not_configured: in-memory queue (dev/test only, per-process)';
      queueBackend = 'in-memory (dev/test only)';
    }
    const backupLast = process.env.BACKUP_LAST_AT || null;
    const backupNext = process.env.BACKUP_NEXT_AT || null;
    await this.audit(null, user.id, 'admin.system.read', 'platform', null, {});
    return {
      system: {
        health: isProduction && !redisConfigured ? 'degraded' : 'ok',
        store: this.store.kind,
        version: process.env.APP_VERSION || '0.1.0',
        uptimeSeconds: Math.round(process.uptime()),
        queues,
        queueStatus,
        queueBackend,
        redisConfigured,
        backup: {
          status: process.env.BACKUP_STATUS || 'not_reported',
          lastBackupAt: backupLast,
          nextBackupAt: backupNext,
        },
        maintenance,
        errors: errorMetrics.snapshot(),
        observability: {
          metricsTokenConfigured: Boolean(process.env.METRICS_TOKEN),
          sentryConfigured: Boolean(process.env.SENTRY_DSN),
          otelConfigured: Boolean(process.env.OTEL_EXPORTER_OTLP_ENDPOINT),
        },
        timestamp: now(),
      },
    };
  }
}

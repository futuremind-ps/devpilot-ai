import { parseAdminEmails } from './env';
import { errorMetrics, logJson, type MaintenanceState } from './hardening';
import type { FeatureFlagRecord, Store, UserRecord } from './store';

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
      const flag = await this.store.getFeatureFlag(MAINTENANCE_FLAG_KEY);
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
}

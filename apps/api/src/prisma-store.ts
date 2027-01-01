import { AsyncLocalStorage } from 'node:async_hooks';
import { PrismaClient } from '@prisma/client';
import type { AiCodeReview, AiConversation, AiDocument, AiFeatureModels, AiMessage, AiProjectDraft, AiProviderKind, AppNotification, CiStatus, CodeReviewFinding, FindingSeverity, Integration, Label, Milestone, MilestoneStatus, NotificationType, Project, ProjectPlan, ProjectStatus, RepoBranch, RepoCheckRun, RepoCommit, RepoIssue, RepoProvider, RepoPullRequest, RepoRelease, Repository, SecurityFinding, SecurityScan, ApiMonitor, Incident, MonitorCheck, Sprint, SprintStatus, Task, TaskComment, TaskDependency, TaskPriority, TaskStatus, WorkspaceRole } from '@devpilot/shared';
import { rlsRequireContext } from './env';
import type { AuthDeliveryRecord, AuthTokenPurpose, AuthTokenRecord, BusinessEntityKind, BusinessRecord, AiChunkRecord, AiProviderRecord, AiUsageRecord, AuditRecord, DeleteAccountPlan, DeleteAccountResult, FeatureFlagRecord, InvitationRecord, LoginEventRecord, MemberRecord, OAuthAccountRecord, OAuthProviderName, PasskeyChallengeRecord, PasskeyCredentialRecord, PasskeyPurpose, PlatformCounts, PushDeviceRecord, RecoveryCodeRecord, SessionRecord, Store, StoredFileRecord, SupportTicketRecord, SupportTicketStatus, UserRecord, WebhookEventRecord, WorkspaceRecord, DatabaseRoleCheck,
  // Phase 10 (W7): GitHub installation mapping + chunk embeddings.
  GithubInstallationRecord, RepositoryRecord, ChunkEmbeddingRecord,
  ChunkAnnHit, ChunkEmbeddingBackend } from './store';
import {
  buildAnnSearchSql, buildChunkEmbeddingUpsertSql, vectorLiteral, PGVECTOR_PROBE_SQL,
} from './rag/pgvector';

const roleToDb = (r: WorkspaceRole) => r.toUpperCase() as 'OWNER' | 'ADMIN' | 'MEMBER' | 'VIEWER' | 'CLIENT';
const roleFromDb = (r: string) => r.toLowerCase() as WorkspaceRole;
const projectStatusToDb = (s: ProjectStatus) => s.toUpperCase() as 'ACTIVE' | 'ON_HOLD' | 'COMPLETED' | 'ARCHIVED';
const projectStatusFromDb = (s: string) => s.toLowerCase() as ProjectStatus;
const taskStatusToDb = (s: TaskStatus) => s.toUpperCase() as 'TODO' | 'IN_PROGRESS' | 'IN_REVIEW' | 'DONE';
const taskStatusFromDb = (s: string) => s.toLowerCase() as TaskStatus;
const priorityToDb = (p: TaskPriority) => (p === 'critical' ? 'URGENT' : p.toUpperCase()) as 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';
const priorityFromDb = (p: string) => (p === 'URGENT' ? 'critical' : p.toLowerCase()) as TaskPriority;
const iso = (d: Date) => d.toISOString();
const isoOrNull = (d: Date | null) => (d ? d.toISOString() : null);

/**
 * Row-Level Security tenant context (Phase 9, migration
 * 20270101021000_phase9_rls, docs/phase9-rls.md).
 *
 * Policies are default-deny and read three transaction-local settings:
 * app.workspace_id / app.user_id / app.bypass_rls. Every Prisma model
 * operation below runs inside a transaction that first binds those settings
 * (set_config(..., is_local=true)), so a pooled connection can never leak a
 * previous request's tenant into the next one.
 *
 * Context resolution, in order:
 *  1. Explicit AsyncLocalStorage context from runWithTenantContext() /
 *     runWithSystemContext(). The service should bind this per request right
 *     after its membership check; that is the intended end state.
 *  2. Auto-bound from the operation arguments when they carry a string
 *     workspaceId and/or userId (where/data/create, incl. compound-unique
 *     objects). This makes list/create paths tenant-bound today without any
 *     service change. Models whose policy needs BOTH ids (Notification,
 *     AiConversation) only auto-bind when both are present (Notification
 *     insert needs only workspaceId); otherwise they fall through.
 *  3. Unbound fallback for operations with no tenant context and no
 *     auto-bindable ids. Phase 10 closed the documented by-id lanes: every
 *     initial by-id discovery lookup in the main + ai/business/collab/
 *     security services now runs on the explicit system lane and is gated
 *     immediately after (404 for non-members), the public status page and
 *     monitor/automation sweeps rebind to the discovered tenant, and the
 *     maintenance flag read is an explicit narrow system lane (see
 *     docs/phase10-refactor-rls.md for the lane inventory). The fallback
 *     therefore only fires on a programming error: it is default-deny
 *     whenever rlsRequireContext() holds — always in production (opting
 *     out with RLS_REQUIRE_CONTEXT=0 is a boot error), or with
 *     RLS_REQUIRE_CONTEXT=1 elsewhere. Only non-production without the
 *     flag keeps the transitional bypass fallback for local dev.
 *
 * RLS only bites when the API connects as the non-owner `devpilot_app`
 * role; as owner/superuser/BYPASSRLS Postgres bypasses policies. Phase 10
 * checks the connecting role at startup (checkDatabaseRole, wired in
 * create-app.ts): production refuses to boot on an unsafe role.
 */
export interface TenantContext {
  workspaceId?: string;
  userId?: string;
  /** Trusted system operation with no tenant (see above). */
  bypass?: boolean;
}
const tenantContext = new AsyncLocalStorage<TenantContext>();
export function runWithTenantContext<T>(ctx: TenantContext, fn: () => Promise<T>): Promise<T> {
  // The async wrapper matters: Prisma promises are lazy and only execute
  // when awaited. `tenantContext.run(ctx, fn)` where fn returns a bare
  // PrismaPromise would execute the query at the caller's await — outside
  // this scope (found via the comment author-name lookup returning empty
  // on Postgres). Awaiting inside the scope pins execution to it.
  return tenantContext.run(ctx, async () => fn());
}
export function runWithSystemContext<T>(fn: () => Promise<T>): Promise<T> {
  return tenantContext.run({ bypass: true }, async () => fn());
}
export function getTenantContext(): TenantContext | undefined {
  return tenantContext.getStore();
}
/**
 * Phase 10 fix (found by strict-mode verification on real Postgres):
 * AsyncLocalStorage.enterWith() inside an awaited helper does NOT
 * propagate back to the caller's continuation — the caller's async
 * context snapshot is restored when the helper returns. The Phase 9
 * gate therefore bound { workspaceId, userId } only inside
 * requirePermission itself; post-gate by-id operations in the caller
 * silently ran unbound (transitional bypass fallback hid this; strict
 * mode exposed it as empty/denied reads, e.g. comment lists).
 *
 * The fix is a request-scoped MUTABLE context object: create-app.ts
 * wraps every HTTP request in runWithRequestContext(), and
 * enterTenantContext() mutates that object, so a binding made by any
 * nested helper is visible to every later operation in the request.
 * Nested runWith*Context() scopes still create their own object and
 * restore the request object afterwards. Outside a request scope
 * (direct service calls in tests) enterTenantContext falls back to
 * enterWith with its documented propagation limits; sweeps/webhooks
 * bind explicit scoped contexts instead.
 */
export function runWithRequestContext<T>(fn: () => Promise<T>): Promise<T> {
  return tenantContext.run({}, fn);
}
/**
 * Bind the context for the remainder of the current request scope.
 * Used by the service gate: requireUser binds { userId }, then
 * requirePermission — after the membership check passes — rebinds
 * { workspaceId, userId } so every subsequent store operation in the
 * request (including by-id find/update/delete and sub-service calls that
 * share the gate) runs tenant-bound under RLS. Mutates the request
 * context object (see runWithRequestContext); each HTTP request has its
 * own object, so bindings cannot leak into another request.
 */
export function enterTenantContext(ctx: TenantContext): void {
  const current = tenantContext.getStore();
  if (!current) {
    tenantContext.enterWith({ ...ctx });
    return;
  }
  delete current.workspaceId;
  delete current.userId;
  delete current.bypass;
  Object.assign(current, ctx);
}

/** Pure decision behind checkDatabaseRole (unit-tested without a database). */
export function evaluateDatabaseRole(input: {
  role: string; isSuperuser: boolean; bypassRls: boolean; ownedTables: number;
}): DatabaseRoleCheck {
  const reasons: string[] = [];
  if (input.isSuperuser) reasons.push(`role "${input.role}" is a superuser (RLS never applies)`);
  if (input.bypassRls) reasons.push(`role "${input.role}" has BYPASSRLS (RLS never applies)`);
  if (input.ownedTables > 0) {
    reasons.push(`role "${input.role}" owns ${input.ownedTables} public table(s) (table owners bypass RLS unless FORCE, and can alter/drop policies)`);
  }
  return { ...input, safe: reasons.length === 0, reasons };
}

type ResolvedContext = { workspaceId: string; userId: string; bypass: boolean };
const BYPASS: ResolvedContext = { workspaceId: '', userId: '', bypass: true };
const DENY: ResolvedContext = { workspaceId: '', userId: '', bypass: false };

function extractIds(args: unknown): { workspaceId?: string; userId?: string } {
  const out: { workspaceId?: string; userId?: string } = {};
  if (!args || typeof args !== 'object') return out;
  const a = args as Record<string, unknown>;
  const scan = (obj: unknown) => {
    if (!obj || typeof obj !== 'object') return;
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (k === 'workspaceId' && typeof v === 'string' && v) out.workspaceId ??= v;
      else if (k === 'userId' && typeof v === 'string' && v) out.userId ??= v;
      // Compound-unique where objects, e.g. { workspaceId_userId: {...} }.
      else if ((k.includes('workspaceId') || k.includes('userId')) && v && typeof v === 'object') scan(v);
    }
  };
  scan(a.where); scan(a.data); scan(a.create);
  return out;
}

function resolveContext(model: string | undefined, operation: string, args: unknown): ResolvedContext {
  const explicit = tenantContext.getStore();
  // An empty request-scope object means "not bound yet" (pre-auth), not
  // an explicit deny: fall through to auto-bind / the unbound fallback.
  if (explicit && (explicit.workspaceId || explicit.userId || explicit.bypass)) {
    return { workspaceId: explicit.workspaceId ?? '', userId: explicit.userId ?? '', bypass: explicit.bypass === true };
  }
  // PushDevice upsert transfers ownership of an existing token row to the
  // new user; binding userId=new owner would hide the old row and break
  // the transfer (unique-token conflict). System lane, documented.
  if (model === 'PushDevice' && operation === 'upsert') return BYPASS;
  const ids = extractIds(args);
  const needsBoth = model === 'AiConversation' || (model === 'Notification' && operation !== 'create' && operation !== 'createMany');
  if ((ids.workspaceId || ids.userId) && (!needsBoth || (ids.workspaceId && ids.userId))) {
    return { workspaceId: ids.workspaceId ?? '', userId: ids.userId ?? '', bypass: false };
  }
  return rlsRequireContext() ? DENY : BYPASS;
}

/**
 * PostgreSQL repository via Prisma (packages/database/prisma/schema.prisma).
 * Selected when DATABASE_URL is set. Every tenant-scoped read is filtered by
 * workspaceId; membership/RBAC checks happen in the service before this layer.
 * RLS context binding: see TenantContext above.
 */
export class PrismaStore implements Store {
  readonly kind = 'postgres-prisma';
  private readonly base: PrismaClient;
  private readonly db: ReturnType<PrismaStore['extendWithRls']>;
  constructor(databaseUrl?: string) {
    this.base = new PrismaClient(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined);
    this.db = this.extendWithRls(this.base);
  }
  async disconnect() { await this.base.$disconnect(); }

  private extendWithRls(base: PrismaClient) {
    return base.$extends({
      query: {
        $allModels: {
          async $allOperations({ model, operation, args, query }) {
            const ctx = resolveContext(model, operation, args);
            const [, result] = await base.$transaction([
              base.$executeRaw`SELECT set_config('app.workspace_id', ${ctx.workspaceId}, true), set_config('app.user_id', ${ctx.userId}, true), set_config('app.bypass_rls', ${ctx.bypass ? 'on' : 'off'}, true)`,
              query(args),
            ]);
            return result;
          },
        },
      },
    });
  }

  /**
   * Multi-statement unit of work on the UNEXTENDED client with the RLS
   * settings bound once for the whole transaction. The per-operation
   * extension must not be used inside an outer transaction: wrapping each
   * operation in its own transaction would silently break atomicity
   * (verified experimentally, see docs/phase9-rls.md).
   */
  private async inContext<T>(extracted: TenantContext, fn: (tx: PrismaClient) => Promise<T>): Promise<T> {
    // An explicit extracted bypass (account deletion) is a trusted system
    // unit of work; without it, RLS_REQUIRE_CONTEXT=1 would deny the tx.
    const ctx = !tenantContext.getStore() && extracted.bypass ? BYPASS : resolveContext(undefined, 'transaction', {
      data: { workspaceId: extracted.workspaceId, userId: extracted.userId },
    });
    // resolveContext() above already prefers an explicit ALS context; the
    // extracted ids only apply when no ALS context is bound.
    return this.base.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.workspace_id', ${ctx.workspaceId}, true), set_config('app.user_id', ${ctx.userId}, true), set_config('app.bypass_rls', ${ctx.bypass ? 'on' : 'off'}, true)`;
      // tx is a transaction client; its model delegates match PrismaClient's.
      return fn(tx as unknown as PrismaClient);
    });
  }

  async createUser(u: UserRecord) {
    await this.db.user.create({ data: { id: u.id, email: u.email, name: u.name, passwordHash: u.passwordHash || null, emailVerifiedAt: u.emailVerifiedAt ? new Date(u.emailVerifiedAt) : null, createdAt: new Date(u.createdAt) } });
  }
  private mapUser(u: { id: string; email: string; name: string; passwordHash: string | null; createdAt: Date; emailVerifiedAt: Date | null; failedLoginCount: number; lockoutLevel: number; lockedUntil: Date | null; totpSecretEnc: string | null; totpEnabledAt: Date | null; lastLoginAt: Date | null; deletedAt?: Date | null }): UserRecord {
    return {
      id: u.id, email: u.email, name: u.name, passwordHash: u.passwordHash ?? '', createdAt: iso(u.createdAt),
      emailVerifiedAt: isoOrNull(u.emailVerifiedAt), failedLoginCount: u.failedLoginCount,
      lockoutLevel: u.lockoutLevel, lockedUntil: isoOrNull(u.lockedUntil),
      totpSecretEnc: u.totpSecretEnc, totpEnabledAt: isoOrNull(u.totpEnabledAt), lastLoginAt: isoOrNull(u.lastLoginAt),
      deletedAt: isoOrNull(u.deletedAt ?? null),
    };
  }
  async updateUser(u: UserRecord) {
    await this.db.user.update({
      where: { id: u.id },
      data: {
        email: u.email, name: u.name, passwordHash: u.passwordHash || null,
        deletedAt: u.deletedAt ? new Date(u.deletedAt) : null,
        emailVerifiedAt: u.emailVerifiedAt ? new Date(u.emailVerifiedAt) : null,
        failedLoginCount: u.failedLoginCount ?? 0, lockoutLevel: u.lockoutLevel ?? 0,
        lockedUntil: u.lockedUntil ? new Date(u.lockedUntil) : null,
        totpSecretEnc: u.totpSecretEnc ?? null,
        totpEnabledAt: u.totpEnabledAt ? new Date(u.totpEnabledAt) : null,
        lastLoginAt: u.lastLoginAt ? new Date(u.lastLoginAt) : null,
      },
    });
  }
  // ---- Phase 9 auth tables
  private mapAuthToken(t: { id: string; userId: string; purpose: string; tokenHash: string; expiresAt: Date; usedAt: Date | null; createdAt: Date }): AuthTokenRecord {
    return { id: t.id, userId: t.userId, purpose: t.purpose as AuthTokenPurpose, tokenHash: t.tokenHash, expiresAt: iso(t.expiresAt), usedAt: isoOrNull(t.usedAt), createdAt: iso(t.createdAt) };
  }
  async createAuthToken(t: AuthTokenRecord) {
    await this.db.authToken.create({ data: { id: t.id, userId: t.userId, purpose: t.purpose, tokenHash: t.tokenHash, expiresAt: new Date(t.expiresAt), usedAt: t.usedAt ? new Date(t.usedAt) : null, createdAt: new Date(t.createdAt) } });
  }
  async findAuthTokenByHash(tokenHash: string) {
    const t = await this.db.authToken.findUnique({ where: { tokenHash } });
    return t ? this.mapAuthToken(t) : undefined;
  }
  async updateAuthToken(t: AuthTokenRecord) {
    await this.db.authToken.update({ where: { id: t.id }, data: { usedAt: t.usedAt ? new Date(t.usedAt) : null } });
  }
  async invalidateAuthTokens(userId: string, purpose: AuthTokenPurpose, at: string) {
    const r = await this.db.authToken.updateMany({ where: { userId, purpose, usedAt: null }, data: { usedAt: new Date(at) } });
    return r.count;
  }
  async createLoginEvent(e: LoginEventRecord) {
    await this.db.loginEvent.create({ data: { id: e.id, userId: e.userId, email: e.email, success: e.success, reason: e.reason, ipAddress: e.ipAddress, userAgent: e.userAgent, suspicious: e.suspicious, createdAt: new Date(e.createdAt) } });
  }
  async listLoginEvents(userId: string, limit: number) {
    const rows = await this.db.loginEvent.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: limit });
    return rows.map((e) => ({ id: e.id, userId: e.userId, email: e.email, success: e.success, reason: e.reason, ipAddress: e.ipAddress, userAgent: e.userAgent, suspicious: e.suspicious, createdAt: iso(e.createdAt) }));
  }
  async replaceRecoveryCodes(userId: string, codes: RecoveryCodeRecord[]) {
    await this.inContext({ userId }, async (tx) => {
      await tx.recoveryCode.deleteMany({ where: { userId } });
      for (const c of codes) {
        await tx.recoveryCode.create({ data: { id: c.id, userId: c.userId, codeHash: c.codeHash, usedAt: null, createdAt: new Date(c.createdAt) } });
      }
    });
  }
  async listRecoveryCodes(userId: string) {
    const rows = await this.db.recoveryCode.findMany({ where: { userId } });
    return rows.map((c) => ({ id: c.id, userId: c.userId, codeHash: c.codeHash, usedAt: isoOrNull(c.usedAt), createdAt: iso(c.createdAt) }));
  }
  async updateRecoveryCode(c: RecoveryCodeRecord) {
    await this.db.recoveryCode.update({ where: { id: c.id }, data: { usedAt: c.usedAt ? new Date(c.usedAt) : null } });
  }
  private mapOAuthAccount(a: { id: string; userId: string; provider: string; providerAccountId: string; email: string | null; createdAt: Date; updatedAt: Date }): OAuthAccountRecord {
    return { id: a.id, userId: a.userId, provider: a.provider.toLowerCase() as OAuthProviderName, providerAccountId: a.providerAccountId, email: a.email, createdAt: iso(a.createdAt), updatedAt: iso(a.updatedAt) };
  }
  async findOAuthAccount(provider: OAuthProviderName, providerAccountId: string) {
    const a = await this.db.oAuthAccount.findUnique({
      where: { provider_providerAccountId: { provider: provider.toUpperCase() as 'GOOGLE' | 'GITHUB' | 'MICROSOFT', providerAccountId } },
    });
    return a ? this.mapOAuthAccount(a) : undefined;
  }
  async listOAuthAccounts(userId: string) {
    const rows = await this.db.oAuthAccount.findMany({ where: { userId } });
    return rows.map((a) => this.mapOAuthAccount(a));
  }
  async createOAuthAccount(a: OAuthAccountRecord) {
    await this.db.oAuthAccount.create({ data: { id: a.id, userId: a.userId, provider: a.provider.toUpperCase() as 'GOOGLE' | 'GITHUB' | 'MICROSOFT', providerAccountId: a.providerAccountId, email: a.email, createdAt: new Date(a.createdAt), updatedAt: new Date(a.updatedAt) } });
  }
  async createAuthDelivery(d: AuthDeliveryRecord) {
    await this.db.authDeliveryLog.create({ data: { id: d.id, userId: d.userId, purpose: d.purpose, channel: d.channel, status: d.status, createdAt: new Date(d.createdAt) } });
  }
  // ---- Phase 10 passkeys (WebAuthnCredential / WebAuthnChallenge).
  // RLS is personal (userId = app_user_id() or bypass): registration/list/
  // delete run under the caller's { userId } context; pre-auth login lookups
  // and discoverable (userId=null) challenges run on the explicit system
  // lane in the service, like other pre-auth lookups.
  async createPasskeyChallenge(c: PasskeyChallengeRecord) {
    await this.db.webAuthnChallenge.create({
      data: {
        id: c.id, userId: c.userId, challenge: c.challenge, purpose: c.purpose,
        credentialId: c.credentialId, expiresAt: new Date(c.expiresAt),
        usedAt: c.usedAt ? new Date(c.usedAt) : null, createdAt: new Date(c.createdAt),
      },
    });
  }
  async consumePasskeyChallenge(challenge: string, purpose: PasskeyPurpose, userId: string, allowAnonymousUser: boolean, at: string) {
    // Atomic single-use consume: one UPDATE whose WHERE re-checks purpose,
    // unused, unexpired and user binding; 0 rows = replay/expired/mismatch.
    const r = await this.db.webAuthnChallenge.updateMany({
      where: {
        challenge, purpose, usedAt: null, expiresAt: { gt: new Date(at) },
        ...(allowAnonymousUser ? { OR: [{ userId }, { userId: null }] } : { userId }),
      },
      data: { usedAt: new Date(at) },
    });
    if (r.count === 0) return undefined;
    const row = await this.db.webAuthnChallenge.findUnique({ where: { challenge } });
    if (!row) return undefined;
    return {
      id: row.id, userId: row.userId, challenge: row.challenge,
      purpose: row.purpose as PasskeyPurpose, credentialId: row.credentialId,
      expiresAt: iso(row.expiresAt), usedAt: isoOrNull(row.usedAt), createdAt: iso(row.createdAt),
    };
  }
  async prunePasskeyChallenges(at: string) {
    const r = await this.db.webAuthnChallenge.deleteMany({ where: { expiresAt: { lte: new Date(at) } } });
    return r.count;
  }
  private mapPasskeyCredential(c: { id: string; userId: string; credentialId: string; publicKey: string; counter: number; transports: string | null; name: string | null; deviceName: string | null; aaguid: string | null; deviceType: string | null; backedUp: boolean; backupEligible: boolean; publicKeyAlgorithm: number | null; lastUsedAt: Date | null; createdAt: Date; updatedAt: Date }): PasskeyCredentialRecord {
    let transports: string[] | null = null;
    if (c.transports) {
      try {
        const parsed: unknown = JSON.parse(c.transports);
        if (Array.isArray(parsed)) transports = parsed.filter((t): t is string => typeof t === 'string');
      } catch { transports = null; }
    }
    return {
      id: c.id, userId: c.userId, credentialId: c.credentialId, publicKey: c.publicKey,
      counter: c.counter, transports, name: c.name, deviceName: c.deviceName,
      aaguid: c.aaguid, deviceType: c.deviceType, backedUp: c.backedUp,
      backupEligible: c.backupEligible, publicKeyAlgorithm: c.publicKeyAlgorithm,
      lastUsedAt: isoOrNull(c.lastUsedAt), createdAt: iso(c.createdAt), updatedAt: iso(c.updatedAt),
    };
  }
  async createPasskeyCredential(c: PasskeyCredentialRecord) {
    await this.db.webAuthnCredential.create({
      data: {
        id: c.id, userId: c.userId, credentialId: c.credentialId, publicKey: c.publicKey,
        counter: c.counter, transports: c.transports ? JSON.stringify(c.transports) : null,
        name: c.name, deviceName: c.deviceName, aaguid: c.aaguid, deviceType: c.deviceType,
        backedUp: c.backedUp, backupEligible: c.backupEligible,
        publicKeyAlgorithm: c.publicKeyAlgorithm,
        lastUsedAt: c.lastUsedAt ? new Date(c.lastUsedAt) : null,
        createdAt: new Date(c.createdAt),
      },
    });
  }
  async listPasskeyCredentials(userId: string) {
    const rows = await this.db.webAuthnCredential.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } });
    return rows.map((c) => this.mapPasskeyCredential(c));
  }
  async findPasskeyCredentialByCredentialId(credentialId: string) {
    const row = await this.db.webAuthnCredential.findUnique({ where: { credentialId } });
    return row ? this.mapPasskeyCredential(row) : undefined;
  }
  async deletePasskeyCredential(userId: string, id: string) {
    const r = await this.db.webAuthnCredential.deleteMany({ where: { id, userId } });
    return r.count > 0;
  }
  async updatePasskeyCredentialUse(id: string, expectedCounter: number, counter: number, backedUp: boolean, at: string) {
    const r = await this.db.webAuthnCredential.updateMany({
      where: { id, counter: expectedCounter },
      data: { counter, backedUp, lastUsedAt: new Date(at) },
    });
    return r.count > 0;
  }
  async findUserByEmail(email: string) {
    const u = await this.db.user.findUnique({ where: { email } });
    return u && !u.deletedAt ? this.mapUser(u) : undefined;
  }
  async findUserById(id: string) {
    const u = await this.db.user.findUnique({ where: { id } });
    return u && !u.deletedAt ? this.mapUser(u) : undefined;
  }
  async createWorkspace(w: WorkspaceRecord, owner: MemberRecord) {
    await this.inContext({ workspaceId: w.id, userId: owner.userId }, async (tx) => {
      await tx.workspace.create({ data: { id: w.id, name: w.name, slug: w.slug, ownerId: w.ownerId, createdAt: new Date(w.createdAt) } });
      await tx.workspaceMember.create({ data: { workspaceId: owner.workspaceId, userId: owner.userId, role: roleToDb(owner.role) } });
    });
  }
  private mapWorkspace(w: { id: string; name: string; slug: string; ownerId: string; createdAt: Date }): WorkspaceRecord {
    return { id: w.id, name: w.name, slug: w.slug, ownerId: w.ownerId, createdAt: iso(w.createdAt) };
  }
  async findWorkspace(id: string) {
    const w = await this.db.workspace.findUnique({ where: { id } });
    return w && !w.deletedAt ? this.mapWorkspace(w) : undefined;
  }
  async listWorkspacesForUser(userId: string) {
    const rows = await this.db.workspaceMember.findMany({ where: { userId, workspace: { deletedAt: null } }, include: { workspace: true } });
    return rows.map((m) => ({ workspace: this.mapWorkspace(m.workspace), role: roleFromDb(m.role) }));
  }
  async findMember(workspaceId: string, userId: string) {
    const m = await this.db.workspaceMember.findUnique({ where: { workspaceId_userId: { workspaceId, userId } } });
    return m ? { workspaceId: m.workspaceId, userId: m.userId, role: roleFromDb(m.role), createdAt: iso(m.createdAt) } : undefined;
  }
  async listMembers(workspaceId: string) {
    const rows = await this.db.workspaceMember.findMany({ where: { workspaceId } });
    return rows.map((m) => ({ workspaceId: m.workspaceId, userId: m.userId, role: roleFromDb(m.role), createdAt: iso(m.createdAt) }));
  }
  async upsertMember(m: MemberRecord) {
    await this.db.workspaceMember.upsert({
      where: { workspaceId_userId: { workspaceId: m.workspaceId, userId: m.userId } },
      create: { workspaceId: m.workspaceId, userId: m.userId, role: roleToDb(m.role) },
      update: { role: roleToDb(m.role) },
    });
  }
  private mapProject(p: { id: string; workspaceId: string; clientId: string | null; name: string; description: string | null; status: string; createdAt: Date; updatedAt: Date }): Project {
    // createdBy is not a column on Project in the production schema; the
    // creator is recorded in the audit log. Returned as '' from Postgres.
    return { id: p.id, workspaceId: p.workspaceId, clientId: p.clientId, name: p.name, description: p.description ?? '', status: projectStatusFromDb(p.status), createdBy: '', createdAt: iso(p.createdAt), updatedAt: iso(p.updatedAt) };
  }
  async createProject(p: Project) {
    const key = (p.name.toUpperCase().replace(/[^A-Z0-9]+/g, '').slice(0, 8) || 'PRJ') + '-' + p.id.slice(0, 6).toUpperCase();
    await this.db.project.create({ data: { id: p.id, workspaceId: p.workspaceId, clientId: p.clientId, name: p.name, key, description: p.description || null, status: projectStatusToDb(p.status), createdAt: new Date(p.createdAt), updatedAt: new Date(p.updatedAt) } });
  }
  async findProject(id: string) {
    const p = await this.db.project.findUnique({ where: { id } });
    return p && !p.deletedAt ? this.mapProject(p) : undefined;
  }
  async listProjects(workspaceId: string) {
    const rows = await this.db.project.findMany({ where: { workspaceId, deletedAt: null }, orderBy: { createdAt: 'asc' } });
    return rows.map((p) => this.mapProject(p));
  }
  async updateProject(p: Project) {
    await this.db.project.update({ where: { id: p.id }, data: { name: p.name, clientId: p.clientId, description: p.description || null, status: projectStatusToDb(p.status) } });
  }
  async deleteProject(id: string) { await this.db.project.delete({ where: { id } }); }
  private mapTask(t: { id: string; workspaceId: string; projectId: string; title: string; description: string | null; status: string; priority: string; assigneeId: string | null; createdById: string; sprintId: string | null; milestoneId: string | null; dueDate: Date | null; position: number; version: number; clientVisible: boolean; createdAt: Date; updatedAt: Date; labels?: Array<{ id: string }> }): Task {
    return { id: t.id, workspaceId: t.workspaceId, projectId: t.projectId, title: t.title, description: t.description ?? '', status: taskStatusFromDb(t.status), priority: priorityFromDb(t.priority), assigneeId: t.assigneeId, createdBy: t.createdById, sprintId: t.sprintId, milestoneId: t.milestoneId, dueDate: isoOrNull(t.dueDate), position: t.position, version: t.version, labelIds: (t.labels ?? []).map((l) => l.id), clientVisible: t.clientVisible, createdAt: iso(t.createdAt), updatedAt: iso(t.updatedAt) };
  }
  async createTask(t: Task) {
    await this.db.task.create({ data: { id: t.id, workspaceId: t.workspaceId, projectId: t.projectId, title: t.title, description: t.description || null, status: taskStatusToDb(t.status), priority: priorityToDb(t.priority), assigneeId: t.assigneeId, createdById: t.createdBy, sprintId: t.sprintId, milestoneId: t.milestoneId, dueDate: t.dueDate ? new Date(t.dueDate) : null, position: t.position, version: t.version, clientVisible: t.clientVisible, labels: { connect: t.labelIds.map((id) => ({ id })) }, createdAt: new Date(t.createdAt), updatedAt: new Date(t.updatedAt) } });
  }
  async findTask(id: string) {
    const t = await this.db.task.findUnique({ where: { id }, include: { labels: { select: { id: true } } } });
    return t && !t.deletedAt ? this.mapTask(t) : undefined;
  }
  async listTasks(f: { workspaceId?: string; projectId?: string }) {
    const rows = await this.db.task.findMany({ where: { workspaceId: f.workspaceId, projectId: f.projectId, deletedAt: null }, include: { labels: { select: { id: true } } }, orderBy: [{ position: 'asc' }, { createdAt: 'asc' }] });
    return rows.map((t) => this.mapTask(t));
  }
  async updateTask(t: Task) {
    await this.db.task.update({ where: { id: t.id }, data: { title: t.title, description: t.description || null, status: taskStatusToDb(t.status), priority: priorityToDb(t.priority), assigneeId: t.assigneeId, sprintId: t.sprintId, milestoneId: t.milestoneId, dueDate: t.dueDate ? new Date(t.dueDate) : null, position: t.position, version: t.version, clientVisible: t.clientVisible, labels: { set: t.labelIds.map((id) => ({ id })) } } });
  }
  async deleteTask(id: string) { await this.db.task.delete({ where: { id } }); }
  async createSession(s: SessionRecord) {
    await this.db.session.create({ data: { id: s.id, userId: s.userId, tokenHash: s.tokenHash, familyId: s.familyId, replacedById: s.replacedById, rotatedAt: s.rotatedAt ? new Date(s.rotatedAt) : null, revokedAt: s.revokedAt ? new Date(s.revokedAt) : null, userAgent: s.userAgent ?? null, ipAddress: s.ipAddress ?? null, lastUsedAt: s.lastUsedAt ? new Date(s.lastUsedAt) : null, expiresAt: new Date(s.expiresAt), createdAt: new Date(s.createdAt) } });
  }
  private mapSession(s: { id: string; userId: string; tokenHash: string; familyId: string; replacedById: string | null; rotatedAt: Date | null; revokedAt: Date | null; userAgent: string | null; ipAddress: string | null; lastUsedAt: Date | null; expiresAt: Date; createdAt: Date }): SessionRecord {
    return { id: s.id, userId: s.userId, tokenHash: s.tokenHash, familyId: s.familyId, replacedById: s.replacedById, rotatedAt: isoOrNull(s.rotatedAt), revokedAt: isoOrNull(s.revokedAt), userAgent: s.userAgent, ipAddress: s.ipAddress, lastUsedAt: isoOrNull(s.lastUsedAt), expiresAt: iso(s.expiresAt), createdAt: iso(s.createdAt) };
  }
  async findSessionByTokenHash(tokenHash: string) {
    const s = await this.db.session.findUnique({ where: { tokenHash } });
    return s ? this.mapSession(s) : undefined;
  }
  async updateSession(s: SessionRecord) {
    await this.db.session.update({ where: { id: s.id }, data: { replacedById: s.replacedById, rotatedAt: s.rotatedAt ? new Date(s.rotatedAt) : null, revokedAt: s.revokedAt ? new Date(s.revokedAt) : null, lastUsedAt: s.lastUsedAt ? new Date(s.lastUsedAt) : null } });
  }
  async listSessions(userId: string) {
    const rows = await this.db.session.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 200 });
    return rows.map((s) => this.mapSession(s));
  }
  async findSessionById(id: string) {
    const s = await this.db.session.findUnique({ where: { id } });
    return s ? this.mapSession(s) : undefined;
  }
  async revokeOtherSessions(userId: string, keepFamilyId: string, at: string) {
    const r = await this.db.session.updateMany({
      where: { userId, familyId: { not: keepFamilyId }, revokedAt: null, rotatedAt: null },
      data: { revokedAt: new Date(at) },
    });
    return r.count;
  }
  async revokeSessionFamily(familyId: string, at: string) {
    const r = await this.db.session.updateMany({ where: { familyId, revokedAt: null }, data: { revokedAt: new Date(at) } });
    return r.count;
  }
  async revokeAllSessions(userId: string, at: string) {
    const r = await this.db.session.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date(at) } });
    return r.count;
  }
  async createInvitation(i: InvitationRecord) {
    await this.db.invitation.create({ data: { id: i.id, workspaceId: i.workspaceId, email: i.email, role: roleToDb(i.role), status: i.status.toUpperCase() as 'PENDING', tokenHash: i.tokenHash, invitedById: i.invitedById, expiresAt: new Date(i.expiresAt), createdAt: new Date(i.createdAt) } });
  }
  private mapInvitation(i: { id: string; workspaceId: string; email: string; role: string; status: string; tokenHash: string; invitedById: string; expiresAt: Date; acceptedAt: Date | null; createdAt: Date }): InvitationRecord {
    return { id: i.id, workspaceId: i.workspaceId, email: i.email, role: roleFromDb(i.role), status: i.status.toLowerCase() as InvitationRecord['status'], tokenHash: i.tokenHash, invitedById: i.invitedById, expiresAt: iso(i.expiresAt), acceptedAt: isoOrNull(i.acceptedAt), createdAt: iso(i.createdAt) };
  }
  async findInvitationByTokenHash(tokenHash: string) {
    const i = await this.db.invitation.findUnique({ where: { tokenHash } });
    return i ? this.mapInvitation(i) : undefined;
  }
  async listInvitations(workspaceId: string) {
    const rows = await this.db.invitation.findMany({ where: { workspaceId }, orderBy: { createdAt: 'desc' } });
    return rows.map((i) => this.mapInvitation(i));
  }
  async updateInvitation(i: InvitationRecord) {
    await this.db.invitation.update({ where: { id: i.id }, data: { status: i.status.toUpperCase() as 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'REVOKED', acceptedAt: i.acceptedAt ? new Date(i.acceptedAt) : null } });
  }
  async createAudit(a: AuditRecord) {
    await this.db.auditLog.create({ data: { id: a.id, workspaceId: a.workspaceId, actorId: a.actorId, action: a.action, entityType: a.entityType, entityId: a.entityId, metadata: a.metadata as object, createdAt: new Date(a.createdAt) } });
  }
  async listAudit(workspaceId: string, limit: number) {
    const rows = await this.db.auditLog.findMany({ where: { workspaceId }, orderBy: { createdAt: 'desc' }, take: limit });
    return rows.map((a) => ({ id: a.id, workspaceId: a.workspaceId, actorId: a.actorId, action: a.action, entityType: a.entityType, entityId: a.entityId, metadata: (a.metadata ?? {}) as Record<string, unknown>, createdAt: iso(a.createdAt) }));
  }

  // ---- Phase 2: sprints / milestones / labels / comments / deps / notifications
  private mapSprint(sp: { id: string; workspaceId: string; projectId: string; name: string; goal: string | null; status: string; startDate: Date | null; endDate: Date | null; createdAt: Date; updatedAt: Date }): Sprint {
    return { id: sp.id, workspaceId: sp.workspaceId, projectId: sp.projectId, name: sp.name, goal: sp.goal ?? '', status: sp.status.toLowerCase() as SprintStatus, startDate: isoOrNull(sp.startDate), endDate: isoOrNull(sp.endDate), createdAt: iso(sp.createdAt), updatedAt: iso(sp.updatedAt) };
  }
  async createSprint(sp: Sprint) {
    await this.db.sprint.create({ data: { id: sp.id, workspaceId: sp.workspaceId, projectId: sp.projectId, name: sp.name, goal: sp.goal || null, status: sp.status.toUpperCase() as 'PLANNED', startDate: sp.startDate ? new Date(sp.startDate) : null, endDate: sp.endDate ? new Date(sp.endDate) : null, createdAt: new Date(sp.createdAt), updatedAt: new Date(sp.updatedAt) } });
  }
  async findSprint(id: string) { const sp = await this.db.sprint.findUnique({ where: { id } }); return sp ? this.mapSprint(sp) : undefined; }
  async listSprints(projectId: string) {
    const rows = await this.db.sprint.findMany({ where: { projectId }, orderBy: { createdAt: 'asc' } });
    return rows.map((sp) => this.mapSprint(sp));
  }
  async updateSprint(sp: Sprint) {
    await this.db.sprint.update({ where: { id: sp.id }, data: { name: sp.name, goal: sp.goal || null, status: sp.status.toUpperCase() as 'PLANNED' | 'ACTIVE' | 'COMPLETED' | 'CANCELLED', startDate: sp.startDate ? new Date(sp.startDate) : null, endDate: sp.endDate ? new Date(sp.endDate) : null } });
  }
  async deleteSprint(id: string) { await this.db.sprint.delete({ where: { id } }); }
  private mapMilestone(m: { id: string; workspaceId: string; projectId: string; name: string; description: string | null; status: string; dueDate: Date | null; clientApprovedAt: Date | null; clientApprovedById: string | null; createdAt: Date; updatedAt: Date }): Milestone {
    return { id: m.id, workspaceId: m.workspaceId, projectId: m.projectId, name: m.name, description: m.description ?? '', status: m.status.toLowerCase() as MilestoneStatus, dueDate: isoOrNull(m.dueDate), clientApprovedAt: isoOrNull(m.clientApprovedAt), clientApprovedById: m.clientApprovedById, createdAt: iso(m.createdAt), updatedAt: iso(m.updatedAt) };
  }
  async createMilestone(m: Milestone) {
    await this.db.milestone.create({ data: { id: m.id, workspaceId: m.workspaceId, projectId: m.projectId, name: m.name, description: m.description || null, status: m.status.toUpperCase() as 'OPEN', dueDate: m.dueDate ? new Date(m.dueDate) : null, clientApprovedAt: m.clientApprovedAt ? new Date(m.clientApprovedAt) : null, clientApprovedById: m.clientApprovedById, createdAt: new Date(m.createdAt), updatedAt: new Date(m.updatedAt) } });
  }
  async findMilestone(id: string) { const m = await this.db.milestone.findUnique({ where: { id } }); return m ? this.mapMilestone(m) : undefined; }
  async listMilestones(projectId: string) {
    const rows = await this.db.milestone.findMany({ where: { projectId }, orderBy: { createdAt: 'asc' } });
    return rows.map((m) => this.mapMilestone(m));
  }
  async updateMilestone(m: Milestone) {
    await this.db.milestone.update({ where: { id: m.id }, data: { name: m.name, description: m.description || null, status: m.status.toUpperCase() as 'OPEN' | 'COMPLETED' | 'MISSED', dueDate: m.dueDate ? new Date(m.dueDate) : null, completedAt: m.status === 'completed' ? new Date() : null, clientApprovedAt: m.clientApprovedAt ? new Date(m.clientApprovedAt) : null, clientApprovedById: m.clientApprovedById } });
  }
  async deleteMilestone(id: string) { await this.db.milestone.delete({ where: { id } }); }
  private mapLabel(l: { id: string; workspaceId: string; name: string; color: string; createdAt: Date; updatedAt: Date }): Label {
    return { id: l.id, workspaceId: l.workspaceId, name: l.name, color: l.color, createdAt: iso(l.createdAt), updatedAt: iso(l.updatedAt) };
  }
  async createLabel(l: Label) {
    await this.db.taskLabel.create({ data: { id: l.id, workspaceId: l.workspaceId, name: l.name, color: l.color, createdAt: new Date(l.createdAt), updatedAt: new Date(l.updatedAt) } });
  }
  async findLabel(id: string) { const l = await this.db.taskLabel.findUnique({ where: { id } }); return l ? this.mapLabel(l) : undefined; }
  async listLabels(workspaceId: string) {
    const rows = await this.db.taskLabel.findMany({ where: { workspaceId }, orderBy: { createdAt: 'asc' } });
    return rows.map((l) => this.mapLabel(l));
  }
  async updateLabel(l: Label) { await this.db.taskLabel.update({ where: { id: l.id }, data: { name: l.name, color: l.color } }); }
  async deleteLabel(id: string) { await this.db.taskLabel.delete({ where: { id } }); }
  private mapComment(c: { id: string; workspaceId: string; taskId: string; authorId: string; body: string; createdAt: Date; updatedAt: Date }, authorName = ''): TaskComment {
    return { id: c.id, workspaceId: c.workspaceId, taskId: c.taskId, authorId: c.authorId, authorName, body: c.body, createdAt: iso(c.createdAt), updatedAt: iso(c.updatedAt) };
  }
  /**
   * Phase 10 (comment author-name join): `User` is self-only under RLS, so
   * a Prisma `include: { author }` under a tenant context silently returns
   * no author row and every co-member comment lost its name. Comments are
   * fetched first under the caller's bound context (cross-tenant rows are
   * invisible there); only then are display names for THOSE rows' authors
   * resolved on a narrow system lane selecting id+name only — never email
   * or credential columns, and never for a comment the caller could not
   * already read. (Denormalizing authorName onto TaskComment, as Message
   * does, remains the cleaner long-term fix; it needs a schema migration.)
   */
  private async withAuthorNames<T extends { authorId: string }>(rows: T[]): Promise<Map<string, string>> {
    const authorIds = [...new Set(rows.map((r) => r.authorId))];
    if (!authorIds.length) return new Map();
    const users = await runWithSystemContext(() =>
      this.db.user.findMany({ where: { id: { in: authorIds } }, select: { id: true, name: true } }));
    return new Map(users.map((u) => [u.id, u.name]));
  }
  async createComment(c: TaskComment) {
    await this.db.taskComment.create({ data: { id: c.id, workspaceId: c.workspaceId, taskId: c.taskId, authorId: c.authorId, body: c.body, createdAt: new Date(c.createdAt), updatedAt: new Date(c.updatedAt) } });
  }
  async findComment(id: string) {
    const c = await this.db.taskComment.findUnique({ where: { id } });
    if (!c || c.deletedAt) return undefined;
    const names = await this.withAuthorNames([c]);
    return this.mapComment(c, names.get(c.authorId) ?? '');
  }
  async listComments(taskId: string) {
    const rows = await this.db.taskComment.findMany({ where: { taskId, deletedAt: null }, orderBy: { createdAt: 'asc' } });
    const names = await this.withAuthorNames(rows);
    return rows.map((c) => this.mapComment(c, names.get(c.authorId) ?? ''));
  }
  async deleteComment(id: string) { await this.db.taskComment.delete({ where: { id } }); }
  async createDependency(d: TaskDependency) {
    await this.db.taskDependency.create({ data: { id: d.id, workspaceId: d.workspaceId, taskId: d.taskId, dependsOnId: d.dependsOnId, createdAt: new Date(d.createdAt) } });
  }
  async listDependencies(taskId: string) {
    const rows = await this.db.taskDependency.findMany({ where: { taskId }, orderBy: { createdAt: 'asc' } });
    return rows.map((d) => ({ id: d.id, workspaceId: d.workspaceId, taskId: d.taskId, dependsOnId: d.dependsOnId, createdAt: iso(d.createdAt) }));
  }
  async listWorkspaceDependencies(workspaceId: string) {
    const rows = await this.db.taskDependency.findMany({ where: { workspaceId } });
    return rows.map((d) => ({ id: d.id, workspaceId: d.workspaceId, taskId: d.taskId, dependsOnId: d.dependsOnId, createdAt: iso(d.createdAt) }));
  }
  async deleteDependency(id: string) { await this.db.taskDependency.delete({ where: { id } }); }
  private mapNotification(n: { id: string; workspaceId: string; userId: string; type: string; title: string; body: string | null; entityType: string | null; entityId: string | null; readAt: Date | null; createdAt: Date }): AppNotification {
    return { id: n.id, workspaceId: n.workspaceId, userId: n.userId, type: n.type.toLowerCase() as NotificationType, title: n.title, body: n.body ?? '', entityType: n.entityType, entityId: n.entityId, readAt: isoOrNull(n.readAt), createdAt: iso(n.createdAt) };
  }
  async createNotification(n: AppNotification) {
    await this.db.notification.create({ data: { id: n.id, workspaceId: n.workspaceId, userId: n.userId, type: n.type.toUpperCase() as 'SYSTEM', title: n.title, body: n.body || null, entityType: n.entityType, entityId: n.entityId, readAt: n.readAt ? new Date(n.readAt) : null, createdAt: new Date(n.createdAt) } });
  }
  async listNotifications(userId: string, workspaceId: string, unreadOnly: boolean) {
    const rows = await this.db.notification.findMany({ where: { userId, workspaceId, ...(unreadOnly ? { readAt: null } : {}) }, orderBy: { createdAt: 'desc' }, take: 100 });
    return rows.map((n) => this.mapNotification(n));
  }
  async markNotificationRead(id: string, userId: string, at: string) {
    const r = await this.db.notification.updateMany({ where: { id, userId }, data: { readAt: new Date(at) } });
    return r.count > 0;
  }
  async markAllNotificationsRead(userId: string, workspaceId: string, at: string) {
    const r = await this.db.notification.updateMany({ where: { userId, workspaceId, readAt: null }, data: { readAt: new Date(at) } });
    return r.count;
  }

  // Phase 3: source-control integrations
  private mapIntegration(i: { id: string; workspaceId: string; type: string; status: string; externalId: string | null; lastSyncedAt: Date | null; createdAt: Date; updatedAt: Date }): Integration {
    return { id: i.id, workspaceId: i.workspaceId, provider: i.type.toLowerCase() as RepoProvider, owner: i.externalId ?? '', status: i.status.toLowerCase() as Integration['status'], lastSyncedAt: isoOrNull(i.lastSyncedAt), createdAt: iso(i.createdAt), updatedAt: iso(i.updatedAt) };
  }
  async upsertIntegration(i: Integration) {
    const type = i.provider.toUpperCase() as 'GITHUB' | 'GITLAB';
    const existing = await this.db.integration.findFirst({ where: { workspaceId: i.workspaceId, type, externalId: i.owner } });
    const row = existing
      ? await this.db.integration.update({ where: { id: existing.id }, data: { status: 'CONNECTED', lastSyncedAt: i.lastSyncedAt ? new Date(i.lastSyncedAt) : null } })
      : await this.db.integration.create({ data: { id: i.id, workspaceId: i.workspaceId, type, status: 'CONNECTED', externalId: i.owner, lastSyncedAt: i.lastSyncedAt ? new Date(i.lastSyncedAt) : null, createdAt: new Date(i.createdAt) } });
    return this.mapIntegration(row);
  }
  async listIntegrations(workspaceId: string) {
    const rows = await this.db.integration.findMany({ where: { workspaceId }, orderBy: { createdAt: 'asc' } });
    return rows.map((r) => this.mapIntegration(r));
  }
  private mapRepository(r: { id: string; workspaceId: string; integrationId: string | null; githubInstallationId?: string | null; projectId: string | null; provider: string; externalId: string; owner: string; name: string; fullName: string; description: string | null; language: string | null; stars: number; forks: number; openIssues: number; url: string; defaultBranch: string; isPrivate: boolean; ciStatus: string; lastSyncedAt: Date | null; createdAt: Date; updatedAt: Date }): RepositoryRecord {
    return { id: r.id, workspaceId: r.workspaceId, integrationId: r.integrationId, githubInstallationId: r.githubInstallationId ?? null, projectId: r.projectId, provider: r.provider as RepoProvider, externalId: r.externalId, owner: r.owner, name: r.name, fullName: r.fullName, description: r.description ?? '', language: r.language, stars: r.stars, forks: r.forks, openIssues: r.openIssues, url: r.url, defaultBranch: r.defaultBranch, isPrivate: r.isPrivate, ciStatus: r.ciStatus as CiStatus, lastSyncedAt: isoOrNull(r.lastSyncedAt), createdAt: iso(r.createdAt), updatedAt: iso(r.updatedAt) };
  }
  private repoData(r: RepositoryRecord) {
    // githubInstallationId only when explicitly set (incl. null to
    // unlink): omitting it preserves an existing link on plain re-sync.
    return { workspaceId: r.workspaceId, integrationId: r.integrationId,
      ...(r.githubInstallationId !== undefined ? { githubInstallationId: r.githubInstallationId } : {}),
      projectId: r.projectId, provider: r.provider, externalId: r.externalId, owner: r.owner, name: r.name, fullName: r.fullName, description: r.description || null, language: r.language, stars: r.stars, forks: r.forks, openIssues: r.openIssues, url: r.url, defaultBranch: r.defaultBranch, isPrivate: r.isPrivate, ciStatus: r.ciStatus, lastSyncedAt: r.lastSyncedAt ? new Date(r.lastSyncedAt) : null };
  }
  async upsertRepository(r: RepositoryRecord) {
    const existing = await this.db.repository.findFirst({ where: { workspaceId: r.workspaceId, provider: r.provider, externalId: r.externalId } });
    const data = this.repoData(r);
    if (existing && r.projectId === null) data.projectId = existing.projectId;
    const row = existing
      ? await this.db.repository.update({ where: { id: existing.id }, data })
      : await this.db.repository.create({ data: { id: r.id, ...data, createdAt: new Date(r.createdAt) } });
    return this.mapRepository(row);
  }
  async findRepository(id: string) {
    const r = await this.db.repository.findUnique({ where: { id } });
    return r ? this.mapRepository(r) : undefined;
  }
  async listRepositories(workspaceId: string) {
    const rows = await this.db.repository.findMany({ where: { workspaceId }, orderBy: { stars: 'desc' } });
    return rows.map((r) => this.mapRepository(r));
  }
  async findRepositoriesByFullName(provider: RepoProvider, fullName: string) {
    const rows = await this.db.repository.findMany({ where: { provider, fullName: { equals: fullName, mode: 'insensitive' } } });
    return rows.map((r) => this.mapRepository(r));
  }
  async updateRepository(r: RepositoryRecord) { await this.db.repository.update({ where: { id: r.id }, data: this.repoData(r) }); }
  async deleteRepository(id: string) { await this.db.repository.delete({ where: { id } }); }
  async upsertBranch(b: RepoBranch) {
    await this.db.repositoryBranch.upsert({
      where: { repositoryId_name: { repositoryId: b.repositoryId, name: b.name } },
      create: { id: b.id, workspaceId: b.workspaceId, repositoryId: b.repositoryId, name: b.name, sha: b.sha, protected: b.protected },
      update: { sha: b.sha, protected: b.protected },
    });
  }
  async listBranches(repositoryId: string) {
    const rows = await this.db.repositoryBranch.findMany({ where: { repositoryId }, orderBy: { name: 'asc' } });
    return rows.map((b) => ({ id: b.id, workspaceId: b.workspaceId, repositoryId: b.repositoryId, name: b.name, sha: b.sha, protected: b.protected }));
  }
  async upsertCommit(c: Omit<RepoCommit, 'taskIds'>) {
    const row = await this.db.repositoryCommit.upsert({
      where: { repositoryId_sha: { repositoryId: c.repositoryId, sha: c.sha } },
      create: { id: c.id, workspaceId: c.workspaceId, repositoryId: c.repositoryId, sha: c.sha, message: c.message, authorName: c.authorName, authorLogin: c.authorLogin, url: c.url, committedAt: c.committedAt ? new Date(c.committedAt) : null },
      update: { message: c.message, authorName: c.authorName, authorLogin: c.authorLogin, url: c.url, committedAt: c.committedAt ? new Date(c.committedAt) : null },
      include: { taskLinks: { select: { taskId: true } } },
    });
    return { id: row.id, workspaceId: row.workspaceId, repositoryId: row.repositoryId, sha: row.sha, message: row.message, authorName: row.authorName, authorLogin: row.authorLogin, url: row.url, committedAt: isoOrNull(row.committedAt), taskIds: row.taskLinks.map((l) => l.taskId) };
  }
  async listCommits(repositoryId: string) {
    const rows = await this.db.repositoryCommit.findMany({ where: { repositoryId }, include: { taskLinks: { select: { taskId: true } } }, orderBy: { committedAt: 'desc' }, take: 100 });
    return rows.map((c) => ({ id: c.id, workspaceId: c.workspaceId, repositoryId: c.repositoryId, sha: c.sha, message: c.message, authorName: c.authorName, authorLogin: c.authorLogin, url: c.url, committedAt: isoOrNull(c.committedAt), taskIds: c.taskLinks.map((l) => l.taskId) }));
  }
  async linkCommitTask(commitId: string, taskId: string, workspaceId: string) {
    const existing = await this.db.commitTaskLink.findUnique({ where: { commitId_taskId: { commitId, taskId } } });
    if (existing) return false;
    await this.db.commitTaskLink.create({ data: { workspaceId, commitId, taskId } });
    return true;
  }
  async upsertPullRequest(pr: RepoPullRequest) {
    const state = pr.state.toUpperCase() as 'OPEN' | 'MERGED' | 'CLOSED' | 'DRAFT';
    const data = { workspaceId: pr.workspaceId, title: pr.title, state, authorLogin: pr.authorLogin, sourceBranch: pr.sourceBranch, targetBranch: pr.targetBranch, url: pr.url, headSha: pr.headSha, mergedAt: pr.mergedAt ? new Date(pr.mergedAt) : null };
    await this.db.pullRequest.upsert({
      where: { repositoryId_number: { repositoryId: pr.repositoryId, number: pr.number } },
      create: { id: pr.id, repositoryId: pr.repositoryId, number: pr.number, createdAt: new Date(pr.createdAt), ...data },
      update: data,
    });
  }
  async listPullRequests(repositoryId: string) {
    const rows = await this.db.pullRequest.findMany({ where: { repositoryId }, orderBy: { number: 'desc' }, take: 100 });
    return rows.map((p) => ({ id: p.id, workspaceId: p.workspaceId, repositoryId: p.repositoryId, number: p.number, title: p.title, state: p.state.toLowerCase() as RepoPullRequest['state'], authorLogin: p.authorLogin, sourceBranch: p.sourceBranch, targetBranch: p.targetBranch, url: p.url, headSha: p.headSha, mergedAt: isoOrNull(p.mergedAt), createdAt: iso(p.createdAt), updatedAt: iso(p.updatedAt) }));
  }
  async upsertRepoIssue(i: RepoIssue) {
    const data = { workspaceId: i.workspaceId, title: i.title, state: i.state, authorLogin: i.authorLogin, url: i.url, labels: i.labels };
    await this.db.repositoryIssue.upsert({
      where: { repositoryId_number: { repositoryId: i.repositoryId, number: i.number } },
      create: { id: i.id, repositoryId: i.repositoryId, number: i.number, createdAt: new Date(i.createdAt), ...data },
      update: data,
    });
  }
  async listRepoIssues(repositoryId: string) {
    const rows = await this.db.repositoryIssue.findMany({ where: { repositoryId }, orderBy: { number: 'desc' }, take: 100 });
    return rows.map((i) => ({ id: i.id, workspaceId: i.workspaceId, repositoryId: i.repositoryId, number: i.number, title: i.title, state: i.state as RepoIssue['state'], authorLogin: i.authorLogin, url: i.url, labels: Array.isArray(i.labels) ? (i.labels as string[]) : [], createdAt: iso(i.createdAt), updatedAt: iso(i.updatedAt) }));
  }
  async upsertRelease(r: RepoRelease) {
    const data = { workspaceId: r.workspaceId, tagName: r.tagName, name: r.name, url: r.url, publishedAt: r.publishedAt ? new Date(r.publishedAt) : null };
    await this.db.repositoryRelease.upsert({
      where: { repositoryId_externalId: { repositoryId: r.repositoryId, externalId: r.externalId } },
      create: { id: r.id, repositoryId: r.repositoryId, externalId: r.externalId, ...data },
      update: data,
    });
  }
  async listReleases(repositoryId: string) {
    const rows = await this.db.repositoryRelease.findMany({ where: { repositoryId }, orderBy: { publishedAt: 'desc' }, take: 50 });
    return rows.map((r) => ({ id: r.id, workspaceId: r.workspaceId, repositoryId: r.repositoryId, externalId: r.externalId, tagName: r.tagName, name: r.name, url: r.url, publishedAt: isoOrNull(r.publishedAt) }));
  }
  async upsertCheckRun(c: RepoCheckRun) {
    const data = { workspaceId: c.workspaceId, name: c.name, status: c.status, conclusion: c.conclusion, headSha: c.headSha, url: c.url };
    await this.db.checkRun.upsert({
      where: { repositoryId_externalId: { repositoryId: c.repositoryId, externalId: c.externalId } },
      create: { id: c.id, repositoryId: c.repositoryId, externalId: c.externalId, createdAt: new Date(c.createdAt), ...data },
      update: data,
    });
  }
  async listCheckRuns(repositoryId: string) {
    const rows = await this.db.checkRun.findMany({ where: { repositoryId }, orderBy: { createdAt: 'desc' }, take: 100 });
    return rows.map((c) => ({ id: c.id, workspaceId: c.workspaceId, repositoryId: c.repositoryId, externalId: c.externalId, name: c.name, status: c.status, conclusion: c.conclusion, headSha: c.headSha, url: c.url, createdAt: iso(c.createdAt), updatedAt: iso(c.updatedAt) }));
  }
  async findWebhookEvent(provider: RepoProvider, deliveryId: string, workspaceId: string | null) {
    const e = await this.db.webhookEvent.findFirst({ where: { provider, deliveryId, workspaceId } });
    return e ? { id: e.id, workspaceId: e.workspaceId, integrationId: e.integrationId, provider: e.provider as RepoProvider, eventType: e.eventType, deliveryId: e.deliveryId ?? deliveryId, status: e.status.toLowerCase() as WebhookEventRecord['status'], payload: e.payload, error: e.error, processedAt: isoOrNull(e.processedAt), createdAt: iso(e.createdAt) } : undefined;
  }
  async createWebhookEvent(e: WebhookEventRecord) {
    await this.db.webhookEvent.create({ data: { id: e.id, workspaceId: e.workspaceId, integrationId: e.integrationId, provider: e.provider, eventType: e.eventType, deliveryId: e.deliveryId, status: e.status.toUpperCase() as 'RECEIVED', payload: e.payload as object, error: e.error, processedAt: e.processedAt ? new Date(e.processedAt) : null, createdAt: new Date(e.createdAt) } });
  }
  async updateWebhookEvent(e: WebhookEventRecord) {
    await this.db.webhookEvent.update({ where: { id: e.id }, data: { status: e.status.toUpperCase() as 'PROCESSED', error: e.error, processedAt: e.processedAt ? new Date(e.processedAt) : null } });
  }

  // ---------------------------------------------------------- Phase 4: AI
  private mapAiProvider(p: { id: string; workspaceId: string | null; name: string; kind: string; baseUrl: string | null; featureModels: unknown; temperature: number; maxTokens: number; monthlyTokenLimit: number | null; monthlyCostLimitUsd: { toString(): string } | null; inputCostPer1k: { toString(): string }; outputCostPer1k: { toString(): string }; apiKeyEnc: string | null; apiKeyLast4: string | null; isActive: boolean; createdAt: Date; updatedAt: Date }): AiProviderRecord {
    return {
      id: p.id, workspaceId: p.workspaceId ?? '', name: p.name, kind: p.kind as AiProviderKind,
      baseUrl: p.baseUrl, models: (p.featureModels ?? {}) as AiFeatureModels,
      temperature: p.temperature, maxTokens: p.maxTokens,
      monthlyTokenLimit: p.monthlyTokenLimit,
      monthlyCostLimitUsd: p.monthlyCostLimitUsd === null ? null : Number(p.monthlyCostLimitUsd.toString()),
      inputCostPer1k: Number(p.inputCostPer1k.toString()), outputCostPer1k: Number(p.outputCostPer1k.toString()),
      isActive: p.isActive, apiKeyEnc: p.apiKeyEnc, keyLast4: p.apiKeyLast4,
      createdAt: iso(p.createdAt), updatedAt: iso(p.updatedAt),
    };
  }
  private aiProviderData(p: AiProviderRecord) {
    return {
      workspaceId: p.workspaceId, name: p.name, slug: p.id, kind: p.kind, baseUrl: p.baseUrl,
      featureModels: p.models as object, temperature: p.temperature, maxTokens: p.maxTokens,
      monthlyTokenLimit: p.monthlyTokenLimit, monthlyCostLimitUsd: p.monthlyCostLimitUsd,
      inputCostPer1k: p.inputCostPer1k, outputCostPer1k: p.outputCostPer1k,
      apiKeyEnc: p.apiKeyEnc, apiKeyLast4: p.keyLast4, isActive: p.isActive,
    };
  }
  async createAiProvider(p: AiProviderRecord) {
    await this.db.aiProvider.create({ data: { id: p.id, createdAt: new Date(p.createdAt), ...this.aiProviderData(p) } });
  }
  async findAiProvider(id: string) {
    const p = await this.db.aiProvider.findUnique({ where: { id } });
    return p ? this.mapAiProvider(p) : undefined;
  }
  async listAiProviders(workspaceId: string) {
    const rows = await this.db.aiProvider.findMany({ where: { workspaceId }, orderBy: { createdAt: 'asc' } });
    return rows.map((p) => this.mapAiProvider(p));
  }
  async updateAiProvider(p: AiProviderRecord) {
    await this.db.aiProvider.update({ where: { id: p.id }, data: this.aiProviderData(p) });
  }
  async deleteAiProvider(id: string) { await this.db.aiProvider.delete({ where: { id } }); }
  async createAiUsage(u: AiUsageRecord) {
    await this.db.aiUsageLog.create({ data: { id: u.id, workspaceId: u.workspaceId, userId: u.userId, providerId: u.providerId, providerKind: u.providerKind, modelName: u.modelName, feature: u.feature, inputTokens: u.inputTokens, outputTokens: u.outputTokens, costUsd: u.costUsd, latencyMs: u.latencyMs, createdAt: new Date(u.createdAt) } });
  }
  async listAiUsage(workspaceId: string, sinceIso: string) {
    const rows = await this.db.aiUsageLog.findMany({ where: { workspaceId, createdAt: { gte: new Date(sinceIso) } }, orderBy: { createdAt: 'asc' } });
    return rows.map((u) => ({ id: u.id, workspaceId: u.workspaceId, userId: u.userId, providerId: u.providerId, providerKind: u.providerKind as AiProviderKind | null, modelName: u.modelName, feature: u.feature, inputTokens: u.inputTokens, outputTokens: u.outputTokens, costUsd: Number(u.costUsd.toString()), latencyMs: u.latencyMs, createdAt: iso(u.createdAt) }));
  }
  private mapFinding(f: { id: string; source: string; severity: string; category: string; filePath: string | null; lineStart: number | null; evidence: string; description: string; suggestion: string | null; confidence: number }): CodeReviewFinding {
    return { id: f.id, source: f.source === 'ai' ? 'ai' : 'static', severity: f.severity.toLowerCase() as FindingSeverity, category: f.category, filePath: f.filePath, line: f.lineStart, evidence: f.evidence, explanation: f.description, suggestion: f.suggestion ?? '', confidence: f.confidence };
  }
  private mapReview(r: { id: string; workspaceId: string; title: string | null; status: string; summary: string | null; aiUsed: boolean; aiError: string | null; createdAt: Date; updatedAt: Date; findings: Array<Parameters<PrismaStore['mapFinding']>[0]> }): AiCodeReview {
    return { id: r.id, workspaceId: r.workspaceId, title: r.title ?? '', status: r.status.toLowerCase(), summary: r.summary ?? '', aiUsed: r.aiUsed, aiError: r.aiError, findings: r.findings.map((f) => this.mapFinding(f)), createdAt: iso(r.createdAt), updatedAt: iso(r.updatedAt) };
  }
  async createCodeReview(r: AiCodeReview) {
    await this.db.aiCodeReview.create({
      data: {
        id: r.id, workspaceId: r.workspaceId, title: r.title, status: 'COMPLETED', summary: r.summary,
        aiUsed: r.aiUsed, aiError: r.aiError, completedAt: new Date(), createdAt: new Date(r.createdAt),
        findings: { create: r.findings.map((f) => ({ id: f.id, workspaceId: r.workspaceId, severity: f.severity.toUpperCase() as 'HIGH', category: f.category, filePath: f.filePath, lineStart: f.line, lineEnd: f.line, title: f.category, description: f.explanation, suggestion: f.suggestion, source: f.source, evidence: f.evidence, confidence: f.confidence })) },
      },
    });
  }
  async findCodeReview(id: string) {
    const r = await this.db.aiCodeReview.findUnique({ where: { id }, include: { findings: true } });
    return r ? this.mapReview(r) : undefined;
  }
  async listCodeReviews(workspaceId: string) {
    const rows = await this.db.aiCodeReview.findMany({ where: { workspaceId }, include: { findings: true }, orderBy: { createdAt: 'desc' }, take: 50 });
    return rows.map((r) => this.mapReview(r));
  }
  private mapDraft(d: { id: string; workspaceId: string; createdById: string; description: string; status: string; plan: unknown; projectId: string | null; createdAt: Date; updatedAt: Date }): AiProjectDraft & { createdById: string } {
    return { id: d.id, workspaceId: d.workspaceId, createdById: d.createdById, description: d.description, status: d.status as AiProjectDraft['status'], plan: d.plan as ProjectPlan, projectId: d.projectId, createdAt: iso(d.createdAt), updatedAt: iso(d.updatedAt) };
  }
  async createProjectDraft(d: AiProjectDraft & { createdById: string }) {
    await this.db.aiProjectDraft.create({ data: { id: d.id, workspaceId: d.workspaceId, createdById: d.createdById, description: d.description, status: d.status, plan: d.plan as object, projectId: d.projectId, createdAt: new Date(d.createdAt) } });
  }
  async findProjectDraft(id: string) {
    const d = await this.db.aiProjectDraft.findUnique({ where: { id } });
    return d ? this.mapDraft(d) : undefined;
  }
  async listProjectDrafts(workspaceId: string) {
    const rows = await this.db.aiProjectDraft.findMany({ where: { workspaceId }, orderBy: { createdAt: 'desc' }, take: 50 });
    return rows.map((d) => this.mapDraft(d));
  }
  async updateProjectDraft(d: AiProjectDraft & { createdById: string }) {
    await this.db.aiProjectDraft.update({ where: { id: d.id }, data: { status: d.status, plan: d.plan as object, projectId: d.projectId } });
  }
  async createAiDocument(d: AiDocument, chunks: AiChunkRecord[]) {
    // One implicit knowledge base per workspace for this phase.
    const kb = await this.db.knowledgeBase.upsert({
      where: { workspaceId_name: { workspaceId: d.workspaceId, name: 'Default' } },
      create: { workspaceId: d.workspaceId, name: 'Default' }, update: {},
    });
    await this.db.document.create({
      data: {
        id: d.id, workspaceId: d.workspaceId, knowledgeBaseId: kb.id, title: d.title,
        sourceType: 'upload', embeddingMethod: d.embeddingMethod, status: 'INDEXED',
        createdAt: new Date(d.createdAt),
        chunks: { create: chunks.map((c) => ({ id: c.id, workspaceId: c.workspaceId, chunkIndex: c.chunkIndex, content: c.content, tokenCount: Math.ceil(c.content.length / 4), embedding: { method: c.embeddingMethod, vector: c.embedding } as object, embeddingModel: c.embeddingModel ?? null, embeddingDimension: c.embeddingDimension ?? (c.embedding.length || null) })) },
      },
    });
  }
  private mapDocument(d: { id: string; workspaceId: string; title: string; embeddingMethod: string; createdAt: Date; updatedAt: Date; _count?: { chunks: number } }): AiDocument {
    return { id: d.id, workspaceId: d.workspaceId, title: d.title, chunkCount: d._count?.chunks ?? 0, embeddingMethod: d.embeddingMethod === 'provider' ? 'provider' : 'local-hash', createdAt: iso(d.createdAt), updatedAt: iso(d.updatedAt) };
  }
  async findAiDocument(id: string) {
    const d = await this.db.document.findUnique({ where: { id }, include: { _count: { select: { chunks: true } } } });
    return d && !d.deletedAt ? this.mapDocument(d) : undefined;
  }
  async listAiDocuments(workspaceId: string) {
    const rows = await this.db.document.findMany({ where: { workspaceId, deletedAt: null }, include: { _count: { select: { chunks: true } } }, orderBy: { createdAt: 'desc' }, take: 100 });
    return rows.map((d) => this.mapDocument(d));
  }
  async deleteAiDocument(id: string) { await this.db.document.delete({ where: { id } }); } // chunks cascade
  async listAiChunks(workspaceId: string) {
    const rows = await this.db.documentChunk.findMany({ where: { workspaceId }, include: { document: { select: { title: true, deletedAt: true } } }, take: 5000 });
    return rows.filter((c) => !c.document.deletedAt).map((c) => {
      // Legacy Json is {method, vector} (this store) or a bare number[]
      // (schema/backfill shape); accept both, never guess a method.
      const raw = c.embedding as { method?: string; vector?: number[] } | number[] | null;
      const emb = Array.isArray(raw) ? { vector: raw } : (raw ?? {});
      return { id: c.id, workspaceId: c.workspaceId, documentId: c.documentId, documentTitle: c.document.title, chunkIndex: c.chunkIndex, content: c.content, embeddingMethod: emb.method === 'provider' ? 'provider' as const : 'local-hash' as const, embedding: Array.isArray(emb.vector) ? emb.vector : [], embeddingModel: c.embeddingModel, embeddingDimension: c.embeddingDimension };
    });
  }
  private mapConversation(c: { id: string; workspaceId: string; userId: string; title: string | null; createdAt: Date; updatedAt: Date }): AiConversation {
    return { id: c.id, workspaceId: c.workspaceId, userId: c.userId, title: c.title ?? '', createdAt: iso(c.createdAt), updatedAt: iso(c.updatedAt) };
  }
  async createAiConversation(c: AiConversation) {
    await this.db.aiConversation.create({ data: { id: c.id, workspaceId: c.workspaceId, userId: c.userId, title: c.title, createdAt: new Date(c.createdAt) } });
  }
  async findAiConversation(id: string) {
    const c = await this.db.aiConversation.findUnique({ where: { id } });
    return c && !c.deletedAt ? this.mapConversation(c) : undefined;
  }
  async listAiConversations(workspaceId: string, userId: string) {
    const rows = await this.db.aiConversation.findMany({ where: { workspaceId, userId, deletedAt: null }, orderBy: { updatedAt: 'desc' }, take: 50 });
    return rows.map((c) => this.mapConversation(c));
  }
  async updateAiConversation(c: AiConversation) {
    await this.db.aiConversation.update({ where: { id: c.id }, data: { title: c.title } });
  }
  async createAiMessage(m: AiMessage) {
    await this.db.aiMessage.create({ data: { id: m.id, workspaceId: m.workspaceId, conversationId: m.conversationId, role: m.role.toUpperCase() as 'USER', content: m.content, createdAt: new Date(m.createdAt) } });
  }
  async listAiMessages(conversationId: string) {
    const rows = await this.db.aiMessage.findMany({ where: { conversationId }, orderBy: { createdAt: 'asc' }, take: 200 });
    return rows.map((m) => ({ id: m.id, workspaceId: m.workspaceId, conversationId: m.conversationId, role: m.role.toLowerCase() as AiMessage['role'], content: m.content, createdAt: iso(m.createdAt) }));
  }

  // Phase 5: security center + monitoring
  async findWorkspaceBySlug(slug: string) {
    const w = await this.db.workspace.findUnique({ where: { slug } });
    return w && !w.deletedAt ? this.mapWorkspace(w) : undefined;
  }
  private mapScan(x: { id: string; workspaceId: string; repositoryId: string | null; scanType: string; source: string; status: string; summary: unknown; createdAt: Date; completedAt: Date | null }): SecurityScan {
    return { id: x.id, workspaceId: x.workspaceId, repositoryId: x.repositoryId,
      scanType: x.scanType as SecurityScan['scanType'], source: x.source,
      status: x.status === 'FAILED' ? 'failed' : 'completed',
      summary: (x.summary ?? {}) as Record<string, unknown>,
      createdAt: iso(x.createdAt), completedAt: isoOrNull(x.completedAt) };
  }
  private mapSecurityFinding(x: { id: string; workspaceId: string; scanId: string | null; source: string; category: string; title: string; description: string | null; severity: string; status: string; cveId: string | null; packageName: string | null; packageVersion: string | null; fixedVersion: string | null; evidence: string | null; taskId: string | null; filePath: string | null; line: number | null; createdAt: Date; updatedAt: Date }): SecurityFinding {
    const statusMap: Record<string, SecurityFinding['status']> = { OPEN: 'open', TRIAGED: 'acknowledged', ACKNOWLEDGED: 'acknowledged', ACCEPTED_RISK: 'acknowledged', FIXED: 'resolved', RESOLVED: 'resolved', FALSE_POSITIVE: 'false_positive' };
    return { id: x.id, workspaceId: x.workspaceId, scanId: x.scanId, source: x.source, category: x.category,
      title: x.title, description: x.description ?? '', severity: x.severity.toLowerCase() as SecurityFinding['severity'],
      status: statusMap[x.status] ?? 'open', cveId: x.cveId, packageName: x.packageName,
      packageVersion: x.packageVersion, fixedVersion: x.fixedVersion, evidence: x.evidence ?? '',
      taskId: x.taskId, filePath: x.filePath, line: x.line, createdAt: iso(x.createdAt), updatedAt: iso(x.updatedAt) };
  }
  private findingData(f: SecurityFinding) {
    return { id: f.id, workspaceId: f.workspaceId, scanId: f.scanId, source: f.source, category: f.category,
      title: f.title, description: f.description || null,
      severity: f.severity.toUpperCase() as 'CRITICAL',
      status: f.status.toUpperCase() as 'OPEN',
      cveId: f.cveId, packageName: f.packageName, packageVersion: f.packageVersion,
      fixedVersion: f.fixedVersion, evidence: f.evidence || null, taskId: f.taskId,
      filePath: f.filePath, line: f.line, createdAt: new Date(f.createdAt) };
  }
  async createSecurityScan(scan: SecurityScan, findings: SecurityFinding[]) {
    await this.inContext({ workspaceId: scan.workspaceId }, async (tx) => {
      await tx.securityScan.create({ data: { id: scan.id, workspaceId: scan.workspaceId, repositoryId: scan.repositoryId,
        scanType: scan.scanType, source: scan.source, status: scan.status === 'failed' ? 'FAILED' : 'COMPLETED',
        summary: scan.summary as object, startedAt: new Date(scan.createdAt),
        completedAt: scan.completedAt ? new Date(scan.completedAt) : null, createdAt: new Date(scan.createdAt) } });
      for (const f of findings) {
        await tx.vulnerability.create({ data: this.findingData(f) });
      }
    });
  }
  async findSecurityScan(id: string) {
    const x = await this.db.securityScan.findUnique({ where: { id } });
    return x ? this.mapScan(x) : undefined;
  }
  async listSecurityScans(workspaceId: string) {
    const rows = await this.db.securityScan.findMany({ where: { workspaceId }, orderBy: { createdAt: 'desc' }, take: 100 });
    return rows.map((x) => this.mapScan(x));
  }
  async findSecurityFinding(id: string) {
    const x = await this.db.vulnerability.findUnique({ where: { id } });
    return x ? this.mapSecurityFinding(x) : undefined;
  }
  async listSecurityFindings(workspaceId: string, filter: { status?: string; severity?: string; scanId?: string }) {
    const rows = await this.db.vulnerability.findMany({
      where: { workspaceId,
        ...(filter.status ? { status: filter.status.toUpperCase() as 'OPEN' } : {}),
        ...(filter.severity ? { severity: filter.severity.toUpperCase() as 'CRITICAL' } : {}),
        ...(filter.scanId ? { scanId: filter.scanId } : {}) },
      orderBy: { createdAt: 'desc' }, take: 1000 });
    const order: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
    return rows.map((x) => this.mapSecurityFinding(x)).sort((a, b) => order[a.severity] - order[b.severity]);
  }
  async updateSecurityFinding(f: SecurityFinding) {
    const { id: _id, createdAt: _c, ...data } = this.findingData(f);
    await this.db.vulnerability.update({ where: { id: f.id }, data: { ...data, fixedAt: f.status === 'resolved' ? new Date() : null } });
  }
  private mapMonitor(x: { id: string; workspaceId: string; name: string; url: string; method: string; intervalSeconds: number; expectedStatus: number; timeoutMs: number; keyword: string | null; isPublic: boolean; enabled: boolean; consecutiveFailures: number; sslExpiresAt: Date | null; status: string; lastCheckedAt: Date | null; createdAt: Date; updatedAt: Date }): ApiMonitor {
    return { id: x.id, workspaceId: x.workspaceId, name: x.name, url: x.url, method: x.method,
      intervalSeconds: x.intervalSeconds, expectedStatus: x.expectedStatus, timeoutMs: x.timeoutMs,
      keyword: x.keyword, isPublic: x.isPublic, enabled: x.enabled,
      status: x.status.toLowerCase() as ApiMonitor['status'], consecutiveFailures: x.consecutiveFailures,
      lastCheckedAt: isoOrNull(x.lastCheckedAt), sslExpiresAt: isoOrNull(x.sslExpiresAt),
      createdAt: iso(x.createdAt), updatedAt: iso(x.updatedAt) };
  }
  private monitorData(m: ApiMonitor) {
    return { id: m.id, workspaceId: m.workspaceId, name: m.name, url: m.url, method: m.method,
      intervalSeconds: m.intervalSeconds, expectedStatus: m.expectedStatus, timeoutMs: m.timeoutMs,
      keyword: m.keyword, isPublic: m.isPublic, enabled: m.enabled, consecutiveFailures: m.consecutiveFailures,
      sslExpiresAt: m.sslExpiresAt ? new Date(m.sslExpiresAt) : null,
      status: m.status.toUpperCase() as 'UNKNOWN',
      lastCheckedAt: m.lastCheckedAt ? new Date(m.lastCheckedAt) : null, createdAt: new Date(m.createdAt) };
  }
  async createMonitor(m: ApiMonitor) { await this.db.apiMonitor.create({ data: this.monitorData(m) }); }
  async findMonitor(id: string) {
    const x = await this.db.apiMonitor.findUnique({ where: { id } });
    return x ? this.mapMonitor(x) : undefined;
  }
  async listMonitors(workspaceId: string) {
    const rows = await this.db.apiMonitor.findMany({ where: { workspaceId }, orderBy: { createdAt: 'asc' }, take: 200 });
    return rows.map((x) => this.mapMonitor(x));
  }
  async listEnabledMonitors() {
    const rows = await this.db.apiMonitor.findMany({ where: { enabled: true }, take: 500 });
    return rows.map((x) => this.mapMonitor(x));
  }
  async updateMonitor(m: ApiMonitor) {
    const { id: _id, createdAt: _c, ...data } = this.monitorData(m);
    await this.db.apiMonitor.update({ where: { id: m.id }, data });
  }
  async deleteMonitor(id: string) { await this.db.apiMonitor.delete({ where: { id } }); }
  async createMonitorCheck(c: MonitorCheck) {
    await this.db.monitorCheck.create({ data: { id: c.id, workspaceId: c.workspaceId, monitorId: c.monitorId,
      statusCode: c.statusCode, responseMs: c.responseMs, isUp: c.isUp, error: c.error,
      checkedAt: new Date(c.checkedAt), createdAt: new Date(c.checkedAt) } });
  }
  async listMonitorChecks(monitorId: string, limit: number) {
    const rows = await this.db.monitorCheck.findMany({ where: { monitorId }, orderBy: { checkedAt: 'desc' }, take: limit });
    return rows.map((x) => ({ id: x.id, workspaceId: x.workspaceId, monitorId: x.monitorId, statusCode: x.statusCode,
      responseMs: x.responseMs, isUp: x.isUp, error: x.error, checkedAt: iso(x.checkedAt) }));
  }
  private mapIncident(x: { id: string; workspaceId: string; monitorId: string | null; title: string; description: string | null; severity: string; status: string; startedAt: Date; resolvedAt: Date | null; createdAt: Date; updatedAt: Date }): Incident {
    return { id: x.id, workspaceId: x.workspaceId, monitorId: x.monitorId, title: x.title,
      description: x.description ?? '', severity: x.severity.toLowerCase() as Incident['severity'],
      status: x.status === 'RESOLVED' ? 'resolved' : 'open',
      startedAt: iso(x.startedAt), resolvedAt: isoOrNull(x.resolvedAt),
      createdAt: iso(x.createdAt), updatedAt: iso(x.updatedAt) };
  }
  async createIncident(i: Incident) {
    await this.db.incident.create({ data: { id: i.id, workspaceId: i.workspaceId, monitorId: i.monitorId,
      title: i.title, description: i.description || null, severity: i.severity.toUpperCase() as 'HIGH',
      status: i.status === 'resolved' ? 'RESOLVED' : 'OPEN',
      startedAt: new Date(i.startedAt), resolvedAt: i.resolvedAt ? new Date(i.resolvedAt) : null,
      createdAt: new Date(i.createdAt) } });
  }
  async findOpenIncident(monitorId: string) {
    const x = await this.db.incident.findFirst({ where: { monitorId, status: { not: 'RESOLVED' } }, orderBy: { startedAt: 'desc' } });
    return x ? this.mapIncident(x) : undefined;
  }
  async listIncidents(workspaceId: string) {
    const rows = await this.db.incident.findMany({ where: { workspaceId }, orderBy: { startedAt: 'desc' }, take: 100 });
    return rows.map((x) => this.mapIncident(x));
  }
  async updateIncident(i: Incident) {
    await this.db.incident.update({ where: { id: i.id }, data: {
      status: i.status === 'resolved' ? 'RESOLVED' : 'OPEN',
      resolvedAt: i.resolvedAt ? new Date(i.resolvedAt) : null, title: i.title, description: i.description || null } });
  }

  // ---- Phase 6: CRM / billing / collaboration / automation entities.
  // Each kind maps to its real Prisma table; converters translate the shared
  // API shape (lowercase enums, ISO dates, plain numbers) to/from columns.
  private businessDelegate(kind: BusinessEntityKind): {
    upsert: (args: unknown) => Promise<unknown>;
    findUnique: (args: unknown) => Promise<Record<string, unknown> | null>;
    findMany: (args: unknown) => Promise<Array<Record<string, unknown>>>;
    delete: (args: unknown) => Promise<unknown>;
  } {
    const map: Record<BusinessEntityKind, string> = {
      client: 'client', contact: 'contact', lead: 'lead', opportunity: 'opportunity',
      proposal: 'proposal', followUp: 'followUp', plan: 'subscriptionPlan',
      subscription: 'subscription', coupon: 'coupon', invoice: 'invoice',
      payment: 'payment', channel: 'channel', message: 'message',
      messageReaction: 'messageReaction', automation: 'automationWorkflow',
      automationExecution: 'automationExecution',
    };
    return (this.db as unknown as Record<string, never>)[map[kind]];
  }

  private static readonly BUSINESS_FIELDS: Record<BusinessEntityKind, string[]> = {
    client: ['id', 'workspaceId', 'name', 'company', 'email', 'phone', 'notes', 'userId', 'status', 'createdAt', 'updatedAt'],
    contact: ['id', 'workspaceId', 'clientId', 'name', 'email', 'phone', 'role', 'createdAt', 'updatedAt'],
    lead: ['id', 'workspaceId', 'clientId', 'ownerId', 'name', 'email', 'source', 'status', 'score', 'notes', 'nextFollowUpAt', 'createdAt', 'updatedAt'],
    opportunity: ['id', 'workspaceId', 'clientId', 'leadId', 'ownerId', 'name', 'stage', 'amount', 'currency', 'probability', 'closeDate', 'createdAt', 'updatedAt'],
    proposal: ['id', 'workspaceId', 'clientId', 'opportunityId', 'title', 'body', 'status', 'items', 'currency', 'taxRate', 'subtotal', 'taxTotal', 'total', 'validUntil', 'sentAt', 'acceptedAt', 'projectId', 'createdAt', 'updatedAt'],
    followUp: ['id', 'workspaceId', 'entityType', 'entityId', 'title', 'dueAt', 'doneAt', 'assigneeId', 'createdAt', 'updatedAt'],
    plan: ['id', 'workspaceId', 'slug', 'name', 'tier', 'interval', 'price', 'currency', 'limits', 'features', 'isActive', 'createdAt', 'updatedAt'],
    subscription: ['id', 'workspaceId', 'planId', 'status', 'provider', 'providerCustomerId', 'providerSubscriptionId', 'currentPeriodStart', 'currentPeriodEnd', 'cancelAtPeriodEnd', 'trialEndsAt', 'couponCode', 'createdAt', 'updatedAt'],
    coupon: ['id', 'workspaceId', 'code', 'percentOff', 'amountOff', 'currency', 'maxRedemptions', 'redeemedCount', 'expiresAt', 'isActive', 'createdAt', 'updatedAt'],
    invoice: ['id', 'workspaceId', 'clientId', 'subscriptionId', 'number', 'status', 'currency', 'items', 'subtotal', 'discount', 'taxRate', 'taxTotal', 'total', 'amountPaid', 'issuedAt', 'dueDate', 'paidAt', 'notes', 'createdAt', 'updatedAt'],
    payment: ['id', 'workspaceId', 'invoiceId', 'subscriptionId', 'amount', 'currency', 'method', 'status', 'reference', 'note', 'paidAt', 'createdAt'],
    channel: ['id', 'workspaceId', 'projectId', 'name', 'type', 'topic', 'memberIds', 'createdAt', 'updatedAt'],
    message: ['id', 'workspaceId', 'channelId', 'authorId', 'authorName', 'parentId', 'body', 'mentions', 'pinnedAt', 'editedAt', 'createdAt', 'updatedAt'],
    messageReaction: ['id', 'workspaceId', 'messageId', 'userId', 'emoji', 'createdAt'],
    automation: ['id', 'workspaceId', 'name', 'description', 'status', 'trigger', 'conditions', 'actions', 'createdAt', 'updatedAt'],
    automationExecution: ['id', 'workspaceId', 'workflowId', 'status', 'trigger', 'output', 'error', 'createdAt', 'completedAt'],
  };
  private static readonly DATE_FIELDS = new Set(['createdAt', 'updatedAt', 'nextFollowUpAt', 'closeDate', 'validUntil', 'sentAt', 'acceptedAt', 'dueAt', 'doneAt', 'currentPeriodStart', 'currentPeriodEnd', 'trialEndsAt', 'expiresAt', 'issuedAt', 'dueDate', 'paidAt', 'pinnedAt', 'editedAt', 'completedAt']);
  private static readonly ENUM_FIELDS = new Set(['status', 'stage', 'tier', 'interval', 'type']);

  private businessToDb(kind: BusinessEntityKind, record: BusinessRecord): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const field of PrismaStore.BUSINESS_FIELDS[kind]) {
      let value = record[field];
      if (value === undefined) continue;
      if (kind === 'automation' && (field === 'trigger' || field === 'conditions' || field === 'actions')) continue;
      const column = kind === 'plan' && field === 'price' ? 'priceUsd'
        : kind === 'invoice' && field === 'items' ? 'itemsJson' : field;
      if (typeof value === 'string' && PrismaStore.DATE_FIELDS.has(field)) value = new Date(value);
      else if (typeof value === 'string' && PrismaStore.ENUM_FIELDS.has(field) && kind !== 'client' && kind !== 'payment') value = kind === 'automationExecution' && value === 'skipped' ? 'CANCELLED' : value.toUpperCase();
      out[column] = value;
    }
    if (kind === 'automation') {
      out.definition = { trigger: record.trigger, conditions: record.conditions, actions: record.actions };
    }
    if (kind === 'automationExecution') out.startedAt = record.createdAt ? new Date(record.createdAt as string) : new Date();
    if (kind === 'proposal' && record.total !== undefined) out.amount = record.total;
    return out;
  }

  private businessFromDb(kind: BusinessEntityKind, row: Record<string, unknown>): BusinessRecord {
    const out: Record<string, unknown> = {};
    for (const field of PrismaStore.BUSINESS_FIELDS[kind]) {
      const column = kind === 'plan' && field === 'price' ? 'priceUsd'
        : kind === 'invoice' && field === 'items' ? 'itemsJson' : field;
      let value = row[column];
      if (value instanceof Date) value = value.toISOString();
      else if (value !== null && typeof value === 'object' && 'toNumber' in (value as object)
        && typeof (value as { toNumber: unknown }).toNumber === 'function') {
        value = (value as { toNumber: () => number }).toNumber();
      } else if (typeof value === 'string' && PrismaStore.ENUM_FIELDS.has(field) && kind !== 'client' && kind !== 'payment') {
        value = kind === 'automationExecution' && value === 'CANCELLED' ? 'skipped' : value.toLowerCase();
      }
      out[field] = value ?? null;
    }
    if (kind === 'automation') {
      const def = (row.definition ?? {}) as { trigger?: unknown; conditions?: unknown; actions?: unknown };
      out.trigger = def.trigger ?? { type: 'task.created' };
      out.conditions = def.conditions ?? [];
      out.actions = def.actions ?? [];
    }
    return out as BusinessRecord;
  }

  async putBusinessEntity(kind: BusinessEntityKind, record: BusinessRecord) {
    const data = this.businessToDb(kind, record);
    const { id, createdAt, ...update } = data;
    await this.businessDelegate(kind).upsert({ where: { id: record.id }, create: data, update });
  }
  async getBusinessEntity<T extends BusinessRecord>(kind: BusinessEntityKind, id: string) {
    const row = await this.businessDelegate(kind).findUnique({ where: { id } });
    if (!row || row.deletedAt) return undefined;
    return this.businessFromDb(kind, row) as T;
  }
  async listBusinessEntities<T extends BusinessRecord>(kind: BusinessEntityKind, workspaceId: string) {
    const where: Record<string, unknown> = { workspaceId };
    if (kind === 'client' || kind === 'channel' || kind === 'message' || kind === 'automation') where.deletedAt = null;
    const rows = await this.businessDelegate(kind).findMany({ where, orderBy: { createdAt: 'asc' }, take: 1000 });
    return rows.map((r) => this.businessFromDb(kind, r) as T);
  }
  async deleteBusinessEntity(kind: BusinessEntityKind, id: string) {
    await this.businessDelegate(kind).delete({ where: { id } });
  }

  // ---- Phase 7: push device registration (unique token; re-registering
  // under another user transfers ownership via the upsert update branch)
  private mapPushDevice(x: { id: string; userId: string; token: string; platform: string; deviceName: string | null; lastSeenAt: Date; createdAt: Date; updatedAt: Date }): PushDeviceRecord {
    return {
      id: x.id, userId: x.userId, token: x.token,
      platform: x.platform.toLowerCase() as PushDeviceRecord['platform'],
      deviceName: x.deviceName, lastSeenAt: iso(x.lastSeenAt),
      createdAt: iso(x.createdAt), updatedAt: iso(x.updatedAt),
    };
  }
  async upsertPushDevice(d: PushDeviceRecord) {
    const platform = d.platform.toUpperCase() as 'IOS' | 'ANDROID' | 'WEB';
    const row = await this.db.pushDevice.upsert({
      where: { token: d.token },
      create: {
        id: d.id, userId: d.userId, token: d.token, platform,
        deviceName: d.deviceName, lastSeenAt: new Date(d.lastSeenAt),
        createdAt: new Date(d.createdAt), updatedAt: new Date(d.updatedAt),
      },
      update: {
        userId: d.userId, platform, deviceName: d.deviceName,
        lastSeenAt: new Date(d.lastSeenAt),
      },
    });
    return this.mapPushDevice(row);
  }
  async listPushDevices(userId: string) {
    const rows = await this.db.pushDevice.findMany({
      where: { userId }, orderBy: { lastSeenAt: 'desc' }, take: 100,
    });
    return rows.map((x) => this.mapPushDevice(x));
  }
  async deletePushDevice(userId: string, tokenOrId: string) {
    const r = await this.db.pushDevice.deleteMany({
      where: { userId, OR: [{ id: tokenOrId }, { token: tokenOrId }] },
    });
    return r.count > 0;
  }

  // ---- Phase 8: platform / Super Admin + readiness.
  // Uses the FeatureFlag model from the init migration (workspaceId=null =
  // global flag); no new schema/migration was needed. Note the DB unique
  // index on (workspaceId,key) does not dedupe NULL-workspace rows in
  // Postgres, so global upserts go through findFirst + create/update and
  // concurrent first-writes of the same key could duplicate a row — the
  // admin surface is low-traffic and reads take the most recently updated.
  async ping() { await this.db.$queryRaw`SELECT 1`; }

  /**
   * Phase 10 startup guard: RLS is silently inert when the API connects as
   * table owner, superuser, or a BYPASSRLS role, so inspect the connecting
   * role in pg_roles (+ public-table ownership) at boot. create-app.ts
   * refuses to start in production when `safe` is false and warns
   * elsewhere. The query itself needs no tenant context (catalog read).
   */
  async checkDatabaseRole(): Promise<DatabaseRoleCheck> {
    const rows = await this.base.$queryRaw<Array<{
      role: string; is_superuser: boolean; bypass_rls: boolean; owned_tables: number;
    }>>`
      SELECT current_user AS role,
             COALESCE((SELECT rolsuper FROM pg_roles WHERE rolname = current_user), false) AS is_superuser,
             COALESCE((SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user), false) AS bypass_rls,
             (SELECT count(*)::int FROM pg_class c
                JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = 'public' AND c.relkind = 'r'
                 AND pg_get_userbyid(c.relowner) = current_user) AS owned_tables`;
    const row = rows[0] ?? { role: 'unknown', is_superuser: false, bypass_rls: false, owned_tables: 0 };
    return evaluateDatabaseRole({
      role: row.role, isSuperuser: row.is_superuser,
      bypassRls: row.bypass_rls, ownedTables: Number(row.owned_tables),
    });
  }
  private mapFeatureFlag(x: { key: string; enabled: boolean; description: string | null; createdAt: Date; updatedAt: Date }): FeatureFlagRecord {
    return { key: x.key, enabled: x.enabled, description: x.description ?? '', createdAt: iso(x.createdAt), updatedAt: iso(x.updatedAt) };
  }
  async listFeatureFlags() {
    const rows = await this.db.featureFlag.findMany({
      where: { workspaceId: null }, orderBy: [{ key: 'asc' }, { updatedAt: 'desc' }],
    });
    const byKey = new Map<string, FeatureFlagRecord>();
    for (const row of rows) if (!byKey.has(row.key)) byKey.set(row.key, this.mapFeatureFlag(row));
    return [...byKey.values()];
  }
  async getFeatureFlag(key: string) {
    const row = await this.db.featureFlag.findFirst({
      where: { workspaceId: null, key }, orderBy: { updatedAt: 'desc' },
    });
    return row ? this.mapFeatureFlag(row) : undefined;
  }
  async upsertFeatureFlag(f: FeatureFlagRecord) {
    const existing = await this.db.featureFlag.findFirst({
      where: { workspaceId: null, key: f.key }, orderBy: { updatedAt: 'desc' },
    });
    const row = existing
      ? await this.db.featureFlag.update({
          where: { id: existing.id },
          data: { enabled: f.enabled, description: f.description },
        })
      : await this.db.featureFlag.create({
          data: { workspaceId: null, key: f.key, enabled: f.enabled, description: f.description },
        });
    return this.mapFeatureFlag(row);
  }
  async deleteFeatureFlag(key: string) {
    const r = await this.db.featureFlag.deleteMany({ where: { workspaceId: null, key } });
    return r.count > 0;
  }
  async platformWorkspaces(limit: number, offset: number) {
    const [rows, total] = await Promise.all([
      this.db.workspace.findMany({
        where: { deletedAt: null },
        orderBy: { createdAt: 'asc' }, skip: offset, take: limit,
        select: {
          id: true, name: true, slug: true, planTier: true, createdAt: true,
          _count: { select: { members: true, projects: true } },
        },
      }),
      this.db.workspace.count({ where: { deletedAt: null } }),
    ]);
    return {
      rows: rows.map((w) => ({
        id: w.id, name: w.name, slug: w.slug, planTier: w.planTier.toLowerCase(),
        memberCount: w._count.members, projectCount: w._count.projects,
        createdAt: iso(w.createdAt),
      })),
      total,
    };
  }
  async platformCounts(): Promise<PlatformCounts> {
    const [workspaces, users, projects, monitors, monitorsEnabled, automations, automationsActive] =
      await Promise.all([
        this.db.workspace.count({ where: { deletedAt: null } }),
        this.db.user.count({ where: { deletedAt: null } }),
        this.db.project.count({ where: { deletedAt: null } }),
        this.db.apiMonitor.count(),
        this.db.apiMonitor.count({ where: { enabled: true } }),
        this.db.automationWorkflow.count({ where: { deletedAt: null } }),
        this.db.automationWorkflow.count({ where: { deletedAt: null, status: 'ACTIVE' } }),
      ]);
    return { workspaces, users, projects, monitors, monitorsEnabled, automations, automationsActive };
  }
  async listAdminAudit(limit: number) {
    const rows = await this.db.auditLog.findMany({
      where: { action: { startsWith: 'admin.' } },
      orderBy: { createdAt: 'desc' }, take: limit,
    });
    return rows.map((a) => ({ id: a.id, workspaceId: a.workspaceId, actorId: a.actorId, action: a.action, entityType: a.entityType, entityId: a.entityId, metadata: (a.metadata ?? {}) as Record<string, unknown>, createdAt: iso(a.createdAt) }));
  }

  // ---- Phase 10 (W8): stored files + support tickets.
  // RLS: StoredFile/SupportTicket carry workspaceId policies; file paths
  // run tenant-bound after the membership gate, the admin ticket queue
  // runs on the explicit system lane (platform admin, audited).
  // scanStatus 'unavailable' has no DB enum value: persisted as SKIPPED
  // with scanDetails.status='unavailable' and mapped back on read, so the
  // API never reports an unscanned file as clean or as policy-skipped.
  private mapStoredFile(r: {
    id: string; workspaceId: string; storageKey: string; bucket: string | null;
    provider: string; originalName: string | null; mimeType: string; sizeBytes: bigint;
    checksumSha256: string | null; uploadedById: string | null; scanStatus: string;
    scannedAt: Date | null; scanDetails: unknown; purpose: string | null;
    metadata: unknown; deletedAt: Date | null; createdAt: Date; updatedAt: Date;
  }): StoredFileRecord {
    const scanDetails = (r.scanDetails ?? null) as Record<string, unknown> | null;
    const scanStatus = r.scanStatus === 'SKIPPED' && scanDetails?.status === 'unavailable'
      ? 'unavailable' as const
      : r.scanStatus.toLowerCase() as StoredFileRecord['scanStatus'];
    return {
      id: r.id, workspaceId: r.workspaceId, storageKey: r.storageKey, bucket: r.bucket,
      provider: r.provider.toLowerCase() as StoredFileRecord['provider'],
      originalName: r.originalName, mimeType: r.mimeType, sizeBytes: Number(r.sizeBytes),
      checksumSha256: r.checksumSha256, uploadedById: r.uploadedById, scanStatus,
      scannedAt: isoOrNull(r.scannedAt), scanDetails, purpose: r.purpose,
      metadata: (r.metadata ?? {}) as Record<string, unknown>,
      deletedAt: isoOrNull(r.deletedAt), createdAt: iso(r.createdAt), updatedAt: iso(r.updatedAt),
    };
  }
  private storedFileData(f: StoredFileRecord) {
    return {
      workspaceId: f.workspaceId, storageKey: f.storageKey, bucket: f.bucket,
      provider: f.provider.toUpperCase() as 'LOCAL' | 'S3' | 'R2' | 'MINIO',
      originalName: f.originalName, mimeType: f.mimeType, sizeBytes: BigInt(f.sizeBytes),
      checksumSha256: f.checksumSha256, uploadedById: f.uploadedById,
      scanStatus: (f.scanStatus === 'unavailable' ? 'SKIPPED' : f.scanStatus.toUpperCase()) as
        'PENDING' | 'CLEAN' | 'INFECTED' | 'FAILED' | 'SKIPPED',
      scannedAt: f.scannedAt ? new Date(f.scannedAt) : null,
      scanDetails: (f.scanDetails ?? undefined) as object | undefined,
      purpose: f.purpose, metadata: f.metadata as object,
      deletedAt: f.deletedAt ? new Date(f.deletedAt) : null,
    };
  }
  async createStoredFile(f: StoredFileRecord) {
    await this.db.storedFile.create({
      data: { id: f.id, ...this.storedFileData(f), createdAt: new Date(f.createdAt), updatedAt: new Date(f.updatedAt) },
    });
  }
  async findStoredFile(id: string) {
    const row = await this.db.storedFile.findUnique({ where: { id } });
    return row ? this.mapStoredFile(row) : undefined;
  }
  async listStoredFiles(workspaceId: string) {
    const rows = await this.db.storedFile.findMany({
      where: { workspaceId, deletedAt: null }, orderBy: { createdAt: 'desc' }, take: 500,
    });
    return rows.map((r) => this.mapStoredFile(r));
  }
  async updateStoredFile(f: StoredFileRecord) {
    await this.db.storedFile.update({ where: { id: f.id }, data: this.storedFileData(f) });
  }
  async storedFileUsageBytes(workspaceId: string) {
    const agg = await this.db.storedFile.aggregate({
      where: { workspaceId, deletedAt: null }, _sum: { sizeBytes: true },
    });
    return Number(agg._sum.sizeBytes ?? 0n);
  }
  private mapSupportTicket(r: {
    id: string; workspaceId: string; requesterId: string; assigneeId: string | null;
    subject: string; body: string; status: string; priority: string;
    category: string | null; source: string; tags: unknown;
    firstResponseAt: Date | null; lastReplyAt: Date | null; slaDueAt: Date | null;
    resolvedAt: Date | null; closedAt: Date | null; createdAt: Date; updatedAt: Date;
  }): SupportTicketRecord {
    return {
      id: r.id, workspaceId: r.workspaceId, requesterId: r.requesterId, assigneeId: r.assigneeId,
      subject: r.subject, body: r.body,
      status: r.status.toLowerCase() as SupportTicketRecord['status'],
      priority: r.priority.toLowerCase() as SupportTicketRecord['priority'],
      category: r.category, source: r.source,
      tags: Array.isArray(r.tags) ? r.tags.filter((t): t is string => typeof t === 'string') : [],
      firstResponseAt: isoOrNull(r.firstResponseAt), lastReplyAt: isoOrNull(r.lastReplyAt),
      slaDueAt: isoOrNull(r.slaDueAt), resolvedAt: isoOrNull(r.resolvedAt),
      closedAt: isoOrNull(r.closedAt), createdAt: iso(r.createdAt), updatedAt: iso(r.updatedAt),
    };
  }
  private supportTicketData(t: SupportTicketRecord) {
    return {
      workspaceId: t.workspaceId, requesterId: t.requesterId, assigneeId: t.assigneeId,
      subject: t.subject, body: t.body,
      status: t.status.toUpperCase() as 'OPEN' | 'IN_PROGRESS' | 'WAITING' | 'RESOLVED' | 'CLOSED',
      priority: t.priority.toUpperCase() as 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT',
      category: t.category, source: t.source, tags: t.tags as object,
      firstResponseAt: t.firstResponseAt ? new Date(t.firstResponseAt) : null,
      lastReplyAt: t.lastReplyAt ? new Date(t.lastReplyAt) : null,
      slaDueAt: t.slaDueAt ? new Date(t.slaDueAt) : null,
      resolvedAt: t.resolvedAt ? new Date(t.resolvedAt) : null,
      closedAt: t.closedAt ? new Date(t.closedAt) : null,
    };
  }
  async createSupportTicket(t: SupportTicketRecord) {
    await this.db.supportTicket.create({
      data: { id: t.id, ...this.supportTicketData(t), createdAt: new Date(t.createdAt), updatedAt: new Date(t.updatedAt) },
    });
  }
  async findSupportTicket(id: string) {
    const row = await this.db.supportTicket.findUnique({ where: { id } });
    return row ? this.mapSupportTicket(row) : undefined;
  }
  async listSupportTickets(filter: { workspaceId?: string; requesterId?: string; status?: SupportTicketStatus; limit?: number }) {
    const rows = await this.db.supportTicket.findMany({
      where: {
        ...(filter.workspaceId ? { workspaceId: filter.workspaceId } : {}),
        ...(filter.requesterId ? { requesterId: filter.requesterId } : {}),
        ...(filter.status ? { status: filter.status.toUpperCase() as 'OPEN' | 'IN_PROGRESS' | 'WAITING' | 'RESOLVED' | 'CLOSED' } : {}),
      },
      orderBy: { createdAt: 'desc' }, take: Math.min(500, Math.max(1, filter.limit ?? 100)),
    });
    return rows.map((r) => this.mapSupportTicket(r));
  }
  async updateSupportTicket(t: SupportTicketRecord) {
    await this.db.supportTicket.update({ where: { id: t.id }, data: this.supportTicketData(t) });
  }

  /**
   * Phase 9 account deletion, one transaction. The service calls this under
   * runWithSystemContext (after password/MFA + sole-owner policy check):
   * deletion spans every workspace the user belongs to plus personal
   * tables, so no single tenant context can authorize it. Sole-member
   * workspaces are hard-deleted (tenant tables cascade; AuditLog keeps its
   * rows with workspaceId SetNull). The user row becomes a pseudonymized
   * tombstone instead of a hard delete: Task.createdById / Workspace.ownerId
   * are onDelete: Restrict and shared-workspace billing/audit history must
   * keep a stable actor reference.
   */
  async deleteAccount(userId: string, plan: DeleteAccountPlan): Promise<DeleteAccountResult> {
    return this.inContext({ bypass: true }, async (tx) => {
      const revokedSessions = await tx.session.count({ where: { userId, revokedAt: null } });
      const deletedDevices = await tx.pushDevice.count({ where: { userId } });
      // Personal credentials / devices / history: erased outright.
      await tx.session.deleteMany({ where: { userId } });
      await tx.pushDevice.deleteMany({ where: { userId } });
      await tx.authToken.deleteMany({ where: { userId } });
      await tx.recoveryCode.deleteMany({ where: { userId } });
      await tx.oAuthAccount.deleteMany({ where: { userId } });
      await tx.webAuthnCredential.deleteMany({ where: { userId } });
      await tx.webAuthnChallenge.deleteMany({ where: { userId } });
      await tx.loginEvent.deleteMany({ where: { OR: [{ userId }, { email: plan.originalEmail }] } });
      await tx.authDeliveryLog.deleteMany({ where: { userId } });
      await tx.notification.deleteMany({ where: { userId } });
      await tx.aiConversation.deleteMany({ where: { userId } }); // messages cascade
      await tx.invitation.deleteMany({ where: { OR: [{ invitedById: userId }, { email: plan.originalEmail }] } });
      await tx.teamMember.deleteMany({ where: { userId } });
      await tx.projectMember.deleteMany({ where: { userId } });
      await tx.channelMember.deleteMany({ where: { userId } });
      await tx.messageReaction.deleteMany({ where: { userId } });
      await tx.supportTicket.deleteMany({ where: { requesterId: userId } });
      await tx.supportTicket.updateMany({ where: { assigneeId: userId }, data: { assigneeId: null } });
      await tx.storedFile.updateMany({ where: { uploadedById: userId }, data: { uploadedById: null } });
      // Shared-workspace traces: unassign, pseudonymize display names.
      await tx.task.updateMany({ where: { assigneeId: userId }, data: { assigneeId: null } });
      await tx.message.updateMany({ where: { authorId: userId }, data: { authorName: 'Deleted user' } });
      await tx.aiUsageLog.updateMany({ where: { userId }, data: { userId: null } });
      await tx.lead.updateMany({ where: { ownerId: userId }, data: { ownerId: null } });
      await tx.opportunity.updateMany({ where: { ownerId: userId }, data: { ownerId: null } });
      // Sole-member workspaces deleted with the account (cascade).
      for (const wsId of plan.soleWorkspaceIds) {
        await tx.workspace.deleteMany({ where: { id: wsId } });
      }
      let transferredWorkspaces = 0;
      for (const tr of plan.ownershipTransfers) {
        const r = await tx.workspace.updateMany({
          where: { id: tr.workspaceId, ownerId: userId }, data: { ownerId: tr.newOwnerId },
        });
        transferredWorkspaces += r.count;
      }
      const removed = await tx.workspaceMember.deleteMany({ where: { userId } });
      // Audit log retained; scrub the real email out of metadata.
      const auditRows = await tx.auditLog.findMany({
        where: { actorId: userId }, select: { id: true, metadata: true },
      });
      const scrub = (v: unknown): unknown => {
        if (typeof v === 'string') return v.split(plan.originalEmail).join(plan.anonymizedEmail);
        if (Array.isArray(v)) return v.map(scrub);
        if (v && typeof v === 'object') {
          return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, scrub(x)]));
        }
        return v;
      };
      for (const row of auditRows) {
        const metadata = scrub(row.metadata ?? {}) as Record<string, unknown>;
        if (JSON.stringify(metadata) !== JSON.stringify(row.metadata ?? {})) {
          await tx.auditLog.update({ where: { id: row.id }, data: { metadata: metadata as object } });
        }
      }
      // Tombstone: identity erased, email freed, login impossible.
      await tx.user.update({
        where: { id: userId },
        data: {
          email: plan.anonymizedEmail, name: 'Deleted user', passwordHash: null,
          avatarUrl: null, emailVerifiedAt: null, failedLoginCount: 0,
          lockoutLevel: 0, lockedUntil: null, totpSecretEnc: null,
          totpEnabledAt: null, lastLoginAt: null, isActive: false,
          deletedAt: new Date(plan.at),
        },
      });
      return {
        deletedWorkspaces: plan.soleWorkspaceIds.length,
        removedMemberships: removed.count,
        transferredWorkspaces, revokedSessions, deletedDevices,
      };
    });
  }
  // ---------------------------------------------------------------------
  // Phase 10 (W7): GitHub App installation mapping + chunk embeddings.
  // Separate section by design (parallel workers own passkey/file parts).
  // RLS: GithubInstallation/ChunkEmbedding carry workspaceId policies.
  // create/list auto-bind from workspaceId; findByInstallationId is a
  // system-lane discovery lookup (webhook routing, 409 check) — callers
  // wrap it in runWithSystemContext and gate before exposing anything.
  // Raw pgvector SQL runs via inContext so the tenant settings are bound
  // for the whole transaction, exactly like model operations.
  private mapGithubInstallation(r: {
    id: string; workspaceId: string; installationId: bigint; accountId: bigint | null;
    accountLogin: string; accountType: string; permissions: unknown; events: unknown;
    repositorySelection: string | null; status: string; suspendedAt: Date | null;
    removedAt: Date | null; linkedById: string | null; linkedAt: Date;
    lastEventAt: Date | null; createdAt: Date; updatedAt: Date;
  }): GithubInstallationRecord {
    return {
      id: r.id, workspaceId: r.workspaceId,
      installationId: r.installationId.toString(),
      accountId: r.accountId?.toString() ?? null,
      accountLogin: r.accountLogin,
      accountType: r.accountType === 'ORGANIZATION' ? 'ORGANIZATION' : 'USER',
      permissions: (r.permissions ?? {}) as Record<string, string>,
      events: Array.isArray(r.events) ? r.events as string[] : [],
      repositorySelection: r.repositorySelection,
      status: r.status as GithubInstallationRecord['status'],
      suspendedAt: isoOrNull(r.suspendedAt), removedAt: isoOrNull(r.removedAt),
      linkedById: r.linkedById, linkedAt: iso(r.linkedAt),
      lastEventAt: isoOrNull(r.lastEventAt),
      createdAt: iso(r.createdAt), updatedAt: iso(r.updatedAt),
    };
  }
  private githubInstallationData(r: GithubInstallationRecord) {
    return {
      workspaceId: r.workspaceId,
      installationId: BigInt(r.installationId),
      accountId: r.accountId ? BigInt(r.accountId) : null,
      accountLogin: r.accountLogin, accountType: r.accountType,
      permissions: r.permissions as object, events: r.events as object,
      repositorySelection: r.repositorySelection, status: r.status,
      suspendedAt: r.suspendedAt ? new Date(r.suspendedAt) : null,
      removedAt: r.removedAt ? new Date(r.removedAt) : null,
      linkedById: r.linkedById, linkedAt: new Date(r.linkedAt),
      lastEventAt: r.lastEventAt ? new Date(r.lastEventAt) : null,
    };
  }
  async createGithubInstallation(r: GithubInstallationRecord) {
    // Global unique on installationId is the last line of defence against
    // double-binding; the service checks first for a clean 409.
    await this.db.githubInstallation.create({
      data: { id: r.id, ...this.githubInstallationData(r), createdAt: new Date(r.createdAt) },
    });
  }
  async findGithubInstallationByInstallationId(installationId: string) {
    const row = await this.db.githubInstallation.findUnique({
      where: { installationId: BigInt(installationId) },
    });
    return row ? this.mapGithubInstallation(row) : undefined;
  }
  async listGithubInstallations(workspaceId: string) {
    const rows = await this.db.githubInstallation.findMany({
      where: { workspaceId }, orderBy: { createdAt: 'asc' },
    });
    return rows.map((r) => this.mapGithubInstallation(r));
  }
  async updateGithubInstallation(r: GithubInstallationRecord) {
    await this.db.githubInstallation.update({
      where: { id: r.id }, data: this.githubInstallationData(r),
    });
  }
  async deleteGithubInstallation(id: string) {
    // Repository.githubInstallationId is SetNull on delete, but unlink
    // explicitly first so the count/behaviour matches the in-memory store.
    await this.unlinkRepositoriesFromGithubInstallation(id);
    await this.db.githubInstallation.delete({ where: { id } });
  }
  async unlinkRepositoriesFromGithubInstallation(githubInstallationRowId: string) {
    const res = await this.db.repository.updateMany({
      where: { githubInstallationId: githubInstallationRowId },
      data: { githubInstallationId: null },
    });
    return res.count;
  }
  async listRepositoriesByGithubInstallation(githubInstallationRowId: string) {
    const rows = await this.db.repository.findMany({
      where: { githubInstallationId: githubInstallationRowId }, orderBy: { fullName: 'asc' },
    });
    return rows.map((r) => this.mapRepository(r));
  }

  private pgvectorProbeCache: { at: number; available: boolean } | null = null;
  async chunkEmbeddingBackend(): Promise<ChunkEmbeddingBackend> {
    const cached = this.pgvectorProbeCache;
    if (cached && Date.now() - cached.at < 60_000) {
      return cached.available ? 'pgvector' : 'unavailable';
    }
    let available = false;
    try {
      // Probe on the system lane: pg_extension/to_regclass are catalog
      // reads, not tenant data.
      const rows = await this.inContext({ bypass: true }, (tx) =>
        tx.$queryRawUnsafe<Array<{ extensionPresent: boolean; tablePresent: boolean }>>(PGVECTOR_PROBE_SQL));
      available = Boolean(rows[0]?.extensionPresent && rows[0]?.tablePresent);
    } catch {
      available = false; // labelled fallback, never a broken ingest/search
    }
    this.pgvectorProbeCache = { at: Date.now(), available };
    return available ? 'pgvector' : 'unavailable';
  }
  async upsertChunkEmbedding(r: ChunkEmbeddingRecord): Promise<boolean> {
    const sql = buildChunkEmbeddingUpsertSql(r.dimension);
    if (!sql || r.embedding.length !== r.dimension) return false;
    if ((await this.chunkEmbeddingBackend()) !== 'pgvector') return false;
    await this.inContext({ workspaceId: r.workspaceId }, (tx) =>
      tx.$executeRawUnsafe(sql, r.id, r.workspaceId, r.chunkId, r.embeddingModel,
        r.embeddingMethod, r.dimension, vectorLiteral(r.embedding)));
    return true;
  }
  async searchChunkEmbeddingsAnn(q: {
    workspaceId: string; embeddingModel: string; vector: number[]; limit: number;
  }): Promise<ChunkAnnHit[] | null> {
    const sql = buildAnnSearchSql(q.vector.length);
    if (!sql) return null;
    if ((await this.chunkEmbeddingBackend()) !== 'pgvector') return null;
    const rows = await this.inContext({ workspaceId: q.workspaceId }, (tx) =>
      tx.$queryRawUnsafe<Array<{
        chunkId: string; documentId: string; documentTitle: string;
        chunkIndex: number; content: string; cosine: number;
      }>>(sql, vectorLiteral(q.vector), q.workspaceId, q.embeddingModel, q.limit));
    return rows.map((r) => ({ ...r, cosine: Number(r.cosine) }));
  }

}

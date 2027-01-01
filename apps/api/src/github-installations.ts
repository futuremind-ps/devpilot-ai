import { createHash, randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import type { Repository, WorkspaceRole } from '@devpilot/shared';
import {
  GithubAppClient, GithubAppError, GithubAppNotConfiguredError,
  parseGithubAppWebhook, verifyGithubWebhookSignature,
  type InstallationRepository,
} from './github-app';
import type {
  GithubInstallationRecord, RepositoryRecord, Store, UserRecord,
} from './store';
import { runWithSystemContext, runWithTenantContext } from './prisma-store';

/**
 * Phase 10 (W7) — GitHub App installation <-> workspace mapping.
 *
 * Security model:
 * - Link/unlink/list/sync are owner/admin only (members:manage gate);
 *   non-members get 404, members/viewers 403 (shared gate semantics).
 * - Before inserting, the installation is verified through the GitHub
 *   API with App credentials: it must exist under OUR app, not be
 *   suspended, and its account login must match the login the linking
 *   admin claims. When a GitHub user token is supplied (transient, never
 *   stored/logged) or GITHUB_APP_REQUIRE_USER_TOKEN=1, ownership is
 *   proven strongly via GET /user/installations. Without a user token
 *   the residual risk is documented in docs/phase10-github-ai.md:
 *   knowing an unbound installation id + account login could claim it,
 *   so operators should enable the user-token check or the
 *   GITHUB_APP_ALLOWED_INSTALLATION_IDS allowlist.
 * - One installation binds to exactly one workspace (DB unique). A
 *   second workspace gets 409 with no detail about the owning tenant.
 * - Webhooks: HMAC-verified, delivery-id idempotent per workspace,
 *   routed by installationId to the bound workspace only. Removal
 *   (installation.deleted) keeps a REMOVED audit row and unlinks repos.
 * - Installation tokens come from the shared GithubAppClient cache
 *   (refreshed 60s before expiry); tokens are never returned or logged.
 *
 * Unconfigured GitHub App = explicit 503 github_app_not_configured.
 * Nothing here claims a live integration without real App credentials.
 */

function fail(status: number, code: string, message: string): never {
  throw new HttpException({ error: { code, message } }, status);
}
const now = () => new Date().toISOString();

type Gate = (userId: string, workspaceId: string, permission: string) => Promise<WorkspaceRole>;
type Audit = (workspaceId: string | null, actorId: string | null, action: string,
  entityType: string, entityId: string | null, metadata?: Record<string, unknown>) => Promise<void>;

export interface PublicGithubInstallation {
  id: string; workspaceId: string; installationId: string;
  accountId: string | null; accountLogin: string; accountType: string;
  permissions: Record<string, string>; events: string[];
  repositorySelection: string | null; status: string;
  suspendedAt: string | null; removedAt: string | null;
  linkedById: string | null; linkedAt: string; lastEventAt: string | null;
  createdAt: string; updatedAt: string;
  selectedRepositories: Array<{ id: string; externalId: string; fullName: string; isPrivate: boolean }>;
}

export class GithubInstallationService {
  private clientCache: { signature: string; client: GithubAppClient } | null = null;

  constructor(
    private readonly store: Store,
    private readonly gate: Gate,
    private readonly audit: Audit,
  ) {}

  /** Shared client so the installation-token cache survives requests;
   *  rebuilt when the App env configuration changes (ops/tests). */
  private client(): GithubAppClient {
    const signature = createHash('sha256').update([
      process.env.GITHUB_APP_ID ?? '', process.env.GITHUB_APP_PRIVATE_KEY ?? '',
      process.env.GITHUB_APP_WEBHOOK_SECRET ?? '', process.env.GITHUB_API_BASE_URL ?? '',
    ].join('|')).digest('hex');
    if (!this.clientCache || this.clientCache.signature !== signature) {
      this.clientCache = { signature, client: GithubAppClient.fromEnv() };
    }
    return this.clientCache.client;
  }

  private mapGithubError(e: unknown): never {
    if (e instanceof GithubAppNotConfiguredError) {
      fail(503, 'github_app_not_configured',
        `GitHub App is not configured (missing: ${e.missing.join(', ')})`);
    }
    if (e instanceof GithubAppError) {
      fail(e.status === 404 ? 404 : 502,
        e.status === 404 ? 'not_found' : 'github_app_error',
        e.status === 404 ? 'installation not found' : e.message.slice(0, 300));
    }
    throw e;
  }

  private parseInstallationId(raw: unknown): number {
    const id = typeof raw === 'string' ? Number(raw) : raw;
    if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) {
      fail(400, 'validation', 'installationId must be a positive integer');
    }
    return id as number;
  }

  private allowlist(): number[] {
    return (process.env.GITHUB_APP_ALLOWED_INSTALLATION_IDS ?? '')
      .split(',').map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n > 0);
  }

  private async publicInstallation(r: GithubInstallationRecord): Promise<PublicGithubInstallation> {
    const repos = await this.store.listRepositoriesByGithubInstallation(r.id);
    return {
      id: r.id, workspaceId: r.workspaceId, installationId: r.installationId,
      accountId: r.accountId, accountLogin: r.accountLogin, accountType: r.accountType,
      permissions: r.permissions, events: r.events,
      repositorySelection: r.repositorySelection, status: r.status,
      suspendedAt: r.suspendedAt, removedAt: r.removedAt,
      linkedById: r.linkedById, linkedAt: r.linkedAt, lastEventAt: r.lastEventAt,
      createdAt: r.createdAt, updatedAt: r.updatedAt,
      selectedRepositories: repos.map((repo) => ({
        id: repo.id, externalId: repo.externalId, fullName: repo.fullName, isPrivate: repo.isPrivate,
      })),
    };
  }

  /** Bound installation for THIS workspace or 404 (never leaks others). */
  private async boundFor(workspaceId: string, installationId: number): Promise<GithubInstallationRecord> {
    const record = await runWithSystemContext(() =>
      this.store.findGithubInstallationByInstallationId(String(installationId)));
    if (!record || record.workspaceId !== workspaceId) {
      fail(404, 'not_found', 'installation not found');
    }
    return record!;
  }

  async listInstallations(user: UserRecord, workspaceId: string) {
    await this.gate(user.id, workspaceId, 'members:manage');
    const rows = await this.store.listGithubInstallations(workspaceId);
    return {
      configured: this.client().configured,
      installations: await Promise.all(rows.map((r) => this.publicInstallation(r))),
    };
  }

  async linkInstallation(user: UserRecord, workspaceId: string, body: Record<string, unknown>) {
    await this.gate(user.id, workspaceId, 'members:manage');
    const installationId = this.parseInstallationId(body?.installationId);
    const claimedLogin = typeof body?.accountLogin === 'string' ? body.accountLogin.trim() : '';
    if (!claimedLogin) fail(400, 'validation', 'accountLogin is required (the GitHub account the app is installed on)');
    const allow = this.allowlist();
    if (allow.length && !allow.includes(installationId)) fail(404, 'not_found', 'installation not found');

    // Already bound? Same workspace = idempotent return; another
    // workspace = 409 with zero detail about the owning tenant.
    const existing = await runWithSystemContext(() =>
      this.store.findGithubInstallationByInstallationId(String(installationId)));
    if (existing && existing.workspaceId !== workspaceId) {
      fail(409, 'github_installation_already_linked',
        'this GitHub installation is already linked to a workspace');
    }
    if (existing && existing.status !== 'REMOVED') {
      return { installation: await this.publicInstallation(existing), alreadyLinked: true };
    }

    // Verify through the GitHub API BEFORE inserting anything.
    const client = this.client();
    let remote;
    try {
      remote = await client.getInstallation(installationId);
    } catch (e) {
      return this.mapGithubError(e);
    }
    if (remote!.appId !== null && client.appId !== null
      && String(remote!.appId) !== String(client.appId)) {
      fail(422, 'github_installation_mismatch', 'installation belongs to a different GitHub App');
    }
    if (!remote!.accountLogin || remote!.accountLogin.toLowerCase() !== claimedLogin.toLowerCase()) {
      fail(422, 'github_installation_mismatch',
        'accountLogin does not match the account this installation belongs to');
    }
    if (remote!.suspendedAt) {
      fail(422, 'github_installation_suspended', 'this GitHub installation is suspended');
    }
    const userToken = typeof body?.githubUserToken === 'string' ? body.githubUserToken : '';
    if (userToken || process.env.GITHUB_APP_REQUIRE_USER_TOKEN === '1') {
      if (!userToken) {
        fail(400, 'validation', 'githubUserToken is required to prove installation ownership on this server');
      }
      const controls = await client.verifyUserControlsInstallation(userToken, installationId);
      if (!controls) {
        fail(403, 'github_installation_not_owned',
          'the supplied GitHub user token does not control this installation');
      }
    }

    const at = now();
    const record: GithubInstallationRecord = {
      id: existing?.id ?? randomUUID(),
      workspaceId, installationId: String(installationId),
      accountId: remote!.accountId !== null ? String(remote!.accountId) : null,
      accountLogin: remote!.accountLogin!,
      accountType: remote!.accountType === 'Organization' ? 'ORGANIZATION' : 'USER',
      permissions: remote!.permissions, events: remote!.events,
      repositorySelection: remote!.repositorySelection,
      status: 'ACTIVE', suspendedAt: null, removedAt: null,
      linkedById: user.id, linkedAt: at, lastEventAt: existing?.lastEventAt ?? null,
      createdAt: existing?.createdAt ?? at, updatedAt: at,
    };
    try {
      if (existing) await this.store.updateGithubInstallation(record);
      else await this.store.createGithubInstallation(record);
    } catch {
      // Unique race: another workspace bound it between check and insert.
      fail(409, 'github_installation_already_linked',
        'this GitHub installation is already linked to a workspace');
    }
    await this.audit(workspaceId, user.id, 'github_app.installation.link', 'github_installation',
      record.id, { installationId: record.installationId, accountLogin: record.accountLogin });

    let synced: RepositoryRecord[] = [];
    const selection = this.parseSelection(body);
    if (selection.length) {
      synced = await this.syncRepositories(user, record, selection);
    }
    return {
      installation: await this.publicInstallation(record),
      ...(selection.length ? { syncedRepositories: synced.map((r) => r.fullName) } : {}),
    };
  }

  async unlinkInstallation(user: UserRecord, workspaceId: string, installationIdRaw: string) {
    await this.gate(user.id, workspaceId, 'members:manage');
    const installationId = this.parseInstallationId(installationIdRaw);
    const record = await this.boundFor(workspaceId, installationId);
    const unlinkedRepositories = await this.store.unlinkRepositoriesFromGithubInstallation(record.id);
    await this.store.deleteGithubInstallation(record.id);
    this.client().invalidateTokenCache(installationId);
    await this.audit(workspaceId, user.id, 'github_app.installation.unlink', 'github_installation',
      record.id, { installationId: record.installationId, unlinkedRepositories });
    return { unlinked: true, installationId: record.installationId, unlinkedRepositories };
  }

  private parseSelection(body: Record<string, unknown>): Array<number | string> {
    const raw = body?.repositoryIds ?? body?.repositories ?? body?.selection;
    if (raw === undefined) return [];
    if (!Array.isArray(raw) || raw.some((x) => typeof x !== 'number' && typeof x !== 'string')) {
      fail(400, 'validation', 'repositoryIds must be an array of GitHub repository ids or full names');
    }
    return (raw as Array<number | string>).slice(0, 500);
  }

  /** Update the persisted repository selection and sync it. */
  async updateSelection(user: UserRecord, workspaceId: string, installationIdRaw: string,
    body: Record<string, unknown>) {
    await this.gate(user.id, workspaceId, 'members:manage');
    const record = await this.boundFor(workspaceId, this.parseInstallationId(installationIdRaw));
    if (record.status === 'REMOVED') fail(409, 'github_installation_removed', 'this installation was removed on GitHub');
    const selection = this.parseSelection(body);
    if (!selection.length) fail(400, 'validation', 'repositoryIds is required');
    const synced = await this.syncRepositories(user, record, selection, true);
    return {
      installation: await this.publicInstallation(record),
      syncedRepositories: synced.map((r) => r.fullName),
    };
  }

  async syncInstallation(user: UserRecord, workspaceId: string, installationIdRaw: string,
    body: Record<string, unknown> = {}) {
    await this.gate(user.id, workspaceId, 'members:manage');
    const record = await this.boundFor(workspaceId, this.parseInstallationId(installationIdRaw));
    if (record.status === 'REMOVED') fail(409, 'github_installation_removed', 'this installation was removed on GitHub');
    if (record.status === 'SUSPENDED') fail(409, 'github_installation_suspended', 'this installation is suspended on GitHub');
    const selection = this.parseSelection(body);
    const synced = await this.syncRepositories(user, record, selection);
    return {
      installation: await this.publicInstallation(record),
      synced: synced.length,
      repositories: synced.map((r) => ({
        id: r.id, externalId: r.externalId, fullName: r.fullName, isPrivate: r.isPrivate,
      })),
    };
  }

  /**
   * Sync repositories the installation can access (private included, via
   * the cached installation token) into the bound workspace. With an
   * explicit selection, only those repos are linked (validated against
   * GitHub's list — selection can never widen access) and previously
   * linked repos outside the selection are unlinked when
   * replaceSelection is set. Without a selection, the previously linked
   * set is refreshed, or all accessible repos when nothing is linked yet.
   */
  private async syncRepositories(user: UserRecord, record: GithubInstallationRecord,
    selection: Array<number | string>, replaceSelection = false): Promise<RepositoryRecord[]> {
    const client = this.client();
    let available: InstallationRepository[];
    try {
      available = await client.listInstallationRepositories(Number(record.installationId));
    } catch (e) {
      return this.mapGithubError(e);
    }
    let chosen: InstallationRepository[];
    if (selection.length) {
      try {
        chosen = client.selectRepositories(available!, selection);
      } catch (e) {
        fail(422, 'github_repository_not_accessible', (e as Error).message.slice(0, 300));
      }
    } else {
      const linked = await this.store.listRepositoriesByGithubInstallation(record.id);
      chosen = linked.length
        ? available!.filter((r) => linked.some((l) => l.externalId === String(r.id)))
        : available!;
    }
    const integration = await this.store.upsertIntegration({
      id: randomUUID(), workspaceId: record.workspaceId, provider: 'github',
      owner: record.accountLogin, status: 'connected',
      lastSyncedAt: now(), createdAt: now(), updatedAt: now(),
    });
    const existingRepos = await this.store.listRepositories(record.workspaceId);
    const synced: RepositoryRecord[] = [];
    for (const remote of chosen!) {
      const existing = existingRepos.find(
        (r) => r.provider === 'github' && r.externalId === String(remote.id));
      const [owner, ...nameParts] = remote.fullName.split('/');
      const repo: RepositoryRecord = {
        id: existing?.id ?? randomUUID(),
        workspaceId: record.workspaceId,
        integrationId: integration.id,
        githubInstallationId: record.id,
        projectId: existing?.projectId ?? null,
        provider: 'github', externalId: String(remote.id),
        owner: owner ?? record.accountLogin,
        name: remote.name || nameParts.join('/'),
        fullName: remote.fullName,
        // Preserve richer metadata from earlier syncs; the installation
        // listing only carries identity/visibility fields.
        description: existing?.description ?? '',
        language: existing?.language ?? null,
        stars: existing?.stars ?? 0, forks: existing?.forks ?? 0,
        openIssues: existing?.openIssues ?? 0,
        url: remote.htmlUrl ?? existing?.url ?? `https://github.com/${remote.fullName}`,
        defaultBranch: remote.defaultBranch ?? existing?.defaultBranch ?? 'main',
        isPrivate: remote.private,
        ciStatus: existing?.ciStatus ?? 'unknown',
        lastSyncedAt: now(),
        createdAt: existing?.createdAt ?? now(), updatedAt: now(),
      };
      synced.push(await this.store.upsertRepository(repo));
    }
    if (replaceSelection) {
      const keep = new Set(synced.map((r) => r.id));
      for (const linked of await this.store.listRepositoriesByGithubInstallation(record.id)) {
        if (!keep.has(linked.id)) {
          await this.store.updateRepository({ ...linked, githubInstallationId: null, updatedAt: now() });
        }
      }
    }
    record.updatedAt = now();
    await this.store.updateGithubInstallation(record);
    await this.audit(record.workspaceId, user.id, 'github_app.installation.sync', 'github_installation',
      record.id, { installationId: record.installationId, synced: synced.length });
    return synced;
  }

  // ---------------------------------------------------------------- webhook
  /**
   * GitHub App webhook (POST /api/v1/github/webhook). Signature-verified
   * against the RAW body, delivery-id idempotent per workspace, routed
   * by installationId to the bound workspace only. Runs on the system
   * lane for tenant discovery, then binds the tenant context for writes.
   */
  async handleWebhook(rawBody: Buffer, headers: Record<string, string | undefined>) {
    const secret = process.env.GITHUB_APP_WEBHOOK_SECRET ?? process.env.GITHUB_WEBHOOK_SECRET;
    if (!secret) {
      fail(503, 'webhook_not_configured', 'GITHUB_APP_WEBHOOK_SECRET is not configured on the server');
    }
    const signature = headers['x-hub-signature-256'] ?? '';
    if (!verifyGithubWebhookSignature(rawBody, signature, secret!)) {
      fail(401, 'invalid_signature', 'webhook signature verification failed');
    }
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>;
    } catch {
      fail(400, 'validation', 'webhook body must be JSON');
    }
    const eventType = headers['x-github-event'] ?? 'unknown';
    const deliveryId = headers['x-github-delivery']
      ?? createHash('sha256').update(rawBody).digest('hex');
    const parsed = parseGithubAppWebhook(eventType, payload!);
    return runWithSystemContext(async () => {
      if (parsed.installationId === null) {
        return this.recordIgnored(eventType, deliveryId, payload!, null,
          'delivery carries no installation id');
      }
      const record = await this.store.findGithubInstallationByInstallationId(
        String(parsed.installationId));
      if (!record) {
        return this.recordIgnored(eventType, deliveryId, payload!, null,
          'installation is not linked to any workspace');
      }
      return runWithTenantContext({ workspaceId: record.workspaceId }, async () => {
        const existing = await this.store.findWebhookEvent('github', deliveryId, record.workspaceId);
        if (existing) return { received: true, duplicate: true, processed: 0 };
        const event = {
          id: randomUUID(), workspaceId: record.workspaceId, integrationId: null,
          provider: 'github' as const, eventType, deliveryId,
          status: 'received' as const, payload: payload!, error: null,
          processedAt: null, createdAt: now(),
        };
        await this.store.createWebhookEvent(event);
        try {
          const result = await this.applyWebhook(record, parsed, payload!);
          await this.store.updateWebhookEvent({
            ...event, status: result.ignored ? 'ignored' : 'processed',
            error: result.reason ?? null, processedAt: now(),
          });
          return { received: true, duplicate: false, processed: result.ignored ? 0 : 1, ...result };
        } catch (e) {
          await this.store.updateWebhookEvent({
            ...event, status: 'failed', error: (e as Error).message, processedAt: now(),
          });
          throw e;
        }
      });
    });
  }

  private async recordIgnored(eventType: string, deliveryId: string,
    payload: Record<string, unknown>, workspaceId: string | null, reason: string) {
    const existing = await this.store.findWebhookEvent('github', deliveryId, workspaceId);
    if (!existing) {
      await this.store.createWebhookEvent({
        id: randomUUID(), workspaceId, integrationId: null, provider: 'github',
        eventType, deliveryId, status: 'ignored', payload, error: reason,
        processedAt: now(), createdAt: now(),
      });
    }
    return { received: true, duplicate: Boolean(existing), processed: 0, ignored: true, reason };
  }

  private async applyWebhook(
    record: GithubInstallationRecord,
    parsed: ReturnType<typeof parseGithubAppWebhook>,
    payload: Record<string, any>, // eslint-disable-line @typescript-eslint/no-explicit-any -- verified webhook JSON, fields probed defensively
  ): Promise<{ ignored?: boolean; reason?: string; action?: string | null }> {
    const at = now();
    record.lastEventAt = at;
    record.updatedAt = at;
    if (parsed.repositorySelection) record.repositorySelection = parsed.repositorySelection;
    if (parsed.permissions) record.permissions = parsed.permissions;

    if (parsed.eventType === 'installation') {
      if (parsed.action === 'deleted') {
        record.status = 'REMOVED';
        record.removedAt = at;
        await this.store.updateGithubInstallation(record);
        const unlinked = await this.store.unlinkRepositoriesFromGithubInstallation(record.id);
        this.client().invalidateTokenCache(Number(record.installationId));
        await this.audit(record.workspaceId, null, 'github_app.installation.removed',
          'github_installation', record.id,
          { installationId: record.installationId, unlinkedRepositories: unlinked });
        return { action: parsed.action };
      }
      if (parsed.action === 'suspend') {
        record.status = 'SUSPENDED'; record.suspendedAt = at;
        this.client().invalidateTokenCache(Number(record.installationId));
      } else if (parsed.action === 'unsuspend' || parsed.action === 'created') {
        if (record.status !== 'REMOVED') { record.status = 'ACTIVE'; record.suspendedAt = null; }
      }
      await this.store.updateGithubInstallation(record);
      return { action: parsed.action };
    }

    if (parsed.eventType === 'installation_repositories') {
      await this.store.updateGithubInstallation(record);
      if (record.status === 'REMOVED') return { ignored: true, reason: 'installation removed' };
      const repos = await this.store.listRepositories(record.workspaceId);
      for (const added of parsed.repositoriesAdded) {
        const existing = repos.find((r) => r.provider === 'github' && r.externalId === String(added.id));
        const [owner] = added.fullName.split('/');
        await this.store.upsertRepository({
          id: existing?.id ?? randomUUID(), workspaceId: record.workspaceId,
          integrationId: existing?.integrationId ?? null,
          githubInstallationId: record.id, projectId: existing?.projectId ?? null,
          provider: 'github', externalId: String(added.id),
          owner: owner ?? record.accountLogin, name: added.name, fullName: added.fullName,
          description: existing?.description ?? '', language: existing?.language ?? null,
          stars: existing?.stars ?? 0, forks: existing?.forks ?? 0,
          openIssues: existing?.openIssues ?? 0,
          url: existing?.url ?? `https://github.com/${added.fullName}`,
          defaultBranch: existing?.defaultBranch ?? 'main', isPrivate: added.private,
          ciStatus: existing?.ciStatus ?? 'unknown', lastSyncedAt: at,
          createdAt: existing?.createdAt ?? at, updatedAt: at,
        });
      }
      for (const removed of parsed.repositoriesRemoved) {
        const existing = repos.find((r) => r.provider === 'github'
          && r.externalId === String(removed.id) && r.githubInstallationId === record.id);
        if (existing) {
          await this.store.updateRepository({ ...existing, githubInstallationId: null, updatedAt: at });
        }
      }
      return { action: parsed.action };
    }

    // Repo-scoped events: apply ONLY inside the bound workspace, and only
    // to a repository that workspace actually has. The same fullName in
    // another tenant is never touched by an App delivery.
    await this.store.updateGithubInstallation(record);
    if (record.status === 'REMOVED') return { ignored: true, reason: 'installation removed' };
    if (!parsed.repositoryFullName) return { action: parsed.action };
    const repo = (await this.store.listRepositories(record.workspaceId))
      .find((r) => r.provider === 'github'
        && r.fullName.toLowerCase() === parsed.repositoryFullName!.toLowerCase());
    if (!repo) return { ignored: true, reason: 'repository not imported by the bound workspace' };
    await this.applyRepoEvent(record.workspaceId, repo, parsed.eventType, payload);
    return { action: parsed.action };
  }

  private async applyRepoEvent(workspaceId: string, repo: RepositoryRecord,
    eventType: string, p: Record<string, any>): Promise<void> { // eslint-disable-line @typescript-eslint/no-explicit-any
    if (eventType === 'push') {
      for (const c of (p.commits ?? []) as Array<Record<string, any>>) { // eslint-disable-line @typescript-eslint/no-explicit-any
        await this.store.upsertCommit({
          id: randomUUID(), workspaceId, repositoryId: repo.id,
          sha: c.id, message: c.message ?? '', authorName: c.author?.name ?? '',
          authorLogin: c.author?.username ?? null, url: c.url ?? '',
          committedAt: c.timestamp ?? null,
        });
      }
      const branch = typeof p.ref === 'string' ? p.ref.replace('refs/heads/', '') : null;
      if (branch && p.after) {
        await this.store.upsertBranch({
          id: randomUUID(), workspaceId, repositoryId: repo.id,
          name: branch, sha: p.after, protected: false,
        });
      }
    } else if (eventType === 'pull_request' && p.pull_request) {
      const pr = p.pull_request;
      const merged = Boolean(pr.merged_at);
      await this.store.upsertPullRequest({
        id: randomUUID(), workspaceId, repositoryId: repo.id, number: pr.number,
        title: pr.title ?? '',
        state: merged ? 'merged' : pr.draft && pr.state === 'open' ? 'draft'
          : pr.state === 'open' ? 'open' : 'closed',
        authorLogin: pr.user?.login ?? null, sourceBranch: pr.head?.ref ?? null,
        targetBranch: pr.base?.ref ?? null, url: pr.html_url ?? null,
        headSha: pr.head?.sha ?? null, mergedAt: pr.merged_at ?? null,
        createdAt: pr.created_at ?? now(), updatedAt: pr.updated_at ?? now(),
      });
    } else if (eventType === 'issues' && p.issue) {
      const i = p.issue;
      await this.store.upsertRepoIssue({
        id: randomUUID(), workspaceId, repositoryId: repo.id, number: i.number,
        title: i.title ?? '', state: i.state === 'closed' ? 'closed' : 'open',
        authorLogin: i.user?.login ?? null, url: i.html_url ?? null,
        labels: (i.labels ?? []).map((l: any) => (typeof l === 'string' ? l : l.name)), // eslint-disable-line @typescript-eslint/no-explicit-any
        createdAt: i.created_at ?? now(), updatedAt: i.updated_at ?? now(),
      });
    } else if (eventType === 'workflow_run' && p.workflow_run) {
      const w = p.workflow_run;
      await this.store.upsertCheckRun({
        id: randomUUID(), workspaceId, repositoryId: repo.id, externalId: String(w.id),
        name: w.name ?? 'workflow', status: w.status ?? 'queued',
        conclusion: w.conclusion ?? null, headSha: w.head_sha ?? null, url: w.html_url ?? null,
        createdAt: w.created_at ?? now(), updatedAt: w.updated_at ?? now(),
      });
      const ciStatus = w.status !== 'completed' ? 'pending'
        : w.conclusion === 'success' ? 'success' : 'failure';
      await this.store.updateRepository({
        ...repo, ciStatus: ciStatus as Repository['ciStatus'], updatedAt: now(),
      });
    }
    // ping and other events: recorded as processed, no state change.
  }
}

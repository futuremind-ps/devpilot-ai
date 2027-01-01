/**
 * Phase 9 — GitHub App client (zero dependencies; node:crypto + fetch).
 *
 * Standalone module: no imports from devpilot.service/controller/store.
 * Auth model (GitHub Apps):
 *   1. App JWT — RS256 signed with the app private key, iss=appId, ≤10 min.
 *   2. Installation access token — POST /app/installations/{id}/access_tokens,
 *      optionally scoped to repository_ids/permissions; cached until ~60 s
 *      before expiry, in-flight requests deduplicated.
 * Webhooks: HMAC-SHA256 signature verification + replay protection
 * (delivery-id memory with TTL/cap + optional timestamp skew check).
 *
 * Env: GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY (PEM; literal "\n" escapes or
 * base64-of-PEM both accepted), GITHUB_APP_WEBHOOK_SECRET,
 * GITHUB_API_BASE_URL (default https://api.github.com; override for GHES/tests).
 * Unconfigured is explicit: GithubAppNotConfiguredError (503), never faked.
 */
import { createHmac, createSign, timingSafeEqual } from 'node:crypto';

export type FetchFn = typeof fetch;
export type EnvMap = Record<string, string | undefined>;

export class GithubAppNotConfiguredError extends Error {
  readonly code = 'github_app_not_configured';
  readonly missing: string[];
  constructor(missing: string[]) {
    super(`GitHub App is not configured (missing: ${missing.join(', ')})`);
    this.name = 'GithubAppNotConfiguredError';
    this.missing = missing;
  }
}

export class GithubAppError extends Error {
  readonly code = 'github_app_error';
  readonly status: number | null;
  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = 'GithubAppError';
    this.status = status;
  }
}

export interface GithubAppConfig {
  appId: string;
  privateKeyPem: string;
  webhookSecret?: string;
  apiBaseUrl?: string;
}

export interface InstallationToken {
  token: string;
  expiresAt: string;
  permissions: Record<string, string>;
  repositorySelection: string | null;
}

export interface InstallationRepository {
  id: number;
  name: string;
  fullName: string;
  private: boolean;
  defaultBranch: string | null;
  htmlUrl: string | null;
}

export interface AppInstallation {
  id: number;
  /** GitHub account (user/org) numeric id the app is installed on. */
  accountId: number | null;
  accountLogin: string | null;
  accountType: string | null;
  repositorySelection: string | null;
  suspendedAt: string | null;
  /** Permissions/events as reported by GitHub (present on single fetch). */
  permissions: Record<string, string>;
  events: string[];
  /** App id GitHub reports for this installation; must match our app. */
  appId: number | null;
}

interface RawInstallation {
  id: number;
  app_id?: number;
  account?: { id?: number; login?: string; type?: string } | null;
  repository_selection?: string;
  suspended_at?: string | null;
  permissions?: Record<string, string>;
  events?: string[];
}

function mapInstallation(i: RawInstallation): AppInstallation {
  return {
    id: i.id,
    accountId: i.account?.id ?? null,
    accountLogin: i.account?.login ?? null,
    accountType: i.account?.type ?? null,
    repositorySelection: i.repository_selection ?? null,
    suspendedAt: i.suspended_at ?? null,
    permissions: i.permissions ?? {},
    events: i.events ?? [],
    appId: i.app_id ?? null,
  };
}

function base64Url(data: Buffer | string): string {
  return Buffer.from(data).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Accept PEM as-is, PEM with literal \n escapes (common in env files), or base64-of-PEM. */
export function normalizePrivateKey(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes('-----BEGIN')) return trimmed.replace(/\\n/g, '\n');
  const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
  if (decoded.includes('-----BEGIN')) return decoded;
  return trimmed.replace(/\\n/g, '\n');
}

export function githubAppConfigFromEnv(env: EnvMap = process.env): { config: GithubAppConfig | null; missing: string[] } {
  const missing: string[] = [];
  if (!env.GITHUB_APP_ID) missing.push('GITHUB_APP_ID');
  if (!env.GITHUB_APP_PRIVATE_KEY) missing.push('GITHUB_APP_PRIVATE_KEY');
  if (missing.length) return { config: null, missing };
  return {
    config: {
      appId: env.GITHUB_APP_ID as string,
      privateKeyPem: normalizePrivateKey(env.GITHUB_APP_PRIVATE_KEY as string),
      webhookSecret: env.GITHUB_APP_WEBHOOK_SECRET,
      apiBaseUrl: env.GITHUB_API_BASE_URL,
    },
    missing: [],
  };
}

interface CachedToken {
  value: InstallationToken;
  expiresAtMs: number;
}

export class GithubAppClient {
  private tokenCache = new Map<string, CachedToken>();
  private inFlight = new Map<string, Promise<InstallationToken>>();
  private readonly fetchFn: FetchFn;
  private readonly now: () => number;

  constructor(
    private config: GithubAppConfig | null,
    private missing: string[] = [],
    opts: { fetchFn?: FetchFn; now?: () => number } = {},
  ) {
    this.fetchFn = opts.fetchFn ?? fetch;
    this.now = opts.now ?? (() => Date.now());
  }

  static fromEnv(env: EnvMap = process.env, opts: { fetchFn?: FetchFn; now?: () => number } = {}): GithubAppClient {
    const { config, missing } = githubAppConfigFromEnv(env);
    return new GithubAppClient(config, missing, opts);
  }

  get configured(): boolean {
    return this.config !== null;
  }

  private requireConfig(): GithubAppConfig {
    if (!this.config) throw new GithubAppNotConfiguredError(this.missing);
    return this.config;
  }

  private apiBase(): string {
    return (this.config?.apiBaseUrl ?? 'https://api.github.com').replace(/\/$/, '');
  }

  /**
   * App JWT (RS256). iat is backdated 60 s for clock drift; exp is 9 minutes
   * out (GitHub rejects >10). Exported via createAppJwt for tests.
   */
  createAppJwt(nowMs: number = this.now()): string {
    const cfg = this.requireConfig();
    const nowSec = Math.floor(nowMs / 1000);
    const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const payload = base64Url(JSON.stringify({ iss: cfg.appId, iat: nowSec - 60, exp: nowSec + 540 }));
    const signer = createSign('RSA-SHA256');
    signer.update(`${header}.${payload}`);
    signer.end();
    let signature: Buffer;
    try {
      signature = signer.sign(cfg.privateKeyPem);
    } catch (err) {
      throw new GithubAppError(`failed to sign GitHub App JWT (check GITHUB_APP_PRIVATE_KEY): ${(err as Error).message}`);
    }
    return `${header}.${payload}.${base64Url(signature)}`;
  }

  private async api<T>(path: string, init: { method?: string; token: string; body?: unknown }): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchFn(`${this.apiBase()}${path}`, {
        method: init.method ?? 'GET',
        headers: {
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          authorization: `Bearer ${init.token}`,
          'user-agent': 'DevPilotAI/0.1',
          ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      throw new GithubAppError(`GitHub API request failed: ${(err as Error).message}`);
    }
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 300);
      throw new GithubAppError(`GitHub API ${init.method ?? 'GET'} ${path} failed (${res.status}): ${detail}`, res.status);
    }
    return (await res.json()) as T;
  }

  /**
   * Exchange the app JWT for an installation access token. Scope it down with
   * repositoryIds/permissions whenever possible (least privilege); scoped and
   * unscoped tokens are cached separately.
   */
  async getInstallationToken(
    installationId: number,
    scope: { repositoryIds?: number[]; permissions?: Record<string, string> } = {},
  ): Promise<InstallationToken> {
    this.requireConfig();
    const cacheKey = `${installationId}|${(scope.repositoryIds ?? []).slice().sort((a, b) => a - b).join(',')}|${
      Object.entries(scope.permissions ?? {}).sort().map(([k, v]) => `${k}:${v}`).join(',')
    }`;
    const cached = this.tokenCache.get(cacheKey);
    if (cached && cached.expiresAtMs - 60_000 > this.now()) return cached.value;
    const pending = this.inFlight.get(cacheKey);
    if (pending) return pending;

    const request = (async (): Promise<InstallationToken> => {
      const body: Record<string, unknown> = {};
      if (scope.repositoryIds?.length) body.repository_ids = scope.repositoryIds;
      if (scope.permissions && Object.keys(scope.permissions).length) body.permissions = scope.permissions;
      const json = await this.api<{
        token: string;
        expires_at: string;
        permissions?: Record<string, string>;
        repository_selection?: string;
      }>(`/app/installations/${installationId}/access_tokens`, {
        method: 'POST',
        token: this.createAppJwt(),
        body,
      });
      const value: InstallationToken = {
        token: json.token,
        expiresAt: json.expires_at,
        permissions: json.permissions ?? {},
        repositorySelection: json.repository_selection ?? null,
      };
      this.tokenCache.set(cacheKey, { value, expiresAtMs: Date.parse(json.expires_at) || this.now() + 3_600_000 });
      return value;
    })();
    this.inFlight.set(cacheKey, request);
    try {
      return await request;
    } finally {
      this.inFlight.delete(cacheKey);
    }
  }

  /** Drop cached tokens (e.g. after a 401 or installation change). */
  invalidateTokenCache(installationId?: number): void {
    if (installationId === undefined) {
      this.tokenCache.clear();
      return;
    }
    for (const key of [...this.tokenCache.keys()]) {
      if (key.startsWith(`${installationId}|`)) this.tokenCache.delete(key);
    }
  }

  async listAppInstallations(): Promise<AppInstallation[]> {
    this.requireConfig();
    const out: AppInstallation[] = [];
    for (let page = 1; page <= 100; page += 1) {
      const json = await this.api<RawInstallation[]>(
        `/app/installations?per_page=100&page=${page}`, { token: this.createAppJwt() });
      for (const i of json) out.push(mapInstallation(i));
      if (json.length < 100) break;
    }
    return out;
  }

  /**
   * Fetch ONE installation with the App JWT (GET /app/installations/{id}).
   * Phase 10 ownership check before linking an installation to a workspace:
   * this proves the installation exists under OUR app and reports the real
   * account login/type/permissions — the caller must compare accountLogin
   * against what the linking user claims and reject mismatches, and must
   * check appId matches the configured app. It does NOT by itself prove
   * the linking user controls the account; see
   * verifyUserControlsInstallation for the strong check.
   * A 404 from GitHub surfaces as GithubAppError with status 404.
   */
  async getInstallation(installationId: number): Promise<AppInstallation> {
    this.requireConfig();
    const json = await this.api<RawInstallation>(
      `/app/installations/${installationId}`, { token: this.createAppJwt() });
    return mapInstallation(json);
  }

  /** Configured app id (numeric string), or null when unconfigured. */
  get appId(): string | null {
    return this.config?.appId ?? null;
  }

  /**
   * Strong ownership proof: with a GitHub USER token (OAuth, transient —
   * never stored or logged by this client), ask GitHub which installations
   * that user can access (GET /user/installations) and confirm the target
   * installation is among them. Returns false on any non-2xx (bad/expired
   * token proves nothing) instead of throwing, so callers fail closed.
   */
  async verifyUserControlsInstallation(userToken: string, installationId: number): Promise<boolean> {
    this.requireConfig();
    if (!userToken) return false;
    for (let page = 1; page <= 100; page += 1) {
      let json: { total_count?: number; installations?: Array<{ id: number }> };
      try {
        json = await this.api(`/user/installations?per_page=100&page=${page}`, { token: userToken });
      } catch {
        return false;
      }
      const list = json.installations ?? [];
      if (list.some((i) => i.id === installationId)) return true;
      if (list.length < 100) return false;
    }
    return false;
  }

  /** Repositories the installation can access (paginated, capped at 10k). */
  async listInstallationRepositories(installationId: number): Promise<InstallationRepository[]> {
    const { token } = await this.getInstallationToken(installationId);
    const out: InstallationRepository[] = [];
    for (let page = 1; page <= 100; page += 1) {
      const json = await this.api<{
        total_count: number;
        repositories: Array<{
          id: number; name: string; full_name: string; private: boolean;
          default_branch?: string; html_url?: string;
        }>;
      }>(`/installation/repositories?per_page=100&page=${page}`, { token });
      for (const r of json.repositories) {
        out.push({
          id: r.id,
          name: r.name,
          fullName: r.full_name,
          private: r.private,
          defaultBranch: r.default_branch ?? null,
          htmlUrl: r.html_url ?? null,
        });
      }
      if (out.length >= json.total_count || json.repositories.length < 100) break;
    }
    return out;
  }

  /**
   * Validate a user's repo selection against what the installation can access.
   * Selection entries may be numeric ids or "owner/repo" full names. Throws
   * listing the unknown entries — a selection must never silently widen access.
   */
  selectRepositories(
    available: InstallationRepository[],
    selection: Array<number | string>,
  ): InstallationRepository[] {
    const byId = new Map(available.map((r) => [r.id, r]));
    const byName = new Map(available.map((r) => [r.fullName.toLowerCase(), r]));
    const chosen = new Map<number, InstallationRepository>();
    const unknown: string[] = [];
    for (const entry of selection) {
      const repo = typeof entry === 'number' ? byId.get(entry) : byName.get(entry.toLowerCase());
      if (!repo) unknown.push(String(entry));
      else chosen.set(repo.id, repo);
    }
    if (unknown.length) {
      throw new GithubAppError(`repositories not accessible to this installation: ${unknown.join(', ')}`);
    }
    return [...chosen.values()];
  }

  /** Verify X-Hub-Signature-256 against the raw request body (constant-time). */
  verifyWebhookSignature(rawBody: string | Buffer, signatureHeader: string | undefined): boolean {
    const secret = this.config?.webhookSecret;
    if (!secret || !signatureHeader) return false;
    return verifyGithubWebhookSignature(rawBody, signatureHeader, secret);
  }
}

export function verifyGithubWebhookSignature(
  rawBody: string | Buffer,
  signatureHeader: string,
  secret: string,
): boolean {
  if (!signatureHeader.startsWith('sha256=')) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  let provided: Buffer;
  try {
    provided = Buffer.from(signatureHeader.slice('sha256='.length), 'hex');
  } catch {
    return false;
  }
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

export type ReplayCheck =
  | { ok: true }
  | { ok: false; reason: 'missing-delivery-id' | 'duplicate' | 'stale-timestamp' };

/**
 * Webhook replay protection: remembers X-GitHub-Delivery ids for a TTL and,
 * when a timestamp is supplied (some proxies forward one; GitHub itself does
 * not send a signed timestamp), rejects deliveries outside the skew window.
 *
 * In-memory = per-instance. Before scaling beyond one API instance, back this
 * with a DB unique column / Redis SET NX — the check() seam stays the same.
 * Note: GitHub redeliveries reuse the delivery id, so a duplicate inside the
 * TTL is treated as already-processed (return 200, do not re-run handlers).
 */
export class WebhookReplayGuard {
  private seen = new Map<string, number>();
  constructor(
    private opts: { ttlMs?: number; maxEntries?: number; maxSkewMs?: number; now?: () => number } = {},
  ) {}

  check(deliveryId: string | undefined, timestampMs?: number): ReplayCheck {
    const now = this.opts.now?.() ?? Date.now();
    if (!deliveryId) return { ok: false, reason: 'missing-delivery-id' };
    if (timestampMs !== undefined && Math.abs(now - timestampMs) > (this.opts.maxSkewMs ?? 5 * 60_000)) {
      return { ok: false, reason: 'stale-timestamp' };
    }
    this.prune(now);
    if (this.seen.has(deliveryId)) return { ok: false, reason: 'duplicate' };
    this.seen.set(deliveryId, now);
    const max = this.opts.maxEntries ?? 10_000;
    while (this.seen.size > max) {
      const oldest = this.seen.keys().next().value;
      if (oldest === undefined) break;
      this.seen.delete(oldest);
    }
    return { ok: true };
  }

  private prune(now: number): void {
    const ttl = this.opts.ttlMs ?? 24 * 60 * 60_000;
    for (const [id, at] of this.seen) {
      if (now - at > ttl) this.seen.delete(id);
      else break; // Map preserves insertion order; stop at first fresh entry.
    }
  }

  get size(): number {
    return this.seen.size;
  }
}

// ------------------------------------------------- Phase 10 webhook payloads

export interface GithubWebhookRepositoryRef {
  id: number;
  name: string;
  fullName: string;
  private: boolean;
}

/** Normalized view of a GitHub App webhook delivery (pure parsing). */
export interface ParsedGithubAppWebhook {
  eventType: string;
  action: string | null;
  /** installation.id from the payload, null for non-App deliveries. */
  installationId: number | null;
  accountLogin: string | null;
  accountId: number | null;
  accountType: string | null;
  repositorySelection: string | null;
  permissions: Record<string, string> | null;
  /** repository.full_name for repo-scoped events, else null. */
  repositoryFullName: string | null;
  repositoriesAdded: GithubWebhookRepositoryRef[];
  repositoriesRemoved: GithubWebhookRepositoryRef[];
}

function repoRefs(v: unknown): GithubWebhookRepositoryRef[] {
  if (!Array.isArray(v)) return [];
  const out: GithubWebhookRepositoryRef[] = [];
  for (const r of v as Array<Record<string, unknown>>) {
    if (typeof r?.id === 'number' && typeof r?.full_name === 'string') {
      out.push({
        id: r.id,
        name: typeof r.name === 'string' ? r.name : r.full_name.split('/').pop() ?? '',
        fullName: r.full_name,
        private: r.private === true,
      });
    }
  }
  return out;
}

/**
 * Parse the routing-relevant fields of a GitHub App webhook payload.
 * Signature verification stays with verifyGithubWebhookSignature; this
 * only shapes already-verified JSON. Unknown/missing fields become null —
 * the service decides (ignore vs apply), never guesses a tenant.
 */
export function parseGithubAppWebhook(
  eventType: string, payload: Record<string, unknown>,
): ParsedGithubAppWebhook {
  const installation = (payload.installation ?? null) as Record<string, unknown> | null;
  const account = (installation?.account ?? null) as Record<string, unknown> | null;
  const repository = (payload.repository ?? null) as Record<string, unknown> | null;
  return {
    eventType,
    action: typeof payload.action === 'string' ? payload.action : null,
    installationId: typeof installation?.id === 'number' ? installation.id : null,
    accountLogin: typeof account?.login === 'string' ? account.login : null,
    accountId: typeof account?.id === 'number' ? account.id : null,
    accountType: typeof account?.type === 'string' ? account.type : null,
    repositorySelection: typeof payload.repository_selection === 'string'
      ? payload.repository_selection
      : typeof installation?.repository_selection === 'string'
        ? installation.repository_selection : null,
    permissions: installation?.permissions && typeof installation.permissions === 'object'
      ? installation.permissions as Record<string, string> : null,
    repositoryFullName: typeof repository?.full_name === 'string' ? repository.full_name : null,
    repositoriesAdded: repoRefs(payload.repositories_added),
    repositoriesRemoved: repoRefs(payload.repositories_removed),
  };
}

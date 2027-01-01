/**
 * Read-only source-control clients (Phase 3).
 *
 * GitHub: public repositories can be listed/synced by owner name with NO
 * credentials (unauthenticated REST, lower rate limit). If the operator sets
 * a server-side GITHUB_TOKEN env var it is sent as a Bearer token — it is
 * never accepted from API clients and never returned. A GitHub App
 * (GITHUB_APP_ID / GITHUB_APP_PRIVATE_KEY / installation tokens) is the
 * production path for private repos; it is NOT implemented yet because
 * DevPilot has no registered GitHub App — see SECURITY.md / .env.example.
 *
 * GitLab: same pattern for public projects of a user/namespace via
 * GITLAB_API_BASE_URL (default https://gitlab.com/api/v4), optional
 * server-side GITLAB_TOKEN.
 *
 * Base URLs are env-configurable so tests run against a local mock server.
 * These clients only ever issue GET requests.
 */
import type { CiStatus, RepoProvider } from '@devpilot/shared';

export interface RemoteRepo {
  externalId: string; owner: string; name: string; fullName: string;
  description: string; language: string | null; stars: number; forks: number;
  openIssues: number; url: string; defaultBranch: string; isPrivate: boolean;
}
export interface RemoteBranch { name: string; sha: string; protected: boolean }
export interface RemoteCommit { sha: string; message: string; authorName: string; authorLogin: string | null; url: string; committedAt: string | null }
export interface RemotePullRequest {
  number: number; title: string; state: 'open' | 'merged' | 'closed' | 'draft';
  authorLogin: string | null; sourceBranch: string | null; targetBranch: string | null;
  url: string | null; headSha: string | null; mergedAt: string | null;
  createdAt: string; updatedAt: string;
}
export interface RemoteIssue {
  number: number; title: string; state: 'open' | 'closed'; authorLogin: string | null;
  url: string | null; labels: string[]; createdAt: string; updatedAt: string;
}
export interface RemoteRelease { externalId: string; tagName: string; name: string; url: string | null; publishedAt: string | null }
export interface RemoteCheckRun {
  externalId: string; name: string; status: string; conclusion: string | null;
  headSha: string | null; url: string | null; createdAt: string; updatedAt: string;
}
export interface RepoSyncData {
  branches: RemoteBranch[]; commits: RemoteCommit[]; pullRequests: RemotePullRequest[];
  issues: RemoteIssue[]; releases: RemoteRelease[]; checkRuns: RemoteCheckRun[];
  ciStatus: CiStatus;
}

export class SourceControlError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

const enc = encodeURIComponent;

async function getJson(base: string, path: string, headers: Record<string, string>): Promise<{ data: unknown; link: string | null }> {
  let res: Response;
  // Bounded retry on upstream rate-limit: behind shared egress (NAT/proxy
  // pools) one source IP may be exhausted while another is not. Delays stay
  // short; a genuinely exhausted quota still surfaces as 429 to the caller.
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(`${base}${path}`, { headers: { accept: 'application/json', 'user-agent': 'DevPilot-AI', connection: 'close', ...headers } });
    } catch (e) {
      throw new SourceControlError(502, 'upstream_unreachable', `source-control API unreachable: ${(e as Error).message}`);
    }
    const rateLimited = res.status === 429 || (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0');
    if (!rateLimited || attempt >= 4) break;
    await res.text().catch(() => '');
    await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
  }
  const text = await res.text();
  let data: unknown = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON upstream body */ }
  if (res.status === 403 || res.status === 429) {
    const remaining = res.headers.get('x-ratelimit-remaining');
    if (remaining === '0' || res.status === 429) {
      throw new SourceControlError(429, 'upstream_rate_limited', 'source-control API rate limit reached; set a server-side token or retry later');
    }
  }
  if (!res.ok) {
    const msg = (data as { message?: string } | null)?.message ?? res.statusText;
    throw new SourceControlError(res.status === 404 ? 404 : 502, res.status === 404 ? 'upstream_not_found' : 'upstream_error', `${res.status} from source-control API: ${msg}`);
  }
  return { data, link: res.headers.get('link') };
}

function ciFromCheckRuns(runs: RemoteCheckRun[]): CiStatus {
  if (runs.length === 0) return 'unknown';
  if (runs.some((r) => r.status !== 'completed')) return 'pending';
  if (runs.some((r) => r.conclusion && !['success', 'neutral', 'skipped'].includes(r.conclusion))) return 'failure';
  return 'success';
}

/* ------------------------------------------------------------------ GitHub */

interface GhRepo {
  id: number; name: string; full_name: string; owner?: { login?: string };
  description?: string | null; language?: string | null; stargazers_count?: number;
  forks_count?: number; open_issues_count?: number; html_url: string;
  default_branch?: string; private?: boolean;
}
const mapGhRepo = (r: GhRepo): RemoteRepo => ({
  externalId: String(r.id), owner: r.owner?.login ?? r.full_name.split('/')[0], name: r.name,
  fullName: r.full_name, description: r.description ?? '', language: r.language ?? null,
  stars: r.stargazers_count ?? 0, forks: r.forks_count ?? 0, openIssues: r.open_issues_count ?? 0,
  url: r.html_url, defaultBranch: r.default_branch ?? 'main', isPrivate: Boolean(r.private),
});

export class GitHubClient {
  private base() { return (process.env.GITHUB_API_BASE_URL ?? 'https://api.github.com').replace(/\/$/, ''); }
  private headers(): Record<string, string> {
    const h: Record<string, string> = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' };
    if (process.env.GITHUB_TOKEN) h.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
    return h;
  }
  private async paginate<T>(path: string, maxPages = 3): Promise<T[]> {
    const out: T[] = [];
    let next: string | null = path;
    for (let page = 0; next && page < maxPages; page++) {
      const { data, link } = await getJson(this.base(), next, this.headers());
      if (Array.isArray(data)) out.push(...(data as T[]));
      const m = link?.match(/<([^>]+)>;\s*rel="next"/);
      next = m ? m[1].replace(this.base(), '') : null;
    }
    return out;
  }

  async listOwnerRepos(owner: string): Promise<RemoteRepo[]> {
    const rows = await this.paginate<GhRepo>(`/users/${enc(owner)}/repos?per_page=100&type=owner&sort=updated`);
    return rows.map(mapGhRepo);
  }

  async syncRepo(owner: string, name: string, defaultBranch: string): Promise<RepoSyncData> {
    const root = `/repos/${enc(owner)}/${enc(name)}`;
    const [branches, commits, pulls, issues, releases] = await Promise.all([
      this.paginate<{ name: string; commit?: { sha?: string }; protected?: boolean }>(`${root}/branches?per_page=100`, 1),
      this.paginate<{ sha: string; html_url: string; commit?: { message?: string; author?: { name?: string; date?: string } }; author?: { login?: string } | null }>(`${root}/commits?per_page=50`, 1),
      this.paginate<{ number: number; title: string; state: string; draft?: boolean; merged_at?: string | null; html_url: string; user?: { login?: string }; head?: { ref?: string; sha?: string }; base?: { ref?: string }; created_at: string; updated_at: string }>(`${root}/pulls?state=all&per_page=50`, 1),
      this.paginate<{ number: number; title: string; state: string; html_url: string; user?: { login?: string }; labels?: Array<{ name: string } | string>; pull_request?: unknown; created_at: string; updated_at: string }>(`${root}/issues?state=all&per_page=50`, 1),
      this.paginate<{ id: number; tag_name: string; name?: string | null; html_url: string; published_at?: string | null }>(`${root}/releases?per_page=20`, 1),
    ]);
    let checkRuns: RemoteCheckRun[] = [];
    try {
      const { data } = await getJson(this.base(), `${root}/commits/${enc(defaultBranch)}/check-runs?per_page=50`, this.headers());
      const runs = (data as { check_runs?: Array<{ id: number; name: string; status: string; conclusion?: string | null; head_sha?: string; html_url?: string; started_at?: string; completed_at?: string }> })?.check_runs ?? [];
      checkRuns = runs.map((r) => ({
        externalId: String(r.id), name: r.name, status: r.status, conclusion: r.conclusion ?? null,
        headSha: r.head_sha ?? null, url: r.html_url ?? null,
        createdAt: r.started_at ?? new Date().toISOString(), updatedAt: r.completed_at ?? r.started_at ?? new Date().toISOString(),
      }));
    } catch (e) {
      // Repos without Actions/checks return 404 here — that is not a sync failure.
      if (!(e instanceof SourceControlError && e.status === 404)) throw e;
    }
    return {
      branches: branches.map((b) => ({ name: b.name, sha: b.commit?.sha ?? '', protected: Boolean(b.protected) })),
      commits: commits.map((c) => ({
        sha: c.sha, message: c.commit?.message ?? '', authorName: c.commit?.author?.name ?? '',
        authorLogin: c.author?.login ?? null, url: c.html_url, committedAt: c.commit?.author?.date ?? null,
      })),
      pullRequests: pulls.map((p) => ({
        number: p.number, title: p.title,
        state: p.merged_at ? 'merged' : p.draft && p.state === 'open' ? 'draft' : p.state === 'open' ? 'open' : 'closed',
        authorLogin: p.user?.login ?? null, sourceBranch: p.head?.ref ?? null, targetBranch: p.base?.ref ?? null,
        url: p.html_url, headSha: p.head?.sha ?? null, mergedAt: p.merged_at ?? null,
        createdAt: p.created_at, updatedAt: p.updated_at,
      })),
      issues: issues.filter((i) => !i.pull_request).map((i) => ({
        number: i.number, title: i.title, state: i.state === 'closed' ? 'closed' : 'open',
        authorLogin: i.user?.login ?? null, url: i.html_url,
        labels: (i.labels ?? []).map((l) => (typeof l === 'string' ? l : l.name)),
        createdAt: i.created_at, updatedAt: i.updated_at,
      })),
      releases: releases.map((r) => ({ externalId: String(r.id), tagName: r.tag_name, name: r.name ?? r.tag_name, url: r.html_url, publishedAt: r.published_at ?? null })),
      checkRuns,
      ciStatus: ciFromCheckRuns(checkRuns),
    };
  }
}

/* ------------------------------------------------------------------ GitLab */

interface GlProject {
  id: number; name: string; path_with_namespace: string; namespace?: { path?: string };
  description?: string | null; star_count?: number; forks_count?: number;
  open_issues_count?: number; web_url: string; default_branch?: string; visibility?: string;
}
const mapGlRepo = (r: GlProject): RemoteRepo => ({
  externalId: String(r.id), owner: r.namespace?.path ?? r.path_with_namespace.split('/').slice(0, -1).join('/'),
  name: r.name, fullName: r.path_with_namespace, description: r.description ?? '', language: null,
  stars: r.star_count ?? 0, forks: r.forks_count ?? 0, openIssues: r.open_issues_count ?? 0,
  url: r.web_url, defaultBranch: r.default_branch ?? 'main', isPrivate: r.visibility !== 'public',
});

export class GitLabClient {
  private base() { return (process.env.GITLAB_API_BASE_URL ?? 'https://gitlab.com/api/v4').replace(/\/$/, ''); }
  private headers(): Record<string, string> {
    return process.env.GITLAB_TOKEN ? { 'private-token': process.env.GITLAB_TOKEN } : {};
  }
  private async list<T>(path: string): Promise<T[]> {
    const { data } = await getJson(this.base(), path, this.headers());
    return Array.isArray(data) ? (data as T[]) : [];
  }

  async listOwnerRepos(owner: string): Promise<RemoteRepo[]> {
    // Public projects of a user; falls back to group projects for namespaces.
    try {
      const rows = await this.list<GlProject>(`/users/${enc(owner)}/projects?per_page=100&order_by=updated_at`);
      if (rows.length > 0) return rows.map(mapGlRepo);
    } catch (e) {
      if (!(e instanceof SourceControlError && e.status === 404)) throw e;
    }
    const rows = await this.list<GlProject>(`/groups/${enc(owner)}/projects?per_page=100&order_by=updated_at`);
    return rows.map(mapGlRepo);
  }

  async syncRepo(externalId: string): Promise<RepoSyncData> {
    const root = `/projects/${enc(externalId)}`;
    const [branches, commits, mrs, issues, releases, pipelines] = await Promise.all([
      this.list<{ name: string; commit?: { id?: string }; protected?: boolean }>(`${root}/repository/branches?per_page=100`),
      this.list<{ id: string; message?: string; title?: string; author_name?: string; web_url: string; committed_date?: string }>(`${root}/repository/commits?per_page=50`),
      this.list<{ iid: number; title: string; state: string; draft?: boolean; merged_at?: string | null; web_url: string; author?: { username?: string }; source_branch?: string; target_branch?: string; sha?: string; created_at: string; updated_at: string }>(`${root}/merge_requests?state=all&per_page=50`),
      this.list<{ iid: number; title: string; state: string; web_url: string; author?: { username?: string }; labels?: string[]; created_at: string; updated_at: string }>(`${root}/issues?per_page=50`),
      this.list<{ tag_name: string; name?: string; _links?: { self?: string }; released_at?: string }>(`${root}/releases?per_page=20`),
      this.list<{ id: number; status: string; sha?: string; web_url?: string; created_at: string; updated_at: string }>(`${root}/pipelines?per_page=20`),
    ]);
    const checkRuns: RemoteCheckRun[] = pipelines.map((p) => ({
      externalId: String(p.id), name: `pipeline #${p.id}`,
      status: ['success', 'failed', 'canceled', 'skipped'].includes(p.status) ? 'completed' : 'in_progress',
      conclusion: p.status === 'success' ? 'success' : p.status === 'failed' ? 'failure' : p.status,
      headSha: p.sha ?? null, url: p.web_url ?? null, createdAt: p.created_at, updatedAt: p.updated_at,
    }));
    return {
      branches: branches.map((b) => ({ name: b.name, sha: b.commit?.id ?? '', protected: Boolean(b.protected) })),
      commits: commits.map((c) => ({
        sha: c.id, message: c.message ?? c.title ?? '', authorName: c.author_name ?? '',
        authorLogin: null, url: c.web_url, committedAt: c.committed_date ?? null,
      })),
      pullRequests: mrs.map((p) => ({
        number: p.iid, title: p.title,
        state: p.state === 'merged' ? 'merged' : p.draft && p.state === 'opened' ? 'draft' : p.state === 'opened' ? 'open' : 'closed',
        authorLogin: p.author?.username ?? null, sourceBranch: p.source_branch ?? null, targetBranch: p.target_branch ?? null,
        url: p.web_url, headSha: p.sha ?? null, mergedAt: p.merged_at ?? null,
        createdAt: p.created_at, updatedAt: p.updated_at,
      })),
      issues: issues.map((i) => ({
        number: i.iid, title: i.title, state: i.state === 'closed' ? 'closed' : 'open',
        authorLogin: i.author?.username ?? null, url: i.web_url, labels: i.labels ?? [],
        createdAt: i.created_at, updatedAt: i.updated_at,
      })),
      releases: releases.map((r) => ({ externalId: r.tag_name, tagName: r.tag_name, name: r.name ?? r.tag_name, url: r._links?.self ?? null, publishedAt: r.released_at ?? null })),
      checkRuns,
      ciStatus: ciFromCheckRuns(checkRuns),
    };
  }
}

export function clientFor(provider: RepoProvider): GitHubClient | GitLabClient {
  return provider === 'github' ? new GitHubClient() : new GitLabClient();
}

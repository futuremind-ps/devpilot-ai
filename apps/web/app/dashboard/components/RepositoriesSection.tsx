'use client';
import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { api } from '../../../lib/api';
import { useLocale } from '../../../lib/i18n';
import type {
  CiStatus, Project, Repository, RepositoryDetail, RepositoryImportResult,
  RepositoryProvider, RepositorySyncResult,
} from '../../../lib/types';
import { useFormatDate } from './shared';

const enc = encodeURIComponent;
const PROVIDERS: RepositoryProvider[] = ['github', 'gitlab'];

const CI_COLORS: Record<CiStatus, string> = {
  success: 'var(--success)',
  failure: 'var(--error)',
  pending: 'var(--warning)',
  unknown: 'var(--muted)',
};

interface Props {
  workspaceId: string;
  projects: Project[];
  canWrite: boolean;
}

/**
 * Phase 3 repositories: import from GitHub/GitLab, list, sync, link to a
 * project, delete, and inspect branches/PRs/issues/commits/releases/checks.
 * Self-contained data loading; API errors surface inline.
 */
export default function RepositoriesSection({ workspaceId, projects, canWrite }: Props) {
  const t = useTranslations();
  const { locale } = useLocale();
  const fmtDate = useFormatDate();

  const [repositories, setRepositories] = useState<Repository[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [provider, setProvider] = useState<RepositoryProvider>('github');
  const [owner, setOwner] = useState('');
  const [importProjectId, setImportProjectId] = useState('');
  const [importing, setImporting] = useState(false);

  // `${repoId}:${action}` while a per-repository request is in flight.
  const [busy, setBusy] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [detail, setDetail] = useState<RepositoryDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState('');

  const fail = useCallback(
    (e: unknown) => setError(e instanceof Error ? e.message : t('common.requestFailed')),
    [t],
  );

  const fmtDateTime = useCallback((iso: string | null | undefined): string => {
    if (!iso) return t('repositories.neverSynced');
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return new Intl.DateTimeFormat(locale === 'ar' ? 'ar' : 'en', {
      dateStyle: 'medium', timeStyle: 'short',
    }).format(d);
  }, [locale, t]);

  const num = useCallback(
    (n: number) => new Intl.NumberFormat(locale === 'ar' ? 'ar' : 'en').format(n),
    [locale],
  );

  const load = useCallback(async () => {
    const r = await api<{ repositories: Repository[] }>(
      `/repositories?workspaceId=${enc(workspaceId)}`,
    );
    setRepositories(r.repositories ?? []);
  }, [workspaceId]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    setNotice('');
    setSelectedId('');
    setDetail(null);
    setDetailError('');
    load()
      .catch((e) => { if (!cancelled) fail(e); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [load, fail]);

  const replaceRepo = useCallback((repo: Repository) => {
    setRepositories((rs) => rs.map((r) => (r.id === repo.id ? repo : r)));
    setDetail((d) => (d && d.repository.id === repo.id ? { ...d, repository: repo } : d));
  }, []);

  async function importRepositories() {
    setError('');
    setNotice('');
    setImporting(true);
    try {
      const r = await api<RepositoryImportResult>(
        `/workspaces/${enc(workspaceId)}/integrations/${provider}/import`,
        { method: 'POST', body: { owner: owner.trim(), projectId: importProjectId || null } },
      );
      // Merge returned repositories by id, then reload for the canonical list.
      setRepositories((rs) => {
        const byId = new Map(rs.map((x) => [x.id, x]));
        for (const repo of r.repositories ?? []) byId.set(repo.id, repo);
        return [...byId.values()];
      });
      setNotice(t('repositories.imported', { count: r.imported ?? (r.repositories ?? []).length }));
      setOwner('');
      await load().catch(fail);
    } catch (e) { fail(e); } finally { setImporting(false); }
  }

  async function loadDetail(repoId: string) {
    setDetailLoading(true);
    setDetailError('');
    try {
      const r = await api<RepositoryDetail>(`/repositories/${enc(repoId)}`);
      setDetail({
        ...r,
        branches: r.branches ?? [],
        commits: r.commits ?? [],
        pullRequests: r.pullRequests ?? [],
        issues: r.issues ?? [],
        releases: r.releases ?? [],
        checkRuns: r.checkRuns ?? [],
      });
      if (r.repository) replaceRepo(r.repository);
    } catch (e) {
      setDetail(null);
      setDetailError(e instanceof Error ? e.message : t('common.requestFailed'));
    } finally { setDetailLoading(false); }
  }

  function toggleDetail(repo: Repository) {
    if (selectedId === repo.id) {
      setSelectedId('');
      setDetail(null);
      setDetailError('');
      return;
    }
    setSelectedId(repo.id);
    setDetail(null);
    void loadDetail(repo.id);
  }

  async function syncRepository(repo: Repository) {
    setError('');
    setNotice('');
    setBusy(`${repo.id}:sync`);
    try {
      const r = await api<RepositorySyncResult>(`/repositories/${enc(repo.id)}/sync`, { method: 'POST' });
      if (r.repository) replaceRepo(r.repository);
      const s = r.synced;
      if (s) {
        setNotice(t('repositories.synced', {
          name: repo.fullName,
          branches: s.branches, commits: s.commits, pullRequests: s.pullRequests,
          issues: s.issues, releases: s.releases, checkRuns: s.checkRuns,
          linkedTasks: s.linkedTasks,
        }));
      }
      if (selectedId === repo.id) await loadDetail(repo.id);
    } catch (e) { fail(e); } finally { setBusy(''); }
  }

  async function linkProject(repo: Repository, projectId: string) {
    setError('');
    setBusy(`${repo.id}:link`);
    try {
      const r = await api<{ repository: Repository }>(`/repositories/${enc(repo.id)}`, {
        method: 'PATCH', body: { projectId: projectId || null },
      });
      if (r.repository) replaceRepo(r.repository);
    } catch (e) { fail(e); } finally { setBusy(''); }
  }

  async function deleteRepository(repo: Repository) {
    if (!window.confirm(t('repositories.deleteConfirm', { name: repo.fullName }))) return;
    setError('');
    setNotice('');
    setBusy(`${repo.id}:delete`);
    try {
      await api<{ deleted: boolean }>(`/repositories/${enc(repo.id)}`, { method: 'DELETE' });
      setRepositories((rs) => rs.filter((r) => r.id !== repo.id));
      if (selectedId === repo.id) { setSelectedId(''); setDetail(null); }
      setNotice(t('repositories.deleted', { name: repo.fullName }));
    } catch (e) { fail(e); } finally { setBusy(''); }
  }

  const projectName = (projectId: string | null): string | null =>
    projectId ? projects.find((p) => p.id === projectId)?.name ?? null : null;

  const ciBadge = (status: CiStatus) => (
    <span className="chip" style={{ color: CI_COLORS[status] ?? CI_COLORS.unknown, borderColor: CI_COLORS[status] ?? CI_COLORS.unknown }}>
      {t('repositories.ci')}: {t(`repositories.ciStatus.${status ?? 'unknown'}`)}
    </span>
  );

  return (
    <section className="panel">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h2 style={{ margin: 0 }}>{t('repositories.title')}</h2>
        <button
          className="btn secondary small"
          disabled={loading}
          onClick={() => {
            setError('');
            setLoading(true);
            load().catch(fail).finally(() => setLoading(false));
          }}
        >
          {t('common.refresh')}
        </button>
      </div>
      <p className="muted">{t('repositories.subtitle')}</p>
      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="notice" role="status">{notice}</p>}

      {canWrite && (
        <div className="form-grid">
          <div>
            <label htmlFor="repo-provider">{t('repositories.provider')}</label>
            <select
              id="repo-provider"
              value={provider}
              onChange={(e) => setProvider(e.target.value as RepositoryProvider)}
            >
              {PROVIDERS.map((p) => (
                <option key={p} value={p}>{t(`repositories.providerName.${p}`)}</option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="repo-owner">{t('repositories.owner')}</label>
            <input
              id="repo-owner"
              placeholder={t('repositories.ownerPlaceholder')}
              value={owner}
              onChange={(e) => setOwner(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && owner.trim() && !importing) void importRepositories(); }}
            />
          </div>
          <div>
            <label htmlFor="repo-import-project">{t('repositories.project')}</label>
            <select
              id="repo-import-project"
              value={importProjectId}
              onChange={(e) => setImportProjectId(e.target.value)}
            >
              <option value="">{t('common.none')}</option>
              {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </div>
          <div>
            <label aria-hidden="true">&nbsp;</label>
            <button
              className="btn"
              style={{ width: '100%' }}
              disabled={!owner.trim() || importing}
              onClick={() => void importRepositories()}
            >
              {importing ? t('repositories.importing') : t('repositories.import')}
            </button>
          </div>
        </div>
      )}

      {loading && <p className="muted">{t('common.loading')}</p>}
      {!loading && repositories.length === 0 && !error && (
        <p className="muted">{t('repositories.empty')}</p>
      )}

      <ul className="clean">
        {repositories.map((repo) => {
          const linked = projectName(repo.projectId);
          const isSelected = selectedId === repo.id;
          return (
            <li key={repo.id} style={{ display: 'block' }}>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <span>
                  <a href={repo.url} target="_blank" rel="noreferrer"><strong>{repo.fullName}</strong></a>{' '}
                  <span className="badge">{t(`repositories.providerName.${repo.provider}`)}</span>{' '}
                  {repo.isPrivate && <span className="badge">{t('repositories.private')}</span>}
                </span>
                {ciBadge(repo.ciStatus)}
              </div>
              {repo.description && <p className="muted" style={{ margin: '6px 0' }}>{repo.description}</p>}
              <div className="row" style={{ gap: 6, marginTop: 6 }}>
                {repo.language && <span className="chip">{t('repositories.language')}: {repo.language}</span>}
                <span className="chip">{t('repositories.stars', { count: num(repo.stars ?? 0) })}</span>
                <span className="chip">{t('repositories.forks', { count: num(repo.forks ?? 0) })}</span>
                <span className="chip">{t('repositories.openIssues', { count: num(repo.openIssues ?? 0) })}</span>
                {repo.defaultBranch && (
                  <span className="chip">{t('repositories.defaultBranch')}: <code dir="ltr">{repo.defaultBranch}</code></span>
                )}
                <span className="chip">{t('repositories.lastSynced')}: {fmtDateTime(repo.lastSyncedAt)}</span>
                <span className="chip">
                  {t('repositories.linkedProject')}: {linked ?? t('repositories.noProject')}
                </span>
              </div>
              <div className="row" style={{ marginTop: 10 }}>
                <button
                  className="btn secondary small"
                  aria-expanded={isSelected}
                  onClick={() => toggleDetail(repo)}
                >
                  {isSelected ? t('repositories.hideDetails') : t('repositories.details')}
                </button>
                {canWrite && (
                  <>
                    <button
                      className="btn secondary small"
                      disabled={busy === `${repo.id}:sync`}
                      onClick={() => void syncRepository(repo)}
                    >
                      {busy === `${repo.id}:sync` ? t('repositories.syncing') : t('repositories.sync')}
                    </button>
                    <select
                      aria-label={t('repositories.linkProject')}
                      value={repo.projectId ?? ''}
                      style={{ width: 'auto' }}
                      disabled={busy === `${repo.id}:link`}
                      onChange={(e) => void linkProject(repo, e.target.value)}
                    >
                      <option value="">{t('repositories.noProject')}</option>
                      {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                    </select>
                    <button
                      className="btn danger small"
                      disabled={busy === `${repo.id}:delete`}
                      onClick={() => void deleteRepository(repo)}
                    >
                      {t('common.delete')}
                    </button>
                  </>
                )}
              </div>

              {isSelected && (
                <div style={{ marginTop: 14 }}>
                  {detailLoading && <p className="muted">{t('common.loading')}</p>}
                  {detailError && <p className="error" role="alert">{detailError}</p>}
                  {detail && detail.repository.id === repo.id && (
                    <>
                      <div className="row" style={{ gap: 6 }}>
                        <span className="chip">{t('repositories.statsBranches', { count: num(detail.stats?.branches ?? detail.branches.length) })}</span>
                        <span className="chip">{t('repositories.statsCommits', { count: num(detail.stats?.commits ?? detail.commits.length) })}</span>
                        <span className="chip">{t('repositories.statsOpenPullRequests', { count: num(detail.stats?.openPullRequests ?? 0) })}</span>
                        <span className="chip">{t('repositories.statsOpenIssues', { count: num(detail.stats?.openIssues ?? 0) })}</span>
                        <span className="chip">{t('repositories.statsReleases', { count: num(detail.stats?.releases ?? detail.releases.length) })}</span>
                        {ciBadge(detail.stats?.ciStatus ?? repo.ciStatus)}
                      </div>

                      <h3>{t('repositories.pullRequests')}</h3>
                      <ul className="clean">
                        {detail.pullRequests.map((pr) => (
                          <li key={pr.id}>
                            <span>
                              {pr.url
                                ? <a href={pr.url} target="_blank" rel="noreferrer">#{pr.number} {pr.title}</a>
                                : <>#{pr.number} {pr.title}</>}
                              {pr.authorLogin && <span className="muted"> · @{pr.authorLogin}</span>}
                              {(pr.sourceBranch || pr.targetBranch) && (
                                <span className="muted"> · <code dir="ltr">{pr.sourceBranch ?? '—'} → {pr.targetBranch ?? '—'}</code></span>
                              )}
                              {pr.mergedAt && <span className="muted"> · {t('repositories.mergedAt')}: {fmtDate(pr.mergedAt)}</span>}
                            </span>
                            <span className="badge">{pr.state}</span>
                          </li>
                        ))}
                        {detail.pullRequests.length === 0 && <li className="muted">{t('repositories.noPullRequests')}</li>}
                      </ul>

                      <h3>{t('repositories.issues')}</h3>
                      <ul className="clean">
                        {detail.issues.map((issue) => (
                          <li key={issue.id}>
                            <span>
                              {issue.url
                                ? <a href={issue.url} target="_blank" rel="noreferrer">#{issue.number} {issue.title}</a>
                                : <>#{issue.number} {issue.title}</>}
                              {issue.authorLogin && <span className="muted"> · @{issue.authorLogin}</span>}
                              {(issue.labels ?? []).map((label) => (
                                <span key={label} className="chip" style={{ marginInlineStart: 6 }}>{label}</span>
                              ))}
                            </span>
                            <span className="badge">{issue.state}</span>
                          </li>
                        ))}
                        {detail.issues.length === 0 && <li className="muted">{t('repositories.noIssues')}</li>}
                      </ul>

                      <h3>{t('repositories.commits')}</h3>
                      <ul className="clean">
                        {detail.commits.map((commit) => (
                          <li key={commit.id} style={{ display: 'block' }}>
                            <div>
                              {commit.url
                                ? <a href={commit.url} target="_blank" rel="noreferrer"><code dir="ltr">{commit.sha.slice(0, 7)}</code></a>
                                : <code dir="ltr">{commit.sha.slice(0, 7)}</code>}{' '}
                              {commit.message}
                            </div>
                            <div className="muted" style={{ fontSize: 13, marginTop: 4 }}>
                              {(commit.authorLogin || commit.authorName) && (
                                <span>{commit.authorLogin ? `@${commit.authorLogin}` : commit.authorName}</span>
                              )}
                              {commit.committedAt && <span> · {fmtDate(commit.committedAt)}</span>}
                            </div>
                            {(commit.taskIds ?? []).length > 0 && (
                              <div className="row" style={{ gap: 6, marginTop: 6 }}>
                                <span className="muted" style={{ fontSize: 13 }}>{t('repositories.linkedTasks')}:</span>
                                {commit.taskIds.map((taskId) => (
                                  <span key={taskId} className="chip"><code dir="ltr">{taskId}</code></span>
                                ))}
                              </div>
                            )}
                          </li>
                        ))}
                        {detail.commits.length === 0 && <li className="muted">{t('repositories.noCommits')}</li>}
                      </ul>

                      <h3>{t('repositories.branches')}</h3>
                      <ul className="clean">
                        {detail.branches.map((branch) => (
                          <li key={branch.id}>
                            <span>
                              <code dir="ltr">{branch.name}</code>
                              {branch.sha && <span className="muted"> · <code dir="ltr">{branch.sha.slice(0, 7)}</code></span>}
                            </span>
                            {branch.protected && <span className="badge">{t('repositories.protected')}</span>}
                          </li>
                        ))}
                        {detail.branches.length === 0 && <li className="muted">{t('repositories.noBranches')}</li>}
                      </ul>

                      <h3>{t('repositories.releases')}</h3>
                      <ul className="clean">
                        {detail.releases.map((release) => (
                          <li key={release.id}>
                            <span>
                              {release.url
                                ? <a href={release.url} target="_blank" rel="noreferrer">{release.name || release.tagName}</a>
                                : (release.name || release.tagName)}
                              {release.name && <span className="muted"> · <code dir="ltr">{release.tagName}</code></span>}
                            </span>
                            {release.publishedAt && <span className="muted">{fmtDate(release.publishedAt)}</span>}
                          </li>
                        ))}
                        {detail.releases.length === 0 && <li className="muted">{t('repositories.noReleases')}</li>}
                      </ul>

                      <h3>{t('repositories.checkRuns')}</h3>
                      <ul className="clean">
                        {detail.checkRuns.map((run) => (
                          <li key={run.id}>
                            <span>
                              {run.url
                                ? <a href={run.url} target="_blank" rel="noreferrer">{run.name}</a>
                                : run.name}
                              {run.headSha && <span className="muted"> · <code dir="ltr">{run.headSha.slice(0, 7)}</code></span>}
                            </span>
                            <span className="badge">
                              {run.status}{run.conclusion ? ` · ${run.conclusion}` : ''}
                            </span>
                          </li>
                        ))}
                        {detail.checkRuns.length === 0 && <li className="muted">{t('repositories.noCheckRuns')}</li>}
                      </ul>
                    </>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

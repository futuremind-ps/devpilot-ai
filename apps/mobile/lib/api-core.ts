// Framework-free API client (unit-testable with injected fetch/storage).
// Handles: Bearer auth, one refresh-token rotation retry on 401, a small
// read cache with offline fallback, and honest error mapping.

export interface KVStorage {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}
export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}
export class OfflineError extends Error {
  constructor(message = 'offline') { super(message); this.name = 'OfflineError'; }
}

export interface Session { token: string; refreshToken: string; user: { id: string; name: string; email: string } }
const SESSION_KEY = 'devpilot.session';
const CACHE_PREFIX = 'devpilot.cache.';

export const normalizeApiUrl = (raw: string): string => {
  let u = raw.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(u)) u = `http://${u}`;
  if (!/\/api\/v1$/.test(u)) u = `${u}/api/v1`;
  return u;
};

export class ApiClient {
  private refreshInFlight: Promise<boolean> | null = null;
  private baseUrl: () => string;
  private storage: KVStorage;
  private fetchFn: FetchFn;
  constructor(baseUrl: () => string, storage: KVStorage, fetchFn: FetchFn = (url, init) => fetch(url, init)) {
    this.baseUrl = baseUrl;
    this.storage = storage;
    this.fetchFn = fetchFn;
  }

  async session(): Promise<Session | null> {
    const raw = await this.storage.get(SESSION_KEY);
    if (!raw) return null;
    try { return JSON.parse(raw) as Session; } catch { return null; }
  }
  async saveSession(s: Session | null): Promise<void> {
    if (s) await this.storage.set(SESSION_KEY, JSON.stringify(s));
    else await this.storage.remove(SESSION_KEY);
  }

  private async raw(path: string, init: RequestInit, token?: string): Promise<Response> {
    try {
      return await this.fetchFn(`${normalizeApiUrl(this.baseUrl())}${path}`, {
        ...init,
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(init.headers ?? {}),
        },
      });
    } catch {
      throw new OfflineError();
    }
  }

  private async parse<T>(res: Response): Promise<T> {
    const text = await res.text();
    let body: unknown = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = null; }
    if (!res.ok) {
      const e = (body as { error?: { code?: string; message?: string } } | null)?.error;
      throw new ApiError(res.status, e?.code ?? 'http_error', e?.message ?? `HTTP ${res.status}`);
    }
    return body as T;
  }

  /** Rotate the refresh token once; concurrent 401s share one rotation. */
  private refresh(): Promise<boolean> {
    if (!this.refreshInFlight) {
      this.refreshInFlight = (async () => {
        const s = await this.session();
        if (!s?.refreshToken) return false;
        try {
          const res = await this.raw('/auth/refresh', {
            method: 'POST', body: JSON.stringify({ refreshToken: s.refreshToken }),
          });
          const data = await this.parse<Session>(res);
          await this.saveSession({ token: data.token, refreshToken: data.refreshToken, user: data.user });
          return true;
        } catch {
          await this.saveSession(null);
          return false;
        } finally {
          this.refreshInFlight = null;
        }
      })();
    }
    return this.refreshInFlight;
  }

  async request<T>(path: string, init: RequestInit = {}, opts: { cache?: boolean } = {}): Promise<{ data: T; cached: boolean }> {
    const cacheKey = CACHE_PREFIX + path;
    try {
      let s = await this.session();
      let res = await this.raw(path, init, s?.token);
      // Refresh-retry on 401 for authenticated calls — including
      // /auth/sessions, /auth/me/export, DELETE /auth/me (Phase 10).
      // Credential endpoints themselves never retry (a 401 there is final).
      const noRefresh = ['/auth/login', '/auth/register', '/auth/refresh', '/auth/logout', '/auth/mfa/']
        .some((prefix) => path.startsWith(prefix));
      if (res.status === 401 && s?.refreshToken && !noRefresh) {
        if (await this.refresh()) {
          s = await this.session();
          res = await this.raw(path, init, s?.token);
        }
      }
      const data = await this.parse<T>(res);
      if (opts.cache && (!init.method || init.method === 'GET')) {
        await this.storage.set(cacheKey, JSON.stringify(data)).catch(() => undefined);
      }
      return { data, cached: false };
    } catch (err) {
      if (err instanceof OfflineError && opts.cache) {
        const hit = await this.storage.get(cacheKey).catch(() => null);
        if (hit) return { data: JSON.parse(hit) as T, cached: true };
      }
      throw err;
    }
  }

  get<T>(path: string, cache = false) { return this.request<T>(path, { method: 'GET' }, { cache }); }
  post<T>(path: string, body?: unknown) {
    return this.request<T>(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) });
  }
  patch<T>(path: string, body: unknown) {
    return this.request<T>(path, { method: 'PATCH', body: JSON.stringify(body) });
  }
  del<T>(path: string) { return this.request<T>(path, { method: 'DELETE' }); }

  async login(email: string, password: string): Promise<Session> {
    const { data } = await this.post<Session>('/auth/login', { email, password });
    await this.saveSession(data);
    return data;
  }
  async register(name: string, email: string, password: string): Promise<Session> {
    const { data } = await this.post<Session>('/auth/register', { name, email, password });
    await this.saveSession(data);
    return data;
  }
  async logout(): Promise<void> {
    const s = await this.session();
    if (s?.refreshToken) await this.post('/auth/logout', { refreshToken: s.refreshToken }).catch(() => undefined);
    await this.saveSession(null);
  }
}

export const groupTasksByStatus = <T extends { status: string; position?: number }>(tasks: T[]) => {
  const cols: Record<string, T[]> = { todo: [], in_progress: [], in_review: [], done: [] };
  for (const task of tasks) (cols[task.status] ?? cols.todo).push(task);
  for (const col of Object.values(cols)) col.sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  return cols;
};
export const TASK_FLOW = ['todo', 'in_progress', 'in_review', 'done'] as const;
export const nextStatus = (s: string, dir: 1 | -1): string | null => {
  const i = TASK_FLOW.indexOf(s as (typeof TASK_FLOW)[number]);
  if (i < 0) return null;
  return TASK_FLOW[i + dir] ?? null;
};

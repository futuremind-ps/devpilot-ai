export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

export function getToken(): string | null {
  return typeof window === 'undefined' ? null : window.localStorage.getItem('devpilot_token');
}
export function getRefreshToken(): string | null {
  return typeof window === 'undefined' ? null : window.localStorage.getItem('devpilot_refresh');
}
export function setTokens(token: string | null, refreshToken?: string | null) {
  if (token) window.localStorage.setItem('devpilot_token', token);
  else window.localStorage.removeItem('devpilot_token');
  if (refreshToken) window.localStorage.setItem('devpilot_refresh', refreshToken);
  else if (refreshToken === null || token === null) window.localStorage.removeItem('devpilot_refresh');
}
/** @deprecated use setTokens */
export function setToken(token: string | null) { setTokens(token); }

/** API error carrying HTTP status + error code (e.g. 409 version conflicts). */
export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
    this.name = 'ApiError';
  }
}

async function raw<T>(path: string, options: { method?: string; body?: unknown; auth?: boolean }): Promise<{ ok: boolean; status: number; json: T & { error?: { code?: string; message?: string } } }> {
  const token = options.auth === false ? null : getToken();
  const res = await fetch(`${API_URL}/api/v1${path}`, {
    method: options.method ?? 'GET',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const json = (await res.json().catch(() => ({}))) as T & { error?: { code?: string; message?: string } };
  return { ok: res.ok, status: res.status, json };
}

/** Typed fetch wrapper; on 401 it rotates the refresh token once and retries. */
export async function api<T>(path: string, options: { method?: string; body?: unknown; auth?: boolean } = {}): Promise<T> {
  let r = await raw<T>(path, options);
  if (r.status === 401 && options.auth !== false && path !== '/auth/refresh') {
    const refreshToken = getRefreshToken();
    if (refreshToken) {
      const rr = await raw<{ token: string; refreshToken: string }>('/auth/refresh', { method: 'POST', body: { refreshToken }, auth: false });
      if (rr.ok) {
        setTokens(rr.json.token, rr.json.refreshToken);
        r = await raw<T>(path, options);
      } else {
        setTokens(null, null);
      }
    }
  }
  if (!r.ok) throw new ApiError(r.json.error?.message ?? `Request failed (${r.status})`, r.status, r.json.error?.code);
  return r.json;
}

export async function logoutEverywhere(): Promise<void> {
  const refreshToken = getRefreshToken();
  try {
    if (refreshToken) await raw('/auth/logout', { method: 'POST', body: { refreshToken }, auth: false });
  } finally {
    setTokens(null, null);
  }
}

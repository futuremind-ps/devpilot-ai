export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

/**
 * Phase 9 web auth transport:
 * - Access token (15m) lives in memory only — never localStorage.
 * - Refresh token lives only in an HttpOnly cookie set by the API
 *   (x-devpilot-client: web selects cookie transport; mobile keeps Bearer).
 * - CSRF double-submit: the API returns a csrfToken bound to the refresh
 *   session; we keep it in memory and echo it as x-csrf-token on
 *   cookie-authenticated mutations (refresh/logout). After a page reload,
 *   restoreSession() re-derives it via GET /auth/csrf (cookie-authenticated,
 *   CORS-allowlisted origins only) and rotates the refresh cookie.
 * Legacy localStorage tokens from earlier phases are purged on load.
 */
let accessToken: string | null = null;
let csrfToken: string | null = null;
let sessionId: string | null = null;

if (typeof window !== 'undefined') {
  window.localStorage.removeItem('devpilot_token');
  window.localStorage.removeItem('devpilot_refresh');
}

export function getToken(): string | null { return accessToken; }
export function getSessionId(): string | null { return sessionId; }
/** @deprecated refresh tokens are HttpOnly-cookie only on web now. */
export function getRefreshToken(): string | null { return null; }

export function setTokens(token: string | null, _refreshToken?: string | null, csrf?: string | null, session?: string | null) {
  accessToken = token;
  if (csrf !== undefined) csrfToken = csrf;
  if (session !== undefined) sessionId = session;
  if (token === null) { csrfToken = null; sessionId = null; }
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

interface AuthResponse {
  token?: string;
  csrfToken?: string;
  sessionId?: string;
  mfaRequired?: boolean;
  mfaToken?: string;
}

async function raw<T>(path: string, options: { method?: string; body?: unknown; auth?: boolean }): Promise<{ ok: boolean; status: number; json: T & { error?: { code?: string; message?: string } } }> {
  const token = options.auth === false ? null : accessToken;
  const res = await fetch(`${API_URL}/api/v1${path}`, {
    method: options.method ?? 'GET',
    credentials: 'include',
    headers: {
      'content-type': 'application/json',
      'x-devpilot-client': 'web',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(csrfToken ? { 'x-csrf-token': csrfToken } : {}),
      ...(sessionId ? { 'x-devpilot-session': sessionId } : {}),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const json = (await res.json().catch(() => ({}))) as T & { error?: { code?: string; message?: string } };
  return { ok: res.ok, status: res.status, json };
}

function adoptAuth(json: AuthResponse): boolean {
  if (json.token) {
    setTokens(json.token, null, json.csrfToken ?? csrfToken, json.sessionId ?? sessionId);
    return true;
  }
  return false;
}

let restorePromise: Promise<boolean> | null = null;
/** Restore the in-memory access token from the HttpOnly refresh cookie. */
export function restoreSession(): Promise<boolean> {
  if (accessToken) return Promise.resolve(true);
  if (typeof window === 'undefined') return Promise.resolve(false);
  restorePromise ??= (async () => {
    try {
      if (!csrfToken) {
        const boot = await raw<{ csrfToken: string; sessionId: string }>('/auth/csrf', { auth: false });
        if (!boot.ok) return false;
        csrfToken = boot.json.csrfToken;
        sessionId = boot.json.sessionId;
      }
      const rr = await raw<AuthResponse>('/auth/refresh', { method: 'POST', body: {}, auth: false });
      if (!rr.ok) { setTokens(null); return false; }
      return adoptAuth(rr.json);
    } catch {
      return false;
    } finally {
      restorePromise = null;
    }
  })();
  return restorePromise;
}

/** Typed fetch wrapper; restores the session from the refresh cookie when
 *  needed and rotates it once on 401 before retrying. */
export async function api<T>(path: string, options: { method?: string; body?: unknown; auth?: boolean } = {}): Promise<T> {
  if (options.auth !== false && !accessToken && path !== '/auth/refresh') {
    await restoreSession();
  }
  let r = await raw<T>(path, options);
  if (r.status === 401 && options.auth !== false && path !== '/auth/refresh') {
    accessToken = null;
    if (await restoreSession()) {
      r = await raw<T>(path, options);
    } else {
      setTokens(null);
    }
  }
  if (!r.ok) throw new ApiError(r.json.error?.message ?? `Request failed (${r.status})`, r.status, r.json.error?.code);
  // Login/register/MFA/OAuth responses carry the new in-memory session.
  adoptAuth(r.json as AuthResponse);
  return r.json;
}

/**
 * Authenticated fetch returning the raw Response (Phase 10 AI SSE streaming).
 * Same session restore + one 401 refresh-retry as api(); the retry happens
 * before the body is read, so a rejected request is never replayed after
 * partial streaming. Caller owns reading/closing the body.
 */
export async function apiFetch(
  path: string,
  options: { method?: string; body?: unknown; signal?: AbortSignal } = {},
): Promise<Response> {
  if (!accessToken) await restoreSession();
  const send = () =>
    fetch(`${API_URL}/api/v1${path}`, {
      method: options.method ?? 'GET',
      credentials: 'include',
      signal: options.signal,
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream',
        'x-devpilot-client': 'web',
        ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
        ...(csrfToken ? { 'x-csrf-token': csrfToken } : {}),
        ...(sessionId ? { 'x-devpilot-session': sessionId } : {}),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
  let res = await send();
  if (res.status === 401) {
    accessToken = null;
    if (await restoreSession()) res = await send();
    else setTokens(null);
  }
  return res;
}

export async function logoutEverywhere(): Promise<void> {
  try {
    await raw('/auth/logout', { method: 'POST', body: {}, auth: false });
  } finally {
    setTokens(null);
  }
}

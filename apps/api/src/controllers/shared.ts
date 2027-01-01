import type { AuthContext, AuthHttpResult } from '../devpilot.service';

/** Shared controller plumbing (Phase 10 split): request/response shapes and
 *  the auth-context/cookie helpers every domain controller uses. Extracted
 *  verbatim from the former devpilot.controller.ts header. */
export type BodyDto = Record<string, unknown>;

export interface AuthReq {
  headers: Record<string, string | string[] | undefined>;
  ip?: string;
  socket?: { remoteAddress?: string };
}
export interface AuthRes { setHeader: (k: string, v: string | string[]) => void }

const header = (req: AuthReq | undefined, name: string): string | undefined => {
  const v = req?.headers?.[name];
  return Array.isArray(v) ? v[0] : v;
};
/** Phase 9 auth context: client transport + IP/UA for login history.
 *  x-forwarded-for is only trusted via Express trust-proxy (req.ip). */
export function authCtx(req?: AuthReq): AuthContext {
  return {
    ipAddress: req?.ip ?? req?.socket?.remoteAddress ?? null,
    userAgent: header(req, 'user-agent') ?? null,
    client: header(req, 'x-devpilot-client') ?? null,
    cookieHeader: header(req, 'cookie'),
    csrfHeader: header(req, 'x-csrf-token'),
  };
}
export function sendAuth(res: AuthRes, result: AuthHttpResult) {
  if (result.cookies.length) res.setHeader('Set-Cookie', result.cookies);
  return result.body;
}

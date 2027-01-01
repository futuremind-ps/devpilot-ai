import { NextResponse, type NextRequest } from 'next/server';

/**
 * Nonce-based CSP (Phase 9).
 *
 * A fresh nonce per request replaces 'unsafe-inline' in script-src. Next.js
 * reads the nonce from the Content-Security-Policy *request* header and
 * stamps it on its inline RSC/bootstrap scripts; the root layout reads the
 * same nonce from the `x-nonce` request header for the JSON-LD script.
 * Reading headers in the root layout makes every page dynamic (ƒ) — that is
 * the documented cost of a nonce CSP: a prerendered page cannot carry a
 * per-request nonce. Marketing pages are cheap to render; revisit with
 * hash-based CSP / PPR if static marketing becomes a perf requirement.
 *
 * style-src: 'self' + nonce covers <style> elements (Tailwind ships as an
 * external stylesheet). Inline style *attributes* cannot take a nonce, and
 * the dashboard still uses React `style={{…}}` in ~250 places, so
 * style-src-attr keeps 'unsafe-inline' until those move to classes. That is
 * strictly narrower than the old blanket style-src 'unsafe-inline': injected
 * <style> elements are now blocked, only style attributes remain allowed.
 *
 * connect-src includes the API origin (NEXT_PUBLIC_API_URL, default
 * http://localhost:4000) — dashboard/status fetch + SSE read from there.
 * Set it in the server environment too (middleware reads it at runtime),
 * as a single explicit origin, never a wildcard.
 * 'unsafe-eval' is allowed in development only (React Refresh / HMR);
 * the production build does not need it.
 */
function apiOrigin(): string {
  try {
    return new URL(process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000').origin;
  } catch {
    return 'http://localhost:4000';
  }
}

export function middleware(request: NextRequest) {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const nonce = btoa(String.fromCharCode(...bytes));
  const isDev = process.env.NODE_ENV === 'development';

  const csp = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ''}`,
    `style-src 'self' 'nonce-${nonce}'`,
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src 'self' ${apiOrigin()}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "frame-src 'none'",
    "worker-src 'self' blob:",
    "manifest-src 'self'",
  ].join('; ');

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  // Next.js extracts the nonce for its own inline scripts from this header.
  requestHeaders.set('Content-Security-Policy', csp);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set('Content-Security-Policy', csp);
  return response;
}

export const config = {
  matcher: [
    {
      // Everything except API routes, static assets and the favicon.
      // Prefetches are skipped (Next.js CSP guide): a prefetched RSC
      // payload would carry a nonce that cannot match the document CSP.
      source: '/((?!api|_next/static|_next/image|favicon.ico).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
  ],
};

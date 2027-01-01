import createNextIntlPlugin from 'next-intl/plugin';

const withNextIntl = createNextIntlPlugin('./i18n/request.ts');

/**
 * Security headers (Phase 8; CSP moved to middleware in Phase 9).
 *
 * Content-Security-Policy is NOT set here anymore: middleware.ts generates
 * a per-request nonce and sets a nonce-based CSP (no 'unsafe-inline' in
 * script-src). Setting a static CSP here as well would make browsers
 * enforce the intersection of both policies and break the nonce scripts.
 * The headers below still apply to every route, including the static
 * assets the middleware matcher excludes.
 * - HSTS has no preload directive (domain not submitted to preload list);
 *   browsers ignore it over plain HTTP.
 * - No upgrade-insecure-requests in the CSP: it would rewrite the
 *   http://localhost API calls in dev. Add it in middleware once the
 *   site is served over HTTPS only.
 */
const securityHeaders = [
  { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  {
    key: 'Permissions-Policy',
    value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
  },
  { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
  { key: 'X-DNS-Prefetch-Control', value: 'off' },
];

/** @type {import('next').NextConfig} */
const nextConfig = {
  transpilePackages: ['@devpilot/shared'],
  poweredByHeader: false,
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
};
export default withNextIntl(nextConfig);

# Phase 9 — Web CSP + UI/UX/a11y audit (worker P2)

Date: 2027-01-01. Scope owned: `apps/web/next.config.mjs`, `apps/web/middleware.ts`,
`apps/web/app/layout.tsx`, marketing pages, shared components (`SiteChrome`, `globals.css`).
Not touched: `lib/api.ts`, login/register (another worker), dashboard internals (read-only audit).

## 1. Nonce-based CSP — done

- New `apps/web/middleware.ts`: fresh 128-bit nonce per request
  (`crypto.getRandomValues`, base64). Sets CSP on both the request headers
  (Next.js extracts the nonce from there and stamps its inline RSC/bootstrap
  scripts) and the response. Matcher excludes `api`, `_next/static`,
  `_next/image`, `favicon.ico`, and prefetch requests (Next.js CSP guide:
  a prefetched payload's nonce cannot match the document CSP).
- `script-src 'self' 'nonce-…' 'strict-dynamic'` — **`'unsafe-inline'` removed**.
  `'unsafe-eval'` only when `NODE_ENV=development` (HMR); production has none.
- `style-src 'self' 'nonce-…'` + `style-src-attr 'unsafe-inline'`.
  Tailwind ships as an external stylesheet and the rendered pages contain
  **zero `<style>` elements**, so injected style elements are now blocked.
  Inline style *attributes* cannot carry a nonce, and the dashboard still
  uses React `style={{…}}` in ~253 places (outside this worker's ownership),
  so `style-src-attr 'unsafe-inline'` remains until those become classes.
  This is strictly narrower than the previous blanket
  `style-src 'self' 'unsafe-inline'`.
- `next.config.mjs` no longer sets CSP (a second static policy would be
  intersected by browsers and break nonce scripts); the other Phase 8
  security headers stay and still cover static assets the matcher excludes.
- `app/layout.tsx` is async, reads `x-nonce` via `headers()`, and stamps it
  on the JSON-LD script.
- **Trade-off (deliberate):** reading headers in the root layout makes every
  page dynamic (`ƒ` in build output; only `robots.txt`/`sitemap.xml` stay
  static). A prerendered page cannot carry a per-request nonce. Marketing
  pages are cheap; if static marketing becomes a perf requirement, revisit
  with hash-based CSP or PPR. Responses are now `Cache-Control: private,
  no-cache, no-store` instead of `s-maxage=31536000`.
- Ops note: middleware reads `NEXT_PUBLIC_API_URL` **at runtime** for
  `connect-src`; set it in the server environment as well as at build time,
  or `connect-src` falls back to `http://localhost:4000`.
- Still no `upgrade-insecure-requests` (would break http://localhost API in
  dev); add in middleware once HTTPS-only.

### Evidence (production build, `next start -p 3199`)

- `npm run typecheck` — exit 0. `npm run build` — success, all pages `ƒ`,
  `ƒ Middleware 34.4 kB`.
- `curl -sI http://localhost:3199/` →
  `content-security-policy: default-src 'self'; script-src 'self'
  'nonce-rBH/N6XKP5Jdw7UNR+8/RQ==' 'strict-dynamic'; style-src 'self'
  'nonce-rBH/N6XKP5Jdw7UNR+8/RQ=='; style-src-attr 'unsafe-inline'; …`
  plus unchanged HSTS/X-Frame-Options/nosniff/Referrer/Permissions/COOP.
- Automated check over `/ /pricing /faq /privacy /terms /security /status
  /login /register /dashboard`: all 200, each with 11 inline scripts and
  **0 without the matching nonce**, 0 `<style>` elements, nonces unique
  across 3 consecutive requests. 404 page also carries the nonce CSP;
  static CSS asset has no CSP (matcher-excluded) but keeps `nosniff`.

## 2. UI/UX/a11y audit

axe/Lighthouse were **not** run: no chromium/axe/lighthouse/playwright in
PATH or `node_modules/.bin`, and `npx @axe-core/cli` would be a heavy
download (chromedriver) — out of scope per task. Instead: a scripted audit
of the server-rendered HTML of all 10 routes (h1/main/skip-link/lang-dir/
duplicate ids/img alt/heading order/input labels) + source audit +
computed WCAG contrast ratios for every token pair.

### Passing already

- Every route: exactly one `<h1>`, one `<main>`, no heading-level jumps,
  no duplicate ids, no `<img>` without alt (no `<img>` at all),
  `lang="ar" dir="rtl"` on `<html>`, logical CSS properties throughout.
- Marketing pages: skip link, labelled nav landmarks, `aria-current`,
  footer navs with headings; status page `aria-live="polite"` + text state
  (not color alone); FAQ uses native `<details>`.
- Contrast (computed): white/bg 19.15, muted `#a7b0c4` on bg 8.80 / surface
  8.15, lavender `#b98aff` on bg 7.43 / surface 6.88 / navy 6.53,
  white on primary `#7025d9` 7.11, white on violet `#852cf5` 5.71,
  error `#ef4444` on surface 4.71, success 7.79, warning 8.26 — all ≥ AA
  for normal text (4.5:1). Visible `:focus-visible` ring (lavender, 2px).
- Dashboard states: sections have loading text, empty states, and
  `role="alert"`/`role="status"` notices (source audit).

### Fixes applied (within ownership)

1. `SiteChrome`: `<main id="main" tabIndex={-1}>` so the skip link actually
   moves focus, not just scroll; language toggle gets `lang="en"|"ar"` for
   its foreign-language label.
2. `globals.css`: `.btn` min-height 44px (design-system tap target; was
   ~41px, `.btn.small` ~29px → 36px), nav links get block padding,
   `main:focus { outline: none }` (skip target), `[aria-disabled]` styling,
   `@media (prefers-reduced-motion: reduce)` kills transitions/animations.
3. Status page: recheck button no longer `disabled` while checking
   (disabling the focused button drops focus to `<body>`); now
   `aria-disabled` + `aria-busy` with a click guard.
4. Pricing: CTA links get `aria-label="<cta> — <plan>"` to distinguish the
   four identical links out of context.
5. Landing: last marketing inline `style={{marginTop:40}}` → `.section-gap`
   class (marketing pages now have zero inline styles).

### Remaining (outside ownership / follow-ups)

- **Dashboard labels (biggest item):** many form fields render
  `<label>text</label><input>` as siblings with no `htmlFor`/`id` and no
  wrapping (e.g. `BillingSection` plan form, `CrmSection` client form) —
  not programmatically associated; axe `label` would flag these. Others use
  `aria-label`/wrapping correctly. Needs a pass over dashboard components.
- Dashboard has no skip link, its `<nav>` has no `aria-label`, and tabs use
  `role="tab"` + `aria-pressed` (should be `aria-selected` + tablist
  keyboard pattern, or plain toggle buttons without tab roles).
- Login/register/dashboard have no skip link (login/register owned by the
  other worker this phase).
- Locale is client-side only: SSR always renders `ar/rtl`, then flips for
  saved `en` users after hydration (flash + wrong initial lang for AT).
  Fixing needs locale in a cookie read by the root layout (`lib/i18n.tsx`,
  not owned here).
- `style-src-attr 'unsafe-inline'` until dashboard inline styles (~253)
  move to classes/utilities.
- Run axe + Lighthouse in CI once a headless browser is available there;
  this audit's scripted checks do not cover focus order, keyboard traps in
  modals/menus, or 200% zoom reflow.

# UI/UX audit — DevPilot AI (web)

Final Phase 9 snapshot, 2027-01-01. Evidence: scripted audit of
server-rendered HTML for 10 routes + source audit + computed contrast
ratios (`docs/phase9-web-audit.md`), admin UI verification
(`docs/phase9-admin-mobile.md`), builds/typecheck. **axe/Lighthouse were
not run** (no chromium/axe/lighthouse/playwright available here), and no
browser session, screenshot review, screen-reader pass, or user testing
was performed. Visual/UX judgments remain structural.

## Surface inventory (final)

- Routes: 16 `page.tsx` (landing, login, register, dashboard, pricing,
  faq, privacy, terms, security, status, **admin**, auth callback,
  verify-email, reset-password, invitations/accept, + auth subtree);
  build emits 20 routes incl. sitemap/robots. Nonce CSP makes pages
  dynamic (`ƒ`); only robots/sitemap static.
- Dashboard: 18 section components; `restoreSession()` on reload
  (HttpOnly refresh cookie); access token memory-only.
- Admin: `/admin` summary/workspaces/flags/maintenance/audit, ar/en RTL,
  loading/empty/error/busy states, explicit non-admin 404 message,
  no fake data; 6.29 kB / 159 kB First Load.
- i18n: ar/en parity **941=941** keys (Phase 9 merge record), RTL/LTR
  logical CSS, `lang="ar" dir="rtl"` SSR default. Fonts Inter + IBM Plex
  Sans Arabic; identity tokens unchanged. First Load ~154 kB marketing /
  192 kB dashboard (Phase 8).

## Verified strengths (Phase 9 evidence)

- Scripted audit, 10 routes: exactly one `<h1>`/`<main>`, no heading
  jumps, no duplicate ids, no `<img>` without alt, ar/RTL html, logical
  CSS throughout. Marketing: skip link, labelled nav, `aria-current`,
  status `aria-live` + text state, FAQ native `<details>`.
- Contrast computed ≥ AA for normal text: white/bg 19.15, muted 8.80/
  8.15, lavender 7.43/6.88/6.53, white on primary 7.11 / violet 5.71,
  error 4.71, success 7.79, warning 8.26. Visible `:focus-visible` ring.
- Nonce CSP verified: 11 inline scripts/route, 0 without matching
  nonce, 0 `<style>` elements, unique nonces per request.
- Fixes applied Phase 9: skip link moves focus (`tabIndex={-1}`),
  language-toggle `lang`, `.btn` min-height 44px (small 36px), nav
  padding, `prefers-reduced-motion`, status recheck `aria-disabled`
  instead of focus-dropping `disabled`, pricing CTA `aria-label`s,
  marketing inline styles eliminated.
- Explicit not-configured states (AI/billing/email/OAuth/push surface as
  labelled 503 UI, never fake success); viewer read-only; client portal
  scoping; admin non-admin shows no data.

## Remaining gaps (named, not hidden)

1. **Dashboard form labels (biggest)**: many `<label>`+`<input>` siblings
   without `htmlFor`/`id`/wrapping (e.g. Billing, CRM forms) — not
   programmatically associated; axe `label` would flag.
2. Dashboard has no skip link, nav lacks `aria-label`, tabs use
   `role="tab"` + `aria-pressed` (should be `aria-selected` + keyboard
   pattern, or plain toggles). Login/register/admin skip-link coverage
   incomplete.
3. **Locale is client-side only**: SSR always ar/RTL, flips after
   hydration for saved-en users (flash + wrong initial lang for AT).
   Fix: locale cookie read by root layout.
4. `style-src-attr 'unsafe-inline'` until ~253 dashboard inline
   `style={{…}}` become classes.
5. No E2E/visual-regression tests; modal focus trap/return, Kanban
   keyboard alternative, chat aria-live, 200% zoom reflow, RTL
   numbers/dates/mixed-direction content — all unchecked.
6. Session/device management and account deletion have **no UI**
   (session API exists; deletion API missing entirely).
7. Dashboard discoverability/responsive behaviour unproven; no
   component library/storybook — 18 hand-built sections risk drift;
   web dark/light parity unrecorded; chat attachments missing.
8. Admin UI visual/browser rendering unverified (contract smoke only).

## Audit checklist still to execute (fill with evidence)

### Accessibility (target WCAG 2.2 AA)
- [ ] axe-core on all routes + dashboard sections (fix labels first).
- [ ] Lighthouse a11y + performance, mobile & desktop, staging URL.
- [ ] Keyboard-only: nav, modals, Kanban alternative, chat, forms.
- [ ] Screen reader (NVDA/VoiceOver) ar + en core flows.
- [ ] 200% zoom / 320px reflow; touch targets everywhere.

### UX flows
- [ ] First-run register→verify→workspace→invite (email + returned-once
      paths)→project→task; OAuth/MFA/reset flows with live providers.
- [ ] Viewer/client/admin/non-admin walkthroughs.
- [ ] Error paths: wrong password, lockout, 429, expired refresh, API
      down, not-configured states.
- [ ] Empty states every section; ar/en switch mid-session; RTL
      screenshot set.

### Visual / design system
- [ ] Hard-coded color grep + token fix list; component consistency pass.
- [ ] Marketing ↔ dashboard ↔ admin identity coherence; OG images.

## Findings log

| Date | Finding | Severity | Status |
|---|---|---|---|
| 2027-01-01 | CSP `unsafe-inline` script-src | Medium | **Closed** (nonce CSP; style-src-attr residual) |
| 2027-01-01 | No axe/Lighthouse/E2E evidence | Medium | Open |
| 2027-01-01 | Dashboard label association gaps | Medium | Open (scripted audit) |
| 2027-01-01 | Dashboard skip link / nav label / tab roles | Low-Medium | Open |
| 2027-01-01 | SSR locale flash (ar default) | Low-Medium | Open |
| 2027-01-01 | No session-management / account-deletion UI | Medium | Open |
| 2027-01-01 | Admin UI added, contract-verified | — | Done (visual unverified) |

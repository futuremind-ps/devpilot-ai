# Phase 10 — Web + mobile (worker W3)

Date: 2027-01-01. Ownership: `apps/web/**`, `apps/mobile/**`, this file.
Not touched: `apps/api`, `packages`, `.github` (parallel workers). No
push/deploy. Identity tokens and ar/en RTL/LTR unchanged; every new string
goes through i18n with exact key parity (numbers below).

## What was built

### 1. Sessions / devices UI (web + mobile)
- Web: new `apps/web/app/dashboard/components/AccountSecuritySection.tsx`,
  rendered in the dashboard above the delete-account panel
  (`#account-settings`). Mobile: sessions block in
  `apps/mobile/app/settings.tsx`.
- List with device/user-agent, current-session badge, started / last-active
  / expires / IP when the server reports them; revoke one session
  (confirm dialog; revoking the current session signs the user out),
  revoke all others (disabled when none), refresh.
- Explicit loading / empty / error-with-retry / unavailable (404/501)
  states. Row parsing is defensive about optional fields.

### 2. Public `/delete-account` page (web)
- `apps/web/app/delete-account/{page,view}.tsx`, ar/en via
  `marketing.deleteAccount.*`, SEO metadata via
  `pageMetadata('deleteAccount', '/delete-account')` (title/description/
  canonical/OG/Twitter), listed in `sitemap.ts` and linked from the site
  footer (legal column). Explains steps (sign in → dashboard account
  settings → password + MFA confirm), what is deleted, the sole-owner
  refusal, pseudonymized/legal retention, and the pre-deletion export.
  CTAs link to `/login` and `/dashboard#delete-account` (the delete panel
  now carries `id="delete-account"`). No deletion happens on this page.

### 3. Data export UI (web + mobile)
- Web: button in account settings downloads
  `devpilot-data-export-YYYY-MM-DD.json` (Blob) from
  `GET /auth/me/export`. Mobile: same endpoint, JSON shared via the
  system share sheet (`Share.share`, no new dependency).
- 404/501/503 → explicit "not available yet, nothing downloaded/shared"
  error; other failures show the server message.

### 4. Passkeys UI (web)
- `apps/web/lib/passkeys.ts`: WebAuthn support probe, base64url ↔ binary
  conversion, options unwrapping (`{options}` / `{publicKey}` / bare),
  credential serialization to Registration/AuthenticationResponseJSON,
  cancelled/unsupported error classification.
- Account settings: list (name, registered, last used), register with an
  optional name (`navigator.credentials.create`), delete with confirm.
- Login page: "Sign in with a passkey" button
  (`navigator.credentials.get`; email field, if filled, is sent to narrow
  `allowCredentials`). Token/csrf/session from verify are adopted by the
  existing `api()` auth handling.
- Unsupported browser → explicit message + disabled button (probed after
  mount). 404/501/503 → explicit not-configured state; register button
  disables once the list endpoint reports unavailable. Cancelled/timed-out
  verification is reported as such. No fake success anywhere.
- Mobile passkeys are **not** implemented (native WebAuthn needs a native
  module/EAS build); not claimed.

### 5. AI streaming (web)
- `apiFetch()` added to `apps/web/lib/api.ts` (authenticated raw fetch,
  session restore + one 401 refresh-retry before the body is read).
- Chat tab gains a Streaming toggle. When on, send goes to
  `POST /workspaces/:id/ai/chat/stream` (SSE), deltas render live in an
  `aria-live="polite"` bubble, and the conversation is reloaded from the
  server on completion. Failure **before** any chunk (e.g. endpoint not
  built / 404/501/503) falls back to the regular
  `POST /ai/conversations/:id/messages` path with an explicit notice —
  except `ai_not_configured`, which surfaces as the existing
  not-configured state. Failure **after** partial output keeps the partial
  reply, flags it incomplete, and never resends (no duplicate message).

### 6. Super Admin additions (web)
- `/admin` gains a real tablist (Overview / Support tickets / System
  health) with `role=tab/tabpanel`, `aria-selected`, roving tabindex,
  Arrow/Home/End keyboard pattern. Existing summary/maintenance/flags/
  workspaces/audit content is the Overview tab, unchanged.
- Tickets tab (lazy load): `GET /admin/tickets` table (subject, status
  select, priority, requester, workspace, created) and
  `PATCH /admin/tickets/:id {status}` with reload + saved/error notice.
  Unknown statuses are preserved as a selectable option.
- System tab (lazy load): `GET /admin/system` — health/store/version/
  uptime cards, queues table (waiting/active/failed/completed), backup
  status/last/next. Fields the server does not report render as
  "not reported", never invented numbers.
- Because the summary probe already proved admin access, 404/501 on these
  two endpoints render "not available on this server yet — endpoint not
  built, no placeholder data", distinct from the non-admin 404 state.
- Admin strings stay local to the route (existing Phase 9 pattern), ar/en
  with identical keys.

### 7. a11y fixes (from UI_UX_AUDIT.md / docs/phase9-web-audit.md)
- Skip links added to dashboard, login, register, admin (marketing already
  had one); `<main id="main" tabIndex={-1}>`; dashboard/admin/login/register
  navs labelled; `.sr-only` utility added to `globals.css`.
- Tab roles: dashboard board/sprints, AI, CRM, Security section switchers
  no longer misuse `role=tab` + `aria-pressed` without tabpanels — they are
  now labelled `role=group` toggle buttons with `aria-pressed`. The new
  admin tabs implement the full tablist pattern instead.
- Labels: Billing plan form (name/slug/tier/interval/price/currency/
  features/limits) and CRM client form (name/company/email/phone/linked
  user/notes) now use `htmlFor`/`id`; delete-account password/MFA fields
  got visible associated labels; TaskFormModal label-group heading is a
  labelled `role=group`, not an orphan `<label>`. After this pass the only
  `<label>` without `htmlFor` in `apps/web/app` are wrapping labels
  (checkbox rows), which are programmatically associated.
- Dead-link/button check on touched pages: no `href="#"`/`href=""`
  anywhere in `apps/web/app` or `apps/mobile/app`; every new button calls a
  real endpoint or is disabled with an explicit reason shown.
- Not done (still open, unchanged): SSR locale cookie (ar/RTL first paint),
  dashboard inline styles / `style-src-attr`, axe/Lighthouse/E2E evidence,
  modal focus trap, Kanban keyboard alternative. No browser/screen-reader
  pass was performed this round either.

### 8. Mobile API client fix
- `apps/mobile/lib/api-core.ts`: 401 refresh-retry no longer excludes all
  `/auth/*` paths (which broke authenticated `/auth/sessions`,
  `/auth/me/export`, `DELETE /auth/me` after access-token expiry). Only
  credential endpoints (login/register/refresh/logout/mfa) skip the retry.

## API contracts the UI is built against (next wave must match)

Base `/api/v1`. Error envelope `{ error: { code, message } }` as today.

| Endpoint | Request | Response the UI reads |
|---|---|---|
| `GET /auth/sessions` | — | `{ sessions: [{ id, current?, device?/deviceName?/userAgent?/client?, ip?/ipAddress?, createdAt?, lastSeenAt?/lastUsedAt?, expiresAt? }] }` (bare array also accepted) |
| `DELETE /auth/sessions/:id` | — | any 2xx; UI reloads the list (or signs out if it was current) |
| `POST /auth/sessions/revoke-others` | `{}` | any 2xx (`{ revoked }` allowed, unused) |
| `GET /auth/me/export` | — | JSON document (any shape); downloaded/shared verbatim |
| `DELETE /auth/me` | `{ password, mfaCode? }` | existing Phase 9 contract, unchanged |
| `POST /auth/passkeys/options` | `{ name? }` | `{ options: PublicKeyCredentialCreationOptionsJSON }` (base64url challenge/user.id/excludeCredentials; bare options or `{publicKey}` also accepted) |
| `POST /auth/passkeys/verify` | `{ name?, credential: RegistrationResponseJSON }` | any 2xx; UI reloads the list |
| `GET /auth/passkeys` | — | `{ passkeys: [{ id, name?/label?, createdAt?, lastUsedAt? }] }` (`{credentials}`/bare array also accepted) |
| `DELETE /auth/passkeys/:id` | — | any 2xx; UI reloads the list |
| `POST /auth/passkeys/login/options` | `{ email? }` | `{ options: PublicKeyCredentialRequestOptionsJSON }` (base64url challenge/allowCredentials) |
| `POST /auth/passkeys/login/verify` | `{ credential: AuthenticationResponseJSON }` | `{ user, token, csrfToken, sessionId }` (web cookie transport, same as password login) |
| `POST /workspaces/:id/ai/chat/stream` | `{ conversationId, content }` | SSE `data:` JSON lines: `{ delta }` chunks (`content`/`token`/`text` also accepted; plain-text data = delta), `{ done: true }` or `event: done` to finish, `{ error: { code, message } }` or `event: error` on failure; user+assistant messages must be persisted server-side (UI reloads the conversation). Non-2xx before streaming uses the normal error envelope; `ai_not_configured` code suppresses the regular-path fallback |
| `GET /admin/tickets` | — | `{ tickets: [{ id, subject?/title?, status, priority?, requesterEmail?/email?/requesterId?, workspaceId?, createdAt?, updatedAt? }] }`; statuses `open`/`in_progress`/`resolved`/`closed` |
| `PATCH /admin/tickets/:id` | `{ status }` | any 2xx; UI reloads the list |
| `GET /admin/system` | — | `{ system: { health?/status?, store?, version?, uptimeSeconds?, queues?: [{ name, waiting, active, failed, completed }] \| { [name]: {...} }, backup?: { status?, lastBackupAt?, nextBackupAt? }, timestamp? } }` (bare object also accepted; omitted fields render "not reported") |

Until an endpoint exists, 404/501 (and 503 where noted) is the honest
signal the UI keys its not-available states on — do not return empty
success payloads for unbuilt features.

## Verification (actual runs, 2027-01-01)

- Web i18n parity: **1027 = 1027** leaf keys (ar/en), identical key sets
  (was 950 = 950; +77: `account.*` 56, `ai.streaming*` 4,
  `marketing.deleteAccount.*` 14 + footer link 1 + meta 2 — arrays count
  as one leaf).
- Mobile i18n parity: **128 = 128** keys (was 106; +22), enforced by the
  existing dictionary test.
- `npm run typecheck -w @devpilot/web` — exit 0.
- `npm --prefix apps/mobile run typecheck` — exit 0.
- `npm --prefix apps/mobile run test` — **7/7 pass**.
- `npm run build -w @devpilot/web` — success, 21 routes incl.
  `ƒ /delete-account` 1.48 kB / 159 kB First Load, `ƒ /admin` 9.39 kB,
  `ƒ /dashboard` 44 kB. (ESLint-not-installed notice during build is
  pre-existing; W4 owns the lint gate.)
- Production SSR smoke (`next start -p 3210`, then killed): `/delete-account`,
  `/login`, `/register`, `/dashboard`, `/admin`, `/sitemap.xml` all 200;
  Arabic delete-account `<title>` present; skip link present on
  delete-account/login/register/dashboard/admin; sitemap contains
  `/delete-account`; footer delete-account link present on login.
- Not verified: live API behaviour of the next-wave endpoints (passkeys,
  export, streaming, admin tickets/system) — UI states for their absence
  are implemented, success paths are contract-built only; no browser,
  device, axe, or Lighthouse run.

# Phase 9 — Super Admin UI + Mobile (EAS / store readiness)

Worker P2 (admin/mobile), 2027-01-01. Ownership respected: only
`apps/web/app/admin/` (new), `apps/mobile/` (config + one settings default),
this doc, and the `PHASE_9_PROGRESS.md` row. API service/controller/
prisma-store and the web dashboard were not touched.

## 1. Super Admin UI — `/admin`

New route: `apps/web/app/admin/page.tsx` (+ `layout.tsx` with
`robots: noindex`). It consumes **only** the existing Phase 8 admin
endpoints; no new API surface, no placeholder/fake data — every number and
row rendered comes from these responses, and every mutation reloads from
the API instead of applying optimistic local state.

| UI section | Endpoint(s) |
|---|---|
| Platform summary (workspaces/users/projects, monitors enabled/total, automations active/total, flags enabled/total, 5xx count + recent errors, process uptime, store kind, server timestamp) | `GET /api/v1/admin/summary` |
| Maintenance mode (state banner, message ≤500 chars, enable/disable with confirm on enable) | `GET`/`PUT /api/v1/admin/maintenance` |
| Feature flags (table, enable/disable, delete with confirm, create/update form with client-side mirror of the server key regex `^[a-z][a-z0-9_.-]{1,79}$`) | `GET /api/v1/admin/feature-flags`, `PUT`/`DELETE /api/v1/admin/feature-flags/:key` |
| Workspaces metadata (name/slug/plan/member+project counts/created, 25/page pagination) | `GET /api/v1/admin/workspaces?limit&offset` |
| Admin audit log (latest 50) | `GET /api/v1/admin/audit?limit=50` |

Notes / decisions:

- **Access model stays server-side.** The page first probes
  `GET /admin/summary`. `404` (authenticated but not on
  `PLATFORM_ADMIN_EMAILS`) renders an explicit "not available for your
  account" message naming the allowlist mechanism and shows **no data**;
  `401` renders a sign-in prompt; other/network failures render an error
  state with retry. There is no client-side allowlist to bypass or leak.
- The `maintenance_mode` flag row is shown in the flags table but its
  delete button is replaced with "managed in the maintenance section
  above", so the switch has exactly one control surface in the UI (the API
  would allow deleting it; the UI deliberately doesn't offer that footgun).
- **i18n/RTL:** strings are a local ar/en dictionary inside the admin route
  (so this surface doesn't depend on the shared marketing/dashboard
  catalogues owned by other workers); `lang`/`dir` follow the global
  `LocaleProvider` (ar = RTL default, en = LTR), language toggle in the
  header, logical CSS via the existing design-token classes in
  `globals.css` (`stat-card`, `panel`, `table.list`, `badge`, …) — same
  purple/navy identity, no hard-coded colors. Keys/slugs/actions render
  `dir="ltr"` inside RTL.
- **States:** loading (`role="status"`, `aria-busy`), empty (no flags / no
  workspaces / no audit rows / no 5xx errors), error (load + per-action),
  busy/saving, saved notice. Tables scroll horizontally on narrow screens.
- Auth transport is the existing web one (`lib/api.ts`): in-memory access
  token, HttpOnly refresh cookie, CSRF header on mutations.

### Verification (actual runs, 2027-01-01)

- `apps/web: npm run typecheck` → exit 0.
- `apps/web: npm run build` → exit 0; route table includes
  `ƒ /admin  6.29 kB  159 kB First Load JS` (16 routes total).
- Live contract smoke against the built API (`apps/api/dist/main.js`,
  in-memory store, `PLATFORM_ADMIN_EMAILS=admin-p9@futuremind.ps`, port
  4199; throwaway script, not committed): register admin+user → 201/201;
  `GET /admin/summary` admin → 200 (`counts {workspaces:0, users:2,
  projects:0}`, store `in-memory-dev`); non-admin → **404**; anonymous →
  **401**; workspaces → 200; flag PUT/list/DELETE → 200 with the flag
  visible in the list; maintenance GET → `{enabled:false}`; audit shows
  `admin.summary.read`, `admin.workspaces.list`,
  `admin.feature_flag.upsert/delete`. This verifies the exact contract the
  UI renders, including the non-admin 404 the page keys off.
- Not verified: visual/browser rendering of `/admin` (no browser run in
  this environment) and behaviour against a Prisma-backed API.

## 2. Mobile — EAS profiles + app config

`apps/mobile/eas.json` already existed with bare profiles; it now carries
explicit, account-free configuration (no Expo/Apple/Google account ids,
project ids, or credentials invented anywhere):

| Profile | Distribution | Channel | iOS | Android | API URL |
|---|---|---|---|---|---|
| `development` | internal, dev client | `development` | simulator | APK | `EXPO_PUBLIC_API_URL=http://localhost:4000/api/v1` |
| `preview` | internal | `preview` | device | APK | **unset — owner must supply** |
| `production` | store, `autoIncrement` | `production` | device | app-bundle (AAB) | **unset — owner must supply** |

- `cli.appVersionSource: "remote"` (EAS manages build numbers remotely once
  linked; `autoIncrement` on production). `submit.preview` /
  `submit.production` exist but are empty — store credentials are added by
  the owner via `eas credentials` / App Store Connect API key, never
  committed.
- **API URL wiring (code change):** `lib/store.tsx` `defaultApiUrl()` now
  prefers `EXPO_PUBLIC_API_URL` (inlined by Metro at bundle time, set per
  EAS profile or via `eas env`) over `extra.apiUrl` in `app.json`, which
  remains the localhost dev default. Caveat, documented in code: a
  previously persisted Settings API URL still overrides the default on
  existing installs. **A preview/production build made without setting
  `EXPO_PUBLIC_API_URL` to the real HTTPS API will fall back to localhost
  and must not be submitted** — set it (EAS environment variables) before
  the first preview build and verify in-app.
- `app.json` additions (reformatted from minified; values otherwise
  unchanged, bundle/package still `ps.futuremind.devpilot`, scheme
  `devpilot`): `runtimeVersion: {policy: "appVersion"}` (OTA compatibility
  boundary), iOS `buildNumber "1"`, Android `versionCode 1`,
  `ios.config.usesNonExemptEncryption: false` (standard HTTPS only — avoids
  the export-compliance question per build; owner must re-confirm if
  non-exempt crypto is ever added), `NSFaceIDUsageDescription` (ar/en) +
  `expo-local-authentication` `faceIDPermission` (biometric lock would
  otherwise crash/be rejected without the usage string),
  `android.allowBackup: false` (session tokens in secure-store should not
  ride Android auto-backup). `extra.eas.projectId` is deliberately absent
  until the owner runs `eas init` with a real Expo account.

### Verification (actual runs, 2027-01-01)

- `apps/mobile: npm test` → **7/7 pass** (API client, i18n parity/RTL).
- `apps/mobile: npm run typecheck` → exit 0 (covers the `store.tsx` change).
- `npx expo config --type public` → exit 0; resolved config shows the new
  plugins/permissions (`USE_BIOMETRIC`/`USE_FINGERPRINT`), versionCode,
  allowBackup, Face ID permission.
- `npx expo export --platform ios --platform android` → exit 0; Hermes
  bundles ~2.7 MB per platform. (First attempt was interrupted by a
  service restart with no output directory; re-run completed cleanly.)
- Not verified (unchanged from `MOBILE_READINESS.md`): no EAS cloud build,
  no device/emulator run, no push sending. Nothing here claims otherwise.

## 3. Apple / store requirements — incl. the account-deletion gap

### ✅ Gap closed (Phase 9 close): in-app account deletion implemented

`DELETE /api/v1/auth/me` now exists (password re-entry + MFA code when
enabled; sole-member workspaces deleted with the account; sole owner
with other members → 409 until another owner exists, then ownership
transfers; sessions/devices erased, email freed, pseudonymized
tombstone, audit before deletion), with delete UI in web dashboard
account settings and mobile settings (ar/en). Tests:
`apps/api/test/phase9-account.test.mjs` 5/5. Remaining store items:
public web deletion-request URL for Play's Data safety form, privacy
policy wording, and on-device verification. The original gap analysis
is kept below for the record.

### ⚠️ Gap (verified at the time): in-app account deletion did not exist

Apple requires apps that support account creation to offer **account
deletion inside the app** (App Store Review Guideline 5.1.1(v)); Google
Play likewise requires an in-app deletion path plus a web deletion-request
URL in the Data safety form. Verified 2027-01-01 by searching the API
controller routes and the mobile/web code: there is **no** account-deletion
endpoint (no `DELETE /auth/me` or equivalent; the only auth DELETE is
session revocation) and no deletion UI in mobile settings or web. Per task
ownership this worker did **not** build the endpoint — it is an API-owner
task and a **store-submission blocker**.

What the API owner needs to build (spec for handoff, not implemented here):

1. `DELETE /api/v1/auth/me` (authenticated), requiring password re-entry
   (and MFA code when enabled) to prevent session-hijack deletion.
2. Semantics decided by owner and documented in privacy policy: hard-delete
   vs anonymize the user row; what happens to workspaces the user solely
   owns (block with a clear error until ownership transfer/deletion, or
   cascade), memberships, authored content, billing records (legal
   retention), audit log (keep, pseudonymized), devices/push tokens,
   sessions/refresh tokens (revoke all), OAuth links, MFA secrets.
3. Immediate effect: tokens invalidated, login impossible, email freed or
   tombstoned per policy; confirmation email once email sending exists.
4. Mobile + web UI: Settings → "Delete account" with explicit
   consequences + password confirmation (ar/en); a public web page/URL for
   Play's deletion-request link.
5. Tests: deletion revokes sessions, sole-owner workspace path, cross-user
   isolation (can only delete self), audit row written.

### Other store requirements checklist (owner actions, in order)

1. [ ] Expo account → `eas init` → commit `extra.eas.projectId`; set
       `EXPO_PUBLIC_API_URL` (staging for preview, prod for production)
       via EAS env; confirm no localhost in preview/production bundles.
2. [ ] Apple Developer Program (organization, FutureMind.ps — D-U-N-S can
       take days/weeks, start first) + Google Play Console.
3. [x] **Account deletion** implemented + in-app UI (web + mobile) in
       the Phase 9 close; still needed before submission: Play web
       deletion-request URL + privacy-policy wording + device check.
4. [ ] Privacy policy URL (web `/privacy` exists — must cover account
       deletion, push tokens, AI provider data flow), support URL,
       App Privacy nutrition labels + Play Data safety form matching actual
       data collection (account email/name, user content, device push
       token, diagnostics if Sentry is added).
5. [ ] Demo account + review notes (seeded workspace on staging API over
       public HTTPS) — reviewers must be able to log in; justify push
       permission and Face ID usage in notes.
6. [ ] Server push sender + APNs key / FCM credentials via
       `eas credentials`; end-to-end push test (registration exists,
       sending does not — do not advertise push until it works).
7. [ ] Store assets: final icon/splash, screenshots ar + en (iPhone,
       iPad since `supportsTablet: true`, Android phone/tablet),
       descriptions/keywords; age-rating questionnaire.
8. [ ] EAS preview build on physical iPhone + Android: full ar/en RTL
       flow, biometric lock, deep links, offline cache, account deletion.
9. [ ] Versioning: bump `version` from `0.1.0` for first submission;
       build numbers via EAS remote versioning (configured above).
10. [ ] TestFlight + Play internal testing → staged rollout; crash
        reporting (Sentry mobile) before public release.

## Files changed

- `apps/web/app/admin/page.tsx` (new), `apps/web/app/admin/layout.tsx` (new)
- `apps/mobile/eas.json`, `apps/mobile/app.json`, `apps/mobile/lib/store.tsx`
  (API-URL env precedence), `apps/mobile/README.md` (store section updated)
- `docs/phase9-admin-mobile.md` (this file), `PHASE_9_PROGRESS.md` (row)

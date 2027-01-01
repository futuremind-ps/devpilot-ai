# DevPilot AI — Mobile (Phase 7)

Real React Native app (Expo SDK 58, Expo Router, TypeScript strict) — not a
WebView. Same backend, same RBAC, same purple/navy identity
(`#7025D9` / `#101B3D` / `#0B0F19`) as web. Arabic (default, RTL) + English.

## Screens

- Auth: login / register (session in `expo-secure-store`, refresh-token
  rotation with one automatic retry on 401)
- Tabs: Dashboard (real summary, project progress, recent activity,
  workspace switcher, create-workspace when none), Projects (list + create),
  Board (horizontal Kanban columns, move tasks forward/back with
  optimistic-concurrency `version`, 409 conflict handling, create task with
  priority), Chat (channels, messages, send, create channel, 15s polling),
  More → Notifications (mark read/all), AI Assistant (conversations; honest
  `ai_not_configured` state), Repositories + CI status, Security summary,
  Monitors status, Settings (language ar/en + RTL, dark/light/system theme,
  editable API URL, push registration, biometric lock toggle, sign out)
- Deep linking: `devpilot://board`, `devpilot://chat`,
  `devpilot://notifications`, … (scheme in `app.json`)
- Offline: read cache with a labelled "cached data" badge when the server is
  unreachable; clear offline errors otherwise
- Push: permission + Expo token registration via `POST /api/v1/devices`.
  **Sending pushes is not implemented server-side yet** (needs EAS project +
  APNs/FCM certificates + sender service) — registration only, stated in-app
- Biometric lock (optional): `expo-local-authentication`, re-locks on
  foreground

## Run locally

```bash
# API first (from repo root)
npm run build -w @devpilot/shared && npm run build -w @devpilot/api
API_PORT=4000 node apps/api/dist/main.js

# Mobile
cd apps/mobile
npm install --workspaces=false   # app-local install (monorepo Metro config included)
npx expo start                   # scan QR with Expo Go, or press a/i for emulator
```

API URL defaults: iOS simulator `http://localhost:4000/api/v1`, Android
emulator `10.0.2.2`. On a physical device set your machine's LAN address in
Settings → API URL (e.g. `http://192.168.1.10:4000/api/v1`).

## Verify

```bash
npm test            # unit tests: API client refresh/cache/offline, i18n parity/RTL
npm run typecheck   # tsc strict
npx expo export --platform ios --platform android   # Metro bundles
API_URL=http://localhost:4100 node scripts/smoke.mjs  # client vs live API
```

## Store release (not done — owner accounts required)

No store submission has happened. EAS profiles are configured in
`eas.json` (development = dev client/simulator/APK + localhost API;
preview = internal device APK; production = store AAB + autoIncrement,
channels per profile, remote app-version source). No account/project ids
or credentials are committed — `submit` profiles are intentionally empty.

Before any preview/production build, set `EXPO_PUBLIC_API_URL` to the real
HTTPS API (EAS env or profile env): the app prefers it over
`extra.apiUrl`, and without it the build falls back to the localhost dev
default, which must never ship. Full checklist — including the verified
**account-deletion gap** (Apple 5.1.1(v) / Play blocker: no
`DELETE /auth/me` endpoint or in-app UI exists yet) — in
`docs/phase9-admin-mobile.md`. To ship:

1. Create an Expo account + EAS project (`eas init`), put the project id in
   `app.json` → `extra.eas.projectId` (also enables push tokens in builds).
2. Apple Developer Program ($99/yr) and Google Play Console ($25 once)
   accounts under FutureMind.ps; bundle id / package are
   `ps.futuremind.devpilot` (change before first submission if needed).
3. Implement in-app account deletion (API endpoint + Settings UI) — store
   review blocker, spec in `docs/phase9-admin-mobile.md`.
4. `eas build --profile production --platform all`, then
   `eas submit --profile production` with store credentials; configure
   APNs key + FCM service account in EAS for push delivery, and implement
   the server-side sender before advertising push.
5. Privacy policy URL, store listing (ar/en), screenshots, data-safety /
   privacy-nutrition forms — all owner decisions.

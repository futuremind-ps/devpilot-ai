# Mobile readiness — DevPilot AI

Final Phase 9 snapshot, 2027-01-01. Verdict: **app code is bundle-ready
and EAS-configured; store release is not** — no EAS build, no device
run, push sending mock-verified only, **in-app account deletion missing
(store blocker)**, no store accounts. Detail: `docs/phase9-admin-mobile.md`.

## What exists (verified evidence)

- Expo SDK 58 / React Native 0.89 / Expo Router; 15 screens (tabs:
  dashboard, projects, board/Kanban, chat, more; login, register, ai,
  repositories, security, monitors, notifications, settings).
- Features: auth (secure-store session + refresh rotation; Bearer flow
  unchanged by web cookie transport), dashboard, projects, Kanban, chat,
  notifications, AI, repositories/CI, security, monitors, settings,
  ar/en RTL + themes, offline cache, push registration, biometric lock,
  deep links (scheme `devpilot`, bundle/package `ps.futuremind.devpilot`).
- **Phase 9 EAS/config**: profiles development (internal, dev client,
  simulator/APK, localhost API), preview (internal, APK, channel
  preview), production (store, AAB, channel production, autoIncrement);
  `cli.appVersionSource: remote`; submit profiles present but empty
  (no credentials invented). `EXPO_PUBLIC_API_URL` now takes precedence
  over `extra.apiUrl` (localhost dev default) — **preview/production
  builds must set it to the real HTTPS API or they fall back to
  localhost and must not be submitted**; a previously persisted Settings
  URL still overrides on existing installs. `app.json`: runtimeVersion
  appVersion policy, iOS buildNumber/Android versionCode 1,
  `usesNonExemptEncryption: false`, Face ID usage string (ar/en),
  `allowBackup: false`. No `extra.eas.projectId` until owner `eas init`.
- **Push sending (server, Phase 9)**: Expo sender with chunking,
  receipts, dead-token pruning, test-send endpoint, explicit
  `not_configured` — verified vs local mock only, no real delivery.
- Tests 7/7 (API client, refresh retry, cache, Kanban, i18n/RTL);
  typecheck exit 0; `expo config` exit 0; `expo export` iOS+Android
  Hermes ~2.7 MB/platform exit 0 (re-run Phase 9).
- Push registration migration applied on fresh DB (11/11 migrations).

## What does not exist / not verified

| Item | Status | Blocker |
|---|---|---|
| **In-app account deletion** | **Not implemented** (verified: no `DELETE /auth/me`, no UI) | API-owner build — **Apple 5.1.1(v)/Play submission blocker**; spec in docs/phase9-admin-mobile.md |
| Physical device / emulator run | Never done here | Device/emulator + dev build |
| EAS cloud build (preview/production) | Never run | Expo account + `eas init` + API URL env |
| Push delivery end-to-end | Sender mock-verified only | EAS project + APNs/FCM via `eas credentials` + devices |
| Apple Developer / Google Play accounts | Not started | Owner (Apple org + D-U-N-S can take days/weeks — start first) |
| Store listings/privacy labels/data-safety | Not started | Assets + deletion/privacy coverage |
| Demo account / review notes | Not started | Staging API over public HTTPS + seeded workspace |
| OTA (EAS Update) policy | Channels configured, unused | Expo account; update strategy |
| Crash reporting (Sentry mobile) | Not integrated | Sentry account + SDK |
| Biometric/deep links on device | Code + usage strings, unverified | Device run |
| Low-end Android performance, VoiceOver/TalkBack | Unmeasured/untested | Device run |

## Release checklist (in order)

1. [ ] **Account deletion**: API endpoint (password + MFA re-entry,
       documented semantics for owned workspaces/billing/audit/devices/
       sessions/OAuth) + mobile/web UI + public deletion-request URL +
       tests. Before any submission.
2. [ ] Owner: Expo account → `eas init` → commit projectId; set
       `EXPO_PUBLIC_API_URL` per profile via EAS env; verify no
       localhost in preview/production bundles.
3. [ ] Owner: Apple Developer (organization) + Google Play Console.
4. [ ] EAS preview build on physical iPhone + Android: ar/en RTL,
       themes, offline, biometric, deep links, account deletion, push.
5. [ ] APNs/FCM credentials; push E2E (foreground/background/killed) +
       receipts/pruning against real Expo service.
6. [ ] Sentry mobile + source maps; test crash.
7. [ ] Store assets: icon/splash, screenshots ar/en (phone+tablet),
       descriptions, privacy labels/data safety, support URL, demo
       account + review notes (justify push/Face ID).
8. [ ] Bump `version` from 0.1.0; TestFlight + Play internal testing;
       staged rollout; monitor crashes/ANRs.

## Risks

- Apple/Play review: account deletion (blocking), demo-account access,
  push/Face ID justification. API must be public HTTPS before review.
- Persisted Settings API URL can silently override EAS env on existing
  installs — verify in-app on preview builds.
- Token storage is secure-store (good); keep tokens out of logs/analytics.

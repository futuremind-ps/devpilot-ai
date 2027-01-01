# External setup guide (Phase 10)

Run `node scripts/setup.mjs --check` first: it reports every service as
Not Configured / Configured / Verified / Failed / Disabled without
printing secrets. Full credential inventory: EXTERNAL_CREDENTIALS_REQUIRED.md.

Order that unblocks the most:
1. Postgres (pgvector image) + Redis + object storage on staging host;
   `prisma migrate deploy` via the compose `migrate` profile; enable
   `devpilot_app` LOGIN; set `RLS_REQUIRE_CONTEXT=1` (production default).
2. Core secrets in a secret manager: JWT, AI_ENCRYPTION_KEY,
   METRICS_TOKEN, DB/Redis/storage credentials. Never in git.
3. Email provider + DNS (SPF/DKIM/DMARC), then verify verification/reset/
   invitation mail live.
4. OAuth apps (Google/GitHub/Microsoft) + WEBAUTHN_RP_ID/ORIGIN.
5. GitHub App registration → link an installation to a workspace →
   private repo sync + webhook delivery live check.
6. AI provider key → test-connection → chat/stream/code-review live.
7. Stripe test mode → checkout + webhook → then live keys by decision.
8. EAS/APNs/FCM → push delivery to a real device → store builds.
9. Sentry/OTel + Grafana dashboards from /metrics; alert rules.
10. Malware scanner if file scanning is required in production.

Each integration returns explicit 503/not_configured until configured;
nothing needs code changes to activate, only env + accounts.

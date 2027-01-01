# Owner actions only

Everything here genuinely needs Darj (accounts, keys, money, approvals).
No unfinished engineering work is hidden in this list.

1. **Approve pushing Phase 10 to GitHub** (local only this round), then
   watch the new pgvector+Redis CI job and Dependabot's first PRs.
2. **Hosting + domain + TLS** for staging (first paid decision), then
   production. Includes hosted Postgres with pgvector, Redis, object
   storage (MinIO self-host or S3/R2 account).
3. **Database role step on the real host**: `ALTER ROLE devpilot_app
   LOGIN` with a secret-manager password; API connects as that role only.
4. **Email provider account + domain DNS** (SPF/DKIM/DMARC): Resend/
   SendGrid/SES/SMTP credentials.
5. **OAuth apps**: Google, GitHub, Microsoft client id/secret + redirect
   URIs.
6. **GitHub App registration** (least-privilege read), private key +
   webhook secret into secret manager; decide
   `GITHUB_APP_REQUIRE_USER_TOKEN=1`.
7. **AI provider key(s)** (OpenAI/Anthropic/Gemini) or an Ollama host;
   approve usage spend for live verification.
8. **Stripe account** (test mode first), products/prices, webhook
   secret; tax/VAT and refund policy decisions.
9. **WebAuthn production values**: `WEBAUTHN_RP_ID`/`WEBAUTHN_ORIGIN`
   for the real domain; test a passkey ceremony on a real device.
10. **Expo/EAS + Apple Developer + Google Play accounts**, APNs/FCM
    credentials for push delivery and store submission.
11. **Sentry/OTel accounts** (optional), metrics token, alert routing.
12. **Branch protection** applied in GitHub settings (documented in
    infrastructure/BRANCH_PROTECTION.md), incl. new CI job as required
    once green.
13. **Legal**: commercial license/terms/privacy final text; RPO/RTO
    ratification; pen-test engagement before production launch.
14. **Malware scanner** choice (ClamAV sidecar or HTTP service) if
    `FILE_SCAN_REQUIRED=1` is wanted in production.

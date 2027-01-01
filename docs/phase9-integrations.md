# Phase 9 integrations — email, GitHub App, Expo push

Standalone modules built by the Phase 9 P1 integrations worker. They import
nothing from `devpilot.service.ts` / `devpilot.controller.ts` / `store.ts` /
the Prisma schema, so they can be wired in without merge conflicts. **Zero
new dependencies** (nodemailer is not installed; SMTP is implemented over
`node:net`/`node:tls`, SES is SigV4-signed with `node:crypto`, everything
else is global `fetch`).

| Module | Contents |
|---|---|
| `apps/api/src/email/types.ts` | Provider interface, message/result types, validation, `EmailNotConfiguredError` (→ 503), retryable error classification |
| `apps/api/src/email/templates.ts` | 9 templates × ar/en (welcome, verification, reset, invitation, task-assigned, security-alert, project-update, invoice, subscription), RTL/LTR, HTML-escaped vars, http(s)-only CTAs |
| `apps/api/src/email/providers.ts` | Resend, SendGrid, Amazon SES v2 (SigV4), dev-only log provider |
| `apps/api/src/email/smtp.ts` | Minimal SMTP client: implicit TLS, STARTTLS, AUTH PLAIN/LOGIN, multipart/alternative MIME, UTF-8 encoded-word headers, dot-stuffing. No attachments/pooling/DSN — use an HTTP provider or add nodemailer later if those are needed |
| `apps/api/src/email/queue.ts` | In-process delivery log + retry queue (pre-BullMQ, see below) |
| `apps/api/src/email/index.ts` | `createEmailProviderFromEnv()` + `EmailService` facade |
| `apps/api/src/github-app.ts` | GitHub App JWT (RS256), installation-token exchange + cache, repo listing/selection, webhook HMAC + replay guard |
| `apps/api/src/push-sender.ts` | Expo Push sender: ≤100-message chunks, receipts (≤1000 ids), `DeviceNotRegistered` dead-token pruning |
| `apps/api/test/phase9-integrations.test.mjs` | 20 unit tests, mock fetch + local SMTP server only |

Unconfigured is always explicit, mirroring `ai_not_configured`: email/GitHub
throw typed `*_not_configured` errors (map to **503**), push returns
`{ status: 'not_configured' }` and makes no network call. Nothing is faked
as sent.

## Environment variables

Add placeholders to `.env.example` when integrating (not done here — that file
was outside this worker's ownership). No real keys in code/docs/logs.

```dotenv
# Email — pick ONE provider; unset = 503 email_not_configured
EMAIL_PROVIDER=resend            # resend | sendgrid | ses | smtp | log (dev only, refused in production)
EMAIL_FROM=no-reply@futuremind.ps
EMAIL_FROM_NAME=DevPilot AI
RESEND_API_KEY=
SENDGRID_API_KEY=
AWS_SES_REGION=eu-west-1
AWS_ACCESS_KEY_ID=
AWS_SECRET_ACCESS_KEY=
AWS_SESSION_TOKEN=               # optional (temporary credentials)
SMTP_HOST=
SMTP_PORT=587
SMTP_SECURITY=starttls           # implicit (465) | starttls (587) | none (local dev only)
SMTP_USER=
SMTP_PASS=
# Optional endpoint overrides (tests/GHES/proxies): RESEND_BASE_URL,
# SENDGRID_BASE_URL, AWS_SES_BASE_URL

# GitHub App — unset = 503 github_app_not_configured
GITHUB_APP_ID=
GITHUB_APP_PRIVATE_KEY=          # PEM; literal \n escapes or base64-of-PEM accepted. Prefer a secret manager / mounted file in prod
GITHUB_APP_WEBHOOK_SECRET=
GITHUB_API_BASE_URL=https://api.github.com

# Expo push — neither set = { status: 'not_configured' }, no network call
EXPO_ACCESS_TOKEN=               # from expo.dev; required with enhanced push security
EXPO_PUSH_ENABLED=               # =1 allows unauthenticated sends (dev only)
```

## Wiring into the controller/service (integration step, not done here)

Construct once at boot (e.g. in `create-app.ts` / a Nest provider) and inject:

```ts
import { EmailService, EmailNotConfiguredError } from './email';
import { GithubAppClient, WebhookReplayGuard } from './github-app';
import { ExpoPushSender } from './push-sender';

const email = EmailService.fromEnv();
email.queue.start();                       // poll-drain retries (unref'd timer)
const githubApp = GithubAppClient.fromEnv();
const replayGuard = new WebhookReplayGuard();
const push = ExpoPushSender.fromEnv(process.env, {
  onDeadTokens: async (tokens) => { /* delete matching device rows (Phase 7 table) */ },
});
```

Email — queue non-urgent mail so request latency never depends on the
provider; send synchronously only when the caller must know the outcome:

```ts
if (!email.configured) throw new HttpException({ error: 'email_not_configured' }, 503);
email.enqueueTemplate('verification', user.locale, { email: user.email }, {
  name: user.name, code, actionUrl: `${WEB_URL}/verify?token=${rawToken}`,
}, { idempotencyKey: `verification:${user.id}:${tokenId}` });
```

Suggested call sites: register → `welcome` + `verification`; password reset →
`reset`; workspace invite → `invitation` (pass `role`, `inviterName`,
`workspaceName`); task assignment → `task-assigned`; new-login / password
change → `security-alert`; billing → `invoice` / `subscription`. The delivery
log (`email.queue.store.list()`) stores metadata only — never bodies, since
they contain reset/verification links. Expose it behind platform-admin auth
if an admin UI is wanted.

### Delivery queue → BullMQ migration

Current queue is deliberately in-process: state is lost on restart, single
instance, sequential drain, exponential backoff with full jitter
(`base 1s → max 60s`, 5 attempts; 429/5xx/network retry, 4xx/`not_configured`
fail permanently, exhausted → `dead`). The seams are `DeliveryLogStore`
(swap in a Prisma table) and `EmailDeliveryQueue.enqueue/process` (swap in a
BullMQ `Queue`/`Worker` on Redis with the same job payload = `EmailMessage` +
idempotency key as `jobId`). Callers do not change. Do this before running
more than one API instance or relying on mail surviving deploys.

## GitHub App

Register the app (owner action, not done here): GitHub → Settings →
Developer settings → GitHub Apps → New. Least-privilege starting point:
Repository permissions `Contents: Read-only`, `Metadata: Read-only`
(add `Pull requests`/`Issues` read only when a feature needs them);
subscribe to `installation`, `installation_repositories`, `push`,
`pull_request` webhooks as needed. Webhook URL:
`https://<api-host>/api/v1/github/webhook`, secret = `GITHUB_APP_WEBHOOK_SECRET`.
Generate a private key, store it in the secret manager, set the env vars.

```ts
// After the user installs the app, persist installationId per workspace
// (schema change owned by the schema worker), then:
const repos = await githubApp.listInstallationRepositories(installationId);
const chosen = githubApp.selectRepositories(repos, userSelection); // throws on inaccessible repos
const { token } = await githubApp.getInstallationToken(installationId, {
  repositoryIds: chosen.map((r) => r.id),
  permissions: { contents: 'read' },
}); // use token for git/API calls; cached until 60s before expiry
```

Webhook handler requirements: verify `X-Hub-Signature-256` against the **raw**
body (the API must keep the raw body for this route — do not verify against
re-serialized JSON), then `replayGuard.check(req.headers['x-github-delivery'])`;
on `duplicate` return 200 without re-running handlers (GitHub redeliveries
reuse the delivery id). The replay guard is in-memory per instance — back it
with a DB unique column or Redis `SET NX` before scaling out. Tenant rule
still applies: map `installationId → workspaceId` server-side and 404 for
non-members; never trust a client-supplied installation id.

## Expo push

Device registration already exists (Phase 7 `/devices`); this adds sending:

```ts
const result = await push.send(devices.map((d) => ({
  to: d.token, title, body, data: { taskId }, channelId: 'default', priority: 'high',
})));
if (result.status === 'not_configured') { /* log once; do not error the request */ }
// result.deadTokens are already passed to onDeadTokens for pruning.
// Persist result.tickets (id + token) and poll push.getReceipts(ids, tokenByTicketId)
// ~15 min later (receipts expire after 24 h) to prune late DeviceNotRegistered.
```

## Email deliverability — SPF / DKIM / DMARC

Sending from `futuremind.ps` (or a subdomain such as `mail.futuremind.ps`,
recommended so app mail reputation is isolated) requires DNS records at the
domain registrar. Exact DKIM values come from the chosen provider's dashboard
after domain verification — placeholders below, do not publish as-is.

```dns
; SPF — authorize ONLY the provider you actually use (one SPF record total;
; merge includes if several). Resend example:
mail.futuremind.ps.        TXT  "v=spf1 include:_spf.resend.com ~all"
; SendGrid: include:sendgrid.net · SES: include:amazonses.com
; Self-hosted SMTP: "v=spf1 mx ip4:<server-ip> ~all" (then tighten to -all)

; DKIM — provider-generated CNAME/TXT records, e.g. Resend:
resend._domainkey.mail.futuremind.ps.  TXT  "p=<provider-public-key>"
; SES Easy DKIM gives 3 CNAMEs: <token>._domainkey → <token>.dkim.amazonses.com

; DMARC — start in monitor mode, tighten after reports are clean:
_dmarc.futuremind.ps.      TXT  "v=DMARC1; p=none; rua=mailto:dmarc@futuremind.ps; adkim=s; aspf=s"
; then p=quarantine, finally p=reject. Alignment: From domain must match the
; DKIM d= domain and SPF MAIL FROM domain (use the provider's custom
; return-path / MAIL FROM subdomain so SPF aligns too).
```

Checklist before first production send: domain verified in provider
dashboard; SPF+DKIM passing and DMARC aligned on a test message
(mail-tester.com or provider diagnostics); `EMAIL_FROM` on the verified
domain; bounce/complaint webhooks from the provider wired to suppress dead
addresses (future work — not in this module); DMARC `rua` mailbox monitored.

## Tests

```bash
node --test apps/api/test/phase9-integrations.test.mjs
```

The test compiles only these modules with `tsc --strict` into a temp dir
(independent of the parallel auth worker's API build) and runs 20 tests with
mock `fetch` and a local mock SMTP server — no real keys, no external
network. Covers: all 9 templates × ar/en + escaping, Resend/SendGrid/SES
(SigV4) payloads, retryable classification, SMTP AUTH LOGIN session +
dot-stuffing, queue retry/backoff/dedupe/dead-letter, GitHub JWT signature
verification, token cache + scoping, repo pagination/selection, webhook
HMAC + replay guard, Expo chunking/receipts/dead tokens/not-configured.

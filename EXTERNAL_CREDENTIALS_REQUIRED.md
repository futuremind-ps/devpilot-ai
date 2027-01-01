# External credentials required — DevPilot AI

Every external account/key the product needs to go from "code-ready for
staging" to launched. Snapshot 2027-01-01 (start of Phase 9). **No real
secrets in this file — variable names and placeholders only.** Costs are
approximate public list prices as generally known; verify at signup, they
change. "Mandatory" = launch-blocking for that feature; the product runs
without optional ones in a degraded, explicitly-labelled mode (503 /
manual path), never with fake output.

How to hand a credential to the project: put it in the deployment host's
secret manager / `.env.production` (never commit, never paste into chat or
docs), then run the "test" step. Rotate immediately if a value ever leaks.

## Core platform (mandatory for any deployment)

| Service | Why | Env vars | How to obtain | Permissions / scope | How to test | Mandatory? | Approx. cost |
|---|---|---|---|---|---|---|---|
| Hosting (VM/PaaS) + domain + DNS + TLS | Run web/API/Postgres/Redis, public URLs | `NEXT_PUBLIC_SITE_URL`, `NEXT_PUBLIC_API_URL`, `CORS_ORIGINS`, `TRUST_PROXY`, `HSTS_ENABLED` | Buy domain at a registrar; provision VM/PaaS; Let's Encrypt via certbot template in `docker-compose.prod.yml` | DNS control for app+api subdomains; ports 80/443 | `docker compose -f docker-compose.prod.yml up -d --build`, then `GET /api/v1/health` + `/ready` over HTTPS | **Mandatory** | Domain ~$10–20/yr; small VM ~$5–40/mo |
| PostgreSQL (hosted or compose volume) | Production persistence (in-memory is dev/test only) | `DATABASE_URL` | Managed PG (Neon/Supabase/RDS/…) or compose `postgres` service | DB owner for migrations; app role least-privilege; pgvector extension if RAG scales | `prisma migrate deploy`, register→workspace→project smoke, backup+restore rehearsal | **Mandatory** | Free tiers exist; production ~$15–50/mo |
| `JWT_SECRET`, `AI_ENCRYPTION_KEY` | Token signing; AES-256-GCM for stored AI keys | `JWT_SECRET`, `AI_ENCRYPTION_KEY` | Generate locally: `openssl rand -hex 32` (each); store in secret manager | n/a — self-generated | Production boot fails fast if missing/weak (`env.ts`); login + store an AI provider key | **Mandatory** | Free |
| `PLATFORM_ADMIN_EMAILS` | Super Admin allowlist | `PLATFORM_ADMIN_EMAILS` | Owner decides admin emails | Only trusted operators; non-admins get 404 | Login as admin → `GET admin/summary` 200; as other user → 404 | **Mandatory** (else admin API closed) | Free |
| Redis | Cache, queues (BullMQ), shared rate-limit/SSE — **code not yet using it** | `REDIS_URL` | Managed Redis (Upstash/Redis Cloud) or compose `redis` service | Private network only, AUTH password, no public port | After worker code lands: enqueue a job, kill API, job still completes | Mandatory for scale/workers; optional for single-instance launch | Free tier–$10/mo |
| Object storage S3/MinIO | Uploads, documents, backups off-host — **code not yet using it** | `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY` | AWS S3 / Cloudflare R2 / MinIO self-host | Bucket-scoped key, no public ACL, versioning on | After code lands: upload+download roundtrip, presigned URL expiry | Optional until uploads/backups-off-host | R2/S3 ~$0.015/GB-mo; MinIO free self-host |

## Email (mandatory for verification/reset/invitations — sending code pending)

Pick **one** provider. All need SPF/DKIM/DMARC DNS records on the sending
domain; without them mail lands in spam.

| Service | Why | Env vars (proposed) | How to obtain | Permissions / scope | How to test | Mandatory? | Approx. cost |
|---|---|---|---|---|---|---|---|
| SMTP (any provider / self-host) | Transactional mail via SMTP | `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM` | From mail host / provider dashboard | Send-only account on the domain | Send verification mail to a real inbox; check SPF/DKIM pass in headers | One of the four: **mandatory** | Often bundled; self-host free but deliverability risk |
| Resend | Transactional mail API | `RESEND_API_KEY`, `MAIL_FROM` | resend.com → API Keys; verify domain (DNS) | Sending access, domain-scoped | API send to test inbox; webhook delivery events | Alternative | Free 3k/mo; ~$20/mo for 50k |
| SendGrid | Transactional mail API | `SENDGRID_API_KEY`, `MAIL_FROM` | sendgrid.com → Settings → API Keys; domain authentication | Mail Send permission only | Send test; check Activity feed | Alternative | Free 100/day; ~$20/mo entry |
| Amazon SES | Transactional mail, cheapest at scale | `SES_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `MAIL_FROM` | AWS console → SES; verify domain; request production access (sandbox exit) | `ses:SendEmail` on the identity only | Send outside sandbox to real inbox; bounce/complaint SNS | Alternative | ~$0.10 per 1,000 emails |

## Identity / OAuth (code pending — schema only today)

| Service | Why | Env vars (proposed) | How to obtain | Permissions / scope | How to test | Mandatory? | Approx. cost |
|---|---|---|---|---|---|---|---|
| Google OAuth | "Sign in with Google" | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, redirect URI `https://<api-host>/api/v1/auth/oauth/google/callback` | Google Cloud Console → APIs & Services → Credentials → OAuth client (Web) | Scopes `openid email profile` only | Full login flow on staging with a real Google account; account linking + unlink | Optional (password login works) | Free |
| GitHub OAuth (user login) | "Sign in with GitHub" — distinct from GitHub App below | `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET` | GitHub → Settings → Developer settings → OAuth Apps | `read:user user:email` | Login flow on staging; private-email account case | Optional | Free |
| Microsoft OAuth (Entra ID) | "Sign in with Microsoft" | `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET`, `MICROSOFT_TENANT_ID` | Azure Portal → App registrations | `openid email profile`, single/multi-tenant per decision | Login with work + personal account | Optional | Free (Entra app registration) |

## Source control

| Service | Why | Env vars | How to obtain | Permissions / scope | How to test | Mandatory? | Approx. cost |
|---|---|---|---|---|---|---|---|
| GitHub App | Private-repo sync per installation (production path; **client code pending**) | `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET` | GitHub → Settings → Developer settings → GitHub Apps → New; webhook URL `https://<api-host>/api/v1/webhooks/github` | Read-only: contents, metadata, pull requests, issues, actions. No write | Install on a test org/repo; import private repo; push a commit → webhook updates task link | **Mandatory for private GitHub repos** (public import works without) | Free |
| GitHub operator token (interim) | Raise rate limits / read private repos the token can see | `GITHUB_TOKEN` | GitHub → Settings → Developer settings → fine-grained PAT | Read-only, selected repos only, short expiry | Import a private repo; confirm token never appears in API responses/logs | Optional interim | Free |
| GitLab token / OAuth | GitLab private import+sync (token path coded, mock-tested) | `GITLAB_TOKEN`, `GITLAB_WEBHOOK_SECRET`, optional `GITLAB_API_BASE_URL` | GitLab → Preferences → Access tokens (or group token) | `read_api`, `read_repository` only | Import private project on staging; webhook merge-request event | Optional (public GitLab works without) | Free |

## AI providers (per-workspace keys stored encrypted; at least one for AI features)

Workspace admins paste keys in the UI; they are stored AES-256-GCM encrypted
(`AI_ENCRYPTION_KEY` required) and never returned. No server-wide AI key is
required by the current design.

| Service | Why | Where the key goes | How to obtain | Permissions / scope | How to test | Mandatory? | Approx. cost |
|---|---|---|---|---|---|---|---|
| OpenAI | Chat, code review, drafts, embeddings | Workspace AI provider settings (UI) | platform.openai.com → API keys; add billing | Project-scoped key, usage limits set | Add provider → code review + KB ask return real model output; usage log increments; quota 429 at limit | One provider **mandatory for AI features** | Pay-per-token; set hard monthly cap |
| Anthropic | Chat, code review, drafts (no embeddings API) | Workspace AI provider settings | console.anthropic.com → API keys | Workspace-scoped key | Same as above; embeddings fall back to another provider/local-hash (labelled) | Alternative | Pay-per-token |
| Google Gemini | Chat, drafts, embeddings | Workspace AI provider settings | aistudio.google.com → API key | Key restricted to Generative Language API | Same as above | Alternative | Free tier; then pay-per-token |
| Ollama (self-host) | Local/private models, no key | Provider base URL in UI | Install Ollama on a reachable host, pull a model | Network-reachable only from API host | Provider test from staging API host | Alternative | Hardware cost only |

## Payments

| Service | Why | Env vars | How to obtain | Permissions / scope | How to test | Mandatory? | Approx. cost |
|---|---|---|---|---|---|---|---|
| Stripe | Hosted checkout, subscriptions (code done, mock-tested; 503 until keys) | `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | stripe.com → Developers → API keys (**test keys first**); webhook endpoint `https://<api-host>/api/v1/webhooks/stripe` for `checkout.session.completed` | Restricted key if possible (Checkout Sessions write, read others); webhook signing secret | Test-mode checkout with Stripe test card → webhook marks invoice paid; replay webhook → idempotent; then live keys | **Mandatory for card payments** (manual/offline payments work without) | ~2.9% + $0.30 per transaction (varies by country); check Palestine/regional availability + payout account |
| Local payment provider (alternative) | If Stripe payouts unavailable in owner's market | TBD by provider | Owner decision | TBD | TBD | Optional alternative | TBD |

## Mobile / push / stores (sender code pending)

| Service | Why | Env vars / config | How to obtain | Permissions / scope | How to test | Mandatory? | Approx. cost |
|---|---|---|---|---|---|---|---|
| Expo / EAS | Cloud builds, OTA updates, push credentials management | EAS project id in `app.json`/`eas.json`; `EXPO_ACCESS_TOKEN` for CI | expo.dev account → `eas init` | Project owner = FutureMind.ps org | `eas build --profile preview` installs on a real device | **Mandatory for store builds** | Free tier; paid plans ~$19+/mo |
| Apple Developer Program | iOS distribution, APNs key | APNs `.p8` key via EAS credentials | developer.apple.com enrolment (organization needs D-U-N-S) | App id `ps.futuremind.devpilot` | TestFlight build; push arrives on physical iPhone | **Mandatory for iOS** | $99/yr |
| Google Play Console | Android distribution, FCM via Firebase | Service account JSON for EAS submit | play.google.com/console signup | App `ps.futuremind.devpilot` | Internal testing track install; push on physical Android | **Mandatory for Android** | $25 one-time |
| APNs / FCM credentials | Actually delivering push (registration API done; sender pending) | Managed by EAS (`eas credentials`) | APNs key from Apple; FCM from Firebase project linked to Play app | Push-only keys | Register device in app → trigger notification → receipt `ok` from Expo push service | **Mandatory for push** | Free (included above) |

## Observability / security services

| Service | Why | Env vars | How to obtain | Permissions / scope | How to test | Mandatory? | Approx. cost |
|---|---|---|---|---|---|---|---|
| Sentry (or equivalent) | Error tracking api+web+mobile — **not integrated yet** | `SENTRY_DSN`, `NEXT_PUBLIC_SENTRY_DSN` | sentry.io → create projects (api/web/mobile) | DSN is write-only ingest | Throw a test error on staging → issue appears with request id | Strongly recommended before launch | Free tier; team ~$26/mo |
| Uptime monitoring | Alert on `/health` + `/ready` | n/a (external checker) | Any uptime service or self-host | Read-only GET | Kill staging API → alert fires | Recommended | Free tiers exist |
| Scanner binaries (Semgrep/Trivy/Gitleaks/ZAP) | In-product execution (import-only today) | Runtime image packages | Install in API Docker image / CI | Read-only scans; ZAP only against own staging with authorization | Run scan on own repo/image → findings imported | Optional | Free (open source) |
| OSV API | Dependency vulnerability data | `OSV_API_BASE_URL` (default public) | No key needed | n/a | Dependency scan returns findings or explicit `osvError` | Already working | Free |

## Priority order for the owner

1. Hosting + domain + Postgres + core secrets (launch anything).
2. Email provider (unblocks verification/reset/invitations once code lands).
3. One AI provider key (unblocks live AI verification).
4. Stripe test keys (unblocks live billing verification) — check payout
   availability for the owner's country first.
5. GitHub App registration (unblocks private-repo production path).
6. OAuth apps (Google first) if social login is launch scope.
7. Expo/EAS + Apple + Google Play (mobile release; longest lead time —
   Apple organization enrolment can take days/weeks, start early).
8. Sentry + uptime (before public launch).
9. Redis/S3 managed services when workers/uploads land.

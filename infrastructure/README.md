# Infrastructure — DevPilot AI (Phase 8: CI/CD, containers, backups)

> **Nothing is deployed, and nothing here deploys anything by itself.**
> No production environment exists, no code has been pushed to GitHub,
> and no paid resources may be created without explicit owner approval
> (see `DEPLOYMENT.md` and `AGENTS.md`). This directory plus the files
> listed below are the reviewed, ready-to-use templates for when that
> gate is passed.

## What was added

| File | Purpose |
|---|---|
| `.github/workflows/ci.yml` | CI: secret scan, install/typecheck/test/build (Node 22+24), mobile typecheck/test, dependency audit policy |
| `apps/api/Dockerfile` | NestJS API image (multi-stage, non-root, healthcheck) |
| `apps/web/Dockerfile` | Next.js web image (multi-stage, non-root, healthcheck) |
| `.dockerignore` | Keeps secrets, `node_modules`, build output, and `apps/mobile` out of image contexts |
| `docker-compose.prod.yml` | Production-like single-host stack: Postgres (pgvector), Redis, API, web, nginx, certbot profile |
| `infrastructure/nginx/devpilot.conf` | Reverse proxy + TLS termination + rate limits + SSE-safe API proxying |
| `scripts/backup-db.sh` | `pg_dump` backup: timestamped custom-format dump + SHA-256 sidecar + optional retention |
| `scripts/restore-db.sh` | Guarded restore: refuses without `--force` + explicit confirmation, verifies checksum |
| `infrastructure/README.md` | This file |

Root `package.json` gained only two convenience scripts (`backup:db`,
`restore:db`); no application code was changed.

## Root lockfile vs. mobile workspace (resolved 2027-01-01, Phase 8 integration)

Verified locally on 2027-01-01:

- `npm ci --dry-run` at the repo root **fails**: `Missing: ... from lock file`.
  The root `package-lock.json` does not contain the `apps/mobile`
  workspace (mobile was installed standalone with `--workspaces=false`
  and has its own in-sync `apps/mobile/package-lock.json`;
  `npm ci --dry-run --workspaces=false` inside `apps/mobile` succeeds).
- The same manifest set **without** `apps/mobile/package.json`
  (root + api + web + shared + database) passes `npm ci --dry-run`
  (304 packages). That is exactly what the Dockerfiles copy, and why
  `.dockerignore` excludes `apps/mobile`.

Resolution applied: option (b) — root `workspaces` is now
`["apps/api", "apps/web", "packages/*"]` and mobile scripts run via
`npm --prefix apps/mobile`. Verified after the change: root
`npm ci --dry-run` exits 0, root typecheck (incl. mobile via prefix) and
mobile tests pass. The original analysis is kept below for context.

Consequences and the decision needed before the first GitHub push:

1. **CI root job** runs plain `npm ci` and will fail until this is
   fixed. Fix options (owner decision, out of Phase 8 scope):
   a. Regenerate the root lockfile (`npm install` at root). Simple,
      but every root install/CI run then also installs the Expo tree
      (~500 extra packages), and mobile ends up with two lockfiles.
   b. Remove `apps/mobile` from the root `workspaces` (it already
      behaves as a standalone app) and change the root
      `typecheck`/`test:mobile`/`dev:mobile` scripts to
      `npm --prefix apps/mobile run ...`. Cleaner installs; small
      script churn. **Recommended.**
2. **Docker images** are unaffected either way (manifest trick above),
   but if option (a) is chosen the Dockerfiles should be revisited to
   copy the mobile manifest too, or the lockfile will again be out of
   sync with the copied manifest set.

## CI (`.github/workflows/ci.yml`)

Runs on push to `main`, pull requests, and manual dispatch. **No
secrets are required.** Jobs:

- **Secret scan** — grep for high-confidence provider token shapes
  (AWS/GitHub/GitLab/OpenAI/Anthropic/Stripe/Slack/Google/private-key
  headers). Generic `password = ...` assignments are deliberately not
  matched (dev placeholders and test fixtures would false-positive);
  `package-lock.json` and the workflow file itself are excluded, with
  the reasons documented inline. Verified clean against the current
  tree. This is a safety net, not a scanner: adopt gitleaks (and
  GitHub secret scanning / push protection) once the repo exists.
- **Build & test** (Node 22 and 24 matrix) — `npm ci`, build shared,
  `prisma generate` (dummy `DATABASE_URL`; generate never connects),
  typecheck shared+api+web, API tests (`npm test`, in-memory store),
  build API, build web (placeholder public API origin).
  Per-workspace typecheck is used instead of the root script because
  the root script also typechecks mobile, which has its own job.
- **Mobile** (Node 22) — `npm ci --workspaces=false --ignore-scripts`
  from `apps/mobile/package-lock.json`, typecheck, unit tests.
- **Dependency audit policy (decision):** `npm audit
  --audit-level=high` is **report-only** (`continue-on-error`) —
  transitive advisories in the Next/Expo trees are common and often
  not immediately fixable, and a permanently red build trains people
  to ignore CI; the report stays visible in the log.
  `npm audit --audit-level=critical` **fails the build** — a critical
  advisory in a shipped dependency must be fixed or explicitly
  accepted by the owner. Mobile audit is report-only at high.
  Note: the audit endpoint is blocked from the current dev
  environment (registry returned 403), so audit results are
  unverified locally; they will run for real on GitHub.

The project is not a git repository yet; the workflow is ready for
the first push once the owner approves creating the repository (and
the lockfile prerequisite above is resolved).

## Docker images

Build from the **repo root** (workspaces must be in context):

```bash
docker build -f apps/api/Dockerfile -t devpilot-api .
docker build -f apps/web/Dockerfile -t devpilot-web \
  --build-arg NEXT_PUBLIC_API_URL=https://your-domain.example .
```

Design notes:

- Multi-stage, `node:22-bookworm-slim` (glibc, for Prisma engines and
  `@node-rs/argon2` prebuilds), production dependencies only
  (`npm prune --omit=dev`), runs as the unprivileged `node` user,
  `HEALTHCHECK` via Node's global `fetch` (no curl in slim images).
- Only the workspace manifests present in the root lockfile are copied
  before `npm ci` (see lockfile note above); source is copied after,
  so dependency layers stay cached across code changes.
- `NEXT_PUBLIC_API_URL` is **public and build-time**: it is baked into
  the web client bundle (the app appends `/api/v1` itself). Changing
  the API origin means rebuilding the web image. Never put a secret
  in a `NEXT_PUBLIC_*` variable.
- The API image does **not** contain the Prisma CLI and does **not**
  run migrations on start. Run migrations explicitly (below).
- Next.js `output: 'standalone'` is not enabled in
  `apps/web/next.config.mjs`, so the web image ships production
  `node_modules` + `.next`. Enabling standalone (an app-config change,
  out of Phase 8 scope) would shrink the image considerably —
  recommended follow-up.

**Limit: neither image has been built.** There is no Docker in the
development environment. The `npm ci` manifest set was simulated
locally with `--dry-run` and is in sync, and the Dockerfiles were
written against the actual workspace layout, but the first real
`docker build` (and a boot smoke test of both containers) must happen
on a machine with Docker before any deployment decision.

## Production-like compose stack

`docker-compose.prod.yml`: Postgres (pgvector, PG16), Redis 7
(password-protected; the API does not use Redis yet — `REDIS_URL` is
wired for the planned cache/queue work), API, web, nginx (the only
published ports: 80/443), and a `certbot` profile for certificates.
Postgres/Redis/API/web publish **no ports**; Postgres and Redis sit
on an `internal: true` backend network that only the API bridges.
Restart policies, healthchecks, log rotation, and
`no-new-privileges` (api/web/nginx) are set throughout. This is a
single-host template, not HA: one host failure is downtime, and
backups (below) are the recovery story.

### Configuration

Create `.env.production` on the host (never commit it; `.gitignore`
already covers `.env*` patterns via `.env`/`.env.local` — check your
ignore rules before the first push) and always pass it explicitly,
because compose variable interpolation does not read service
`env_file`s:

```bash
docker compose -f docker-compose.prod.yml --env-file .env.production up -d --build
```

Required values (compose refuses to start without them, via
`${VAR:?error}`; there are no default passwords anywhere):

| Variable | Notes |
|---|---|
| `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD` | Password must be URL-safe (letters/digits/`-_.~`): it is interpolated into `DATABASE_URL`. Generate: `openssl rand -hex 24` |
| `REDIS_PASSWORD` | `openssl rand -hex 24` |
| `JWT_SECRET` | `openssl rand -hex 32`. Rotating it invalidates access tokens |
| `AI_ENCRYPTION_KEY` | 64 hex chars (`openssl rand -hex 32`). Encrypts per-workspace AI provider keys at rest; losing/rotating it makes stored keys undecryptable. Not yet in `.env.example` — documented here |
| `CORS_ORIGINS` | Public web origin, e.g. `https://devpilot.example.com` |
| `APP_BASE_URL` | Same public origin (used in billing return URLs) |
| `NEXT_PUBLIC_API_URL` | Public API origin for browsers; same origin behind nginx, e.g. `https://devpilot.example.com`. Build-time for the web image |

Optional integration keys (`GITHUB_TOKEN`, `GITLAB_TOKEN`, webhook
secrets, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, base-URL
overrides) go in the same file and reach the API via `env_file`;
features stay in their documented `503 ..._not_configured` states
until set. `MONITOR_ALLOW_PRIVATE` is forced to `0` in compose.

### First-boot sequence (when deployment is approved)

1. Provision host, install Docker, point DNS at it, open 80/443 only.
2. Replace `devpilot.example.com` in `infrastructure/nginx/devpilot.conf`
   with the real domain (server names + certificate paths).
3. Create `.env.production` as above.
4. Start data services and run migrations **before** the API:
   ```bash
   docker compose -f docker-compose.prod.yml --env-file .env.production up -d postgres redis
   # From a checkout with devDependencies installed, against the
   # target database (via an SSH tunnel or `compose exec` tooling):
   DATABASE_URL=postgresql://... npx prisma migrate deploy \
     --schema packages/database/prisma/schema.prisma
   ```
   (The API image intentionally has no Prisma CLI; a dedicated
   migration image/job is a reasonable follow-up.)
5. TLS bootstrap (next section), then `up -d --build` for everything.
6. Smoke test: `GET https://<domain>/api/v1/health`, register →
   workspace → project → task, ar (RTL) and en (LTR), then set up
   backups and rehearse a restore before announcing anything.

### TLS bootstrap (Let's Encrypt)

nginx will not start on 443 until certificate files exist in the
`certbot_etc` volume, and HTTP-01 issuance needs nginx (or something)
answering on 80 — so first issuance is a two-step:

```bash
# 1. Issue with certbot standalone BEFORE starting nginx
#    (port 80 must be free and reachable; DNS already pointing here):
docker compose -f docker-compose.prod.yml --env-file .env.production \
  --profile certbot run --rm -p 80:80 certbot certonly --standalone \
  -d devpilot.example.com --email you@example.com --agree-tos --no-eff-email

# 2. Start the stack; nginx now finds the certificate.
docker compose -f docker-compose.prod.yml --env-file .env.production up -d --build

# Renewal (webroot, no downtime; then reload nginx). Cron this
# weekly — certbot only renews when <30 days remain:
docker compose -f docker-compose.prod.yml --env-file .env.production \
  --profile certbot run --rm certbot renew --webroot -w /var/www/certbot
docker compose -f docker-compose.prod.yml --env-file .env.production \
  exec nginx nginx -s reload
```

Alternatively run certbot on the host and bind-mount
`/etc/letsencrypt` + the webroot into nginx instead of the named
volumes. No real certificates or keys are ever committed.

The nginx template also sets HSTS (enable only once HTTPS is proven
for the real domain — it is already present in the template, so
confirm before first public traffic), `nosniff`, frame and referrer
policies, gzip, a 10 MB body limit, tight rate limits on
`/api/v1/auth/*`, and SSE-safe proxying for chat (`proxy_buffering
off`, long read timeout). CSP is deliberately left to the app: an
untested policy would break Next.js; add and test it with the app.

## Backups and restore

```bash
# Backup (custom-format dump + .sha256 sidecar, mode 600):
DATABASE_URL=postgresql://user:pass@host:5432/devpilot \
  scripts/backup-db.sh --output-dir /var/backups/devpilot --retention-days 14
# or: npm run backup:db -- --output-dir /var/backups/devpilot

# Restore (refuses without --force + confirmation; verifies checksum):
TARGET_DATABASE_URL=postgresql://user:pass@host:5432/devpilot_restore_test \
  scripts/restore-db.sh --force /var/backups/devpilot/devpilot-YYYYMMDD-HHMMSS.dump
# or: npm run restore:db -- --force <file>
```

- `backup-db.sh`: `pg_dump -Fc -Z6 --no-owner --no-privileges` to a
  UTC-timestamped file (written to `.partial` first, then atomically
  renamed), SHA-256 sidecar, `pg_restore --list` sanity check when
  available, optional retention that only ever deletes its own
  `<prefix>-*.dump` pattern. The connection string is never printed.
- `restore-db.sh`: accepts `.dump` (via `pg_restore --clean
  --if-exists --exit-on-error`), `.sql`, and `.sql.gz` (via `psql`
  with `ON_ERROR_STOP` in a single transaction). Without `--force` it
  prints exactly what would happen and exits non-zero; with
  `--force` it still requires typing `RESTORE` interactively, or
  `--yes` for automation. The target database must already exist.
  Passwords are masked in all output.
- Requirements: PostgreSQL client tools (`pg_dump`/`pg_restore`/
  `psql`) with **major version ≥ the server's** — `pg_dump` refuses
  to dump a newer server. On the compose host, either install
  `postgresql-client` or run the scripts via
  `docker compose exec postgres pg_dump ...` equivalents.
- Operational rules: copy backups **off-host** (object storage or
  another machine — same-disk backups do not survive host loss),
  keep `DATABASE_URL` for cron in a root-only env file (example in
  the script header), and **rehearse restores** into a throwaway
  database regularly. Point-in-time recovery (WAL archiving) is not
  set up; the RPO is the backup interval until it is.

### What was actually verified locally (2027-01-01)

- `bash -n` clean on both scripts; help, missing-env, missing-tool,
  unknown-argument, checksum-mismatch, and all restore refusal paths
  (no `--force`; `--force` non-interactive without `--yes`;
  `--force --yes` reaching the tool check) exercised with the exact
  exit codes documented above. Password masking confirmed in output.
- **The scripts could not perform a real `pg_dump`/`pg_restore`
  here**: this environment has no PostgreSQL client tools at all
  (`pg_dump`, `pg_restore`, `psql` absent from PATH, `/usr/local`,
  and `node_modules`; the embedded-Postgres bundle ships only
  `postgres`/`initdb`/`pg_ctl`), and its server is PostgreSQL 19.0,
  newer than distro client packages, so even installing
  `postgresql-client` would not yield a usable `pg_dump` for it.
- As the closest honest substitute, a logical dump/restore roundtrip
  was run against that live server (port 55432) via the `pg` driver,
  using only newly created temporary databases (dropped afterwards;
  existing data untouched — the existing `devpilot` database was only
  inventoried read-only: 71 public tables, 13,548,063 bytes):
  source seeded with 5 workspaces + 50 tasks (16 done), dumped
  (3,297 bytes JSON, SHA-256 recorded), restored into a fresh
  database, and verified: 5 workspaces, 50 tasks, 16 done, content
  hash identical to the dump.
- YAML validity of `ci.yml` and `docker-compose.prod.yml` checked
  with Python `yaml.safe_load`. Compose semantics (interpolation,
  healthchecks, networking) are **not** verified — no Docker here.
- `npm ci --dry-run` results as described in the lockfile note.

## Explicit limits / follow-ups

- Docker images and the compose stack are **unbuilt/unrun** (no
  Docker in the dev environment). First build + boot smoke test is a
  deployment gate, not an assumption.
- Root lockfile/mobile workspace: resolved (see note above); first real
  CI run still needs to confirm `npm ci` on GitHub runners.
- No deployment automation (no CD workflow, no registry push, no
  host provisioning) — by design, pending owner approval. When
  approved: build/push images in CI, deploy by pulling a pinned tag,
  keep the previous tag for rollback, migrate before switching.
- Migrations are manual (no Prisma CLI in the API image, no
  migration job). pgvector extension is not created by current
  migrations (embeddings are Json; see schema comments) despite the
  pgvector image being used.
- Redis is provisioned but unused by the API today. MinIO/object
  storage from the dev compose is not in the prod template (uploads
  are not implemented yet); add it when the feature lands.
- Backups are logical dumps only: no WAL/PITR, no off-host upload
  automation, no encryption at rest beyond filesystem permissions
  (mode 600 + `umask 077`). Add encrypted off-host copies before
  real customer data exists.
- Single-host compose is not highly available; managed Postgres /
  multi-host orchestration is a later, owner-approved decision.

## Phase 9 update (2027-01-01)

Supersedes the Phase 8 limits above where they conflict; full detail
and measured numbers in `docs/phase9-infra.md`.

- **CI hardened** (`.github/workflows/ci.yml`): lint/syntax job
  (runs `npm run lint` automatically if a lint script is added —
  none exists yet), integration job with real Postgres (pgvector
  pg16) + Redis services (`prisma migrate deploy` from scratch, API
  on the Prisma store, `scripts/integration-smoke.mjs` incl. tenant
  isolation), gitleaks history scan + Semgrep SAST (report-only
  until triaged), container build + Trivy scan (CRITICAL fixable =
  gate) + hadolint. Gate vs report-only policy is documented in the
  workflow header.
- **Staging deploy workflow** (`.github/workflows/deploy-staging.yml`):
  manual dispatch only, protected `staging` environment (required
  reviewers), confirmation phrase, pinned-tag validation — and the
  deploy step is hard-disabled (`if: false`). Nothing deploys.
  Enablement checklist is in the file header.
- **Branch protection / environments / repo security settings:**
  `infrastructure/BRANCH_PROTECTION.md` (exact required-check names,
  CODEOWNERS + dependabot proposals — those two files are outside
  the Phase 9 infra ownership and still need an integrator).
- **DR:** `infrastructure/DR_RUNBOOK.md` — proposed RPO/RTO tiers
  (daily backup RPO 24h / host-loss RTO 4h floor; PITR ≤5min RPO
  recommended before paying customers), 3-2-1 policy, playbooks.
- **Backups:** `backup-db.sh` gained optional AES-256-CBC/PBKDF2
  encryption (`--encrypt`, passphrase via env/file, roundtrip-
  verified before publishing), `--retention-count`, JSON manifest
  (incl. plaintext SHA-256), and a concurrency lock. `restore-db.sh`
  gained `.dump.enc` decryption, `--verify-only`, and
  `--require-checksum`. Verified locally with stub pg_dump/pg_restore
  (no client tools here) — first real rehearsal remains a launch gate.
- **Load:** `scripts/load/` (k6 primary, Artillery alternative,
  zero-dependency Node fallback). Phase 9 local run at concurrency
  50/100, 2,000 requests/scenario, in-memory store: 0 errors in
  24,000 measured requests across two runs; p95 ranges and caveats
  in `docs/phase9-infra.md`. Local ≠ production.
- **nginx:** default-server catch-alls (444 / TLS handshake reject),
  `server_tokens off`, OCSP stapling, connection/body timeouts, and
  the auth rate-limit regex now covers Phase 9 credential endpoints
  (reset/verify/MFA/OAuth). Still not `nginx -t`-validated (no nginx
  binary here).
- **Dockerfile/compose review:** defects found are listed with
  severity and fixes in `docs/phase9-infra.md`; those files were
  outside Phase 9 infra ownership, so they were not edited here.

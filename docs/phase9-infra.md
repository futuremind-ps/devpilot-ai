# Phase 9 — Infrastructure, CI, load & backup hardening (P3)

Date: 2027-01-01. Ownership: `.github/workflows/`, `scripts/`,
`infrastructure/`, this file. No deployment, no paid resources, no
push. Everything below is from actual runs in this environment;
anything not run here is labelled as such.

## Environment (re-verified 2027-01-01)

| Tool | Present? |
|---|---|
| Node v24.22.1 / npm 10.9.4 | ✅ |
| python3 (PyYAML 6.0.1), openssl, jq, flock, gzip | ✅ |
| Docker, pnpm, redis-server, psql/pg_dump/pg_restore | ❌ absent from PATH |
| k6, Artillery, nginx, shellcheck, actionlint, hadolint, gitleaks, semgrep, trivy | ❌ absent |

Consequences: Docker images/compose/CI service jobs/scanners are
validated by inspection + YAML parsing only; the load run used the
zero-dependency Node runner; backup/restore were exercised with
stub `pg_dump`/`pg_restore`. First real runs on GitHub/a Docker host
remain launch gates. An embedded Postgres was listening on
127.0.0.1:55432 (other workers' instance; credentials not assumed),
so the load run used the in-memory store, labelled as such.

## CI (`.github/workflows/ci.yml`)

Kept: grep secret-scan gate, build/test matrix Node 22+24, mobile
job, audit policy (high report-only, critical gate). Added:

- **Lint & syntax** — the repo has **no lint script or ESLint/
  Prettier config** (checked root + all workspaces), so the job
  auto-runs `npm run lint` if one appears, and meanwhile gates on
  `bash -n` (scripts), `node --check` (scripts/load), and YAML
  validity (workflows/compose/artillery). ShellCheck + actionlint
  are report-only steps.
- **Integration (Postgres + Redis services)** — pgvector/pg16 +
  redis:7-alpine service containers with healthchecks,
  `prisma migrate deploy` from scratch, API booted on the Prisma
  store, Redis PING check, then `scripts/integration-smoke.mjs`
  (health/ready with `EXPECT_STORE=postgres`, register → workspace
  → project → task → dashboard, tenant-isolation 404s). Redis is
  pinged to prove wiring only; the API does not consume Redis yet.
- **Secret/SAST/container scans** — gitleaks over full history
  (report-only until dev-placeholder findings are triaged),
  Semgrep `p/typescript`+`p/javascript`+`p/secrets` SARIF artifact
  (report-only), hadolint (report-only), **container build of both
  Dockerfiles + Trivy** (CRITICAL fixable = gate, HIGH = report
  artifact). The container job is also the first real proof the
  Dockerfiles build — it has not run yet (no GitHub run in scope).
- Gate vs report-only policy is documented in the workflow header;
  required-check names are listed in
  `infrastructure/BRANCH_PROTECTION.md`.

**Staging deploy** (`.github/workflows/deploy-staging.yml`): manual
dispatch only, protected `staging` environment (required reviewers
to configure in Settings), typed confirmation phrase, pinned-tag
validation (rejects `latest`), secret-presence check by name only —
and the deploy step is hard-disabled (`if: false`). **Nothing is
deployed and no host is contacted.** Enablement checklist in the
file header; production gets its own workflow/environment at launch.

YAML validity of both workflows + both compose files + artillery
config verified with `yaml.safe_load` (PyYAML 6.0.1). The `on:` key
is quoted so YAML 1.1 parsers don't turn it into boolean `true`.

## Load test (actual local run)

Tool: `scripts/load/node-load.mjs` (k6/Artillery definitions in
`scripts/load/k6-api.js` / `artillery.yml` for hosts that have
them). Closed-loop workers, keep-alive, loopback, client+server on
the same box (4 vCPU visible, 8 GB RAM, ~6–6.5 GB already used by
concurrent Phase 9 workers — contention is part of these numbers).
API built from current source (`tsc` shared+api; the first build
attempt failed mid-P0-change, the retry after it landed succeeded),
in-memory store (`store: in-memory-dev`), `RATE_LIMIT_DISABLED=1`
(dev only, so the limiter isn't measured), seeded 1 user +
workspace + project + 50 tasks, 200-request warmup, then
2,000 requests per scenario. `mixed` rotates 5 authenticated GETs
(dashboard summary, task list, project list, workspace list,
`/auth/me`). Two full runs, 2027-01-01 02:38–02:39 UTC:

| Run | Scenario | Concurrency | Throughput | p50 | p95 | p99 | Max | Errors |
|---|---|---|---|---|---|---|---|---|
| 1 | health | 50 | 1,817 rps | 8.4ms | 83.4ms | 481.3ms | 598.7ms | 0/2000 |
| 1 | ready | 50 | 2,866 rps | 6.5ms | 69.9ms | 81.0ms | 104.9ms | 0/2000 |
| 1 | mixed | 50 | 2,036 rps | 9.7ms | 74.0ms | 80.7ms | 470.0ms | 0/2000 |
| 1 | health | 100 | 3,215 rps | 14.2ms | 81.5ms | 229.1ms | 231.0ms | 0/2000 |
| 1 | ready | 100 | 2,399 rps | 21.7ms | 88.0ms | 116.4ms | 118.4ms | 0/2000 |
| 1 | mixed | 100 | 1,178 rps | 69.0ms | 187.6ms | 991.5ms | 1,022.5ms | 0/2000 |
| 2 | health | 50 | 1,798 rps | 13.4ms | 81.4ms | 90.0ms | 103.4ms | 0/2000 |
| 2 | ready | 50 | 2,499 rps | 7.9ms | 72.9ms | 90.9ms | 163.0ms | 0/2000 |
| 2 | mixed | 50 | 1,966 rps | 11.3ms | 75.6ms | 116.3ms | 175.5ms | 0/2000 |
| 2 | health | 100 | 5,074 rps | 8.5ms | 62.6ms | 184.2ms | 389.7ms | 0/2000 |
| 2 | ready | 100 | 4,871 rps | 10.6ms | 48.4ms | 197.8ms | 199.1ms | 0/2000 |
| 2 | mixed | 100 | 2,820 rps | 12.0ms | 68.9ms | 675.2ms | 704.9ms | 0/2000 |

Honest reading:

- **0 errors in 24,000 measured requests**; no 429/5xx.
- Mixed p95 was **69–188ms** — inside the 300ms engineering target
  even on this contended box — but run-to-run variance is large
  (mixed@100 throughput 1,178 → 2,820 rps) because other workers
  shared the CPU. These are regression-smoke numbers, **not**
  production capacity: in-memory store (no Postgres), loopback,
  no TLS/nginx, single process, rate limiter off.
- p99 spikes (up to ~1s on mixed@100) suggest GC/event-loop stalls
  under contention; worth re-measuring on a quiet staging host with
  Postgres + k6 before quoting any SLO.
- Integration smoke also passed locally against the same instance
  (10/10 checks incl. tenant isolation 404s).

## Backup / restore improvements (`scripts/`)

- `backup-db.sh`: optional `--encrypt` (openssl AES-256-CBC +
  PBKDF2 200k iterations + salt; passphrase via
  `BACKUP_PASSPHRASE`/`--passphrase-file`, never argv; ciphertext
  roundtrip-verified against the plaintext SHA-256 before the
  plaintext is deleted), `--retention-count N` (keep newest N,
  combines with `--retention-days`; both handle `.dump` and
  `.dump.enc` + sidecars + manifest), JSON manifest (size, SHA-256,
  plaintext SHA-256, encryption, pg_dump version — no secrets),
  `flock` concurrency guard.
- `restore-db.sh`: `.dump.enc` decryption to a private temp file
  (removed on exit), `--verify-only` (checksum + decrypt + manifest
  plaintext-hash + `pg_restore --list` when available; touches no
  database), `--require-checksum` for automation.
- **Verified locally with stub `pg_dump`/`pg_restore`** (real client
  tools absent): encrypted backup + manifest + mode-600 files,
  verify-only success, wrong-passphrase failure (exit 1), tampered
  checksum failure (exit 1), restore refusal without `--force`
  (exit 2, password masked), retention-count=1 pruning, retention-
  days pruning of a 10-day-old dump. **Not verified:** a real
  pg_dump/pg_restore roundtrip — still a launch gate on the target
  host. Symmetric passphrase encryption is the dependency-free
  option; age/gpg recipient encryption is preferable where available.

## Branch protection, RPO/RTO, DR (`infrastructure/`)

- `BRANCH_PROTECTION.md`: exact required checks, PR/review rules,
  CODEOWNERS + dependabot proposals (those files were outside this
  ownership — integrator to add), staging/production environment
  protection, secret scanning/push protection, verification steps.
  These are GitHub Settings, not repo files; nothing is enforced
  until the owner applies them.
- `DR_RUNBOOK.md`: proposed tiers — bad deploy RTO ≤15min/RPO 0;
  host loss RPO ≤24h (daily backup) / RTO ≤4h; corruption RPO ≤24h
  today, ≤5min with WAL/PITR (recommended before paying customers);
  secret compromise rotation ≤1h. 3-2-1 policy, GFS retention
  proposal, monthly restore rehearsal, playbooks, launch gates.
  Targets need owner ratification.

## Dockerfile / compose critical review (read-only; outside ownership)

Fixed within ownership: `infrastructure/nginx/devpilot.conf`
(default-server 444/TLS-reject, `server_tokens off`, OCSP stapling,
timeouts/connection limit, auth rate-limit regex extended to
reset/verify/MFA/OAuth endpoints). Not `nginx -t`-validated.

Findings for the integrator (not edited here — outside ownership):

| # | Severity | Where | Defect / risk | Recommended fix |
|---|---|---|---|---|
| 1 | High | `docker-compose.prod.yml` | Images tagged `:latest` (api/web/certbot) — rollback to a known build is impossible | Pin release tags/digests; keep previous tag (DR T1) |
| 2 | Medium | `docker-compose.prod.yml` | API gets the whole `.env.production` via `env_file`, incl. `POSTGRES_PASSWORD`/`REDIS_PASSWORD` it doesn't need | Split env files per service / explicit `environment:` only |
| 3 | Medium | `docker-compose.prod.yml` | Redis password on the command line (visible via `docker inspect`/process list); same pattern class as DB URL interpolation | Redis ACL file or config file mount; URL-encode DB password |
| 4 | Medium | both Dockerfiles | Runtime copies the whole pruned workspace `node_modules` — API image ships Next.js tree, web image ships Nest/Prisma tree (bloat + attack surface) | Per-workspace prune/deploy (`npm prune -w …` or copy only needed deps) |
| 5 | Medium | `apps/web/Dockerfile` | Copies entire `apps/web` source + `.next` cache; `CMD` hardcodes port 3000 ignoring `PORT`; no standalone output | Enable `output:'standalone'`, copy `public/`+standalone, honour `PORT` |
| 6 | Low | both Dockerfiles + compose | Base images unpinned by digest (`node:22-bookworm-slim`, `redis:7-alpine`, `pgvector:pg16`, `minio/minio:latest` in dev compose) | Pin digests, bump deliberately (Dependabot docker ecosystem) |
| 7 | Low | `docker-compose.prod.yml` | No `read_only`/`cap_drop: [ALL]`/resource limits on api/web/nginx; nginx `depends_on` without health condition | Add hardening + `mem_limit`/CPU; `condition: service_healthy` |
| 8 | Low | `docker-compose.yml` (dev) | Postgres/Redis/MinIO ports published on all interfaces with dev passwords | Bind `127.0.0.1:` explicitly |
| 9 | Low | `docker-compose.yml` (dev) | MinIO healthcheck assumes `curl` in the minio image (unverified) | Use `mc ready local` or verify curl exists |
| 10 | Info | both Dockerfiles | No init (tini); Node is PID 1 — signal handling exists in `main.ts`, zombie reaping is the only gap | Optional `tini` entrypoint |

Good already: multi-stage, non-root `node`, healthchecks via
`fetch`, `${VAR:?}` fail-fast secrets, no published DB/Redis/API/web
ports in prod, internal backend network, log rotation,
`no-new-privileges`, `.dockerignore` excludes secrets/mobile.

## Remaining gates (not done here, by design or environment)

1. First GitHub CI run (integration services, container build,
   scanners) + triage/promote report-only jobs.
2. Apply branch protection + staging environment settings; add
   CODEOWNERS/dependabot (integrator, outside this ownership).
3. Real `pg_dump`/`pg_restore` rehearsal + off-host encrypted
   backup automation with failure alerting.
4. Staging load run with k6 against Postgres behind nginx/TLS.
5. Dockerfile/compose fixes in the table above.
6. Owner ratification of RPO/RTO tiers; PITR decision.

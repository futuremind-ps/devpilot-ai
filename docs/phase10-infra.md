# Phase 10 — Infrastructure, CI & Docker hardening (W4)

Date: 2027-01-01. Ownership: `.github/**`, `Dockerfile*`,
`docker-compose*.yml`, `infrastructure/**`, root lint/format configs,
this file. No push, no deploy, no app/package code touched.
Baseline: CI green 8/8 on GitHub (run #3); both Dockerfiles built and
Trivy-scanned there. Docker is **not** available in this dev
environment — nothing below was run under Docker locally; local
evidence is YAML/JSON/JS parsing and shell-syntax extraction only.

## 1. Version pinning

Verified specific tags (Docker Hub / upstream release listings
checked 2027-01-01 via web search; no digest was invented — digests
could not be resolved from this environment):

| Where | Before | Now |
|---|---|---|
| CI gitleaks | `zricethezav/gitleaks:latest` | `v8.30.1` |
| CI actionlint | `rhysd/actionlint:latest` | `1.7.7` |
| CI semgrep | `semgrep/semgrep:latest` | `1.144.0` |
| CI hadolint | `hadolint/hadolint:latest` | `v2.14.0-alpine` |
| CI trivy | `aquasec/trivy:latest` | `0.77.0` |
| postgres (CI+compose) | `pgvector/pgvector:pg16` | `0.8.0-pg16` |
| redis (CI+compose) | `redis:7-alpine` | `7.4.11-alpine` |
| CI runners | `ubuntu-latest` | `ubuntu-24.04` |
| prod app images | `devpilot-*:latest` | `devpilot-*:${IMAGE_TAG:-phase10-local}` |
| nginx | `nginx:1.27-alpine` | unchanged (minor pin) |

Deliberately **not** hard-pinned, with reasons:

- `node:22-bookworm-slim` (both Dockerfiles) and `actions/*@v4`:
  float within the major line so security patches flow on rebuild;
  the Trivy CRITICAL gate depends on fresh base patches. Dependabot
  (docker + github-actions ecosystems) proposes bumps for review.
  Pin exact `22.x.y@sha256:<digest>` at release time if byte-for-byte
  reproducibility is required — resolve the digest on a Docker host
  (`docker buildx imagetools inspect`), never guess it.
- `minio/minio:latest`, `certbot/certbot:latest`: no specific tag
  could be verified from this environment, and inventing a
  `RELEASE.…` timestamp tag would break pulls. Dependabot's
  docker-compose ecosystem will propose pinned updates once enabled
  on GitHub; pin them in the first reviewed Dependabot PR.

## 2. Compose hardening

`docker-compose.yml` (dev): ports bind `127.0.0.1` only; MinIO moved
behind `--profile storage`; read-only rootfs + tmpfs, `cap_drop ALL`
with minimal `cap_add` for the postgres/redis entrypoints,
`no-new-privileges`, CPU/memory limits (`deploy.resources`), log
rotation, named network, healthchecks on all services (already
present, kept).

`docker-compose.prod.yml`: same hardening throughout, plus

- `api`/`web`/`worker`: explicit `user: "1000:1000"` (image already
  runs as `node`), read-only rootfs, tmpfs `/tmp` (web also a
  node-owned tmpfs for `.next/cache`), `cap_drop ALL`, limits,
  healthchecks (existing HTTP probes kept).
- `postgres`/`redis`/`nginx`: read-only + tmpfs for their runtime
  dirs; minimal caps (entrypoint chown/setuid; nginx additionally
  `NET_BIND_SERVICE`). nginx now waits for `service_healthy` web+api.
- **`worker`** (`--profile worker`): same image/env contract as api,
  command `node apps/api/dist/worker.js`, healthcheck verifies PID 1
  is the worker entrypoint (no HTTP port). **Contract for W2:** that
  compiled path must exist, bind no port, and exit non-zero on fatal
  startup errors; if the entrypoint lands elsewhere, update
  `command` in the same change.
- **`minio`** (`--profile storage`): internal backend network only,
  no published ports, required `MINIO_ROOT_USER/PASSWORD` via `:?`,
  volume `minio_data`, healthcheck. New required env vars only when
  the profile is used (compose interpolation still evaluates them on
  any `config`/`up` of the file — set them in `.env.production`).
- **`migrate`** (`--profile migrate`, one-shot, `restart: "no"`):
  builds the new `migrator` stage of `apps/api/Dockerfile`, runs
  `prisma migrate deploy`, exits. Run explicitly before a new
  api/worker version; never part of `up`.
- `certbot`: read-only + tmpfs for letsencrypt lib/log dirs, limits,
  `restart: "no"`.

Dockerfiles: `apps/api/Dockerfile` gained `migrator` (from `builder`,
before pruning — Prisma CLI present) and `prod-deps` (prune moved
there) stages; `runtime` stays last so a plain build is unchanged in
output. Stale "not built" notes replaced with the CI run #3 fact.

## 3. Dependabot (`.github/dependabot.yml`)

Weekly (Monday), grouped minor/patch, PR limits, labels:
npm `/`, npm `/apps/mobile` (own lockfile), github-actions `/`,
docker `/apps/api`, docker `/apps/web`, docker-compose `/`.
Nothing auto-merges; required checks still gate.

## 4. ESLint / Prettier (config only — activation needs install)

Root `eslint.config.mjs` (flat config: `@eslint/js` +
`typescript-eslint` recommended, Next plugin rules for `apps/web`,
test/script overrides, `eslint-config-prettier` last),
`.prettierrc.json` (matches existing style: single quotes, semicolons,
100 cols), `.prettierignore`. **None of the packages are in
`package-lock.json`** (verified: 0 matches for eslint/prettier), and
W4 must not edit root `package.json`. Coordinator activation:

```bash
npm install -D eslint @eslint/js typescript-eslint globals \
  @next/eslint-plugin-next eslint-config-prettier prettier
# then baseline-format once and triage warnings before gating:
npx prettier --write .
npx eslint .   # fix or explicitly accept findings
```

Suggested root scripts for the coordinator (not added by W4):
`"lint": "eslint . --max-warnings=0"`,
`"format:check": "prettier --check ."`.

CI lint job: new step checks the lockfile for `node_modules/eslint`;
if present it runs `npm ci` + `eslint . --max-warnings=0` (+
`prettier --check .` if prettier is in the lockfile) as a real gate.
If absent it prints an explicit notice that the gate is **not**
active — no fake lint, no ad-hoc unpinned installs. Existing
syntax/YAML gates unchanged; YAML gate now also parses
`.github/dependabot.yml`.

## 5. CI additions (existing 8 jobs kept, names unchanged)

- **Container job**: `docker compose config -q` for dev + prod with
  all profiles and dummy env (real compose parser validates
  interpolation/profiles/conditions); builds the `migrator` target.
- **New job `Integration Phase 10 (pgvector + Redis)`**: pgvector
  `0.8.0-pg16` + redis `7.4.11-alpine` services, migrate from
  scratch, then real round-trips — `CREATE EXTENSION vector`,
  temp `vector(3)` table, nearest-neighbour query asserting the
  result; Redis PING/SET/GET/DEL over raw RESP. Then it discovers
  Phase 10 env-conditional tests (`apps/api/test/phase10*.test.mjs`
  or test files reading `REDIS_URL`) and runs them with
  `DATABASE_URL`/`REDIS_URL` set. **If none exist, the step fails
  honestly** with an explicit error — queue/storage integration must
  not report fake success. Consequence: this job is expected red
  until those tests land; it is not a required check yet
  (`infrastructure/BRANCH_PROTECTION.md` updated). The other eight
  jobs are untouched in behavior.
- **New job `A11y + Lighthouse (manual, report-only)`**:
  `workflow_dispatch` only (skipped on push/PR), builds web, serves
  it, runs Lighthouse + axe via `npx` on the runner (no repo
  dependencies added), uploads the Lighthouse JSON artifact,
  `continue-on-error` until baselined. First real run is whenever
  someone dispatches it.

## 6. Local verification (actual, 2027-01-01)

- PyYAML `safe_load` on `.github/workflows/ci.yml`,
  `deploy-staging.yml`, `.github/dependabot.yml`,
  `docker-compose.yml`, `docker-compose.prod.yml` — all parse;
  job list and compose service/profile inventory printed and checked.
- Every `run:` shell block extracted from both workflows and checked
  with `bash -n` (GitHub `${{ }}` expressions are valid bash syntax
  only where they appear inside strings/assignments — blocks that
  embed them bare were checked after masking, see report).
- `node --check eslint.config.mjs` (parse only; imports resolve
  after install), `python3 -m json.tool .prettierrc.json`.
- `grep` sweep: no `:latest` left in workflows; remaining `:latest`
  are minio/certbot in compose (documented above).

## 7. What only the first CI run after push can prove

1. Pinned scanner/service image tags actually pull and run
   (gitleaks/semgrep/hadolint/actionlint/trivy/pgvector/redis).
2. `docker compose config` accepts both files with all profiles,
   and the `migrator` image builds.
3. pgvector + Redis round-trips pass against the service containers;
   Phase 10 test discovery finds and runs the new tests (or fails
   honestly, as designed).
4. Read-only/cap_drop/limits compose hardening boots on a real
   Docker host (CI does not `compose up` the prod stack — that
   remains a staging-host gate, incl. worker/minio profiles and the
   migrate job against a real database).
5. Dependabot accepts the config (ecosystems incl. docker-compose)
   and opens its first grouped PRs.
6. ESLint/Prettier gate activates once the coordinator installs the
   devDependencies; first run may surface pre-existing findings —
   baseline-format + triage before treating it as blocking.
7. Manual Lighthouse/axe job works on dispatch (Chrome flags, web
   boot) — unproven until dispatched.

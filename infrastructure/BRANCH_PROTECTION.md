# Branch protection & GitHub settings — DevPilot AI (Phase 9)

> **Status: proposal to apply in GitHub Settings once the owner
> approves.** Nothing here is enforced by files in the repo alone —
> branch protection, environments, and secret scanning are repo
> settings. This document is the checklist to apply them exactly,
> so the CI gates in `.github/workflows/ci.yml` actually block merges.

## `main` branch protection (Settings → Branches → Add rule)

Pattern: `main`

- [ ] Require a pull request before merging
  - [ ] Require approvals: **1** (raise to 2 when the team grows)
  - [ ] Dismiss stale pull request approvals when new commits are pushed
  - [ ] Require review from Code Owners (needs `.github/CODEOWNERS`,
        see below — file itself is outside the Phase 9 infra
        ownership scope, owner/integrator to add)
  - [ ] Require approval of the most recent reviewable push
- [ ] Require status checks to pass before merging
  - [ ] Require branches to be up to date before merging
  - Required checks (exact job names from `ci.yml`):
    - `Secret scan (grep patterns)`
    - `Lint & syntax`
    - `Build & test (Node 22)`
    - `Build & test (Node 24)`
    - `Integration (Postgres + Redis services)`
    - `Mobile typecheck & test (Node 22)`
    - `Container build & scan (Trivy)`
  - Not required (report-only by policy): `SAST (Semgrep, report-only)`.
    Promote it to required after the first triage pass, together
    with dropping `continue-on-error` in the workflow.
  - Not required yet (Phase 10): `Integration Phase 10 (pgvector +
    Redis)` — its test-discovery step fails honestly until Phase 10
    env-conditional tests land; make it required in the same change
    that adds those tests. `A11y + Lighthouse (manual, report-only)`
    is workflow_dispatch-only and never a required check.
- [ ] Require conversation resolution before merging
- [ ] Require signed commits *(optional but recommended; enable once
      every contributor has a signing key configured, otherwise it
      blocks everyone)*
- [ ] Require linear history
- [ ] Do not allow force pushes
- [ ] Do not allow deletions
- [ ] Lock branch: **off** (normal PR flow)
- [ ] "Do not allow bypassing the above settings" (include
      administrators): **on** for production-grade discipline; the
      owner can still change settings deliberately in an emergency,
      which is audited. If this slows solo development too much,
      turn it off consciously and record the decision here.

Release branches (`release/*`), if adopted later: same required
checks, approvals = 1, no force push.

## CODEOWNERS (proposed content for `.github/CODEOWNERS`)

Not created in Phase 9 (outside infra file ownership); proposed so
the integrator can add it verbatim after replacing the handle:

```text
# Default owner for everything
*                       @futuremind-ps
# Security-sensitive paths need explicit review
apps/api/src/           @futuremind-ps
packages/database/      @futuremind-ps
.github/workflows/      @futuremind-ps
infrastructure/         @futuremind-ps
scripts/                @futuremind-ps
docker-compose*.yml     @futuremind-ps
```

## Environments (Settings → Environments)

### `staging`
- [ ] Required reviewers: owner (at least 1) — this is the approval
      gate for `deploy-staging.yml`
- [ ] Wait timer: 0
- [ ] Deployment branches: **Selected branches** → `main` only
- [ ] Environment secrets (only when staging is provisioned):
      `STAGING_HOST`, `STAGING_USER`, `STAGING_SSH_KEY`
- [ ] Environment variables: `STAGING_PATH`, `STAGING_URL`

### `production` (create only at launch, separate from staging)
- [ ] Required reviewers: owner + 1 (never the deployer alone)
- [ ] Deployment branches: `main` + release tags only
- [ ] Secrets: production-only, never shared with staging
- [ ] No production deploy workflow exists yet — creating one is an
      owner-approved launch step, not a Phase 9 deliverable.

## Repository security settings (Settings → Code security)

- [ ] Secret scanning: **on**
- [ ] Push protection: **on** (blocks committing provider-shaped
      secrets before they land — complements the CI grep gate)
- [ ] Dependabot alerts: **on**; Dependabot security updates: **on**
- [ ] Dependabot version updates: add `.github/dependabot.yml`
      (npm root + `apps/mobile` + `github-actions` ecosystems,
      weekly). *Not created in Phase 9 — outside infra ownership
      (only `.github/workflows/` was in scope); integrator task.*
- [ ] Code scanning (CodeQL): enable if the repo is public or has
      GitHub Advanced Security; then either use default setup or add
      a CodeQL workflow with `security-events: write`. Until then
      Semgrep SARIF is uploaded as a CI artifact.
- [ ] Private vulnerability reporting: **on**
- [ ] Actions permissions: allow only actions from GitHub + verified
      creators (or pin third-party actions by full commit SHA);
      workflow permissions default: **read-only** (`contents: read`
      is already set in both workflows).

## Verification after applying

1. Open a throwaway PR with a deliberate type error → required
   checks must block the merge button.
2. Try a direct push to `main` → must be rejected.
3. Run `Deploy staging (disabled)` manually → the run must pause
   for environment approval, then complete as a dry-run that
   contacts no host.
4. Commit a fake provider-shaped token on a branch → push
   protection and/or the secret-scan job must block it.
   (Use an obviously fake value; rotate nothing real.)

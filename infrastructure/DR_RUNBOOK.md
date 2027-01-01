# Disaster recovery runbook — DevPilot AI (Phase 9 proposal)

> **Status: proposed targets, owner approval needed.** Nothing is
> deployed yet and no production data exists, so RPO/RTO below are
> engineering proposals to ratify at launch, not commitments to
> customers. The mechanics (backup/restore scripts, compose stack)
> exist and are tested as far as this environment allows — see
> `docs/phase9-infra.md` for what was actually verified.

## Proposed RPO / RTO

| Tier | Scenario | RPO (max data loss) | RTO (back in service) | How |
|---|---|---|---|---|
| T1 | App container crash / bad deploy | 0 | ≤ 15 min | `restart: unless-stopped`; rollback to previous pinned image tag (no data rollback) |
| T2 | Host loss / disk loss (single-host compose) | ≤ 24 h (daily backup) → ≤ 1 h with hourly backups | ≤ 4 h | Restore latest off-host encrypted dump on a fresh host (`scripts/restore-db.sh`) |
| T3 | Database corruption / accidental deletion | ≤ 24 h today; ≤ 5 min with WAL/PITR | ≤ 4 h | Restore last good dump (or PITR to just before the incident) |
| T4 | Secret compromise | n/a | ≤ 1 h to revoke/rotate | Rotate `JWT_SECRET`, DB/Redis passwords, provider keys; force refresh-token revocation |

**Recommendation for launch:** daily encrypted off-host backups
(RPO 24 h) as the floor; move to hourly backups + WAL archiving
(PITR, RPO ≤ 5 min) before onboarding paying customers whose data
the business cannot afford to lose a day of. Managed Postgres with
automated PITR is the simplest way to buy T3 down — owner decision
(cost vs. risk), not an engineering default.

## Backup policy (3-2-1)

- **3** copies: live DB + on-host dump + off-host copy.
- **2** media/locations: host disk + object storage (or second host)
  in a different failure domain.
- **1** off-site and **encrypted**: `--encrypt` dumps uploaded
  off-host; passphrase in the secret manager, never next to the dump.
- Schedule: daily 03:00 UTC minimum (`scripts/backup-db.sh
  --encrypt --retention-days 14 --retention-count 30`), hourly when
  RPO target tightens. Alert on backup failure — a silent cron is a
  missing backup (wire the cron exit code to the uptime monitor).
- Retention proposal: 14 daily + 8 weekly + 6 monthly (GFS). The
  script's day/count retention covers the daily tier; weekly/monthly
  copies are the off-host lifecycle policy's job.
- Every off-host copy is verified on arrival:
  `scripts/restore-db.sh --verify-only --require-checksum <file>`
  (checksum + decrypt + manifest plaintext hash + archive listing).
- **Restore rehearsal:** monthly, into a throwaway database/host:
  restore → `prisma migrate deploy` → boot API → integration smoke
  (`scripts/integration-smoke.mjs`) → record duration vs. RTO.
  A backup that has never been restore-tested is a hope, not a backup.

## Incident playbooks

### A. Host lost / unreachable
1. Confirm it is the host (provider console, not just the app).
2. Provision replacement host (same compose stack), DNS TTL already
   low (≤ 300 s) if pre-planned.
3. Fetch latest verified off-host dump; `restore-db.sh --verify-only`
   first, then restore into the new Postgres volume.
4. `.env.production` from the secret manager (never from the old
   host); TLS re-issue (certbot) for the domain.
5. `prisma migrate deploy`, boot stack, smoke `/api/v1/health` +
   login + dashboard, then flip DNS.
6. Post-incident: measure actual RPO/RTO against the table above.

### B. Bad deploy (app broken, data intact)
1. Roll back images to the previous pinned tag (`docker compose up
   -d` with the old tag). **Never** roll back the database for an
   app rollback; migrations must stay backward-compatible one
   release (expand → migrate → contract).
2. If a migration itself is destructive/wrong: stop writes
   (maintenance mode / stop API), restore pre-deploy dump to a
   scratch DB, assess, then decide restore vs. forward-fix with the
   owner. This is the T3 path.

### C. Data corruption / accidental mass deletion
1. Stop the API (stop writes) immediately; snapshot the current DB
   as-is before touching anything (forensics + partial recovery).
2. Identify the last good backup/PITR point before the event.
3. Restore to a scratch database first; verify row counts and
   spot-check tenants; only then restore/swap into production.
4. Communicate the data-loss window honestly (RPO actually hit).

### D. Secret compromise
1. Rotate in order: `JWT_SECRET` (invalidates access tokens),
   refresh-token revocation (logout-all / truncate sessions if
   needed), DB + Redis passwords, `AI_ENCRYPTION_KEY` is special:
   rotating it makes stored provider keys undecryptable — re-enter
   provider keys per workspace after rotation, plan for it.
2. Revoke/rotate external keys (GitHub App, Stripe, SMTP, AI
   providers) at the providers.
3. Audit log review for the exposure window; notify affected
   workspace owners if tenant data was accessed.

### E. Ransomware / hostile encryption of host
Treat as host loss (A) + secret compromise (D). Never pay; rebuild
from off-host encrypted backups whose passphrase was not on the host.

## Pre-launch DR checklist (gates, in order)

- [ ] First real `pg_dump`/`pg_restore` rehearsal on the target host
      (impossible in the dev environment: no client tools, no Docker)
- [ ] Off-host backup destination chosen + upload automation + failure alerting
- [ ] Passphrase + `.env.production` in a secret manager with owner-only access
- [ ] Image tags pinned per release (no `:latest`) + previous tag retained
- [ ] DNS TTL ≤ 300 s; registrar/hosting recovery access documented
- [ ] Monthly restore rehearsal on the calendar with an owner
- [ ] RPO/RTO table ratified by the owner (or revised with eyes open)
- [ ] Status-page + customer communication template ready

## Explicit non-goals / known limits today

- Single-host compose is not HA: one host failure is downtime until
  restore (T2 RTO). Multi-host/managed DB is a later decision.
- No WAL/PITR yet: RPO = backup interval.
- Redis is provisioned but unused by the API; it holds no data that
  needs recovery today. Revisit when queues/cache land (AOF is on).
- Uploads/object storage are not in the prod template yet; when
  they land, they join this runbook (versioned bucket + replication).

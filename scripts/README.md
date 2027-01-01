# Scripts — DevPilot AI

Operational scripts. All are dependency-light (bash + PostgreSQL
client tools / Node ≥ 20 stdlib) and refuse unsafe defaults.

## Backup / restore

```bash
# Encrypted backup, keep 14 days / at most 30 dumps
BACKUP_PASSPHRASE_FILE=/etc/devpilot/backup-passphrase \
DATABASE_URL=postgresql://user:pass@host:5432/devpilot \
  scripts/backup-db.sh --output-dir /var/backups/devpilot \
    --encrypt --retention-days 14 --retention-count 30

# Non-destructive integrity check (checksum + decrypt + manifest
# plaintext hash + pg_restore --list when available)
scripts/restore-db.sh --verify-only --require-checksum \
  --passphrase-file /etc/devpilot/backup-passphrase \
  /var/backups/devpilot/devpilot-YYYYMMDD-HHMMSS.dump.enc

# Destructive restore (refuses without --force + confirmation)
TARGET_DATABASE_URL=postgresql://user:pass@host:5432/devpilot_restore \
  scripts/restore-db.sh --force --require-checksum <backup-file>
```

See the header of each script for full options, and
`infrastructure/DR_RUNBOOK.md` for policy (3-2-1, RPO/RTO,
rehearsals). Passphrases come from env/file only, never argv.

## Integration smoke

```bash
BASE_URL=http://127.0.0.1:4000 node scripts/integration-smoke.mjs
EXPECT_STORE=postgres BASE_URL=http://127.0.0.1:4000 \
  node scripts/integration-smoke.mjs   # CI integration job mode
```

Health/ready, register → workspace → project → task → dashboard,
and tenant-isolation 404 checks. Creates throwaway `example.test`
users only.

## Load testing (`scripts/load/`)

| File | Tool | Use |
|---|---|---|
| `k6-api.js` | k6 | Primary definition: ramp 50 → 100 VUs, thresholds p95<500ms, errors<1% |
| `artillery.yml` + `artillery-processor.cjs` | Artillery | Alternative: arrival-rate phases to 100/s, ensure thresholds |
| `node-load.mjs` | Node stdlib | Zero-dependency fallback (used for the Phase 9 local run when k6/Artillery were absent) |

```bash
k6 run scripts/load/k6-api.js
npx artillery run scripts/load/artillery.yml
node scripts/load/node-load.mjs --concurrency 50,100 --requests 2000
```

Safety: all default to localhost; `node-load.mjs` refuses remote
targets without `--allow-remote`. Staging/production load runs need
owner approval and a raised rate limit for the test identity
(otherwise you measure the limiter's 429s). Local numbers are a
regression signal, not production capacity — see
`docs/phase9-infra.md` for the Phase 9 run and its caveats.

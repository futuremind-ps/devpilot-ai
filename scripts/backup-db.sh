#!/usr/bin/env bash
# DevPilot AI — PostgreSQL backup via pg_dump.
#
# Creates a timestamped, compressed custom-format dump plus a SHA-256
# checksum sidecar and a JSON manifest, e.g.:
#   backups/devpilot-20270101-030000.dump
#   backups/devpilot-20270101-030000.dump.sha256
#   backups/devpilot-20270101-030000.dump.manifest.json
# With --encrypt the published file is devpilot-....dump.enc
# (AES-256-CBC, PBKDF2; see below) and the checksum/manifest describe
# the encrypted file. Restore with scripts/restore-db.sh.
#
# Usage:
#   DATABASE_URL=postgresql://user:pass@host:5432/dbname \
#     scripts/backup-db.sh [--output-dir DIR] [--retention-days N]
#                          [--retention-count N] [--encrypt]
#
# Environment:
#   DATABASE_URL   (required) source database. Passed to pg_dump via
#                  the environment, never printed by this script.
#                  Use a dedicated backup role with read access where
#                  possible; do not put the URL on the command line
#                  (it would be visible in the process list).
#   BACKUP_DIR     default output directory (default: ./backups)
#   BACKUP_PREFIX  file name prefix (default: devpilot)
#   BACKUP_ENCRYPT "1" = same as --encrypt
#   BACKUP_PASSPHRASE       encryption passphrase (env only, never argv)
#   BACKUP_PASSPHRASE_FILE  file whose first line is the passphrase
#                  (preferred for cron: root-only file, mode 600).
#                  Losing the passphrase = losing the backup; store it
#                  in the secret manager, separately from the backups.
#
# Options:
#   --output-dir DIR     where to write the dump (created if needed)
#   --retention-days N   after a successful backup, delete dumps
#                        (plain or .enc, with sidecars+manifest) in
#                        the output dir older than N days.
#   --retention-count N  after a successful backup, keep only the
#                        newest N dumps (N >= 1). Combines with
#                        --retention-days (both rules apply).
#                        Default: keep everything. Only files matching
#                        "<prefix>-*.dump[.enc]" are ever removed.
#   --encrypt            encrypt with openssl AES-256-CBC + PBKDF2
#                        (200k iterations, random salt). Requires
#                        BACKUP_PASSPHRASE or BACKUP_PASSPHRASE_FILE.
#                        Symmetric passphrase encryption is the
#                        dependency-free option; age/gpg recipient
#                        encryption is preferable where available.
#   --passphrase-file F  same as BACKUP_PASSPHRASE_FILE
#   -h, --help           show this help
#
# Requirements: pg_dump (PostgreSQL client tools, major version >=
# the server's major version — pg_dump refuses newer servers) and
# sha256sum (or shasum on macOS). pg_restore is used opportunistically
# to verify the dump is readable, if present. openssl is required
# only for --encrypt. flock (util-linux) is used if present to stop
# two backups writing the same directory concurrently.
#
# Cron example (daily 03:00, encrypted, keep 14 days / at most 30;
# secrets in root-only env files, never in the crontab itself):
#   0 3 * * *  cd /opt/devpilot-ai && set -a && . /etc/devpilot/backup.env && set +a && scripts/backup-db.sh --output-dir /var/backups/devpilot --encrypt --retention-days 14 --retention-count 30 >> /var/log/devpilot-backup.log 2>&1
#
# A backup that has never been restore-tested is a hope, not a backup:
# rehearse scripts/restore-db.sh (and --verify-only) against a
# throwaway database after setting this up, and periodically after.

set -euo pipefail
umask 077

OUTPUT_DIR="${BACKUP_DIR:-./backups}"
PREFIX="${BACKUP_PREFIX:-devpilot}"
RETENTION_DAYS=""
RETENTION_COUNT=""
ENCRYPT=0
[ "${BACKUP_ENCRYPT:-0}" = "1" ] && ENCRYPT=1
PASSPHRASE_FILE="${BACKUP_PASSPHRASE_FILE:-}"

usage() { awk 'NR==1{next} /^set -euo/{exit} /^#/{sub(/^# ?/,""); print}' "$0"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --output-dir)
      [ $# -ge 2 ] || { echo "error: --output-dir needs a value" >&2; exit 2; }
      OUTPUT_DIR="$2"; shift 2 ;;
    --retention-days)
      [ $# -ge 2 ] || { echo "error: --retention-days needs a value" >&2; exit 2; }
      RETENTION_DAYS="$2"; shift 2 ;;
    --retention-count)
      [ $# -ge 2 ] || { echo "error: --retention-count needs a value" >&2; exit 2; }
      RETENTION_COUNT="$2"; shift 2 ;;
    --encrypt) ENCRYPT=1; shift ;;
    --passphrase-file)
      [ $# -ge 2 ] || { echo "error: --passphrase-file needs a value" >&2; exit 2; }
      PASSPHRASE_FILE="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "error: unknown argument: $1 (see --help)" >&2; exit 2 ;;
  esac
done

if [ -n "$RETENTION_DAYS" ]; then
  case "$RETENTION_DAYS" in
    *[!0-9]*|"") echo "error: --retention-days must be a non-negative integer" >&2; exit 2 ;;
  esac
fi
if [ -n "$RETENTION_COUNT" ]; then
  case "$RETENTION_COUNT" in
    *[!0-9]*|"") echo "error: --retention-count must be a positive integer" >&2; exit 2 ;;
  esac
  if [ "$RETENTION_COUNT" -lt 1 ]; then
    echo "error: --retention-count must be >= 1 (refusing to delete the backup just taken)" >&2
    exit 2
  fi
fi
case "$PREFIX" in
  *[!A-Za-z0-9._-]*|"") echo "error: BACKUP_PREFIX may contain only letters, digits, dot, underscore, hyphen" >&2; exit 2 ;;
esac

if [ -z "${DATABASE_URL:-}" ]; then
  echo "error: DATABASE_URL is not set (source database connection string)." >&2
  echo "       Example: DATABASE_URL=postgresql://user:pass@host:5432/dbname $0" >&2
  exit 2
fi

if ! command -v pg_dump >/dev/null 2>&1; then
  echo "error: pg_dump not found in PATH." >&2
  echo "       Install the PostgreSQL client tools (major version >= server):" >&2
  echo "         Debian/Ubuntu: apt-get install postgresql-client" >&2
  echo "         macOS:         brew install libpq  (then add its bin/ to PATH)" >&2
  echo "       Or run this script inside the postgres container / a host that has them." >&2
  exit 1
fi

# Resolve the openssl passphrase source without ever putting the
# passphrase itself on a command line (visible in the process list).
OPENSSL_PASS_ARG=""
if [ "$ENCRYPT" -eq 1 ]; then
  if ! command -v openssl >/dev/null 2>&1; then
    echo "error: --encrypt needs openssl in PATH" >&2; exit 1
  fi
  if [ -n "$PASSPHRASE_FILE" ]; then
    if [ ! -r "$PASSPHRASE_FILE" ]; then
      echo "error: passphrase file not readable: $PASSPHRASE_FILE" >&2; exit 2
    fi
    OPENSSL_PASS_ARG="file:$PASSPHRASE_FILE"
  elif [ -n "${BACKUP_PASSPHRASE:-}" ]; then
    OPENSSL_PASS_ARG="env:BACKUP_PASSPHRASE"
  else
    echo "error: --encrypt needs BACKUP_PASSPHRASE or BACKUP_PASSPHRASE_FILE/--passphrase-file" >&2
    exit 2
  fi
fi

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    echo "error: neither sha256sum nor shasum found in PATH" >&2
    return 1
  fi
}

mkdir -p "$OUTPUT_DIR"

# One backup at a time per output directory (cron overlap guard).
if command -v flock >/dev/null 2>&1; then
  exec 9>"$OUTPUT_DIR/.backup.lock"
  if ! flock -n 9; then
    echo "error: another backup is already running for $OUTPUT_DIR" >&2
    exit 1
  fi
fi

TIMESTAMP="$(date -u +%Y%m%d-%H%M%S)"
PLAIN_FILE="$OUTPUT_DIR/${PREFIX}-${TIMESTAMP}.dump"
if [ "$ENCRYPT" -eq 1 ]; then
  DUMP_FILE="${PLAIN_FILE}.enc"
else
  DUMP_FILE="$PLAIN_FILE"
fi
TMP_FILE="${PLAIN_FILE}.partial"
TMP_ENC="${DUMP_FILE}.partial"

# Never leave a half-written dump behind looking like a real backup.
cleanup_partial() { rm -f "$TMP_FILE" "$TMP_ENC"; }
trap cleanup_partial EXIT

PG_DUMP_VERSION="$(pg_dump --version)"
echo "pg_dump: $PG_DUMP_VERSION"
echo "Backing up to $DUMP_FILE ..."

# Custom format (-Fc) is compressed and restorable selectively with
# pg_restore. --no-owner/--no-privileges make the dump restorable
# under a different role (staging, disaster recovery).
pg_dump \
  --format=custom \
  --compress=6 \
  --no-owner \
  --no-privileges \
  --file="$TMP_FILE" \
  "$DATABASE_URL"
chmod 600 "$TMP_FILE"

# Cheap integrity check before publishing: the archive table of
# contents must list.
if command -v pg_restore >/dev/null 2>&1; then
  ENTRIES="$(pg_restore --list "$TMP_FILE" | grep -cv '^;' || true)"
  echo "pg_restore --list OK: ${ENTRIES} archive entries"
else
  echo "note: pg_restore not found; skipped archive listing check" >&2
fi

PLAINTEXT_SHA256="$(sha256_of "$TMP_FILE")"

if [ "$ENCRYPT" -eq 1 ]; then
  openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt \
    -in "$TMP_FILE" -out "$TMP_ENC" -pass "$OPENSSL_PASS_ARG"
  chmod 600 "$TMP_ENC"
  # Verify the ciphertext decrypts back to the exact plaintext hash
  # before deleting the plaintext — a typo'd passphrase source must
  # not silently produce an unrestorable backup.
  DECRYPTED_SHA256="$(openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 \
    -in "$TMP_ENC" -pass "$OPENSSL_PASS_ARG" | \
    { if command -v sha256sum >/dev/null 2>&1; then sha256sum; else shasum -a 256; fi; } | awk '{print $1}')"
  if [ "$DECRYPTED_SHA256" != "$PLAINTEXT_SHA256" ]; then
    echo "error: encryption roundtrip check failed; backup NOT published" >&2
    exit 1
  fi
  echo "Encryption roundtrip check OK (AES-256-CBC/PBKDF2)"
  rm -f "$TMP_FILE"
  mv "$TMP_ENC" "$DUMP_FILE"
else
  mv "$TMP_FILE" "$DUMP_FILE"
fi
trap - EXIT
chmod 600 "$DUMP_FILE"

CHECKSUM="$(sha256_of "$DUMP_FILE")"
printf '%s  %s\n' "$CHECKSUM" "$(basename "$DUMP_FILE")" > "${DUMP_FILE}.sha256"
chmod 600 "${DUMP_FILE}.sha256"

SIZE_BYTES="$(wc -c < "$DUMP_FILE" | tr -d ' ')"
# Manifest: operational metadata only — no connection string, no
# passphrase, nothing secret. plaintextSha256 lets restore verify the
# decrypted dump even though the sidecar covers the ciphertext.
cat > "${DUMP_FILE}.manifest.json" <<EOF
{
  "tool": "scripts/backup-db.sh",
  "createdAtUtc": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "file": "$(basename "$DUMP_FILE")",
  "format": "pg_dump custom (-Fc -Z6, --no-owner --no-privileges)",
  "encrypted": $([ "$ENCRYPT" -eq 1 ] && echo true || echo false),
  "encryption": $([ "$ENCRYPT" -eq 1 ] && echo '"openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt"' || echo null),
  "sizeBytes": $SIZE_BYTES,
  "sha256": "$CHECKSUM",
  "plaintextSha256": "$PLAINTEXT_SHA256",
  "pgDumpVersion": "$PG_DUMP_VERSION"
}
EOF
chmod 600 "${DUMP_FILE}.manifest.json"

echo "Backup written: $DUMP_FILE (${SIZE_BYTES} bytes)"
echo "SHA-256: $CHECKSUM"

remove_backup() {
  rm -f "$1" "$1.sha256" "$1.manifest.json"
  echo "  removed $1"
}

if [ -n "$RETENTION_DAYS" ]; then
  echo "Retention: removing ${PREFIX}-*.dump[.enc] older than ${RETENTION_DAYS} day(s) in $OUTPUT_DIR"
  # -mtime +N = modified more than N*24h ago. Only our own naming
  # pattern is touched; sidecars/manifest go with their dump.
  find "$OUTPUT_DIR" -maxdepth 1 -type f \
       \( -name "${PREFIX}-*.dump" -o -name "${PREFIX}-*.dump.enc" \) \
       -mtime +"$RETENTION_DAYS" -print | while IFS= read -r old; do
    remove_backup "$old"
  done
fi

if [ -n "$RETENTION_COUNT" ]; then
  echo "Retention: keeping newest ${RETENTION_COUNT} dump(s) in $OUTPUT_DIR"
  # File names embed a UTC timestamp, so reverse lexical sort is
  # newest-first for a fixed prefix.
  find "$OUTPUT_DIR" -maxdepth 1 -type f \
       \( -name "${PREFIX}-*.dump" -o -name "${PREFIX}-*.dump.enc" \) \
       -print | sort -r | tail -n "+$((RETENTION_COUNT + 1))" | \
  while IFS= read -r old; do
    remove_backup "$old"
  done
fi

echo "Done. Copy this backup off-host (object storage / another"
echo "machine) — a backup on the same disk as the database is not"
echo "protection against losing the host."

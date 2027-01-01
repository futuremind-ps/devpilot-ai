#!/usr/bin/env bash
# DevPilot AI — PostgreSQL restore from a scripts/backup-db.sh dump.
#
# ⚠️ DESTRUCTIVE: restoring replaces objects in the target database
# (pg_restore --clean drops existing objects first). This script
# refuses to run without --force plus an explicit confirmation.
# Use --verify-only for a non-destructive integrity check.
#
# Usage:
#   TARGET_DATABASE_URL=postgresql://user:pass@host:5432/dbname \
#     scripts/restore-db.sh [--force] [--yes] BACKUP_FILE
#   scripts/restore-db.sh --verify-only BACKUP_FILE   # no DB touched
#
# Environment:
#   TARGET_DATABASE_URL  target database (preferred, explicit).
#   DATABASE_URL         used only if TARGET_DATABASE_URL is unset.
#                        The connection string is never printed in
#                        full (password is masked in all output).
#   BACKUP_PASSPHRASE / BACKUP_PASSPHRASE_FILE
#                        decryption passphrase for .dump.enc files
#                        (env/file only, never argv).
#
# Arguments / options:
#   BACKUP_FILE   .dump (custom format, from backup-db.sh),
#                 .dump.enc (openssl AES-256-CBC/PBKDF2 encrypted
#                 custom format), .sql.gz, or .sql (plain format)
#   --force       REQUIRED for restore. Without it the script only
#                 reports what would happen and exits non-zero.
#   --yes         skip the interactive "type RESTORE" confirmation
#                 (for automation / restore rehearsals). Required
#                 when stdin is not a terminal.
#   --verify-only verify checksum (+ decrypt + plaintext hash from
#                 the manifest + pg_restore --list when available)
#                 and exit; no target database needed, nothing is
#                 restored. Run this on every backup copy that
#                 arrives off-host, before trusting it.
#   --require-checksum
#                 fail if the .sha256 sidecar is missing (default:
#                 warn and continue). Recommended in automation.
#   --passphrase-file F
#                 same as BACKUP_PASSPHRASE_FILE
#   -h, --help    show this help
#
# The target database must already exist (createdb / CREATE DATABASE);
# this script restores into it, it does not create it. If a
# "<BACKUP_FILE>.sha256" sidecar exists it is verified first and a
# mismatch aborts. If a "<BACKUP_FILE>.manifest.json" exists, the
# decrypted plaintext SHA-256 is verified against it.
#
# Requirements: pg_restore for .dump/.dump.enc files, psql for
# .sql/.sql.gz (PostgreSQL client tools, major version >= the
# server's), openssl for .dump.enc.

set -euo pipefail
umask 077

FORCE=0
ASSUME_YES=0
VERIFY_ONLY=0
REQUIRE_CHECKSUM=0
BACKUP_FILE=""
PASSPHRASE_FILE="${BACKUP_PASSPHRASE_FILE:-}"

usage() { awk 'NR==1{next} /^set -euo/{exit} /^#/{sub(/^# ?/,""); print}' "$0"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --force) FORCE=1; shift ;;
    --yes) ASSUME_YES=1; shift ;;
    --verify-only) VERIFY_ONLY=1; shift ;;
    --require-checksum) REQUIRE_CHECKSUM=1; shift ;;
    --passphrase-file)
      [ $# -ge 2 ] || { echo "error: --passphrase-file needs a value" >&2; exit 2; }
      PASSPHRASE_FILE="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    -*) echo "error: unknown option: $1 (see --help)" >&2; exit 2 ;;
    *)
      if [ -n "$BACKUP_FILE" ]; then
        echo "error: exactly one BACKUP_FILE may be given" >&2; exit 2
      fi
      BACKUP_FILE="$1"; shift ;;
  esac
done

if [ -z "$BACKUP_FILE" ]; then
  echo "error: no BACKUP_FILE given (see --help)" >&2
  exit 2
fi
if [ ! -f "$BACKUP_FILE" ]; then
  echo "error: backup file not found: $BACKUP_FILE" >&2
  exit 2
fi

TARGET_URL="${TARGET_DATABASE_URL:-${DATABASE_URL:-}}"
if [ "$VERIFY_ONLY" -ne 1 ] && [ -z "$TARGET_URL" ]; then
  echo "error: TARGET_DATABASE_URL (or DATABASE_URL) is not set." >&2
  exit 2
fi

# Mask the password for display: scheme://user:***@host/db
mask_url() {
  printf '%s' "$1" | sed -E 's#(://[^:/@]+):[^@]*@#\1:***@#'
}

case "$BACKUP_FILE" in
  *.dump.enc) FORMAT="encrypted-custom" ;;
  *.dump) FORMAT="custom" ;;
  *.sql.gz) FORMAT="plain-gzip" ;;
  *.sql) FORMAT="plain" ;;
  *)
    echo "error: unrecognised backup format: $BACKUP_FILE" >&2
    echo "       Expected .dump, .dump.enc, .sql.gz, or .sql" >&2
    exit 2 ;;
esac

echo "Backup file : $BACKUP_FILE (format: $FORMAT)"
if [ "$VERIFY_ONLY" -eq 1 ]; then
  echo "Mode        : verify-only (no database will be touched)"
else
  echo "Target      : $(mask_url "$TARGET_URL")"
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

# --- checksum verification (before anything destructive) -------------
if [ -f "${BACKUP_FILE}.sha256" ]; then
  EXPECTED="$(awk '{print $1}' "${BACKUP_FILE}.sha256")"
  ACTUAL="$(sha256_of "$BACKUP_FILE")"
  if [ "$EXPECTED" != "$ACTUAL" ]; then
    echo "error: checksum mismatch — backup is corrupted or was modified." >&2
    echo "       expected: $EXPECTED" >&2
    echo "       actual  : $ACTUAL" >&2
    exit 1
  fi
  echo "Checksum    : OK (sha256 verified)"
elif [ "$REQUIRE_CHECKSUM" -eq 1 ]; then
  echo "error: --require-checksum given but no ${BACKUP_FILE}.sha256 sidecar" >&2
  exit 1
else
  echo "Checksum    : WARNING — no ${BACKUP_FILE}.sha256 sidecar; integrity unverified" >&2
fi

# --- decryption (encrypted backups) -----------------------------------
# Plaintext lives in a private temp file (umask 077) and is removed on
# exit, success or failure.
RESTORE_FILE="$BACKUP_FILE"
DECRYPTED_TMP=""
cleanup_decrypted() { [ -n "$DECRYPTED_TMP" ] && rm -f "$DECRYPTED_TMP"; }
trap cleanup_decrypted EXIT

if [ "$FORMAT" = "encrypted-custom" ]; then
  if ! command -v openssl >/dev/null 2>&1; then
    echo "error: openssl not found in PATH (needed to decrypt .dump.enc)" >&2
    exit 1
  fi
  if [ -n "$PASSPHRASE_FILE" ]; then
    [ -r "$PASSPHRASE_FILE" ] || { echo "error: passphrase file not readable: $PASSPHRASE_FILE" >&2; exit 2; }
    OPENSSL_PASS_ARG="file:$PASSPHRASE_FILE"
  elif [ -n "${BACKUP_PASSPHRASE:-}" ]; then
    OPENSSL_PASS_ARG="env:BACKUP_PASSPHRASE"
  else
    echo "error: encrypted backup needs BACKUP_PASSPHRASE or BACKUP_PASSPHRASE_FILE/--passphrase-file" >&2
    exit 2
  fi
  DECRYPTED_TMP="$(mktemp "${TMPDIR:-/tmp}/devpilot-restore.XXXXXX.dump")"
  if ! openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 \
      -in "$BACKUP_FILE" -out "$DECRYPTED_TMP" -pass "$OPENSSL_PASS_ARG" 2>/dev/null; then
    echo "error: decryption failed (wrong passphrase or corrupted file)" >&2
    exit 1
  fi
  chmod 600 "$DECRYPTED_TMP"
  RESTORE_FILE="$DECRYPTED_TMP"
  echo "Decryption  : OK (AES-256-CBC/PBKDF2)"
  FORMAT="custom"
fi

# --- manifest plaintext-hash verification -----------------------------
if [ -f "${BACKUP_FILE}.manifest.json" ]; then
  MANIFEST_PLAIN_SHA="$(sed -n 's/.*"plaintextSha256"[[:space:]]*:[[:space:]]*"\([0-9a-f]*\)".*/\1/p' \
    "${BACKUP_FILE}.manifest.json" | head -n 1)"
  if [ -n "$MANIFEST_PLAIN_SHA" ]; then
    ACTUAL_PLAIN_SHA="$(sha256_of "$RESTORE_FILE")"
    if [ "$MANIFEST_PLAIN_SHA" != "$ACTUAL_PLAIN_SHA" ]; then
      echo "error: plaintext checksum mismatch vs manifest — refusing." >&2
      echo "       manifest: $MANIFEST_PLAIN_SHA" >&2
      echo "       actual  : $ACTUAL_PLAIN_SHA" >&2
      exit 1
    fi
    echo "Manifest    : OK (plaintext sha256 verified)"
  fi
fi

# --- verify-only exit ---------------------------------------------------
if [ "$VERIFY_ONLY" -eq 1 ]; then
  if [ "$FORMAT" = "custom" ]; then
    if command -v pg_restore >/dev/null 2>&1; then
      ENTRIES="$(pg_restore --list "$RESTORE_FILE" | grep -cv '^;' || true)"
      echo "Archive     : OK (pg_restore --list, ${ENTRIES} entries)"
    else
      echo "Archive     : NOT checked (pg_restore not in PATH) — checksum/decrypt only" >&2
    fi
  fi
  echo "Verify-only : backup is intact. Nothing was restored."
  exit 0
fi

# --- explicit confirmation gate --------------------------------------
if [ "$FORCE" -ne 1 ]; then
  echo "" >&2
  echo "Refusing to restore without --force." >&2
  echo "This would DROP and recreate objects in the target database above." >&2
  echo "Re-run with --force (and --yes for non-interactive use) if that" >&2
  echo "is really what you intend. Nothing was changed." >&2
  exit 2
fi

if [ "$ASSUME_YES" -ne 1 ]; then
  if [ ! -t 0 ]; then
    echo "error: stdin is not a terminal; pass --yes to confirm non-interactively." >&2
    exit 2
  fi
  printf 'Type RESTORE to overwrite the target database: '
  read -r CONFIRMATION
  if [ "$CONFIRMATION" != "RESTORE" ]; then
    echo "Aborted. Nothing was changed." >&2
    exit 2
  fi
fi

# --- tool checks ------------------------------------------------------
case "$FORMAT" in
  custom)
    if ! command -v pg_restore >/dev/null 2>&1; then
      echo "error: pg_restore not found in PATH (install PostgreSQL client tools," >&2
      echo "       major version >= server: apt-get install postgresql-client)." >&2
      exit 1
    fi
    echo "pg_restore: $(pg_restore --version)"
    ;;
  plain|plain-gzip)
    if ! command -v psql >/dev/null 2>&1; then
      echo "error: psql not found in PATH (install PostgreSQL client tools," >&2
      echo "       major version >= server: apt-get install postgresql-client)." >&2
      exit 1
    fi
    echo "psql: $(psql --version)"
    ;;
esac

# --- restore ----------------------------------------------------------
echo "Restoring ... (existing objects in the target will be dropped)"
case "$FORMAT" in
  custom)
    pg_restore \
      --dbname="$TARGET_URL" \
      --clean \
      --if-exists \
      --no-owner \
      --no-privileges \
      --exit-on-error \
      "$RESTORE_FILE"
    ;;
  plain)
    psql --set ON_ERROR_STOP=1 --single-transaction \
         --dbname="$TARGET_URL" --file="$RESTORE_FILE"
    ;;
  plain-gzip)
    if command -v gzip >/dev/null 2>&1; then
      gzip -dc "$RESTORE_FILE" | psql --set ON_ERROR_STOP=1 \
        --single-transaction --dbname="$TARGET_URL"
    else
      echo "error: gzip not found in PATH" >&2
      exit 1
    fi
    ;;
esac

echo "Restore complete into $(mask_url "$TARGET_URL")"
echo "Next: run Prisma migrations if the dump predates the current"
echo "schema (prisma migrate deploy), then smoke-test the API health"
echo "endpoint and a login before reopening traffic."

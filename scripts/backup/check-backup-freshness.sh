#!/usr/bin/env bash
set -euo pipefail
umask 077

# Verify that the latest Laundry backup exists, is fresh, contains both DB dump
# and evidence archive, and passes SHA256SUMS verification.

BACKUP_ROOT="${BACKUP_ROOT:-/var/backups/laundry}"
MAX_BACKUP_AGE_HOURS="${MAX_BACKUP_AGE_HOURS:-26}"
ALERT_CMD="${ALERT_CMD:-}"

fail_alert() {
  local msg="$1"
  echo "ERROR: ${msg}" >&2
  if [[ -n "$ALERT_CMD" ]]; then
    ALERT_MESSAGE="$msg" bash -lc "$ALERT_CMD" || true
  fi
  exit 1
}

if [[ ! -d "$BACKUP_ROOT" ]]; then
  fail_alert "backup root missing: ${BACKUP_ROOT}"
fi

LATEST_DIR=""
LATEST_MTIME=0
while IFS= read -r dir; do
  [[ -z "$dir" ]] && continue
  if stat -c %Y "$dir" >/dev/null 2>&1; then
    mtime="$(stat -c %Y "$dir")"
  else
    mtime="$(stat -f %m "$dir")"
  fi
  if [[ "$mtime" -ge "$LATEST_MTIME" ]]; then
    LATEST_MTIME="$mtime"
    LATEST_DIR="$dir"
  fi
done < <(find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d ! -name '.*')

if [[ -z "$LATEST_DIR" ]]; then
  fail_alert "no backup directories found under ${BACKUP_ROOT}"
fi

for required in db.dump evidence.tar.gz metadata.json SHA256SUMS; do
  if [[ ! -s "${LATEST_DIR}/${required}" ]]; then
    fail_alert "missing or empty ${required} in ${LATEST_DIR}"
  fi
done

if ! (cd "$LATEST_DIR" && sha256sum -c SHA256SUMS >/dev/null); then
  fail_alert "SHA256SUMS verification failed in ${LATEST_DIR}"
fi

NOW_EPOCH="$(date -u +%s)"
AGE_SECONDS="$((NOW_EPOCH - LATEST_MTIME))"
MAX_AGE_SECONDS="$((MAX_BACKUP_AGE_HOURS * 3600))"

if [[ "$AGE_SECONDS" -gt "$MAX_AGE_SECONDS" ]]; then
  AGE_HOURS="$((AGE_SECONDS / 3600))"
  fail_alert "latest backup ${LATEST_DIR} is stale (${AGE_HOURS}h > ${MAX_BACKUP_AGE_HOURS}h)"
fi

echo "BACKUP_FRESHNESS_OK latest=${LATEST_DIR} ageSeconds=${AGE_SECONDS} maxAgeHours=${MAX_BACKUP_AGE_HOURS}"

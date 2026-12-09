#!/usr/bin/env bash
set -euo pipefail
umask 077

# Capture a quiescent point-in-time snapshot BEFORE future schema migrations.
# Stops api and worker first so no writes occur between pg_dump and evidence archival.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_FILE="${COMPOSE_FILE:-infra/docker-compose.yml}"
COMPOSE_PROJECT="${COMPOSE_PROJECT:-}"
BACKUP_ROOT="${BACKUP_ROOT:-/var/backups/laundry}"

compose_cmd() {
  local args=(-f "$COMPOSE_FILE")
  if [[ -n "$COMPOSE_PROJECT" ]]; then
    args+=(-p "$COMPOSE_PROJECT")
  fi
  docker compose "${args[@]}" "$@"
}

echo "Stopping api and worker for quiescent pre-migration snapshot..."
compose_cmd stop api worker

SNAPSHOT_LABEL="pre-migration-$(date -u +%Y%m%dT%H%M%SZ)"
export BACKUP_LABEL="$SNAPSHOT_LABEL"
export BACKUP_ROOT
export COMPOSE_FILE
export COMPOSE_PROJECT

"${SCRIPT_DIR}/backup-laundry.sh"

SNAPSHOT_DIR="${BACKUP_ROOT}/${SNAPSHOT_LABEL}"
if [[ ! -d "$SNAPSHOT_DIR" ]]; then
  echo "ERROR: expected snapshot directory missing: ${SNAPSHOT_DIR}" >&2
  exit 1
fi

echo "Verifying snapshot SHA256SUMS at ${SNAPSHOT_DIR}..."
(
  cd "$SNAPSHOT_DIR"
  sha256sum -c SHA256SUMS
)

echo "PRE_MIGRATION_SNAPSHOT_OK path=${SNAPSHOT_DIR} (api and worker remain stopped; run migrate and up -d when ready)"

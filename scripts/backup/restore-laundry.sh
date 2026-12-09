#!/usr/bin/env bash
set -euo pipefail
umask 077

# Restore Laundry PostgreSQL database and evidence storage bytes from a verified backup directory.
# Verifies SHA256SUMS BEFORE mutating any target database or storage directory.
# Zero secrets are ever passed in CLI argv or written to logs.

BACKUP_DIR="${1:-${BACKUP_DIR:-}}"
COMPOSE_FILE="${COMPOSE_FILE:-}"
COMPOSE_PROJECT="${COMPOSE_PROJECT:-}"
POSTGRES_DB="${POSTGRES_DB:-${PGDATABASE:-laundry}}"
POSTGRES_USER="${POSTGRES_USER:-${PGUSER:-laundry}}"
TARGET_DATABASE_URL="${TARGET_DATABASE_URL:-}"
TARGET_EVIDENCE_DIR="${TARGET_EVIDENCE_DIR:-}"
EVIDENCE_VOLUME="${EVIDENCE_VOLUME:-${LAUNDRY_EVIDENCE_VOLUME:-}}"
HEALTHCHECK_URL="${HEALTHCHECK_URL:-}"

PG_ENV_FILE=""

compose_cmd() {
  local args=(-f "$COMPOSE_FILE")
  if [[ -n "$COMPOSE_PROJECT" ]]; then
    args+=(-p "$COMPOSE_PROJECT")
  fi
  docker compose "${args[@]}" "$@"
}

cleanup() {
  if [[ -n "$PG_ENV_FILE" && -f "$PG_ENV_FILE" ]]; then
    rm -f "$PG_ENV_FILE"
  fi
}

trap cleanup EXIT

parse_database_url_into_env() {
  local raw_url="$1"
  local parsed=""
  if command -v node >/dev/null 2>&1; then
    parsed="$(LAUNDRY_RAW_DB_URL="$raw_url" node -e '
      const u = new URL(process.env.LAUNDRY_RAW_DB_URL);
      const db = u.pathname.replace(/^\//, "");
      console.log([
        u.hostname || "127.0.0.1",
        u.port || "5432",
        decodeURIComponent(u.username || ""),
        decodeURIComponent(u.password || ""),
        db
      ].join("\t"));
    ')"
  elif command -v python3 >/dev/null 2>&1; then
    parsed="$(LAUNDRY_RAW_DB_URL="$raw_url" python3 -c '
import os
from urllib.parse import urlparse, unquote
u = urlparse(os.environ["LAUNDRY_RAW_DB_URL"])
print("\t".join([
    u.hostname or "127.0.0.1",
    str(u.port or 5432),
    unquote(u.username or ""),
    unquote(u.password or ""),
    u.path.lstrip("/")
]))
')"
  else
    echo "ERROR: TARGET_DATABASE_URL provided and neither node nor python3 is available" >&2
    return 1
  fi
  IFS=$'\t' read -r parsed_host parsed_port parsed_user parsed_pass parsed_db <<< "$parsed"
  export PGHOST="$parsed_host"
  export PGPORT="$parsed_port"
  if [[ -n "$parsed_user" ]]; then
    export PGUSER="$parsed_user"
    POSTGRES_USER="$parsed_user"
  fi
  if [[ -n "$parsed_pass" ]]; then
    export PGPASSWORD="$parsed_pass"
  fi
  if [[ -n "$parsed_db" ]]; then
    export PGDATABASE="$parsed_db"
    POSTGRES_DB="$parsed_db"
  fi
}

make_pg_env_file() {
  local base_dir="$1"
  PG_ENV_FILE="$(mktemp "${base_dir}/.pg-restore-env.XXXXXX")"
  chmod 0600 "$PG_ENV_FILE"
  if [[ -n "${PGPASSWORD:-}" ]]; then
    printf 'PGPASSWORD=%s\n' "$PGPASSWORD" > "$PG_ENV_FILE"
  else
    : > "$PG_ENV_FILE"
  fi
}

probe_http_ready() {
  local url="$1"
  local attempts=30
  local i
  for i in $(seq 1 "$attempts"); do
    if command -v curl >/dev/null 2>&1; then
      if curl -fsS "$url" >/dev/null 2>&1; then
        return 0
      fi
    elif command -v node >/dev/null 2>&1; then
      if LAUNDRY_HEALTH_URL="$url" node -e 'fetch(process.env.LAUNDRY_HEALTH_URL).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))' >/dev/null 2>&1; then
        return 0
      fi
    else
      echo "ERROR: neither curl nor node available to probe ${url}" >&2
      return 1
    fi
    sleep 1
  done
  echo "ERROR: readiness probe failed for ${url}" >&2
  return 1
}

if [[ -z "$BACKUP_DIR" || ! -d "$BACKUP_DIR" ]]; then
  echo "Usage: $0 <backup_dir> (or set BACKUP_DIR)" >&2
  exit 1
fi

for required in SHA256SUMS db.dump evidence.tar.gz metadata.json; do
  if [[ ! -f "${BACKUP_DIR}/${required}" ]]; then
    echo "ERROR: missing required backup file ${BACKUP_DIR}/${required}" >&2
    exit 1
  fi
done

# Step 1: Verify integrity BEFORE mutating anything.
(
  cd "$BACKUP_DIR"
  sha256sum -c SHA256SUMS
)

START_EPOCH="$(date -u +%s)"

if [[ -n "$COMPOSE_FILE" ]]; then
  # Compose mode: stop api & worker BEFORE restore (fail closed if writers cannot be stopped).
  compose_cmd stop api worker
  compose_cmd up -d db

  DB_CONTAINER="$(compose_cmd ps -q db)"
  if [[ -z "$DB_CONTAINER" ]]; then
    echo "ERROR: could not resolve db container from ${COMPOSE_FILE}" >&2
    exit 1
  fi

  # Wait until PostgreSQL is accepting connections.
  for _ in $(seq 1 30); do
    if docker exec "$DB_CONTAINER" pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB" >/dev/null 2>&1; then
      break
    fi
    sleep 1
  done

  make_pg_env_file "${TMPDIR:-/tmp}"
  docker exec -i --env-file "$PG_ENV_FILE" "$DB_CONTAINER" \
    pg_restore --clean --if-exists --no-owner --no-privileges --single-transaction --exit-on-error \
      -U "$POSTGRES_USER" -d "$POSTGRES_DB" < "${BACKUP_DIR}/db.dump"

  # Restore evidence tarball into evidence_data volume and enforce 1000:1000 ownership.
  if [[ -n "$EVIDENCE_VOLUME" ]]; then
    docker run --rm -i -v "${EVIDENCE_VOLUME}:/app/.evidence-storage" alpine:3.20 \
      sh -eu -c 'mkdir -p /app/.evidence-storage && find /app/.evidence-storage -mindepth 1 -delete && tar -xzf - -C /app/.evidence-storage && chown -R 1000:1000 /app/.evidence-storage' \
      < "${BACKUP_DIR}/evidence.tar.gz"
  else
    compose_cmd run --rm -T --no-deps --user 0:0 --entrypoint sh api \
      -eu -c 'mkdir -p /app/.evidence-storage && find /app/.evidence-storage -mindepth 1 -delete && tar -xzf - -C /app/.evidence-storage && chown -R 1000:1000 /app/.evidence-storage' \
      < "${BACKUP_DIR}/evidence.tar.gz"
  fi

  # Start migrate, api, worker and verify readiness.
  compose_cmd up -d migrate api worker
  if [[ -n "$HEALTHCHECK_URL" ]]; then
    probe_http_ready "$HEALTHCHECK_URL"
  else
    ready=0
    for _ in $(seq 1 30); do
      if compose_cmd exec -T api node -e "fetch('http://127.0.0.1:3000/api/v1/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
        ready=1
        break
      fi
      sleep 1
    done
    if [[ "$ready" -ne 1 ]]; then
      echo "ERROR: api readiness probe failed inside compose stack" >&2
      exit 1
    fi
  fi
else
  # Direct host/test mode.
  if [[ -n "$TARGET_DATABASE_URL" ]]; then
    parse_database_url_into_env "$TARGET_DATABASE_URL"
  fi
  if [[ -z "${PGHOST:-}" || -z "${PGDATABASE:-${POSTGRES_DB:-}}" ]]; then
    echo "ERROR: direct mode requires TARGET_DATABASE_URL or PGHOST/PGDATABASE (or COMPOSE_FILE)" >&2
    exit 1
  fi
  if [[ -z "$TARGET_EVIDENCE_DIR" ]]; then
    echo "ERROR: direct mode requires TARGET_EVIDENCE_DIR" >&2
    exit 1
  fi

  export PGUSER="$POSTGRES_USER"
  export PGDATABASE="$POSTGRES_DB"
  pg_restore --clean --if-exists --no-owner --no-privileges --single-transaction --exit-on-error \
    -d "$PGDATABASE" "${BACKUP_DIR}/db.dump"

  mkdir -p "$TARGET_EVIDENCE_DIR"
  find "$TARGET_EVIDENCE_DIR" -mindepth 1 -delete
  tar -xzf "${BACKUP_DIR}/evidence.tar.gz" -C "$TARGET_EVIDENCE_DIR"
  if [[ "$(id -u)" -eq 0 ]]; then
    chown -R 1000:1000 "$TARGET_EVIDENCE_DIR"
  fi

  if [[ -n "$HEALTHCHECK_URL" ]]; then
    probe_http_ready "$HEALTHCHECK_URL"
  fi
fi

END_EPOCH="$(date -u +%s)"
RESTORE_DURATION_SECONDS="$((END_EPOCH - START_EPOCH))"
echo "RESTORE_OK backupDir=${BACKUP_DIR} db=${POSTGRES_DB} restoreDurationSeconds=${RESTORE_DURATION_SECONDS}"

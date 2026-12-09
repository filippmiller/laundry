#!/usr/bin/env bash
set -euo pipefail
umask 077

# Backup Laundry PostgreSQL database and evidence storage bytes.
# Ordering invariant: pg_dump completes BEFORE archiving evidence bytes because
# the API writes .bin files before committing DB status='verified'.
# Zero secrets are ever passed in CLI argv or written to logs.

BACKUP_ROOT="${BACKUP_ROOT:-/var/backups/laundry}"
POSTGRES_DB="${POSTGRES_DB:-${PGDATABASE:-}}"
POSTGRES_USER="${POSTGRES_USER:-${PGUSER:-}}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"
BACKUP_LABEL="${BACKUP_LABEL:-$(date -u +%Y%m%dT%H%M%SZ)}"
LAUNDRY_DB_CONTAINER="${LAUNDRY_DB_CONTAINER:-}"
EVIDENCE_STORAGE_DIR="${EVIDENCE_STORAGE_DIR:-}"
LAUNDRY_EVIDENCE_VOLUME="${LAUNDRY_EVIDENCE_VOLUME:-}"
COMPOSE_FILE="${COMPOSE_FILE:-}"
COMPOSE_PROJECT="${COMPOSE_PROJECT:-}"
OFFHOST_SYNC_CMD="${OFFHOST_SYNC_CMD:-}"
ALERT_CMD="${ALERT_CMD:-}"
APP_BUILD_ID="${APP_BUILD_ID:-unknown}"

STAGE_DIR=""
PG_ENV_FILE=""
BACKUP_DIR=""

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
  if [[ -n "$STAGE_DIR" && -d "$STAGE_DIR" ]]; then
    rm -rf "$STAGE_DIR"
  fi
}

on_error() {
  local line="$1"
  local msg="laundry backup failed at line ${line} (label=${BACKUP_LABEL})"
  echo "ERROR: ${msg}" >&2
  if [[ -n "$ALERT_CMD" ]]; then
    ALERT_MESSAGE="$msg" bash -lc "$ALERT_CMD" || true
  fi
}

trap cleanup EXIT
trap 'on_error $LINENO' ERR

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
    echo "ERROR: DATABASE_URL provided without PGHOST/PGPASSWORD and neither node nor python3 is available" >&2
    return 1
  fi
  IFS=$'\t' read -r parsed_host parsed_port parsed_user parsed_pass parsed_db <<< "$parsed"
  export PGHOST="${PGHOST:-$parsed_host}"
  export PGPORT="${PGPORT:-$parsed_port}"
  if [[ -n "$parsed_user" ]]; then
    export PGUSER="${PGUSER:-$parsed_user}"
    POSTGRES_USER="${POSTGRES_USER:-$parsed_user}"
  fi
  if [[ -n "$parsed_pass" && -z "${PGPASSWORD:-}" ]]; then
    export PGPASSWORD="$parsed_pass"
  fi
  if [[ -n "$parsed_db" ]]; then
    export PGDATABASE="${PGDATABASE:-$parsed_db}"
    POSTGRES_DB="${POSTGRES_DB:-$parsed_db}"
  fi
}

make_pg_env_file() {
  PG_ENV_FILE="$(mktemp "${BACKUP_ROOT}/.pg-env.XXXXXX")"
  chmod 0600 "$PG_ENV_FILE"
  if [[ -n "${PGPASSWORD:-}" ]]; then
    printf 'PGPASSWORD=%s\n' "$PGPASSWORD" > "$PG_ENV_FILE"
  else
    : > "$PG_ENV_FILE"
  fi
}

mkdir -p "$BACKUP_ROOT"
chmod 0700 "$BACKUP_ROOT"

if [[ -z "$LAUNDRY_DB_CONTAINER" && -n "$COMPOSE_FILE" ]]; then
  LAUNDRY_DB_CONTAINER="$(compose_cmd ps -q db || true)"
fi

if [[ -z "$EVIDENCE_STORAGE_DIR" && -z "$LAUNDRY_EVIDENCE_VOLUME" && -n "$COMPOSE_FILE" ]]; then
  API_CID="$(compose_cmd ps -aq api | head -n 1 || true)"
  if [[ -n "$API_CID" ]]; then
    LAUNDRY_EVIDENCE_VOLUME="$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/app/.evidence-storage"}}{{.Name}}{{end}}{{end}}' "$API_CID" 2>/dev/null || true)"
  fi
fi

if [[ -z "$LAUNDRY_DB_CONTAINER" && -z "${PGHOST:-}" && -n "${DATABASE_URL:-}" ]]; then
  parse_database_url_into_env "$DATABASE_URL"
fi
POSTGRES_DB="${POSTGRES_DB:-laundry}"
POSTGRES_USER="${POSTGRES_USER:-laundry}"

if [[ -z "$EVIDENCE_STORAGE_DIR" && -z "$LAUNDRY_EVIDENCE_VOLUME" ]]; then
  echo "ERROR: set EVIDENCE_STORAGE_DIR or LAUNDRY_EVIDENCE_VOLUME (or COMPOSE_FILE with an existing api container)" >&2
  exit 1
fi

START_EPOCH="$(date -u +%s)"
STAGE_DIR="$(mktemp -d "${BACKUP_ROOT}/.stage-${BACKUP_LABEL}.XXXXXX")"
chmod 0700 "$STAGE_DIR"

# Step 1: Dump PostgreSQL BEFORE archiving evidence bytes.
DUMP_FILE="${STAGE_DIR}/db.dump"
if [[ -n "$LAUNDRY_DB_CONTAINER" ]]; then
  make_pg_env_file
  docker exec -i --env-file "$PG_ENV_FILE" "$LAUNDRY_DB_CONTAINER" \
    pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc --no-owner --no-privileges \
    > "$DUMP_FILE"
elif [[ -n "${PGHOST:-}" ]]; then
  export PGUSER="$POSTGRES_USER"
  export PGDATABASE="$POSTGRES_DB"
  pg_dump -Fc --no-owner --no-privileges -f "$DUMP_FILE"
else
  echo "ERROR: set LAUNDRY_DB_CONTAINER, COMPOSE_FILE, or PGHOST/PGDATABASE" >&2
  exit 1
fi

if [[ ! -s "$DUMP_FILE" ]]; then
  echo "ERROR: pg_dump produced an empty dump file" >&2
  exit 1
fi

# Step 2: Archive evidence bytes AFTER pg_dump completes.
EVIDENCE_TAR="${STAGE_DIR}/evidence.tar.gz"
EVIDENCE_FILE_COUNT=0
if [[ -n "$EVIDENCE_STORAGE_DIR" ]]; then
  if [[ ! -d "$EVIDENCE_STORAGE_DIR" ]]; then
    echo "ERROR: EVIDENCE_STORAGE_DIR does not exist: ${EVIDENCE_STORAGE_DIR}" >&2
    exit 1
  fi
  EVIDENCE_FILE_COUNT="$(find "$EVIDENCE_STORAGE_DIR" -type f ! -name '*.tmp' | wc -l | tr -d ' ')"
  set +e
  tar --exclude='*.tmp' -czf "$EVIDENCE_TAR" -C "$EVIDENCE_STORAGE_DIR" .
  TAR_RC=$?
  set -e
  if [[ "$TAR_RC" -eq 1 ]]; then
    echo "WARN: tar exited with code 1 (file changed while reading immutable evidence dir); continuing" >&2
  elif [[ "$TAR_RC" -ne 0 ]]; then
    echo "ERROR: tar failed with exit code ${TAR_RC}" >&2
    exit "$TAR_RC"
  fi
else
  if ! docker volume inspect "$LAUNDRY_EVIDENCE_VOLUME" >/dev/null 2>&1; then
    echo "ERROR: Docker evidence volume does not exist: ${LAUNDRY_EVIDENCE_VOLUME}" >&2
    exit 1
  fi
  EVIDENCE_FILE_COUNT="$(docker run --rm -v "${LAUNDRY_EVIDENCE_VOLUME}:/evidence:ro" alpine:3.20 \
    sh -c "find /evidence -type f ! -name '*.tmp' | wc -l" | tr -d ' ')"
  set +e
  docker run --rm -v "${LAUNDRY_EVIDENCE_VOLUME}:/evidence:ro" alpine:3.20 \
    tar --exclude='*.tmp' -czf - -C /evidence . > "$EVIDENCE_TAR"
  TAR_RC=$?
  set -e
  if [[ "$TAR_RC" -eq 1 ]]; then
    echo "WARN: docker tar exited with code 1 (file changed during read); continuing" >&2
  elif [[ "$TAR_RC" -ne 0 ]]; then
    echo "ERROR: docker tar failed with exit code ${TAR_RC}" >&2
    exit "$TAR_RC"
  fi
fi

if [[ ! -s "$EVIDENCE_TAR" ]]; then
  echo "ERROR: evidence archive is empty" >&2
  exit 1
fi

END_EPOCH="$(date -u +%s)"
DURATION_SECONDS="$((END_EPOCH - START_EPOCH))"
CREATED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

cat > "${STAGE_DIR}/metadata.json" <<EOF
{
  "createdAt": "${CREATED_AT}",
  "label": "${BACKUP_LABEL}",
  "dbName": "${POSTGRES_DB}",
  "evidenceFileCount": ${EVIDENCE_FILE_COUNT},
  "durationSeconds": ${DURATION_SECONDS},
  "appBuildId": "${APP_BUILD_ID}"
}
EOF

(
  cd "$STAGE_DIR"
  sha256sum db.dump evidence.tar.gz metadata.json > SHA256SUMS
  sha256sum -c SHA256SUMS >/dev/null
)

TARGET_DIR="${BACKUP_ROOT}/${BACKUP_LABEL}"
if [[ -e "$TARGET_DIR" ]]; then
  TARGET_DIR="${BACKUP_ROOT}/${BACKUP_LABEL}-$$"
fi
mv "$STAGE_DIR" "$TARGET_DIR"
STAGE_DIR=""
BACKUP_DIR="$TARGET_DIR"
chmod 0700 "$BACKUP_DIR"

if [[ -n "$OFFHOST_SYNC_CMD" ]]; then
  BACKUP_DIR="$BACKUP_DIR" bash -lc "$OFFHOST_SYNC_CMD"
fi

if [[ "$RETENTION_DAYS" =~ ^[0-9]+$ ]]; then
  while IFS= read -r old_dir; do
    if [[ -n "$old_dir" && "$old_dir" != "$BACKUP_DIR" ]]; then
      rm -rf "$old_dir"
    fi
  done < <(find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d ! -name '.*' ! -name 'pre-migration-*' -mtime "+${RETENTION_DAYS}")
fi

echo "BACKUP_OK dir=${BACKUP_DIR} db=${POSTGRES_DB} evidenceFiles=${EVIDENCE_FILE_COUNT} durationSeconds=${DURATION_SECONDS}"

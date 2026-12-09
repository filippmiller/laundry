# Laundry — deployment on Hetzner (laundry.filippmiller.com)

Status: **prepared, not deployed**. Deployment requires an explicit owner instruction.

## Topology
- Hetzner VPS with Docker + Compose plugin.
- **Standalone dedicated host (`infra/docker-compose.yml`)**: Caddy terminates TLS on ports `80`/`443` and serves `laundry.filippmiller.com`.
- **Shared production host (`infra/docker-compose.preview.yml`)**: **never** run base `infra/docker-compose.yml` (its Caddy binds `80`/`443` and conflicts with host Traefik `coolify-proxy`). Always use `infra/docker-compose.preview.yml`, which omits Caddy, joins the external `coolify` network with alias `laundry-api`, and routes via Traefik (`infra/traefik/laundry.yaml`).
- One PostgreSQL 16 container (`pgdata`), one `migrate` one-shot container, one `api` container (also serves the built React SPA), and one `worker` container.
- All three application services (`migrate`, `api`, `worker`) share the `x-app` anchor and a single candidate image (`LAUNDRY_IMAGE` + `APP_GIT_SHA`, `APP_GIT_TREE`, `APP_BUILD_ID`, `APP_IMAGE_DIGEST`).
- Billing/fiscal/payment adapters are stubs until Russian providers and the legal model are approved.

## Steps (owner-approved runbook)
1. DNS: A `laundry.filippmiller.com` → Hetzner host IP.
2. On host: create `/srv/laundry` (or `/opt/laundry/src` on the shared preview host), copy `infra/`, `.env.example`, and the repository.
3. Create `.env` from `.env.example` with strong `POSTGRES_PASSWORD`, `SESSION_SECRET`, and `PAYMENT_WEBHOOK_SECRET` (never commit). Ensure `EVIDENCE_STORAGE_DIR=/app/.evidence-storage` and build identity vars (`APP_GIT_SHA`, `APP_GIT_TREE`, `APP_BUILD_ID`, `APP_IMAGE_DIGEST`) are populated in CI/deploy env.
4. Build and start:
   - Dedicated host: `docker compose -f infra/docker-compose.yml up -d --build`
   - Shared host (Traefik): `docker compose --env-file .env -f infra/docker-compose.preview.yml build && docker compose --env-file .env -f infra/docker-compose.preview.yml up -d`
5. `docker compose -f infra/docker-compose.yml logs -f migrate api` — migrations must report success.
6. Verify `/api/v1/health/ready` and the SPA. Demo login and `/dev/seed` are disabled when `NODE_ENV=production` (unless `PREVIEW_MODE=enabled` on an isolated preview stack).

## Persistent Evidence Volume Cutover & Probes (Required Before First Volume Upgrade)
`api` and `worker` mount the named Docker volume `evidence_data` at `/app/.evidence-storage` (`EVIDENCE_STORAGE_DIR=/app/.evidence-storage`).

1. **Mandatory pre-cutover inventory (never trust historical receipts)**:
   - **Never** rely on a historical `evidenceAssetsCount=0` receipt as current live truth. Always inspect the live database and the running `api` container immediately before cutover:
     ```bash
     docker exec <db_container> psql -U "${POSTGRES_USER:-laundry}" -d "${POSTGRES_DB:-laundry}" -c "SELECT count(*), coalesce(sum(size_bytes),0) FROM evidence_assets WHERE deleted_at IS NULL;"
     docker exec <old_api_container> ls -la /app/.evidence-storage
     ```
2. **Pause writes and copy container-local bytes out before recreating `api`**:
   ```bash
   docker compose -f infra/docker-compose.preview.yml stop api worker
   mkdir -p /tmp/evidence-cutover
   docker cp <old_api_container>:/app/.evidence-storage/. /tmp/evidence-cutover/
   ```
3. **Populate `evidence_data` and enforce non-root ownership (`node:node` = `1000:1000`)**:
   ```bash
   docker volume create laundry-preview_evidence_data # or laundry_evidence_data for base compose
   docker run --rm -v /tmp/evidence-cutover:/src:ro -v laundry-preview_evidence_data:/dst alpine:3.20 \
     sh -eu -c 'cp -a /src/. /dst/ && chown -R 1000:1000 /dst && find /dst -maxdepth 2 -ls'
   ```
   Verify SHA-256 checksums of every copied `.bin` file against `evidence_assets.sha256` in PostgreSQL before deleting `/tmp/evidence-cutover`.
4. **Startup writability probe**:
   After `docker compose ... up -d`, verify `api` and `worker` both see `/app/.evidence-storage` writable as UID `1000` (`node`):
   ```bash
   docker compose -f infra/docker-compose.preview.yml exec -T api node -e "const fs=require('fs'),p='/app/.evidence-storage/.probe';fs.writeFileSync(p,'ok');fs.unlinkSync(p);console.log('WRITABLE_OK')"
   docker compose -f infra/docker-compose.preview.yml exec -T worker test -w /app/.evidence-storage
   ```
5. **Retention sweep status**:
   The worker's `runEvidenceRetentionSweep` currently **only tombstones database rows** (`status = 'expired'`, `deleted_at` set) and does **not** physically unlink `.bin` files yet. Mounting `evidence_data:/app/.evidence-storage` on both `api` and `worker` ensures durable API storage across container recreates and prepares for future physical purge.

## Backups, Freshness Checks & Restore Drills
Scripts live in `scripts/backup/` (strict `set -euo pipefail`, `umask 077`, UTF-8 LF, zero secrets in CLI argv or logs):

- **Daily backup (`scripts/backup/backup-laundry.sh`)**:
  - Enforces the ordering invariant: runs `pg_dump -Fc --no-owner --no-privileges` for DB `laundry` **before** archiving `EVIDENCE_STORAGE_DIR` / `evidence_data` (because the API writes `.bin` before committing `verified`).
  - Excludes `*.tmp` staging files during `tar`, handles GNU `tar` exit code `1` gracefully, writes `metadata.json` and `SHA256SUMS`, runs optional `OFFHOST_SYNC_CMD`, prunes backups older than `RETENTION_DAYS` (default `14`), and invokes `ALERT_CMD` on failure.
  ```bash
  COMPOSE_FILE=infra/docker-compose.preview.yml ./scripts/backup/backup-laundry.sh
  ```
- **Freshness & integrity verification (`scripts/backup/check-backup-freshness.sh`)**:
  - Verifies the latest backup under `BACKUP_ROOT` (`/var/backups/laundry`) is newer than `MAX_BACKUP_AGE_HOURS` (default `26`), contains both `db.dump` and `evidence.tar.gz`, and passes `sha256sum -c SHA256SUMS`.
- **Quiescent pre-migration snapshot (`scripts/backup/pre-migration-snapshot.sh`)**:
  - Stops `api` and `worker` first for a quiescent point-in-time snapshot before **future** migrations, creates `pre-migration-<UTC_TIMESTAMP>`, and verifies `SHA256SUMS`:
  ```bash
  COMPOSE_FILE=infra/docker-compose.preview.yml ./scripts/backup/pre-migration-snapshot.sh
  ```
- **Restore (`scripts/backup/restore-laundry.sh`)**:
  - Verifies `SHA256SUMS` **before** mutating any DB or storage, stops `api` & `worker`, runs `pg_restore --clean --if-exists --no-owner --no-privileges --single-transaction --exit-on-error`, extracts `evidence.tar.gz` and runs `chown -R 1000:1000 /app/.evidence-storage`, starts `migrate`, `api`, `worker`, probes `/api/v1/health/ready`, and prints `restoreDurationSeconds`.
  ```bash
  COMPOSE_FILE=infra/docker-compose.preview.yml ./scripts/backup/restore-laundry.sh /var/backups/laundry/20261209T031500Z
  ```
- **Systemd scheduling (`infra/systemd/`)**:
  Install `laundry-backup.service`, `laundry-backup.timer` (daily 03:15 UTC + 15m jitter), `laundry-backup-check.service`, and `laundry-backup-check.timer` (every 6h) into `/etc/systemd/system/` with `/etc/laundry/backup.env` (`chmod 600`).

## Rollback vs Forward-Recovery
- **App-only rollback (preserving schema)**:
  Migration `0032` (adding `version integer NOT NULL DEFAULT 1`) is backward-compatible with pre-0032 API images. Keep `evidence_data` mounted during any application rollback so previously uploaded evidence bytes are never orphaned.
- **Full DB rollback**:
  Restoring a pre-migration database snapshot via `scripts/backup/restore-laundry.sh` **requires** rolling back `api` and `worker` to the matching candidate image digest (`LAUNDRY_IMAGE`) and restoring the paired `evidence_data` tarball from the same backup directory so schema, code, and evidence bytes stay consistent.
- **Forward recovery**:
  Prefer forward-fixing schema/data issues on the live database when possible, capturing a `pre-migration-snapshot.sh` backup before applying corrective migrations.

## Production gates (must all be true)
- Legal sign-off: consumer terms, principal/agent role, 54-FZ KKT/OFD, 152-FZ and video retention, partner acts/UPD, refund policy.
- Real auth provider (phone OTP) and RBAC provisioning; no demo endpoints.
- Payment/fiscal providers selected, pinned and reviewed; no claim of compliance before that.
- Real tariff economics and pilot density for 3–5 buildings.
- Backup/restore drill, migration dry-run on anonymised copy, monitoring and alerting.

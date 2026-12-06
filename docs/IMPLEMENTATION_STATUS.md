# Implementation status

**Status (Wave 11 / 2026-12-06):** Full-stack TypeScript modular monolith and React SPA verified against PostgreSQL 16+, with external commercial/legal integrations remaining adapter-gated pending owner sign-off (`lnd-9l7`, `lnd-5me`, `lnd-8ev`).

## Implemented components

- **Database schema & migrations (`src/db/schema/`, `drizzle/`)**: **86 tables** across **15 schema files** (`01-identity.ts`–`15-escalations.ts`, plus `enums.ts`) and **32 SQL migrations (`0000`–`0031`)**, including DB-level append-only triggers (`custody_events`, `ledger_entries`, `audit_events`), balanced-journal constraints, and legal-hold expiry/tombstone guards.
- **HTTP API (`src/api/server.ts`)**: Fastify 5 API mounting **140 routes** under `/api/v1` with Zod validation, generated OpenAPI 3.1 (`/api/v1/openapi.json`), HttpOnly cookie sessions (`laundry_session`), preview-grant cookies (`laundry_preview_grant`), RBAC/ABAC enforcement, per-route rate limiting, CSRF/Origin guards on unsafe methods, optimistic concurrency (`If-Match` / `expectedVersion`), and transactional idempotency.
- **Domain & services (`src/domain/`, `src/services/`, `src/workers/`)**: pure state-machine and integer-kopek pricing rules, atomic capacity holds/reschedules/expiry sweeps, intake manifests & seal/container custody, partner receipt/inspection/processing/QC, delivery & partial-delivery recovery, claims & legal holds, double-entry ledger, payment webhook inbox & outbox worker.
- **Web client (`apps/web/`)**: React 19 SPA with lazy-loaded role workspaces (`customer`, `courier`, `partner`, `dispatcher`, `admin`, `finance`, `support`), WCAG 2.2 AA UI primitives, IndexedDB offline scan and actor-scoped evidence queues (`offline.ts`, `evidence-offline-queue.ts`), and Vite build into `dist/web`.
- **Tests & CI (`test/`, `.github/workflows/ci.yml`)**: **92+ test files** covering unit, PostgreSQL integration, HTTP API, RBAC/IDOR security, and web client logic; CI runs `quality` (hygiene, lint, typecheck, `vitest` against PostgreSQL 16, `web:build`, `npm audit`, migration drift check, `pg_dump`/`pg_restore` drill) and `smoke` (Playwright E2E smoke, Wave 7/8/9 verifications, and mobile layout regression).

## Remaining owner / external gates (pre-production)

1. **External providers remain stubs/simulator-gated**: real SMS/OTP carrier (`ALLOW_FAKE_OTP` outside production), live acquiring & 54-FZ KKT/OFD fiscalization, real geocoding/road-network routing (`SIMULATION_ONLY` gate), and off-host PITR/DR backup storage.
2. **Owner decisions tracked in Beads**: `lnd-9l7` (legacy `.pgdata-drill` git object purge / SMS provider), `lnd-5me` (public preview lifecycle & pilot provider cutover), and `lnd-8ev` (RF legal/compliance sign-offs).
3. **Tariff illustrative default**: off-schedule `+500 ₽` (`50000` kopeks) remains a versioned tariff configuration default subject to commercial sign-off.

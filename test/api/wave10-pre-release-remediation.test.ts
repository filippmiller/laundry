import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { buildApp } from "../../src/api/server.js";
import { createDb, type Db } from "../../src/db/client.js";
import {
  memberships, membershipRoles, orderEscalations, orders, outboxEvents, quotes, supportMessageDrafts,
} from "../../src/db/schema.js";
import { assertCursorTimestamp, decodeKeysetCursor, encodeKeysetCursor } from "../../src/core/cursor.js";
import { escalateOrder, listStuckOrders } from "../../src/services/escalation.js";
import { closeThread, openThread, putThreadDraft, reopenThread } from "../../src/services/support.js";
import { makePrincipal, seedAddress, seedCatalog, seedDeliveryWindow, seedUser, seedWindow } from "../fixtures.js";
import { seedFullOrder } from "../operations-fixtures.js";
import { login, uniquePhone } from "./_fixtures.js";

const rid = () => randomUUID();

describe.skipIf(!process.env.TEST_DATABASE_URL)("Wave 10 Pre-Release Audit Remediation (LND-PRE-01..11)", () => {
  let db: Db;
  let close: () => Promise<void>;
  let app: ReturnType<typeof buildApp>;

  beforeAll(async () => {
    const created = createDb(process.env.TEST_DATABASE_URL!, { max: 8 });
    db = created.db;
    close = () => created.pool.end();
    app = buildApp(db);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await close();
  });

  it("LND-PRE-01: default fixture windows are clock-consistent and bookable via HTTP", async () => {
    const seed = await seedWindow(db, { capacity: 2 });
    const deliveryWindowId = await seedDeliveryWindow(db, seed, 2);
    const { cookie } = await login(app, { organizationId: seed.organizationId, phone: seed.phone, roles: ["customer"] });

    const res = await app.inject({
      method: "POST",
      url: "/api/v1/slots/holds/pair",
      headers: { cookie, "idempotency-key": `pre01-${rid()}` },
      payload: { pickupWindowId: seed.windowId, deliveryWindowId, ttlMinutes: 10 },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { pickup?: { reservationId?: string }; delivery?: { reservationId?: string } };
    expect(body.pickup?.reservationId).toBeTruthy();
    expect(body.delivery?.reservationId).toBeTruthy();
  });

  it("LND-PRE-04: listStuckOrders skips unrequested queue when limit=0 and uses outbox_order_activity_idx", async () => {
    const f = await seedFullOrder(db);
    const oldTime = new Date(Date.now() - 4 * 60 * 60_000);
    await db.update(orders).set({ createdAt: oldTime }).where(eq(orders.id, f.orderId));
    await db.update(outboxEvents).set({ createdAt: oldTime }).where(eq(outboxEvents.aggregateId, f.orderId));

    await escalateOrder(db, f.dispatcher, {
      orderId: f.orderId,
      reason: "Order stuck in pre-release perf test",
      key: `pre04-esc-${rid()}`,
    });

    const escOnly = await listStuckOrders(db, f.dispatcher, {
      minutes: 30,
      itemsLimit: 0,
      escalationsLimit: 10,
    });
    expect(escOnly.items).toEqual([]);
    expect(escOnly.itemsTotalCount).toBe(0);
    expect(escOnly.escalations.length).toBe(1);
    expect(escOnly.escalationsTotalCount).toBe(1);

    const itemsOnly = await listStuckOrders(db, f.dispatcher, {
      minutes: 30,
      itemsLimit: 10,
      escalationsLimit: 0,
    });
    expect(itemsOnly.escalations).toEqual([]);
    expect(itemsOnly.escalationsTotalCount).toBe(0);
    expect(itemsOnly.items.length).toBe(1);
    expect(itemsOnly.itemsTotalCount).toBe(1);

    // Verify partial index exists in pg_indexes for outbox_events
    const idxCheck = await db.execute<{ indexname: string }>(sql`
      SELECT indexname FROM pg_indexes
      WHERE tablename = 'outbox_events' AND indexname = 'outbox_order_activity_idx'
    `);
    expect(idxCheck.rows.map(r => r.indexname)).toContain("outbox_order_activity_idx");

    // Seed 500 orders + 10,000 outbox events in an isolated org and verify both execution time
    // and generic-plan Index Scan on `outbox_order_activity_idx`.
    const perfSeed = await seedWindow(db, { capacity: 10 });
    const perfCatalog = await seedCatalog(db, perfSeed.organizationId);
    const perfAddressId = await seedAddress(db, perfSeed.organizationId, perfSeed.userId, perfSeed.buildingId);
    const [perfQuote] = await db.insert(quotes).values({
      organizationId: perfSeed.organizationId,
      customerId: perfSeed.userId,
      tariffVersionId: perfCatalog.tariffVersionId,
      state: "accepted",
      snapshotJson: { lines: [] },
      quoteHash: "a".repeat(64),
      totalKopeks: 10_000,
      expiresAt: new Date(Date.now() + 86_400_000),
    }).returning();
    const perfDispId = await seedUser(db, perfSeed.organizationId);
    const [perfMem] = await db.insert(memberships).values({
      organizationId: perfSeed.organizationId,
      userId: perfDispId,
      state: "active",
    }).returning();
    await db.insert(membershipRoles).values({ membershipId: perfMem.id, role: "dispatcher" });
    const perfDispatcher = makePrincipal(perfSeed.organizationId, perfDispId, ["dispatcher"]);

    await db.execute(sql`
      WITH ins_orders AS (
        INSERT INTO orders (
          id, organization_id, customer_id, address_id, quote_id, public_number, lifecycle_state,
          terms_version, accepted_quote_hash, created_at
        )
        SELECT
          gen_random_uuid(),
          ${perfSeed.organizationId}::uuid,
          ${perfSeed.userId}::uuid,
          ${perfAddressId}::uuid,
          ${perfQuote.id}::uuid,
          'PERF-' || g::text,
          'scheduled',
          'offer-2026-11',
          ${"a".repeat(64)},
          now() - interval '6 hours' - (g || ' seconds')::interval
        FROM generate_series(1, 1000) g
        RETURNING id, created_at
      )
      INSERT INTO outbox_events (
        organization_id, aggregate_type, aggregate_id, event_type,
        payload_json, state, created_at
      )
      SELECT
        ${perfSeed.organizationId}::uuid,
        'order',
        io.id,
        'order.updated',
        '{}'::jsonb,
        'processed',
        io.created_at + (e || ' seconds')::interval
      FROM ins_orders io
      CROSS JOIN generate_series(1, 20) e
    `);
    await db.execute(sql`ANALYZE orders`);
    await db.execute(sql`ANALYZE outbox_events`);

    const t0 = performance.now();
    const perfPage = await listStuckOrders(db, perfDispatcher, {
      minutes: 30,
      itemsLimit: 50,
      escalationsLimit: 50,
    });
    const elapsedMs = performance.now() - t0;
    expect(perfPage.items).toHaveLength(50);
    expect(perfPage.itemsTotalCount).toBe(1000);
    expect(elapsedMs).toBeLessThan(1_000);

    // Confirm PostgreSQL uses `outbox_order_activity_idx` (no Seq Scan on outbox_events)
    const cutoff = new Date(Date.now() - 30 * 60_000);
    const planRes = await db.execute<{ "QUERY PLAN": unknown }>(sql`
      EXPLAIN (FORMAT JSON)
      SELECT o.id, GREATEST(o.created_at, COALESCE(la.created_at, o.created_at)) AS last_activity_at
      FROM orders o
      LEFT JOIN LATERAL (
        SELECT oe.created_at
        FROM outbox_events oe
        WHERE oe.organization_id = ${perfSeed.organizationId}::uuid
          AND oe.aggregate_type = 'order'
          AND oe.aggregate_id = o.id
          AND oe.event_type NOT IN ('order.escalated', 'order.escalation_resolved')
        ORDER BY oe.created_at DESC NULLS LAST
        LIMIT 1
      ) la ON true
      WHERE o.organization_id = ${perfSeed.organizationId}::uuid
        AND o.lifecycle_state NOT IN ('delivered', 'closed', 'cancelled')
        AND o.created_at < ${cutoff}
        AND GREATEST(o.created_at, COALESCE(la.created_at, o.created_at)) <= ${cutoff}
      ORDER BY GREATEST(o.created_at, COALESCE(la.created_at, o.created_at)) ASC, o.id ASC
      LIMIT 51
    `);
    const planText = JSON.stringify(planRes.rows[0]?.["QUERY PLAN"] ?? {});
    expect(planText).toContain("outbox_order_activity_idx");
    expect(planText).not.toContain('"Relation Name":"outbox_events","Alias":"oe","Parallel Aware":false,"Async Capable":false,"Filter"');
  });

  it("LND-PRE-08: putThreadDraft rejects closed threads with 409 THREAD_CLOSED, delete remains usable, reopen restores draft writes", async () => {
    const f = await seedFullOrder(db);
    const supportId = await seedUser(db, f.organizationId);
    const support = makePrincipal(f.organizationId, supportId, ["customer_support"]);

    const opened = await openThread(db, f.principal, {
      orderId: f.orderId,
      subject: "Draft close guard",
      body: "Need help with my order",
      key: `pre08-open-${rid()}`,
    });

    await putThreadDraft(db, support, {
      threadId: opened.threadId,
      body: "Initial draft before close",
      key: `pre08-put1-${rid()}`,
    });

    await closeThread(db, support, {
      threadId: opened.threadId,
      reason: "Resolved with customer",
      key: `pre08-close-${rid()}`,
    });

    // Late autosave after close must fail with INVALID_TRANSITION / THREAD_CLOSED
    await expect(
      putThreadDraft(db, support, {
        threadId: opened.threadId,
        body: "Late autosave after close",
        key: `pre08-put2-${rid()}`,
      }),
    ).rejects.toMatchObject({ code: "INVALID_TRANSITION", message: "THREAD_CLOSED" });

    // Confirm no draft row was resurrected
    const rows = await db.select().from(supportMessageDrafts).where(and(
      eq(supportMessageDrafts.organizationId, f.organizationId),
      eq(supportMessageDrafts.threadId, opened.threadId),
    ));
    expect(rows).toHaveLength(0);

    // HTTP check: PUT returns 409 and DELETE returns 200 on closed thread
    const { cookie } = await login(app, {
      organizationId: f.organizationId,
      phone: uniquePhone(),
      roles: ["customer_support"],
    });
    const putRes = await app.inject({
      method: "PUT",
      url: `/api/v1/support/threads/${opened.threadId}/draft`,
      headers: { cookie, "idempotency-key": `pre08-http-put-${rid()}` },
      payload: { body: "Should be rejected" },
    });
    expect(putRes.statusCode).toBe(409);

    const delRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/support/threads/${opened.threadId}/draft`,
      headers: { cookie, "idempotency-key": `pre08-http-del-${rid()}` },
    });
    expect(delRes.statusCode).toBe(200);

    // Reopen restores draft saving
    await reopenThread(db, support, { threadId: opened.threadId, key: `pre08-reopen-${rid()}` });
    const afterReopen = await putThreadDraft(db, support, {
      threadId: opened.threadId,
      body: "Draft after reopen",
      key: `pre08-put3-${rid()}`,
    });
    expect(afterReopen.body).toBe("Draft after reopen");
  });

  it("LND-PRE-09: escalateOrder enforces active org membership and eligible dispatcher role, and tenant-scopes names", async () => {
    const f = await seedFullOrder(db);
    const otherTenant = await seedWindow(db);
    await seedCatalog(db, otherTenant.organizationId);

    // 1. Cross-tenant user -> 404 NOT_FOUND
    const foreignUserId = await seedUser(db, otherTenant.organizationId);
    const [foreignMembership] = await db.insert(memberships).values({
      organizationId: otherTenant.organizationId,
      userId: foreignUserId,
      state: "active",
    }).returning();
    await db.insert(membershipRoles).values({ membershipId: foreignMembership.id, role: "dispatcher" });

    await expect(
      escalateOrder(db, f.dispatcher, {
        orderId: f.orderId,
        reason: "Assigning foreign tenant user",
        assigneeId: foreignUserId,
        key: `pre09-foreign-${rid()}`,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // 2. Suspended org dispatcher -> 404 NOT_FOUND
    const suspendedUserId = await seedUser(db, f.organizationId);
    const [suspendedMembership] = await db.insert(memberships).values({
      organizationId: f.organizationId,
      userId: suspendedUserId,
      state: "suspended",
    }).returning();
    await db.insert(membershipRoles).values({ membershipId: suspendedMembership.id, role: "dispatcher" });

    await expect(
      escalateOrder(db, f.dispatcher, {
        orderId: f.orderId,
        reason: "Assigning suspended dispatcher",
        assigneeId: suspendedUserId,
        key: `pre09-suspended-${rid()}`,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // 3. Active org customer (ineligible role) -> 400 VALIDATION_ERROR / ASSIGNEE_NOT_ELIGIBLE
    const customerOnlyId = await seedUser(db, f.organizationId);
    const [customerMembership] = await db.insert(memberships).values({
      organizationId: f.organizationId,
      userId: customerOnlyId,
      state: "active",
    }).returning();
    await db.insert(membershipRoles).values({ membershipId: customerMembership.id, role: "customer" });

    await expect(
      escalateOrder(db, f.dispatcher, {
        orderId: f.orderId,
        reason: "Assigning customer role",
        assigneeId: customerOnlyId,
        key: `pre09-customer-${rid()}`,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR", message: "ASSIGNEE_NOT_ELIGIBLE" });

    // 4. Active org platform_admin -> succeeds
    const adminUserId = await seedUser(db, f.organizationId);
    const [adminMembership] = await db.insert(memberships).values({
      organizationId: f.organizationId,
      userId: adminUserId,
      state: "active",
    }).returning();
    await db.insert(membershipRoles).values({ membershipId: adminMembership.id, role: "platform_admin" });

    const ok = await escalateOrder(db, f.dispatcher, {
      orderId: f.orderId,
      reason: "Assigning eligible admin",
      assigneeId: adminUserId,
      key: `pre09-admin-${rid()}`,
    });
    expect(ok.assigneeId).toBe(adminUserId);
    expect(ok.created).toBe(true);

    // 5. Even if a legacy escalation row points to a foreign user, listStuckOrders never leaks their displayName
    await db.update(orderEscalations)
      .set({ assigneeId: foreignUserId })
      .where(eq(orderEscalations.id, ok.escalationId));
    const listed = await listStuckOrders(db, f.dispatcher, { minutes: 30, itemsLimit: 0, escalationsLimit: 10 });
    const row = listed.escalations.find(e => e.id === ok.escalationId);
    expect(row).toBeDefined();
    expect(row?.assigneeName).toBeNull();
  });

  it("LND-PRE-11: cursor codec rejects calendar-invalid dates, hour 24, year 0000, and PG-invalid TZ offsets with 400", async () => {
    const badTimestamps = [
      "2026-02-30T00:00:00.000000Z",
      "2026-04-31T12:00:00Z",
      "2025-02-29T00:00:00Z",
      "0000-01-01T00:00:00Z",
      "2026-12-01T24:00:00Z",
      "2026-12-01T10:00:00+20:00",
      "2026-12-01T10:00:00-16:00",
      "2026-12-01T10:00:00+15:60",
    ];
    const id = randomUUID();
    for (const ts of badTimestamps) {
      expect(() => assertCursorTimestamp(ts)).toThrow(/INVALID_CURSOR/);
      expect(() => encodeKeysetCursor(ts, id)).toThrow(/INVALID_CURSOR/);
      const crafted = Buffer.from(JSON.stringify({ t: ts, i: id }), "utf8").toString("base64url");
      expect(() => decodeKeysetCursor(crafted)).toThrow(/INVALID_CURSOR/);
    }

    // Valid leap-year & microsecond timestamps pass and preserve precision
    const goodTimestamps = [
      "2024-02-29T23:59:59.123456Z",
      "2026-12-01T10:00:00.654321+15:59",
      "2026-12-01T10:00:00-15:59",
    ];
    for (const ts of goodTimestamps) {
      expect(assertCursorTimestamp(ts)).toBe(ts);
      const encoded = encodeKeysetCursor(ts, id);
      expect(decodeKeysetCursor(encoded)).toEqual({ ts, id });
    }

    // End-to-end HTTP check: calendar-invalid cursor returns 400 VALIDATION_ERROR (never 500)
    const f = await seedFullOrder(db);
    const { cookie } = await login(app, {
      organizationId: f.organizationId,
      phone: uniquePhone(),
      roles: ["dispatcher"],
    });
    const crafted = Buffer.from(
      JSON.stringify({ t: "2026-02-30T00:00:00.000000Z", i: randomUUID() }),
      "utf8",
    ).toString("base64url");
    const res = await app.inject({
      method: "GET",
      url: `/api/v1/ops/stuck-orders?minutes=30&itemsCursor=${encodeURIComponent(crafted)}`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { error?: { message?: string } }).error?.message).toBe("INVALID_CURSOR");
  });
});

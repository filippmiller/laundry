import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { buildApp } from "../../src/api/server.js";
import { createDb, type Db } from "../../src/db/client.js";
import { orderEscalations, orders, outboxEvents } from "../../src/db/schema.js";
import { escalateOrder, listStuckOrders } from "../../src/services/escalation.js";
import { createOrder } from "../../src/services/orders.js";
import { createQuote } from "../../src/services/quotes.js";
import { seedFullOrder } from "../operations-fixtures.js";
import { login, uniquePhone } from "./_fixtures.js";

const rid = () => randomUUID();

/**
 * Wave 10 (lnd-evpz): cursor pagination for `/ops/stuck-orders` (`items` and `escalations`).
 */
describe.skipIf(!process.env.TEST_DATABASE_URL)("Wave 10 (lnd-evpz): ops queues cursor pagination", () => {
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

  async function setIdleAt(orderId: string, at: Date) {
    await db.update(orders).set({ createdAt: at }).where(eq(orders.id, orderId));
    await db.update(outboxEvents).set({ createdAt: at }).where(and(
      eq(outboxEvents.aggregateType, "order"),
      eq(outboxEvents.aggregateId, orderId),
    ));
  }

  async function createExtraOrder(base: Awaited<ReturnType<typeof seedFullOrder>>) {
    const quote = await createQuote(db, base.principal, {
      buildingId: base.buildingId,
      pickupWindowId: base.windowId,
      deliveryWindowId: base.deliveryWindowId,
      tariffVersionId: base.catalog.tariffVersionId,
      key: `quote-${rid()}`,
      lines: [{ serviceId: base.catalog.serviceId, tier: "economy", quantity: 1_000, unit: "gram" }],
    });
    return createOrder(db, base.principal, {
      quoteId: quote.id,
      acceptedQuoteHash: quote.quoteHash,
      termsVersion: base.catalog.termsVersion,
      key: `order-${rid()}`,
    });
  }

  it("paginates both escalations and items with deterministic tie-breakers, zero duplicates, and rejects invalid cursors", async () => {
    const base = await seedFullOrder(db);
    const o2 = await createExtraOrder(base);
    const o3 = await createExtraOrder(base);
    const o4 = await createExtraOrder(base);
    const o5 = await createExtraOrder(base);

    const allIds = [base.orderId, o2.id, o3.id, o4.id, o5.id];

    // Give two orders the exact same last_activity timestamp to verify UUID tie-breaking.
    const sameOldTs = new Date(Date.now() - 180 * 60_000);
    await setIdleAt(base.orderId, sameOldTs);
    await setIdleAt(o2.id, sameOldTs);
    await setIdleAt(o3.id, new Date(Date.now() - 120 * 60_000));
    await setIdleAt(o4.id, new Date(Date.now() - 90 * 60_000));
    await setIdleAt(o5.id, new Date(Date.now() - 60 * 60_000));

    // Escalate 4 of the 5 orders and force identical createdAt on two escalations.
    const e1 = await escalateOrder(db, base.dispatcher, { orderId: base.orderId, reason: "Затор 1", key: `esc-${rid()}` });
    const e2 = await escalateOrder(db, base.dispatcher, { orderId: o2.id, reason: "Затор 2", key: `esc-${rid()}` });
    const e3 = await escalateOrder(db, base.dispatcher, { orderId: o3.id, reason: "Затор 3", key: `esc-${rid()}` });
    const e4 = await escalateOrder(db, base.dispatcher, { orderId: o4.id, reason: "Затор 4", key: `esc-${rid()}` });
    const sameEscTs = new Date(Date.now() - 10 * 60_000);
    await db.update(orderEscalations).set({ createdAt: sameEscTs }).where(eq(orderEscalations.id, e1.escalationId));
    await db.update(orderEscalations).set({ createdAt: sameEscTs }).where(eq(orderEscalations.id, e2.escalationId));

    // 1. Walk `escalations` with escalationsLimit=2
    const seenEscIds: string[] = [];
    let escCursor: string | undefined;
    let escPages = 0;
    while (true) {
      escPages += 1;
      const page = await listStuckOrders(db, base.dispatcher, {
        minutes: 30,
        escalationsLimit: 2,
        escalationsCursor: escCursor,
        itemsLimit: 1,
      });
      expect(page.escalationsTotalCount).toBe(4);
      expect(page.escalations.length).toBeLessThanOrEqual(2);
      seenEscIds.push(...page.escalations.map(e => e.id));
      if (!page.escalationsHasMore) {
        expect(page.escalationsNextCursor).toBeNull();
        break;
      }
      expect(page.escalationsNextCursor).toBeTruthy();
      escCursor = page.escalationsNextCursor!;
      expect(escPages).toBeLessThan(10);
    }
    expect(new Set(seenEscIds).size).toBe(4);
    expect(seenEscIds.sort()).toEqual([e1.escalationId, e2.escalationId, e3.escalationId, e4.escalationId].sort());

    // 2. Walk `items` with itemsLimit=2 and escalationsLimit=1 (proves per-item escalation stays populated)
    const seenOrderIds: string[] = [];
    const seenIdleMinutes: number[] = [];
    const itemHasEscalation = new Map<string, boolean>();
    let itemsCursor: string | undefined;
    let itemPages = 0;
    while (true) {
      itemPages += 1;
      const page = await listStuckOrders(db, base.dispatcher, {
        minutes: 30,
        itemsLimit: 2,
        itemsCursor,
        escalationsLimit: 1,
      });
      expect(page.itemsTotalCount).toBe(5);
      expect(page.items.length).toBeLessThanOrEqual(2);
      for (const item of page.items) {
        seenOrderIds.push(item.orderId);
        seenIdleMinutes.push(item.idleMinutes);
        itemHasEscalation.set(item.orderId, item.escalation !== null);
      }
      if (!page.itemsHasMore) {
        expect(page.itemsNextCursor).toBeNull();
        break;
      }
      expect(page.itemsNextCursor).toBeTruthy();
      itemsCursor = page.itemsNextCursor!;
      expect(itemPages).toBeLessThan(10);
    }
    expect(new Set(seenOrderIds).size).toBe(5);
    expect(seenOrderIds.sort()).toEqual([...allIds].sort());
    for (let i = 1; i < seenIdleMinutes.length; i++) {
      expect(seenIdleMinutes[i]!).toBeLessThanOrEqual(seenIdleMinutes[i - 1]!);
    }
    expect(itemHasEscalation.get(base.orderId)).toBe(true);
    expect(itemHasEscalation.get(o2.id)).toBe(true);
    expect(itemHasEscalation.get(o3.id)).toBe(true);
    expect(itemHasEscalation.get(o4.id)).toBe(true);
    expect(itemHasEscalation.get(o5.id)).toBe(false);

    // 3. HTTP route supports query params and rejects invalid cursor with 400
    const dispatcherSession = await login(app, {
      organizationId: base.organizationId,
      phone: uniquePhone(),
      roles: ["dispatcher"],
    });
    expect(dispatcherSession.status).toBe(200);
    const okRes = await app.inject({
      method: "GET",
      url: "/api/v1/ops/stuck-orders?minutes=30&itemsLimit=2&escalationsLimit=2",
      headers: { cookie: dispatcherSession.cookie },
    });
    expect(okRes.statusCode).toBe(200);
    const body = okRes.json();
    expect(body.items.length).toBe(2);
    expect(body.itemsHasMore).toBe(true);
    expect(body.itemsTotalCount).toBe(5);
    expect(body.escalations.length).toBe(2);
    expect(body.escalationsHasMore).toBe(true);
    expect(body.escalationsTotalCount).toBe(4);

    const badRes = await app.inject({
      method: "GET",
      url: "/api/v1/ops/stuck-orders?minutes=30&itemsCursor=not-a-valid-cursor",
      headers: { cookie: dispatcherSession.cookie },
    });
    expect(badRes.statusCode).toBe(400);
  });
});

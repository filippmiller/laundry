import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, asc, eq, inArray } from "drizzle-orm";
import { buildApp } from "../src/api/server.js";
import { AppError } from "../src/core/errors.js";
import { createDb, type Db } from "../src/db/client.js";
import {
  auditEvents, courierShifts, custodyEvents, evidenceAssets, idempotencyRecords, orders, outboxEvents, routes, routeStops, users,
} from "../src/db/schema.js";
import { fixtureUtcDate, makePrincipal, seedUser } from "./fixtures.js";
import { seedFullOrder, seedPartnerForOrder, seedSeal } from "./operations-fixtures.js";
import { login } from "./api/_fixtures.js";
import { recordIntake } from "../src/services/intake.js";
import {
  completeProcessing, receiveHandoff, recordQualityCheck, startInspection, startProcessing,
} from "../src/services/partner.js";
import {
  arriveStop, assignDelivery, assignPickup, recordDeliveryAttempt, startStop,
} from "../src/services/delivery.js";

const rid = () => randomUUID();

const ACTIVE_STOP_STATES = new Set(["pending", "en_route", "arrived"]);

describe.skipIf(!process.env.TEST_DATABASE_URL)("Wave 11 Audit Closure Integration Suite", () => {
  let db: Db;
  let close: () => Promise<void>;
  let app: ReturnType<typeof buildApp>;

  beforeAll(async () => {
    const created = createDb(process.env.TEST_DATABASE_URL!, { max: 12 });
    db = created.db;
    close = () => created.pool.end();
    app = buildApp(db);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await close();
  });

  async function createActiveCourierShift(organizationId: string) {
    const courierId = await seedUser(db, organizationId);
    const [shift] = await db.insert(courierShifts).values({
      organizationId,
      courierId,
      state: "active",
      startsAt: fixtureUtcDate(1, 8, 0),
      endsAt: fixtureUtcDate(2, 20, 0),
    }).returning();
    const principal = makePrincipal(organizationId, courierId, ["courier"]);
    return { courierId, shiftId: shift.id, principal };
  }

  async function moveEconomyOrderToReady(intakeWeightGrams = 1_000) {
    const f = await seedFullOrder(db, { state: "pickup_assigned", tier: "economy" });
    const partner = await seedPartnerForOrder(db, f);
    const seal = await seedSeal(db, f.organizationId);
    const bag = `BAG-L11-${rid().slice(0, 8)}`;
    const intake = await recordIntake(db, f.courier, {
      orderId: f.orderId,
      mode: "economy_bag",
      bags: [{ containerCode: bag, sealSerial: seal.serial, weightGrams: intakeWeightGrams }],
      customerConfirmation: true,
      courierConfirmation: true,
      key: `intake-${rid()}`,
    });
    await receiveHandoff(db, partner.principal, {
      orderId: f.orderId,
      manifestId: intake.manifestId,
      actual: [{ containerCode: bag, sealSerial: seal.serial, actualWeightGrams: intakeWeightGrams }],
      key: `receipt-${rid()}`,
    });
    await startInspection(db, partner.principal, { orderId: f.orderId, key: `insp-${rid()}` });
    await startProcessing(db, partner.principal, { orderId: f.orderId, processType: "wash", key: `proc-${rid()}` });
    await completeProcessing(db, partner.principal, { orderId: f.orderId, key: `comp-${rid()}` });
    const qc = await recordQualityCheck(db, partner.principal, {
      orderId: f.orderId,
      results: [],
      bagPassed: true,
      key: `qc-${rid()}`,
    });
    expect(qc.state).toBe("ready");
    return { f, partner, seal, bag, intake };
  }

  async function waitForBlockedBackend(
    inspector: Client,
    blockerPid: number,
    queryFragment: string,
    timeoutMs = 10_000,
  ): Promise<number> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const res = await inspector.query<{ pid: number; query: string }>(
        `SELECT pid, query
         FROM pg_stat_activity
         WHERE datname = current_database()
           AND pid <> pg_backend_pid()
           AND $1 = ANY(pg_blocking_pids(pid))`,
        [blockerPid],
      );
      const match = res.rows.find(row => row.query.toLowerCase().includes(queryFragment.toLowerCase()));
      if (match) return match.pid;
      await new Promise(resolveTimer => setTimeout(resolveTimer, 25));
    }
    throw new Error(`Timed out waiting for backend blocked by pid ${blockerPid} matching '${queryFragment}'`);
  }

  async function captureEvidenceSnapshot(organizationId: string, orderId: string) {
    const storageRoot = resolve(process.env.EVIDENCE_STORAGE_DIR ?? resolve(process.cwd(), ".evidence-storage"));
    const orgDir = resolve(storageRoot, organizationId);
    const [assetsRows, idemRows, auditRows, outboxRows] = await Promise.all([
      db
        .select()
        .from(evidenceAssets)
        .where(and(eq(evidenceAssets.organizationId, organizationId), eq(evidenceAssets.ownerId, orderId)))
        .orderBy(asc(evidenceAssets.id)),
      db
        .select({
          scope: idempotencyRecords.scope,
          key: idempotencyRecords.key,
          actorId: idempotencyRecords.actorId,
          requestHash: idempotencyRecords.requestHash,
          responseJson: idempotencyRecords.responseJson,
        })
        .from(idempotencyRecords)
        .where(and(
          eq(idempotencyRecords.organizationId, organizationId),
          inArray(idempotencyRecords.scope, ["evidence:register", "evidence:upload"]),
        ))
        .orderBy(asc(idempotencyRecords.scope), asc(idempotencyRecords.key)),
      db
        .select({
          id: auditEvents.id,
          action: auditEvents.action,
          resourceType: auditEvents.resourceType,
          resourceId: auditEvents.resourceId,
        })
        .from(auditEvents)
        .where(and(eq(auditEvents.organizationId, organizationId), eq(auditEvents.resourceType, "evidence")))
        .orderBy(asc(auditEvents.id)),
      db
        .select({
          id: outboxEvents.id,
          eventType: outboxEvents.eventType,
          aggregateType: outboxEvents.aggregateType,
          aggregateId: outboxEvents.aggregateId,
        })
        .from(outboxEvents)
        .where(and(eq(outboxEvents.organizationId, organizationId), eq(outboxEvents.aggregateType, "evidence")))
        .orderBy(asc(outboxEvents.id)),
    ]);
    const filesOnDisk = existsSync(orgDir) ? readdirSync(orgDir).sort() : [];
    return {
      evidenceAssets: assetsRows,
      idempotencyKeys: idemRows,
      auditEvents: auditRows,
      outboxEvents: outboxRows,
      filesOnDisk,
    };
  }

  it("L11-A03a: 5 parallel assignPickup reassignments serialize cleanly with 1 active stop and enforce intake custody entitlement", async () => {
    const f = await seedFullOrder(db, { state: "scheduled" });
    const couriers = await Promise.all(
      Array.from({ length: 5 }, () => createActiveCourierShift(f.organizationId)),
    );

    const results = await Promise.allSettled(
      couriers.map((courier, idx) =>
        assignPickup(db, f.dispatcher, {
          orderId: f.orderId,
          shiftId: courier.shiftId,
          key: `l11-a03a-assign-${idx}-${rid()}`,
        }),
      ),
    );

    for (const res of results) {
      expect(res.status).toBe("fulfilled");
    }

    const pickupStops = await db.select().from(routeStops).where(and(
      eq(routeStops.organizationId, f.organizationId),
      eq(routeStops.orderId, f.orderId),
      eq(routeStops.kind, "pickup"),
    ));
    const activeStops = pickupStops.filter(s => ACTIVE_STOP_STATES.has(s.state));
    const rescheduledStops = pickupStops.filter(s => s.state === "rescheduled");

    expect(activeStops).toHaveLength(1);
    expect(activeStops[0].state).toBe("pending");
    expect(pickupStops).toHaveLength(6); // 1 initial stop from seedFullOrder + 5 parallel assignments
    expect(rescheduledStops).toHaveLength(5);

    const [winningRoute] = await db.select({
      shiftId: routes.shiftId,
      courierId: courierShifts.courierId,
    })
      .from(routes)
      .innerJoin(courierShifts, eq(courierShifts.id, routes.shiftId))
      .where(and(
        eq(routes.id, activeStops[0].routeId),
        eq(routes.organizationId, f.organizationId),
      ))
      .limit(1);
    expect(winningRoute).toBeDefined();
    expect(activeStops[0].assignedCourierId).toBe(winningRoute.courierId);

    const winner = couriers.find(c => c.courierId === winningRoute.courierId);
    expect(winner).toBeDefined();
    const superseded = couriers.filter(c => c.courierId !== winningRoute.courierId);
    expect(superseded).toHaveLength(4);

    const seal = await seedSeal(db, f.organizationId);
    const bag = `BAG-A03A-${rid().slice(0, 8)}`;
    for (const loser of superseded.slice(0, 2)) {
      await expect(recordIntake(db, loser.principal, {
        orderId: f.orderId,
        mode: "economy_bag",
        bags: [{ containerCode: bag, sealSerial: seal.serial, weightGrams: 1_000 }],
        customerConfirmation: true,
        courierConfirmation: true,
        key: `l11-a03a-loser-${loser.courierId}-${rid()}`,
      })).rejects.toMatchObject({ code: "FORBIDDEN" });
    }

    const custodyBeforeWinner = await db.select().from(custodyEvents).where(and(
      eq(custodyEvents.organizationId, f.organizationId),
      eq(custodyEvents.orderId, f.orderId),
    ));
    expect(custodyBeforeWinner).toHaveLength(0);

    const intakeRes = await recordIntake(db, winner!.principal, {
      orderId: f.orderId,
      mode: "economy_bag",
      bags: [{ containerCode: bag, sealSerial: seal.serial, weightGrams: 1_000 }],
      customerConfirmation: true,
      courierConfirmation: true,
      key: `l11-a03a-winner-${rid()}`,
    });
    expect(intakeRes.state).toBe("picked_up");

    const [orderAfter] = await db.select().from(orders).where(eq(orders.id, f.orderId)).limit(1);
    expect(orderAfter.lifecycleState).toBe("picked_up");

    const custodyAfterWinner = await db.select().from(custodyEvents).where(and(
      eq(custodyEvents.organizationId, f.organizationId),
      eq(custodyEvents.orderId, f.orderId),
    ));
    expect(custodyAfterWinner).toHaveLength(1);
    expect(custodyAfterWinner[0]).toMatchObject({
      fromParty: "customer",
      toParty: "courier",
      actorId: winner!.courierId,
    });
  });

  it("L11-A03b: 5 parallel assignDelivery reassignments on a ready order yield 1 active stop and enforce delivery custody invariants", async () => {
    const { f } = await moveEconomyOrderToReady(1_000);
    const couriers = await Promise.all(
      Array.from({ length: 5 }, () => createActiveCourierShift(f.organizationId)),
    );

    const results = await Promise.allSettled(
      couriers.map((courier, idx) =>
        assignDelivery(db, f.dispatcher, {
          orderId: f.orderId,
          shiftId: courier.shiftId,
          key: `l11-a03b-assign-${idx}-${rid()}`,
        }),
      ),
    );

    for (const res of results) {
      expect(res.status).toBe("fulfilled");
    }

    const deliveryStops = await db.select().from(routeStops).where(and(
      eq(routeStops.organizationId, f.organizationId),
      eq(routeStops.orderId, f.orderId),
      eq(routeStops.kind, "delivery"),
    ));
    const activeStops = deliveryStops.filter(s => ACTIVE_STOP_STATES.has(s.state));
    const rescheduledStops = deliveryStops.filter(s => s.state === "rescheduled");

    expect(deliveryStops).toHaveLength(5);
    expect(activeStops).toHaveLength(1);
    expect(activeStops[0].state).toBe("pending");
    expect(rescheduledStops).toHaveLength(4);

    const [winningRoute] = await db.select({
      shiftId: routes.shiftId,
      courierId: courierShifts.courierId,
    })
      .from(routes)
      .innerJoin(courierShifts, eq(courierShifts.id, routes.shiftId))
      .where(and(
        eq(routes.id, activeStops[0].routeId),
        eq(routes.organizationId, f.organizationId),
      ))
      .limit(1);
    expect(winningRoute).toBeDefined();
    expect(activeStops[0].assignedCourierId).toBe(winningRoute.courierId);

    const winner = couriers.find(c => c.courierId === winningRoute.courierId);
    expect(winner).toBeDefined();
    const superseded = couriers.filter(c => c.courierId !== winningRoute.courierId);
    expect(superseded).toHaveLength(4);

    for (const loser of superseded.slice(0, 2)) {
      const loserStop = deliveryStops.find(s => s.assignedCourierId === loser.courierId)!;
      expect(loserStop.state).toBe("rescheduled");

      await expect(startStop(db, loser.principal, {
        stopId: loserStop.id,
        key: `l11-a03b-loser-start-${loser.courierId}-${rid()}`,
      })).rejects.toMatchObject({ code: "INVALID_TRANSITION" });

      await expect(arriveStop(db, loser.principal, {
        stopId: loserStop.id,
        key: `l11-a03b-loser-arrive-${loser.courierId}-${rid()}`,
      })).rejects.toMatchObject({ code: "INVALID_TRANSITION" });

      await expect(recordDeliveryAttempt(db, loser.principal, {
        stopId: loserStop.id,
        outcome: "delivered",
        recipientProof: { signature: "forged" },
        key: `l11-a03b-loser-deliver-${loser.courierId}-${rid()}`,
      })).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
    }

    const deliveryCustodyBeforeWinner = await db.select().from(custodyEvents).where(and(
      eq(custodyEvents.organizationId, f.organizationId),
      eq(custodyEvents.orderId, f.orderId),
      eq(custodyEvents.fromParty, "delivery_courier"),
    ));
    expect(deliveryCustodyBeforeWinner).toHaveLength(0);

    await startStop(db, winner!.principal, {
      stopId: activeStops[0].id,
      key: `l11-a03b-winner-start-${rid()}`,
    });
    await arriveStop(db, winner!.principal, {
      stopId: activeStops[0].id,
      key: `l11-a03b-winner-arrive-${rid()}`,
    });
    const delivered = await recordDeliveryAttempt(db, winner!.principal, {
      stopId: activeStops[0].id,
      outcome: "delivered",
      recipientProof: { signature: "ok" },
      key: `l11-a03b-winner-deliver-${rid()}`,
    });
    expect(delivered.state).toBe("delivered");

    const [orderAfter] = await db.select().from(orders).where(eq(orders.id, f.orderId)).limit(1);
    expect(orderAfter.lifecycleState).toBe("delivered");

    const deliveryCustodyAfterWinner = await db.select().from(custodyEvents).where(and(
      eq(custodyEvents.organizationId, f.organizationId),
      eq(custodyEvents.orderId, f.orderId),
      eq(custodyEvents.fromParty, "delivery_courier"),
      eq(custodyEvents.toParty, "customer"),
    ));
    expect(deliveryCustodyAfterWinner).toHaveLength(1);
    expect(deliveryCustodyAfterWinner[0].actorId).toBe(winner!.courierId);
  });

  it("L11-A03c: concurrent assignDelivery reassignments racing against recordDeliveryAttempt produce zero 40P01 deadlocks and preserve consistent terminal/custody invariants", async () => {
    const { f } = await moveEconomyOrderToReady(1_000);
    const courierA = await createActiveCourierShift(f.organizationId);
    const courierB = await createActiveCourierShift(f.organizationId);
    const courierC = await createActiveCourierShift(f.organizationId);

    const dispatched = await assignDelivery(db, f.dispatcher, {
      orderId: f.orderId,
      shiftId: courierA.shiftId,
      key: `l11-a03c-init-${rid()}`,
    });
    await arriveStop(db, courierA.principal, {
      stopId: dispatched.stopId,
      key: `l11-a03c-arr-${rid()}`,
    });

    const [stopBeforeRace] = await db.select().from(routeStops).where(eq(routeStops.id, dispatched.stopId)).limit(1);
    expect(stopBeforeRace.state).toBe("arrived");

    const raceResults = await Promise.allSettled([
      recordDeliveryAttempt(db, courierA.principal, {
        stopId: dispatched.stopId,
        outcome: "delivered",
        recipientProof: { signature: "customer-ok" },
        key: `l11-a03c-deliver-${rid()}`,
      }),
      assignDelivery(db, f.dispatcher, {
        orderId: f.orderId,
        shiftId: courierB.shiftId,
        key: `l11-a03c-reassign-b-${rid()}`,
      }),
      assignDelivery(db, f.dispatcher, {
        orderId: f.orderId,
        shiftId: courierC.shiftId,
        key: `l11-a03c-reassign-c-${rid()}`,
      }),
    ]);

    for (const res of raceResults) {
      if (res.status === "rejected") {
        const reason = res.reason as { code?: string; cause?: { code?: string } };
        expect(reason.code).not.toBe("40P01");
        expect(reason.cause?.code).not.toBe("40P01");
        expect(res.reason).toBeInstanceOf(AppError);
        expect(["CONFLICT_VERSION", "INVALID_TRANSITION", "FORBIDDEN"]).toContain((res.reason as AppError).code);
      }
    }

    const [finalOrder] = await db.select().from(orders).where(eq(orders.id, f.orderId)).limit(1);
    const finalDeliveryStops = await db.select().from(routeStops).where(and(
      eq(routeStops.organizationId, f.organizationId),
      eq(routeStops.orderId, f.orderId),
      eq(routeStops.kind, "delivery"),
    ));
    const activeDeliveryStops = finalDeliveryStops.filter(s => ACTIVE_STOP_STATES.has(s.state));
    const deliveryCustody = await db.select().from(custodyEvents).where(and(
      eq(custodyEvents.organizationId, f.organizationId),
      eq(custodyEvents.orderId, f.orderId),
      eq(custodyEvents.fromParty, "delivery_courier"),
      eq(custodyEvents.toParty, "customer"),
    ));

    if (finalOrder.lifecycleState === "delivered") {
      expect(deliveryCustody).toHaveLength(1);
      expect(deliveryCustody[0].actorId).toBe(courierA.courierId);
      expect(activeDeliveryStops).toHaveLength(0);
      const stopA = finalDeliveryStops.find(s => s.id === dispatched.stopId)!;
      expect(stopA.state).toBe("completed");
    } else {
      expect(finalOrder.lifecycleState).toBe("out_for_delivery");
      expect(activeDeliveryStops).toHaveLength(1);
      expect([courierB.courierId, courierC.courierId]).toContain(activeDeliveryStops[0].assignedCourierId);
      expect(deliveryCustody).toHaveLength(0);
    }
  });

  it("L11-A03d: forced concurrent barrier schedule 1 — recordDeliveryAttempt holds route_stops lock while assignDelivery blocks directly on it, then assignDelivery rejects with INVALID_TRANSITION", async () => {
    const { f } = await moveEconomyOrderToReady(1_000);
    const courierA = await createActiveCourierShift(f.organizationId);
    const courierB = await createActiveCourierShift(f.organizationId);

    const dispatched = await assignDelivery(db, f.dispatcher, {
      orderId: f.orderId,
      shiftId: courierA.shiftId,
      key: `l11-a03d-init-${rid()}`,
    });
    await arriveStop(db, courierA.principal, {
      stopId: dispatched.stopId,
      key: `l11-a03d-arr-${rid()}`,
    });

    const orderBlocker = new Client({ connectionString: process.env.TEST_DATABASE_URL! });
    const inspector = new Client({ connectionString: process.env.TEST_DATABASE_URL! });
    await Promise.all([orderBlocker.connect(), inspector.connect()]);
    let orderBlockerOpen = false;
    let deliverPromise: Promise<unknown> | undefined;
    let reassignPromise: Promise<unknown> | undefined;

    try {
      const [{ pid: blockerPid }] = (await orderBlocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows;
      await orderBlocker.query("BEGIN");
      orderBlockerOpen = true;
      await orderBlocker.query("SELECT id FROM orders WHERE id = $1 FOR UPDATE", [f.orderId]);

      // Launch recordDeliveryAttempt first: it acquires shiftA FOR SHARE and route_stops(stopA) FOR UPDATE,
      // then blocks on orders(orderId) FOR UPDATE held by orderBlocker.
      deliverPromise = recordDeliveryAttempt(db, courierA.principal, {
        stopId: dispatched.stopId,
        outcome: "delivered",
        recipientProof: { signature: "customer-ok" },
        key: `l11-a03d-deliver-${rid()}`,
      });
      const deliverPid = await waitForBlockedBackend(inspector, blockerPid, "orders");

      // Now launch assignDelivery concurrently: it acquires order-dispatch advisory lock and shiftB FOR SHARE,
      // then blocks DIRECTLY on recordDeliveryAttempt's route_stops(stopA) FOR UPDATE lock.
      reassignPromise = assignDelivery(db, f.dispatcher, {
        orderId: f.orderId,
        shiftId: courierB.shiftId,
        key: `l11-a03d-reassign-${rid()}`,
      });
      const assignPid = await waitForBlockedBackend(inspector, deliverPid, "route_stops");
      expect(assignPid).not.toBe(deliverPid);

      // Release the barrier so both concurrent transactions complete under genuine lock contention.
      await orderBlocker.query("COMMIT");
      orderBlockerOpen = false;

      const [deliverResult, reassignResult] = await Promise.allSettled([deliverPromise, reassignPromise]);
      expect(deliverResult.status).toBe("fulfilled");
      expect((deliverResult as PromiseFulfilledResult<{ state: string }>).value.state).toBe("delivered");

      expect(reassignResult.status).toBe("rejected");
      const reassignReason = (reassignResult as PromiseRejectedResult).reason as {
        code?: string;
        cause?: { code?: string };
      };
      expect(reassignReason.code).not.toBe("40P01");
      expect(reassignReason.cause?.code).not.toBe("40P01");
      expect(reassignReason).toBeInstanceOf(AppError);
      expect((reassignReason as AppError).code).toBe("INVALID_TRANSITION");
    } finally {
      if (orderBlockerOpen) {
        await orderBlocker.query("ROLLBACK").catch(() => undefined);
      }
      await Promise.allSettled([deliverPromise, reassignPromise]);
      await Promise.all([orderBlocker.end().catch(() => undefined), inspector.end().catch(() => undefined)]);
    }

    const [finalOrder] = await db.select().from(orders).where(eq(orders.id, f.orderId)).limit(1);
    expect(finalOrder.lifecycleState).toBe("delivered");

    const finalDeliveryStops = await db.select().from(routeStops).where(and(
      eq(routeStops.organizationId, f.organizationId),
      eq(routeStops.orderId, f.orderId),
      eq(routeStops.kind, "delivery"),
    ));
    expect(finalDeliveryStops).toHaveLength(1);
    expect(finalDeliveryStops[0].id).toBe(dispatched.stopId);
    expect(finalDeliveryStops[0].state).toBe("completed");

    const finalCustody = await db.select().from(custodyEvents).where(and(
      eq(custodyEvents.organizationId, f.organizationId),
      eq(custodyEvents.orderId, f.orderId),
      eq(custodyEvents.fromParty, "delivery_courier"),
      eq(custodyEvents.toParty, "customer"),
    ));
    expect(finalCustody).toHaveLength(1);
    expect(finalCustody[0].actorId).toBe(courierA.courierId);
  });

  it("L11-A03e: forced concurrent barrier schedule 2 — assignDelivery holds route_stops lock while recordDeliveryAttempt blocks directly on it, then superseded attempt rejects with zero custody writes", async () => {
    const { f } = await moveEconomyOrderToReady(1_000);
    const courierA = await createActiveCourierShift(f.organizationId);
    const courierB = await createActiveCourierShift(f.organizationId);

    const dispatched = await assignDelivery(db, f.dispatcher, {
      orderId: f.orderId,
      shiftId: courierA.shiftId,
      key: `l11-a03e-init-${rid()}`,
    });
    await arriveStop(db, courierA.principal, {
      stopId: dispatched.stopId,
      key: `l11-a03e-arr-${rid()}`,
    });

    const orderBlocker = new Client({ connectionString: process.env.TEST_DATABASE_URL! });
    const inspector = new Client({ connectionString: process.env.TEST_DATABASE_URL! });
    await Promise.all([orderBlocker.connect(), inspector.connect()]);
    let orderBlockerOpen = false;
    let reassignPromise: Promise<{ stopId: string; state: string }> | undefined;
    let deliverPromise: Promise<unknown> | undefined;
    let reassignedStopId = "";

    try {
      const [{ pid: blockerPid }] = (await orderBlocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows;
      await orderBlocker.query("BEGIN");
      orderBlockerOpen = true;
      await orderBlocker.query("SELECT id FROM orders WHERE id = $1 FOR UPDATE", [f.orderId]);

      // Launch assignDelivery first: it acquires order-dispatch advisory lock, shiftB FOR SHARE,
      // and route_stops(stopA) FOR UPDATE, then blocks on orders(orderId) FOR UPDATE held by orderBlocker.
      reassignPromise = assignDelivery(db, f.dispatcher, {
        orderId: f.orderId,
        shiftId: courierB.shiftId,
        key: `l11-a03e-reassign-${rid()}`,
      });
      const assignPid = await waitForBlockedBackend(inspector, blockerPid, "orders");

      // Now launch recordDeliveryAttempt concurrently: it acquires shiftA FOR SHARE, then blocks
      // DIRECTLY on assignDelivery's route_stops(stopA) FOR UPDATE lock.
      deliverPromise = recordDeliveryAttempt(db, courierA.principal, {
        stopId: dispatched.stopId,
        outcome: "delivered",
        recipientProof: { signature: "customer-ok" },
        key: `l11-a03e-deliver-${rid()}`,
      });
      const deliverPid = await waitForBlockedBackend(inspector, assignPid, "route_stops");
      expect(deliverPid).not.toBe(assignPid);

      // Release the barrier so both concurrent transactions complete under genuine lock contention.
      await orderBlocker.query("COMMIT");
      orderBlockerOpen = false;

      const [reassignResult, deliverResult] = await Promise.allSettled([reassignPromise, deliverPromise]);
      expect(reassignResult.status).toBe("fulfilled");
      const reassigned = (reassignResult as PromiseFulfilledResult<{ stopId: string; state: string }>).value;
      expect(reassigned.state).toBe("out_for_delivery");
      reassignedStopId = reassigned.stopId;

      expect(deliverResult.status).toBe("rejected");
      const deliverReason = (deliverResult as PromiseRejectedResult).reason as {
        code?: string;
        cause?: { code?: string };
      };
      expect(deliverReason.code).not.toBe("40P01");
      expect(deliverReason.cause?.code).not.toBe("40P01");
      expect(deliverReason).toBeInstanceOf(AppError);
      expect(["INVALID_TRANSITION", "FORBIDDEN"]).toContain((deliverReason as AppError).code);
    } finally {
      if (orderBlockerOpen) {
        await orderBlocker.query("ROLLBACK").catch(() => undefined);
      }
      await Promise.allSettled([reassignPromise, deliverPromise]);
      await Promise.all([orderBlocker.end().catch(() => undefined), inspector.end().catch(() => undefined)]);
    }

    const [stopAAfterReassign] = await db.select().from(routeStops).where(eq(routeStops.id, dispatched.stopId)).limit(1);
    expect(stopAAfterReassign.state).toBe("rescheduled");

    const [finalOrder] = await db.select().from(orders).where(eq(orders.id, f.orderId)).limit(1);
    expect(finalOrder.lifecycleState).toBe("out_for_delivery");

    const finalDeliveryCustody = await db.select().from(custodyEvents).where(and(
      eq(custodyEvents.organizationId, f.organizationId),
      eq(custodyEvents.orderId, f.orderId),
      eq(custodyEvents.fromParty, "delivery_courier"),
      eq(custodyEvents.toParty, "customer"),
    ));
    expect(finalDeliveryCustody).toHaveLength(0);

    const finalDeliveryStops = await db.select().from(routeStops).where(and(
      eq(routeStops.organizationId, f.organizationId),
      eq(routeStops.orderId, f.orderId),
      eq(routeStops.kind, "delivery"),
    ));
    const activeDeliveryStops = finalDeliveryStops.filter(s => ACTIVE_STOP_STATES.has(s.state));
    expect(finalDeliveryStops).toHaveLength(2);
    expect(activeDeliveryStops).toHaveLength(1);
    expect(activeDeliveryStops[0].id).toBe(reassignedStopId);
    expect(activeDeliveryStops[0].state).toBe("pending");
    expect(activeDeliveryStops[0].assignedCourierId).toBe(courierB.courierId);
  });

  it("L11-A04-server: POST /api/v1/evidence and /api/v1/evidence/:id/upload enforce X-Expected-Actor header with full before/after state snapshot equality", async () => {
    const f = await seedFullOrder(db, { state: "pickup_assigned" });
    const [courierUser] = await db.select({ phone: users.phone }).from(users).where(eq(users.id, f.courierId)).limit(1);
    expect(courierUser?.phone).toBeTruthy();

    const courierSession = await login(app, {
      organizationId: f.organizationId,
      phone: courierUser.phone!,
      roles: ["courier"],
    });
    expect(courierSession.status).toBe(200);
    expect(courierSession.body.userId).toBe(f.courierId);

    const otherUserId = await seedUser(db, f.organizationId);
    const imgBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const sha256 = createHash("sha256").update(imgBytes).digest("hex");
    const contentBase64 = imgBytes.toString("base64");
    const registerPayload = {
      ownerType: "order",
      ownerId: f.orderId,
      objectKey: `evidence/l11-a04-${rid()}.png`,
      sha256,
      purpose: "intake_condition",
      mimeType: "image/png",
      sizeBytes: imgBytes.byteLength,
    };

    // Snapshot relevant state BEFORE rejected POST /api/v1/evidence (L11R2-F07)
    const beforeRegister409 = await captureEvidenceSnapshot(f.organizationId, f.orderId);

    const registerKey = `l11-a04-reg-${rid()}`;
    const registerMismatch = await app.inject({
      method: "POST",
      url: "/api/v1/evidence",
      headers: {
        cookie: courierSession.cookie,
        "idempotency-key": registerKey,
        "x-expected-actor": `${f.organizationId}:${otherUserId}`,
      },
      payload: registerPayload,
    });
    expect(registerMismatch.statusCode).toBe(409);
    expect(registerMismatch.json().error).toMatchObject({
      code: "CONFLICT_VERSION",
      message: "ACTOR_SESSION_MISMATCH",
    });

    const afterRegister409 = await captureEvidenceSnapshot(f.organizationId, f.orderId);
    expect(afterRegister409).toEqual(beforeRegister409);

    // Retry with the exact same Idempotency-Key and matching X-Expected-Actor to prove the 409 did not poison idempotency.
    const registerMatch = await app.inject({
      method: "POST",
      url: "/api/v1/evidence",
      headers: {
        cookie: courierSession.cookie,
        "idempotency-key": registerKey,
        "x-expected-actor": `${f.organizationId}:${f.courierId}`,
      },
      payload: registerPayload,
    });
    expect(registerMatch.statusCode).toBe(200);
    const registered = registerMatch.json() as { evidenceId: string; status: string };
    expect(registered.evidenceId).toBeTruthy();
    expect(registered.status).toBe("pending_upload");

    // Snapshot relevant state BEFORE rejected POST /api/v1/evidence/:id/upload (L11R2-F07)
    const beforeUpload409 = await captureEvidenceSnapshot(f.organizationId, f.orderId);

    const uploadKey = `l11-a04-up-${rid()}`;
    const uploadMismatch = await app.inject({
      method: "POST",
      url: `/api/v1/evidence/${registered.evidenceId}/upload`,
      headers: {
        cookie: courierSession.cookie,
        "idempotency-key": uploadKey,
        "x-expected-actor": `${f.organizationId}:${otherUserId}`,
      },
      payload: {
        contentBase64,
        mimeType: "image/png",
      },
    });
    expect(uploadMismatch.statusCode).toBe(409);
    expect(uploadMismatch.json().error).toMatchObject({
      code: "CONFLICT_VERSION",
      message: "ACTOR_SESSION_MISMATCH",
    });

    const afterUpload409 = await captureEvidenceSnapshot(f.organizationId, f.orderId);
    expect(afterUpload409).toEqual(beforeUpload409);

    const storageRoot = resolve(process.env.EVIDENCE_STORAGE_DIR ?? resolve(process.cwd(), ".evidence-storage"));
    const storedBytesPath = resolve(storageRoot, f.organizationId, `${registered.evidenceId}.bin`);
    expect(existsSync(storedBytesPath)).toBe(false);

    // Retry with the exact same Idempotency-Key and matching X-Expected-Actor to prove the 409 did not poison idempotency.
    const uploadMatch = await app.inject({
      method: "POST",
      url: `/api/v1/evidence/${registered.evidenceId}/upload`,
      headers: {
        cookie: courierSession.cookie,
        "idempotency-key": uploadKey,
        "x-expected-actor": `${f.organizationId}:${f.courierId}`,
      },
      payload: {
        contentBase64,
        mimeType: "image/png",
      },
    });
    expect(uploadMatch.statusCode).toBe(200);
    expect(uploadMatch.json()).toMatchObject({
      evidenceId: registered.evidenceId,
      status: "verified",
      sha256,
    });

    const [assetAfterUploadMatch] = await db.select().from(evidenceAssets).where(
      eq(evidenceAssets.id, registered.evidenceId),
    ).limit(1);
    expect(assetAfterUploadMatch.status).toBe("verified");
    const auditsAfterUploadMatch = await db.select().from(auditEvents).where(and(
      eq(auditEvents.organizationId, f.organizationId),
      eq(auditEvents.resourceType, "evidence"),
      eq(auditEvents.resourceId, registered.evidenceId),
    ));
    expect(auditsAfterUploadMatch).toHaveLength(1);
    expect(auditsAfterUploadMatch[0].action).toBe("evidence.verified");
  });

  it("L11-A04-f02: stable upload identity prevents duplicate assets and events on lost responses after register commit and after upload commit", async () => {
    const f = await seedFullOrder(db, { state: "pickup_assigned" });
    const [courierUser] = await db.select({ phone: users.phone }).from(users).where(eq(users.id, f.courierId)).limit(1);
    const courierSession = await login(app, {
      organizationId: f.organizationId,
      phone: courierUser.phone!,
      roles: ["courier"],
    });
    expect(courierSession.status).toBe(200);

    const expectedActor = `${f.organizationId}:${f.courierId}`;

    // Case 1: Lost response after POST /api/v1/evidence commits; client falls back and retries with exact same stable keys.
    const img1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 10, 20, 30, 40]);
    const sha1 = createHash("sha256").update(img1).digest("hex");
    const logicalId1 = rid();
    const registerKey1 = `ev-reg:${logicalId1}`;
    const uploadKey1 = `ev-up:${logicalId1}`;
    const objectKey1 = `evidence/order/${f.orderId}/${logicalId1}-lost-reg.png`;

    const reg1Initial = await app.inject({
      method: "POST",
      url: "/api/v1/evidence",
      headers: {
        cookie: courierSession.cookie,
        "idempotency-key": registerKey1,
        "x-expected-actor": expectedActor,
      },
      payload: {
        ownerType: "order",
        ownerId: f.orderId,
        objectKey: objectKey1,
        sha256: sha1,
        purpose: "intake_condition",
        mimeType: "image/png",
        sizeBytes: img1.byteLength,
        key: registerKey1,
      },
    });
    expect(reg1Initial.statusCode).toBe(200);
    const ev1Id = (reg1Initial.json() as { evidenceId: string }).evidenceId;

    // Client lost the response and retries register + upload with the exact same stable keys.
    const reg1Retry = await app.inject({
      method: "POST",
      url: "/api/v1/evidence",
      headers: {
        cookie: courierSession.cookie,
        "idempotency-key": registerKey1,
        "x-expected-actor": expectedActor,
      },
      payload: {
        ownerType: "order",
        ownerId: f.orderId,
        objectKey: objectKey1,
        sha256: sha1,
        purpose: "intake_condition",
        mimeType: "image/png",
        sizeBytes: img1.byteLength,
        key: registerKey1,
      },
    });
    expect(reg1Retry.statusCode).toBe(200);
    expect((reg1Retry.json() as { evidenceId: string }).evidenceId).toBe(ev1Id);

    const up1 = await app.inject({
      method: "POST",
      url: `/api/v1/evidence/${ev1Id}/upload`,
      headers: {
        cookie: courierSession.cookie,
        "idempotency-key": uploadKey1,
        "x-expected-actor": expectedActor,
      },
      payload: {
        contentBase64: img1.toString("base64"),
        mimeType: "image/png",
        key: uploadKey1,
      },
    });
    expect(up1.statusCode).toBe(200);

    // Case 2: Lost response after BOTH register and upload commit; client retries both with exact same stable keys.
    const reg1SecondRetry = await app.inject({
      method: "POST",
      url: "/api/v1/evidence",
      headers: {
        cookie: courierSession.cookie,
        "idempotency-key": registerKey1,
        "x-expected-actor": expectedActor,
      },
      payload: {
        ownerType: "order",
        ownerId: f.orderId,
        objectKey: objectKey1,
        sha256: sha1,
        purpose: "intake_condition",
        mimeType: "image/png",
        sizeBytes: img1.byteLength,
        key: registerKey1,
      },
    });
    expect(reg1SecondRetry.statusCode).toBe(200);
    expect((reg1SecondRetry.json() as { evidenceId: string }).evidenceId).toBe(ev1Id);

    const up1RetryAfterCommit = await app.inject({
      method: "POST",
      url: `/api/v1/evidence/${ev1Id}/upload`,
      headers: {
        cookie: courierSession.cookie,
        "idempotency-key": uploadKey1,
        "x-expected-actor": expectedActor,
      },
      payload: {
        contentBase64: img1.toString("base64"),
        mimeType: "image/png",
        key: uploadKey1,
      },
    });
    expect(up1RetryAfterCommit.statusCode).toBe(200);
    expect(up1RetryAfterCommit.json()).toMatchObject({
      evidenceId: ev1Id,
      status: "verified",
      sha256: sha1,
    });

    // Verify exact 1 evidence_assets row and exact 1 evidence.verified audit + outbox event.
    const finalAssets = await db.select().from(evidenceAssets).where(and(
      eq(evidenceAssets.organizationId, f.organizationId),
      eq(evidenceAssets.ownerId, f.orderId),
    ));
    expect(finalAssets).toHaveLength(1);
    expect(finalAssets[0].id).toBe(ev1Id);
    expect(finalAssets[0].status).toBe("verified");

    const finalAudits = await db.select().from(auditEvents).where(and(
      eq(auditEvents.organizationId, f.organizationId),
      eq(auditEvents.resourceType, "evidence"),
      eq(auditEvents.resourceId, ev1Id),
    ));
    expect(finalAudits).toHaveLength(1);
    expect(finalAudits[0].action).toBe("evidence.verified");

    const finalOutbox = await db.select().from(outboxEvents).where(and(
      eq(outboxEvents.organizationId, f.organizationId),
      eq(outboxEvents.aggregateType, "evidence"),
      eq(outboxEvents.aggregateId, ev1Id),
    ));
    expect(finalOutbox).toHaveLength(1);
    expect(finalOutbox[0].eventType).toBe("evidence.verified");
  });
});

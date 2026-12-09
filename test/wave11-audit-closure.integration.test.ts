import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { buildApp } from "../src/api/server.js";
import { AppError } from "../src/core/errors.js";
import { createDb, type Db } from "../src/db/client.js";
import {
  auditEvents, courierShifts, custodyEvents, evidenceAssets, orders, outboxEvents, routes, routeStops, users,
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

  it("L11-A03d: deterministic ordering 1 — recordDeliveryAttempt(delivered) wins first, then assignDelivery rejects with INVALID_TRANSITION", async () => {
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

    const delivered = await recordDeliveryAttempt(db, courierA.principal, {
      stopId: dispatched.stopId,
      outcome: "delivered",
      recipientProof: { signature: "customer-ok" },
      key: `l11-a03d-deliver-${rid()}`,
    });
    expect(delivered.state).toBe("delivered");

    const [orderAfterDeliver] = await db.select().from(orders).where(eq(orders.id, f.orderId)).limit(1);
    expect(orderAfterDeliver.lifecycleState).toBe("delivered");
    const [stopAfterDeliver] = await db.select().from(routeStops).where(eq(routeStops.id, dispatched.stopId)).limit(1);
    expect(stopAfterDeliver.state).toBe("completed");
    const custodyAfterDeliver = await db.select().from(custodyEvents).where(and(
      eq(custodyEvents.organizationId, f.organizationId),
      eq(custodyEvents.orderId, f.orderId),
      eq(custodyEvents.fromParty, "delivery_courier"),
      eq(custodyEvents.toParty, "customer"),
    ));
    expect(custodyAfterDeliver).toHaveLength(1);
    expect(custodyAfterDeliver[0].actorId).toBe(courierA.courierId);

    await expect(assignDelivery(db, f.dispatcher, {
      orderId: f.orderId,
      shiftId: courierB.shiftId,
      key: `l11-a03d-reassign-${rid()}`,
    })).rejects.toMatchObject({ code: "INVALID_TRANSITION" });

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

  it("L11-A03e: deterministic ordering 2 — assignDelivery supersedes stop first, then superseded recordDeliveryAttempt rejects with zero custody writes", async () => {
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

    const reassigned = await assignDelivery(db, f.dispatcher, {
      orderId: f.orderId,
      shiftId: courierB.shiftId,
      key: `l11-a03e-reassign-${rid()}`,
    });
    expect(reassigned.state).toBe("out_for_delivery");

    const [stopAAfterReassign] = await db.select().from(routeStops).where(eq(routeStops.id, dispatched.stopId)).limit(1);
    expect(stopAAfterReassign.state).toBe("rescheduled");
    const [stopBAfterReassign] = await db.select().from(routeStops).where(eq(routeStops.id, reassigned.stopId)).limit(1);
    expect(stopBAfterReassign.state).toBe("pending");
    expect(stopBAfterReassign.assignedCourierId).toBe(courierB.courierId);

    let deliverErr: unknown;
    try {
      await recordDeliveryAttempt(db, courierA.principal, {
        stopId: dispatched.stopId,
        outcome: "delivered",
        recipientProof: { signature: "customer-ok" },
        key: `l11-a03e-deliver-${rid()}`,
      });
    } catch (err) {
      deliverErr = err;
    }
    expect(deliverErr).toBeInstanceOf(AppError);
    expect(["INVALID_TRANSITION", "FORBIDDEN"]).toContain((deliverErr as AppError).code);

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
    expect(activeDeliveryStops[0].id).toBe(reassigned.stopId);
    expect(activeDeliveryStops[0].state).toBe("pending");
    expect(activeDeliveryStops[0].assignedCourierId).toBe(courierB.courierId);
  });

  it("L11-A04-server: POST /api/v1/evidence and /api/v1/evidence/:id/upload enforce X-Expected-Actor header", async () => {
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

    const assetsAfterRegisterMismatch = await db.select().from(evidenceAssets).where(and(
      eq(evidenceAssets.organizationId, f.organizationId),
      eq(evidenceAssets.ownerId, f.orderId),
    ));
    expect(assetsAfterRegisterMismatch).toHaveLength(0);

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

    const [assetAfterUploadMismatch] = await db.select().from(evidenceAssets).where(
      eq(evidenceAssets.id, registered.evidenceId),
    ).limit(1);
    expect(assetAfterUploadMismatch).toBeDefined();
    expect(assetAfterUploadMismatch.status).toBe("pending_upload");
    expect(assetAfterUploadMismatch.deletedAt).toBeNull();
    const storageRoot = resolve(process.env.EVIDENCE_STORAGE_DIR ?? resolve(process.cwd(), ".evidence-storage"));
    const storedBytesPath = resolve(storageRoot, f.organizationId, `${registered.evidenceId}.bin`);
    expect(existsSync(storedBytesPath)).toBe(false);

    const auditsAfterUploadMismatch = await db.select().from(auditEvents).where(and(
      eq(auditEvents.organizationId, f.organizationId),
      eq(auditEvents.resourceType, "evidence"),
      eq(auditEvents.resourceId, registered.evidenceId),
    ));
    expect(auditsAfterUploadMismatch).toHaveLength(0);

    const outboxAfterUploadMismatch = await db.select().from(outboxEvents).where(and(
      eq(outboxEvents.organizationId, f.organizationId),
      eq(outboxEvents.aggregateType, "evidence"),
      eq(outboxEvents.aggregateId, registered.evidenceId),
    ));
    expect(outboxAfterUploadMismatch).toHaveLength(0);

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
});

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, asc, eq, sql } from "drizzle-orm";
import { buildApp } from "../src/api/server.js";
import { createDb, type Db } from "../src/db/client.js";
import {
  customerInvoices, ledgerAccounts, ledgerEntries, ledgerJournals, membershipRoles, memberships,
  orders, outboxEvents, partnerContracts, partnerPriceVersions, partners, partnerServiceAccruals, paymentIntents,
  refunds, routes, routeStops,
} from "../src/db/schema.js";
import { fixtureUtcDate, makePrincipal, seedUser } from "./fixtures.js";
import { seedFullOrder, seedPartner, seedPartnerForOrder, seedSeal } from "./operations-fixtures.js";
import { login } from "./api/_fixtures.js";
import { cancelOrder, getOrderTimeline } from "../src/services/orders.js";
import {
  capturePayment, createCustomerInvoice, ensureLedgerAccounts, postRevenueRecognitionJournalTx,
  refundPayment,
} from "../src/services/finance.js";
import { markChargeback } from "../src/services/payment-inbox.js";
import { recordIntake } from "../src/services/intake.js";
import {
  assignOrderToPartner, completeProcessing, receiveHandoff, recordQualityCheck,
  startInspection, startProcessing,
} from "../src/services/partner.js";
import { arriveStop, assignDelivery, closeOrder, recordDeliveryAttempt } from "../src/services/delivery.js";
import { setMembershipState } from "../src/services/admin.js";

const rid = () => randomUUID();

function extractCookie(setCookieHeader: string | string[] | undefined, name: string): string | undefined {
  const values = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  for (const header of values) {
    const pair = header.split(";")[0]?.trim();
    if (pair?.startsWith(`${name}=`)) return pair;
  }
  return undefined;
}

describe.skipIf(!process.env.TEST_DATABASE_URL)("Wave 11 Remediation Integration Suite", () => {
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

  async function moveEconomyOrderToQualityCheckReady(intakeWeightGrams = 1_000) {
    const f = await seedFullOrder(db, { state: "pickup_assigned", tier: "economy" });
    const partner = await seedPartnerForOrder(db, f);
    const seal = await seedSeal(db, f.organizationId);
    const bag = `BAG-W11-${rid().slice(0, 8)}`;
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
    return { f, partner, seal, bag, intake };
  }

  // 1. R5 (F-XC-03)
  it("R5 (F-XC-03): cancelling an unpaid order with retainedKopeks > 0 throws RETAINED_EXCEEDS_CAPTURED (FINANCIAL_HOLD) and leaves no uncollectible open invoice", async () => {
    const f = await seedFullOrder(db, { state: "scheduled" });
    const finance = makePrincipal(f.organizationId, await seedUser(db, f.organizationId), ["platform_finance"]);

    const inv = await createCustomerInvoice(db, finance, { orderId: f.orderId, key: `inv-r5-${rid()}` });
    expect(inv.totalKopeks).toBe(100);

    await expect(cancelOrder(db, f.dispatcher, {
      orderId: f.orderId,
      reason: "Attempt to retain on unpaid order",
      retainedKopeks: 50,
      key: `can-r5-fail-${rid()}`,
    })).rejects.toMatchObject({
      code: "FINANCIAL_HOLD",
      message: "RETAINED_EXCEEDS_CAPTURED",
    });

    const [orderAfterReject] = await db.select().from(orders).where(eq(orders.id, f.orderId)).limit(1);
    expect(orderAfterReject.lifecycleState).toBe("scheduled");

    const cancelled = await cancelOrder(db, f.dispatcher, {
      orderId: f.orderId,
      reason: "Normal cancel on unpaid order",
      retainedKopeks: 0,
      key: `can-r5-ok-${rid()}`,
    });
    expect(cancelled.state).toBe("cancelled");

    const openInvoices = await db.select().from(customerInvoices).where(and(
      eq(customerInvoices.orderId, f.orderId),
      eq(customerInvoices.state, "open"),
    ));
    expect(openInvoices).toHaveLength(0);
  });

  it("R5b: cancelOrder enforces availableUncommitted when a pending refund already exists", async () => {
    const f = await seedFullOrder(db, { state: "scheduled" });
    const finance = makePrincipal(f.organizationId, await seedUser(db, f.organizationId), ["platform_finance"]);

    const inv = await createCustomerInvoice(db, finance, { orderId: f.orderId, key: `inv-r5b-${rid()}` });
    expect(inv.totalKopeks).toBe(100);
    const cap = await capturePayment(db, finance, {
      orderId: f.orderId,
      amountKopeks: inv.totalKopeks,
      key: `cap-r5b-${rid()}`,
    });

    await db.insert(refunds).values({
      organizationId: f.organizationId,
      paymentIntentId: cap.paymentIntentId,
      amountKopeks: 60,
      state: "pending",
      reason: "Pending partial refund before cancel",
      idempotencyKey: `pend-ref-r5b-${rid()}`,
    });

    // netCaptured = 100, availableUncommitted = 40 -> retaining 50 exceeds uncommitted funds.
    await expect(cancelOrder(db, f.dispatcher, {
      orderId: f.orderId,
      reason: "Attempt to retain above uncommitted funds",
      retainedKopeks: 50,
      key: `can-r5b-over-${rid()}`,
    })).rejects.toMatchObject({
      code: "FINANCIAL_HOLD",
      message: "RETAINED_EXCEEDS_CAPTURED",
    });

    // Retaining 30 (<= 40) cancels cleanly, owes 10 refund, and marks the 30-kopek invoice paid.
    const ok = await cancelOrder(db, f.dispatcher, {
      orderId: f.orderId,
      reason: "Cancel within uncommitted balance",
      retainedKopeks: 30,
      deferRefundSettlement: true,
      key: `can-r5b-ok-${rid()}`,
    });
    expect(ok.state).toBe("cancelled");
    expect(ok.owedRefundKopeks).toBe(10);

    const [updatedInv] = await db.select().from(customerInvoices).where(eq(customerInvoices.id, inv.invoiceId)).limit(1);
    expect(updatedInv.totalKopeks).toBe(30);
    expect(updatedInv.state).toBe("paid");
  });

  // 2. R6 (F-A6-01)
  it("R6 (F-A6-01): closing a paid order posts a balanced revenue_recognition journal debiting advances and crediting revenue (idempotent)", async () => {
    const { f, partner } = await moveEconomyOrderToQualityCheckReady(1_000);
    const finance = makePrincipal(f.organizationId, await seedUser(db, f.organizationId), ["platform_finance"]);

    const inv = await createCustomerInvoice(db, finance, { orderId: f.orderId, key: `inv-r6-${rid()}` });
    await capturePayment(db, finance, { orderId: f.orderId, amountKopeks: inv.totalKopeks, key: `cap-r6-${rid()}` });

    await recordQualityCheck(db, partner.principal, {
      orderId: f.orderId,
      results: [],
      bagPassed: true,
      key: `qc-r6-${rid()}`,
    });
    const dispatched = await assignDelivery(db, f.dispatcher, {
      orderId: f.orderId,
      shiftId: f.shiftId,
      key: `disp-r6-${rid()}`,
    });
    await arriveStop(db, f.courier, { stopId: dispatched.stopId, key: `arr-r6-${rid()}` });
    await recordDeliveryAttempt(db, f.courier, {
      stopId: dispatched.stopId,
      outcome: "delivered",
      recipientProof: { signature: "ok" },
      key: `del-r6-${rid()}`,
    });

    const closeKey = `close-r6-${rid()}`;
    const closed = await closeOrder(db, finance, { orderId: f.orderId, key: closeKey });
    expect(closed.state).toBe("closed");

    // Replay with the same idempotency key and verify postRevenueRecognitionJournalTx directly.
    const replayed = await closeOrder(db, finance, { orderId: f.orderId, key: closeKey });
    expect(replayed.state).toBe("closed");

    const journals = await db.select().from(ledgerJournals).where(and(
      eq(ledgerJournals.organizationId, f.organizationId),
      eq(ledgerJournals.sourceType, "revenue_recognition"),
      eq(ledgerJournals.sourceId, f.orderId),
    ));
    expect(journals).toHaveLength(1);

    const directReplayJournalId = await db.transaction(tx =>
      postRevenueRecognitionJournalTx(tx, {
        organizationId: f.organizationId,
        orderId: f.orderId,
        amountKopeks: inv.totalKopeks,
      }),
    );
    expect(directReplayJournalId).toBe(journals[0].id);

    const journalsAfterDirectReplay = await db.select().from(ledgerJournals).where(and(
      eq(ledgerJournals.organizationId, f.organizationId),
      eq(ledgerJournals.sourceType, "revenue_recognition"),
      eq(ledgerJournals.sourceId, f.orderId),
    ));
    expect(journalsAfterDirectReplay).toHaveLength(1);

    const entries = await db.select({
      code: ledgerAccounts.code,
      debitKopeks: ledgerEntries.debitKopeks,
      creditKopeks: ledgerEntries.creditKopeks,
    })
      .from(ledgerEntries)
      .innerJoin(ledgerAccounts, eq(ledgerAccounts.id, ledgerEntries.accountId))
      .where(eq(ledgerEntries.journalId, journals[0].id));

    expect(entries).toHaveLength(2);
    const totalDebit = entries.reduce((sum, e) => sum + e.debitKopeks, 0);
    const totalCredit = entries.reduce((sum, e) => sum + e.creditKopeks, 0);
    expect(totalDebit).toBe(inv.totalKopeks);
    expect(totalCredit).toBe(inv.totalKopeks);
    expect(entries.find(e => e.code === "advances")).toMatchObject({ debitKopeks: inv.totalKopeks, creditKopeks: 0 });
    expect(entries.find(e => e.code === "revenue")).toMatchObject({ debitKopeks: 0, creditKopeks: inv.totalKopeks });
  });

  it("R6b: closeOrder on a disputed order still recognizes revenue so advances are not stranded", async () => {
    const { f, partner } = await moveEconomyOrderToQualityCheckReady(1_000);
    const finance = makePrincipal(f.organizationId, await seedUser(db, f.organizationId), ["platform_finance"]);

    const inv = await createCustomerInvoice(db, finance, { orderId: f.orderId, key: `inv-r6b-${rid()}` });
    const cap = await capturePayment(db, finance, {
      orderId: f.orderId,
      amountKopeks: inv.totalKopeks,
      key: `cap-r6b-${rid()}`,
    });
    await markChargeback(db, finance, {
      paymentIntentId: cap.paymentIntentId,
      reason: "Dispute before delivery/closure",
      key: `cb-r6b-${rid()}`,
    });

    await recordQualityCheck(db, partner.principal, {
      orderId: f.orderId,
      results: [],
      bagPassed: true,
      key: `qc-r6b-${rid()}`,
    });
    const dispatched = await assignDelivery(db, f.dispatcher, {
      orderId: f.orderId,
      shiftId: f.shiftId,
      key: `disp-r6b-${rid()}`,
    });
    await arriveStop(db, f.courier, { stopId: dispatched.stopId, key: `arr-r6b-${rid()}` });
    await recordDeliveryAttempt(db, f.courier, {
      stopId: dispatched.stopId,
      outcome: "delivered",
      recipientProof: { signature: "ok" },
      key: `del-r6b-${rid()}`,
    });

    const closed = await closeOrder(db, finance, { orderId: f.orderId, key: `close-r6b-${rid()}` });
    expect(closed.state).toBe("closed");

    const journals = await db.select().from(ledgerJournals).where(and(
      eq(ledgerJournals.organizationId, f.organizationId),
      eq(ledgerJournals.sourceType, "revenue_recognition"),
      eq(ledgerJournals.sourceId, f.orderId),
    ));
    expect(journals).toHaveLength(1);

    const [advancesAccount] = await db.select().from(ledgerAccounts).where(and(
      eq(ledgerAccounts.organizationId, f.organizationId),
      eq(ledgerAccounts.code, "advances"),
    )).limit(1);
    const advanceEntries = await db.select({
      debitKopeks: ledgerEntries.debitKopeks,
      creditKopeks: ledgerEntries.creditKopeks,
    }).from(ledgerEntries)
      .innerJoin(ledgerJournals, eq(ledgerJournals.id, ledgerEntries.journalId))
      .where(and(
        eq(ledgerJournals.organizationId, f.organizationId),
        eq(ledgerEntries.accountId, advancesAccount.id),
      ));
    const netAdvances = advanceEntries.reduce((sum, e) => sum + e.creditKopeks - e.debitKopeks, 0);
    expect(netAdvances).toBe(0);
  });

  // 3. R7 (F-A6-02)
  it("R7 (F-A6-02): markChargeback rejects refunded intents, posts balanced chargeback journal on captured intents, and is idempotent on disputed intents", async () => {
    // Part A: fully refunded intent is rejected
    const fRefunded = await seedFullOrder(db, { state: "scheduled" });
    const finA = makePrincipal(fRefunded.organizationId, await seedUser(db, fRefunded.organizationId), ["platform_finance"]);
    const invA = await createCustomerInvoice(db, finA, { orderId: fRefunded.orderId, key: `inv-r7a-${rid()}` });
    const capA = await capturePayment(db, finA, { orderId: fRefunded.orderId, amountKopeks: invA.totalKopeks, key: `cap-r7a-${rid()}` });
    await refundPayment(db, finA, {
      paymentIntentId: capA.paymentIntentId,
      amountKopeks: invA.totalKopeks,
      reason: "Full refund before chargeback",
      key: `ref-r7a-${rid()}`,
    });

    await expect(markChargeback(db, finA, {
      paymentIntentId: capA.paymentIntentId,
      reason: "Dispute after refund",
      key: `cb-r7a-${rid()}`,
    })).rejects.toMatchObject({
      code: "INVALID_TRANSITION",
      message: "PAYMENT_ALREADY_REFUNDED",
    });

    // Part B: captured intent posts balanced chargebacks/clearing journal and repeated call on disputed intent is idempotent
    const fCap = await seedFullOrder(db, { state: "scheduled" });
    const finB = makePrincipal(fCap.organizationId, await seedUser(db, fCap.organizationId), ["platform_finance"]);
    const invB = await createCustomerInvoice(db, finB, { orderId: fCap.orderId, key: `inv-r7b-${rid()}` });
    const capB = await capturePayment(db, finB, { orderId: fCap.orderId, amountKopeks: invB.totalKopeks, key: `cap-r7b-${rid()}` });

    const first = await markChargeback(db, finB, {
      paymentIntentId: capB.paymentIntentId,
      reason: "Customer card dispute",
      key: `cb-r7b-1-${rid()}`,
    });
    expect(first).toMatchObject({ paymentIntentId: capB.paymentIntentId, state: "disputed", replayed: false });

    const [intentAfter] = await db.select().from(paymentIntents).where(eq(paymentIntents.id, capB.paymentIntentId)).limit(1);
    expect(intentAfter.state).toBe("disputed");

    const journals = await db.select().from(ledgerJournals).where(and(
      eq(ledgerJournals.organizationId, fCap.organizationId),
      eq(ledgerJournals.sourceType, "chargeback"),
      eq(ledgerJournals.sourceId, capB.paymentIntentId),
    ));
    expect(journals).toHaveLength(1);

    const entries = await db.select({
      code: ledgerAccounts.code,
      debitKopeks: ledgerEntries.debitKopeks,
      creditKopeks: ledgerEntries.creditKopeks,
    })
      .from(ledgerEntries)
      .innerJoin(ledgerAccounts, eq(ledgerAccounts.id, ledgerEntries.accountId))
      .where(eq(ledgerEntries.journalId, journals[0].id));

    expect(entries).toHaveLength(2);
    expect(entries.find(e => e.code === "chargebacks")).toMatchObject({ debitKopeks: invB.totalKopeks, creditKopeks: 0 });
    expect(entries.find(e => e.code === "clearing")).toMatchObject({ debitKopeks: 0, creditKopeks: invB.totalKopeks });

    // Second call with a distinct idempotency key on the already-disputed intent is idempotent
    const second = await markChargeback(db, finB, {
      paymentIntentId: capB.paymentIntentId,
      reason: "Duplicate webhook/operator retry",
      key: `cb-r7b-2-${rid()}`,
    });
    expect(second).toMatchObject({ paymentIntentId: capB.paymentIntentId, state: "disputed", replayed: false });

    const journalsAfterSecond = await db.select().from(ledgerJournals).where(and(
      eq(ledgerJournals.organizationId, fCap.organizationId),
      eq(ledgerJournals.sourceType, "chargeback"),
      eq(ledgerJournals.sourceId, capB.paymentIntentId),
    ));
    expect(journalsAfterSecond).toHaveLength(1);
  });

  // 4. R8 (F-A2-07)
  it("R8 (F-A2-07): assignOrderToPartner rejects delivered/cancelled states and is idempotent when reassigned to the same partner without bumping version", async () => {
    const fCancelled = await seedFullOrder(db, { state: "scheduled" });
    const pCancelled = await seedPartner(db, fCancelled.organizationId);
    await cancelOrder(db, fCancelled.principal, {
      orderId: fCancelled.orderId,
      reason: "Cancel before partner assignment",
      key: `can-r8-${rid()}`,
    });
    await expect(assignOrderToPartner(db, fCancelled.dispatcher, {
      orderId: fCancelled.orderId,
      partnerId: pCancelled.partnerId,
      key: `assign-can-r8-${rid()}`,
    })).rejects.toMatchObject({
      code: "INVALID_TRANSITION",
      message: "ORDER_NOT_ASSIGNABLE_TO_PARTNER",
    });

    const fDelivered = await seedFullOrder(db, { state: "scheduled" });
    const pDelivered = await seedPartner(db, fDelivered.organizationId);
    await db.update(orders).set({ lifecycleState: "delivered" }).where(eq(orders.id, fDelivered.orderId));
    await expect(assignOrderToPartner(db, fDelivered.dispatcher, {
      orderId: fDelivered.orderId,
      partnerId: pDelivered.partnerId,
      key: `assign-del-r8-${rid()}`,
    })).rejects.toMatchObject({
      code: "INVALID_TRANSITION",
      message: "ORDER_NOT_ASSIGNABLE_TO_PARTNER",
    });

    // Idempotent same-partner assignment does not bump version
    const fOk = await seedFullOrder(db, { state: "pickup_assigned" });
    const pOk = await seedPartner(db, fOk.organizationId);
    const [before] = await db.select({ version: orders.version }).from(orders).where(eq(orders.id, fOk.orderId)).limit(1);

    const firstAssign = await assignOrderToPartner(db, fOk.dispatcher, {
      orderId: fOk.orderId,
      partnerId: pOk.partnerId,
      key: `assign-ok-1-${rid()}`,
    });
    expect(firstAssign).toMatchObject({ orderId: fOk.orderId, partnerId: pOk.partnerId, replayed: false });

    const [afterFirst] = await db.select({ version: orders.version, assignedPartnerId: orders.assignedPartnerId })
      .from(orders).where(eq(orders.id, fOk.orderId)).limit(1);
    expect(afterFirst.assignedPartnerId).toBe(pOk.partnerId);
    expect(afterFirst.version).toBe(before.version + 1);

    const secondAssign = await assignOrderToPartner(db, fOk.dispatcher, {
      orderId: fOk.orderId,
      partnerId: pOk.partnerId,
      key: `assign-ok-2-${rid()}`,
    });
    expect(secondAssign).toMatchObject({ orderId: fOk.orderId, partnerId: pOk.partnerId, replayed: false });

    const [afterSecond] = await db.select({ version: orders.version }).from(orders).where(eq(orders.id, fOk.orderId)).limit(1);
    expect(afterSecond.version).toBe(afterFirst.version);
  });

  // 5. R9 (F-A2-06)
  it("R9 (F-A2-06): POST /api/v1/orders/:id/cancel enforces If-Match and expected_version optimistic locking", async () => {
    const f = await seedFullOrder(db, { state: "scheduled" });
    const session = await login(app, {
      organizationId: f.organizationId,
      phone: f.phone,
      roles: ["customer"],
    });
    expect(session.status).toBe(200);

    const [orderRow] = await db.select({ version: orders.version }).from(orders).where(eq(orders.id, f.orderId)).limit(1);

    const staleHeader = await app.inject({
      method: "POST",
      url: `/api/v1/orders/${f.orderId}/cancel`,
      headers: {
        cookie: session.cookie,
        "idempotency-key": `r9-hdr-${rid()}`,
        "if-match": "\"999\"",
      },
      payload: { reason: "Stale If-Match header" },
    });
    expect(staleHeader.statusCode).toBe(409);
    expect(staleHeader.json().error.code).toBe("CONFLICT_VERSION");

    const staleBody = await app.inject({
      method: "POST",
      url: `/api/v1/orders/${f.orderId}/cancel`,
      headers: {
        cookie: session.cookie,
        "idempotency-key": `r9-body-${rid()}`,
      },
      payload: { reason: "Stale expected_version body", expected_version: 999 },
    });
    expect(staleBody.statusCode).toBe(409);
    expect(staleBody.json().error.code).toBe("CONFLICT_VERSION");

    const malformedHeader = await app.inject({
      method: "POST",
      url: `/api/v1/orders/${f.orderId}/cancel`,
      headers: {
        cookie: session.cookie,
        "idempotency-key": `r9-bad-${rid()}`,
        "if-match": "\"abc\"",
      },
      payload: { reason: "Malformed If-Match header" },
    });
    expect(malformedHeader.statusCode).toBe(400);
    expect(malformedHeader.json().error.code).toBe("VALIDATION_ERROR");

    const matching = await app.inject({
      method: "POST",
      url: `/api/v1/orders/${f.orderId}/cancel`,
      headers: {
        cookie: session.cookie,
        "idempotency-key": `r9-ok-${rid()}`,
        "if-match": `"${orderRow.version}"`,
      },
      payload: { reason: "Matching If-Match header" },
    });
    expect(matching.statusCode).toBe(200);
    expect(matching.json()).toMatchObject({ orderId: f.orderId, state: "cancelled" });
  });

  // 6. R10 (F-A2-11)
  it("R10 (F-A2-11): recordQualityCheck emits both order.qc_started and order.qc_passed / order.qc_failed in outbox_events", async () => {
    const passedRun = await moveEconomyOrderToQualityCheckReady(1_000);
    const qcPass = await recordQualityCheck(db, passedRun.partner.principal, {
      orderId: passedRun.f.orderId,
      results: [],
      bagPassed: true,
      key: `qc-pass-r10-${rid()}`,
    });
    expect(qcPass.state).toBe("ready");

    const passEvents = await db.select({ eventType: outboxEvents.eventType })
      .from(outboxEvents)
      .where(eq(outboxEvents.aggregateId, passedRun.f.orderId))
      .orderBy(asc(outboxEvents.createdAt));
    const passTypes = passEvents.map(e => e.eventType);
    expect(passTypes).toContain("order.qc_started");
    expect(passTypes).toContain("order.qc_passed");

    const passTimeline = await getOrderTimeline(db, passedRun.f.principal, passedRun.f.orderId) as Array<{ event_type: string }>;
    const passTimelineTypes = passTimeline.map(e => e.event_type);
    expect(passTimelineTypes).toContain("order.qc_started");
    expect(passTimelineTypes).toContain("order.qc_passed");
    expect(passTimelineTypes.indexOf("order.qc_started")).toBeLessThan(passTimelineTypes.indexOf("order.qc_passed"));

    const failedRun = await moveEconomyOrderToQualityCheckReady(1_000);
    const qcFail = await recordQualityCheck(db, failedRun.partner.principal, {
      orderId: failedRun.f.orderId,
      results: [],
      bagPassed: false,
      note: "Needs rewash",
      key: `qc-fail-r10-${rid()}`,
    });
    expect(qcFail.state).toBe("processing");

    const failEvents = await db.select({ eventType: outboxEvents.eventType })
      .from(outboxEvents)
      .where(eq(outboxEvents.aggregateId, failedRun.f.orderId))
      .orderBy(asc(outboxEvents.createdAt));
    const failTypes = failEvents.map(e => e.eventType);
    expect(failTypes).toContain("order.qc_started");
    expect(failTypes).toContain("order.qc_failed");

    const failTimeline = await getOrderTimeline(db, failedRun.f.principal, failedRun.f.orderId) as Array<{ event_type: string }>;
    const failTimelineTypes = failTimeline.map(e => e.event_type);
    expect(failTimelineTypes).toContain("order.qc_started");
    expect(failTimelineTypes).toContain("order.qc_failed");
    expect(failTimelineTypes.indexOf("order.qc_started")).toBeLessThan(failTimelineTypes.indexOf("order.qc_failed"));
  });

  // 7. R18 (A1 Preview Gate)
  it("R18 (A1 Preview Gate): blocks demo-login without key/cookie when PREVIEW_MODE=enabled and allows after preview-unlock cookie", { timeout: 90_000 }, async () => {
    const prevMode = process.env.PREVIEW_MODE;
    const prevKey = process.env.PREVIEW_ACCESS_KEY;
    try {
      process.env.PREVIEW_MODE = "enabled";
      process.env.PREVIEW_ACCESS_KEY = "secret-test-key";

      const seedRes = await app.inject({ method: "POST", url: "/api/v1/dev/seed", payload: {} });
      expect(seedRes.statusCode).toBe(200);
      const demoOrgId = (seedRes.json() as { organizationId: string }).organizationId;

      const blocked = await app.inject({
        method: "POST",
        url: "/api/v1/auth/demo-login",
        payload: {
          organizationId: demoOrgId,
          phone: "+79990000001",
          roles: ["customer"],
        },
      });
      expect(blocked.statusCode).toBe(403);
      expect(blocked.json().error.code).toBe("FORBIDDEN");

      const unlock = await app.inject({
        method: "POST",
        url: "/api/v1/auth/preview-unlock",
        payload: { key: "secret-test-key" },
      });
      expect(unlock.statusCode).toBe(200);
      expect(unlock.json()).toMatchObject({ unlocked: true, previewEnabled: true });

      const grantCookie = extractCookie(unlock.headers["set-cookie"], "laundry_preview_grant");
      expect(grantCookie).toBeDefined();

      const allowed = await app.inject({
        method: "POST",
        url: "/api/v1/auth/demo-login",
        headers: { cookie: grantCookie! },
        payload: {
          organizationId: demoOrgId,
          phone: "+79990000001",
          roles: ["customer"],
        },
      });
      expect(allowed.statusCode).toBe(200);
      expect(allowed.json()).toMatchObject({ organizationId: demoOrgId, roles: ["customer"] });
      expect(extractCookie(allowed.headers["set-cookie"], "laundry_session")).toBeDefined();
    } finally {
      if (prevMode === undefined) delete process.env.PREVIEW_MODE;
      else process.env.PREVIEW_MODE = prevMode;
      if (prevKey === undefined) delete process.env.PREVIEW_ACCESS_KEY;
      else process.env.PREVIEW_ACCESS_KEY = prevKey;
    }
  });

  // 8. R19 (A4 Partial Delivery)
  it("R19 (A4 Partial Delivery): rejects pickup stop, rejects non-out_for_delivery order, and allocates recovery sequence past existing sequence + 1 stop", async () => {
    // 1) Rejects pickup stop with STOP_NOT_DELIVERY
    const fPickup = await seedFullOrder(db, { state: "pickup_assigned" });
    await arriveStop(db, fPickup.courier, { stopId: fPickup.stopId, key: `arr-pick-r19-${rid()}` });
    await expect(recordDeliveryAttempt(db, fPickup.courier, {
      stopId: fPickup.stopId,
      outcome: "partial",
      recipientProof: { signature: "ok" },
      key: `part-pick-r19-${rid()}`,
    })).rejects.toMatchObject({
      code: "INVALID_TRANSITION",
      message: "STOP_NOT_DELIVERY",
    });

    // 2) Rejects an arrived delivery stop when order is not in out_for_delivery
    const fNotOut = await seedFullOrder(db, { state: "scheduled" });
    const [nonOutRoute] = await db.insert(routes).values({
      organizationId: fNotOut.organizationId,
      shiftId: fNotOut.shiftId,
      kind: "delivery",
      plannedStart: fixtureUtcDate(2, 10, 0),
      plannedEnd: fixtureUtcDate(2, 12, 0),
    }).returning();
    const [nonOutStop] = await db.insert(routeStops).values({
      organizationId: fNotOut.organizationId,
      routeId: nonOutRoute.id,
      orderId: fNotOut.orderId,
      buildingId: fNotOut.buildingId,
      kind: "delivery",
      sequence: 1,
      state: "arrived",
      assignedCourierId: fNotOut.courierId,
    }).returning();
    await expect(recordDeliveryAttempt(db, fNotOut.courier, {
      stopId: nonOutStop.id,
      outcome: "partial",
      recipientProof: { signature: "ok" },
      key: `part-state-r19-${rid()}`,
    })).rejects.toMatchObject({
      code: "INVALID_TRANSITION",
      message: "ORDER_NOT_OUT_FOR_DELIVERY",
    });

    // 3) Valid partial delivery on protected order avoids collision with existing sequence + 1 stop on same route
    const fValid = await seedFullOrder(db, { state: "pickup_assigned", tier: "protected" });
    const partner = await seedPartnerForOrder(db, fValid);
    const seal = await seedSeal(db, fValid.organizationId);
    const bag = `BAG-R19-${rid().slice(0, 8)}`;
    const intake = await recordIntake(db, fValid.courier, {
      orderId: fValid.orderId,
      mode: "protected_items",
      bags: [{ containerCode: bag, sealSerial: seal.serial, weightGrams: 1_000 }],
      items: [
        { itemCode: `IT-1-${rid().slice(0, 6)}`, category: "shirt", description: "Рубашка 1" },
        { itemCode: `IT-2-${rid().slice(0, 6)}`, category: "pants", description: "Брюки 2" },
      ],
      customerConfirmation: true,
      courierConfirmation: true,
      key: `intake-r19-${rid()}`,
    });
    await receiveHandoff(db, partner.principal, {
      orderId: fValid.orderId,
      manifestId: intake.manifestId,
      actual: [{ containerCode: bag, sealSerial: seal.serial, actualWeightGrams: 1_000 }],
      key: `rec-r19-${rid()}`,
    });
    await startInspection(db, partner.principal, { orderId: fValid.orderId, key: `insp-r19-${rid()}` });
    await startProcessing(db, partner.principal, { orderId: fValid.orderId, processType: "wash", key: `proc-r19-${rid()}` });
    await completeProcessing(db, partner.principal, { orderId: fValid.orderId, key: `comp-r19-${rid()}` });
    await recordQualityCheck(db, partner.principal, {
      orderId: fValid.orderId,
      results: intake.garments.map(g => ({ garmentId: g.id, passed: true })),
      key: `qc-r19-${rid()}`,
    });

    const dispatched = await assignDelivery(db, fValid.dispatcher, {
      orderId: fValid.orderId,
      shiftId: fValid.shiftId,
      key: `disp-r19-${rid()}`,
    });
    await arriveStop(db, fValid.courier, { stopId: dispatched.stopId, key: `arr-r19-${rid()}` });

    const [deliveryStop] = await db.select().from(routeStops).where(eq(routeStops.id, dispatched.stopId)).limit(1);

    // Pre-seed another stop at sequence + 1 on the exact same route to prove collision-free allocation
    await db.insert(routeStops).values({
      organizationId: fValid.organizationId,
      routeId: deliveryStop.routeId,
      orderId: fValid.orderId,
      buildingId: fValid.buildingId,
      kind: "delivery",
      sequence: deliveryStop.sequence + 1,
      state: "pending",
      assignedCourierId: fValid.courierId,
    });

    const partial = await recordDeliveryAttempt(db, fValid.courier, {
      stopId: deliveryStop.id,
      outcome: "partial",
      deliveredGarmentIds: [intake.garments[0].id],
      recipientProof: { signature: "partial-customer-sign" },
      reason: "Second garment handed over on next run",
      key: `part-ok-r19-${rid()}`,
    });
    expect(partial.outcome).toBe("partial");
    expect(partial.state).toBe("out_for_delivery");
    expect(partial.recoveryStopId).toBeTruthy();

    const [recoveryStop] = await db.select().from(routeStops)
      .where(eq(routeStops.id, partial.recoveryStopId!))
      .limit(1);
    expect(recoveryStop.routeId).toBe(deliveryStop.routeId);
    expect(recoveryStop.sequence).toBe(deliveryStop.sequence + 2);
    expect(recoveryStop.state).toBe("pending");
    expect(recoveryStop.kind).toBe("delivery");
  });

  // 9. R20 (A6 Contract Precedence)
  it("R20 (A6 Contract Precedence): contract lookup picks v10 over v9 when effectiveFrom is equal", async () => {
    const f = await seedFullOrder(db, { state: "pickup_assigned" });
    const [partner] = await db.insert(partners).values({
      organizationId: f.organizationId,
      name: "Версионный партнер",
    }).returning();
    const operatorId = await seedUser(db, f.organizationId);
    const [membership] = await db.insert(memberships).values({
      organizationId: f.organizationId,
      userId: operatorId,
      partnerId: partner.id,
    }).returning();
    await db.insert(membershipRoles).values({ membershipId: membership.id, role: "laundry_operator" });

    const sharedEffectiveFrom = new Date("2026-01-01T00:00:00Z");
    const inserted = await db.insert(partnerContracts).values([
      {
        partnerId: partner.id,
        version: "v9",
        effectiveFrom: sharedEffectiveFrom,
        signed: true,
        termsJson: { wholesalePerKgKopeks: 50_000 },
      },
      {
        partnerId: partner.id,
        version: "v10",
        effectiveFrom: sharedEffectiveFrom,
        signed: true,
        termsJson: { wholesalePerKgKopeks: 77_000 },
      },
    ]).returning();
    const v10Contract = inserted.find(c => c.version === "v10")!;
    const [v10Price] = await db.insert(partnerPriceVersions).values({
      contractId: v10Contract.id,
      version: "v10",
      effectiveFrom: sharedEffectiveFrom,
      pricesJson: { wholesalePerKgKopeks: 77_000 },
    }).returning();

    const partnerPrincipal = makePrincipal(f.organizationId, operatorId, ["laundry_operator"], { partnerId: partner.id });
    await assignOrderToPartner(db, f.dispatcher, {
      orderId: f.orderId,
      partnerId: partner.id,
      key: `assign-r20-${rid()}`,
    });
    const seal = await seedSeal(db, f.organizationId);
    const bag = `BAG-R20-${rid().slice(0, 8)}`;
    const intake = await recordIntake(db, f.courier, {
      orderId: f.orderId,
      mode: "economy_bag",
      bags: [{ containerCode: bag, sealSerial: seal.serial, weightGrams: 1_000 }],
      customerConfirmation: true,
      courierConfirmation: true,
      key: `intake-r20-${rid()}`,
    });
    await receiveHandoff(db, partnerPrincipal, {
      orderId: f.orderId,
      manifestId: intake.manifestId,
      actual: [{ containerCode: bag, sealSerial: seal.serial, actualWeightGrams: 1_000 }],
      key: `rec-r20-${rid()}`,
    });

    const accruals = await db.select().from(partnerServiceAccruals)
      .where(eq(partnerServiceAccruals.partnerId, partner.id));
    expect(accruals).toHaveLength(1);
    expect(accruals[0].contractId).toBe(v10Contract.id);
    expect(accruals[0].contractPriceVersionId).toBe(v10Price.id);
    expect(accruals[0].amountKopeks).toBe(77_000);
  });

  // 10. R21 (Migration 0031)
  it("R21 (Migration 0031): inserting an unbalanced journal into ledger_entries is rejected at commit by laundry_assert_balanced_journal", async () => {
    const f = await seedFullOrder(db, { state: "scheduled" });
    await ensureLedgerAccounts(db, f.organizationId);
    const [advances] = await db.select().from(ledgerAccounts).where(and(
      eq(ledgerAccounts.organizationId, f.organizationId),
      eq(ledgerAccounts.code, "advances"),
    )).limit(1);
    const [revenue] = await db.select().from(ledgerAccounts).where(and(
      eq(ledgerAccounts.organizationId, f.organizationId),
      eq(ledgerAccounts.code, "revenue"),
    )).limit(1);

    let commitErr: unknown;
    try {
      await db.transaction(async tx => {
        const [journal] = await tx.insert(ledgerJournals).values({
          organizationId: f.organizationId,
          sourceType: "manual_test",
          sourceId: `unbal-${rid()}`,
          description: "Unbalanced trigger check",
        }).returning();

        await tx.insert(ledgerEntries).values({
          journalId: journal.id,
          accountId: advances.id,
          debitKopeks: 500,
          creditKopeks: 0,
        });
      });
    } catch (err) {
      commitErr = err;
    }
    expect(commitErr).toBeDefined();
    const errWithCause = commitErr as { message?: string; cause?: { message?: string; code?: string } };
    const fullErrMsg = `${errWithCause.message ?? ""} ${errWithCause.cause?.message ?? ""}`;
    expect(fullErrMsg).toMatch(/UNBALANCED_JOURNAL/);

    // Balanced insert commits cleanly
    const balancedId = await db.transaction(async tx => {
      const [journal] = await tx.insert(ledgerJournals).values({
        organizationId: f.organizationId,
        sourceType: "manual_test",
        sourceId: `bal-${rid()}`,
        description: "Balanced trigger check",
      }).returning();

      await tx.insert(ledgerEntries).values([
        { journalId: journal.id, accountId: advances.id, debitKopeks: 500, creditKopeks: 0 },
        { journalId: journal.id, accountId: revenue.id, debitKopeks: 0, creditKopeks: 500 },
      ]);
      return journal.id;
    });
    expect(balancedId).toBeTruthy();

    const triggerCheck = await db.execute(sql`
      SELECT pg_get_functiondef(p.oid) AS def
      FROM pg_proc p
      WHERE p.proname = 'laundry_assert_balanced_journal'
    `);
    const def = String((triggerCheck.rows[0] as { def?: string } | undefined)?.def ?? "");
    expect(def).toContain("WHERE journal_id = COALESCE(NEW.journal_id, OLD.journal_id)");
  });

  // 11. R23 (F-DB-11 Admin Concurrency)
  it("R23 (F-DB-11): two platform_admins concurrently suspending each other yields 1 success and 1 ACTOR_MEMBERSHIP_INACTIVE without deadlock", async () => {
    const f = await seedFullOrder(db, { state: "scheduled" });

    async function createActiveAdmin() {
      const userId = await seedUser(db, f.organizationId);
      const [membership] = await db.insert(memberships).values({
        organizationId: f.organizationId,
        userId,
        state: "active",
      }).returning();
      await db.insert(membershipRoles).values({ membershipId: membership.id, role: "platform_admin" });
      return {
        userId,
        principal: makePrincipal(f.organizationId, userId, ["platform_admin"]),
      };
    }

    const adminA = await createActiveAdmin();
    const adminB = await createActiveAdmin();
    const adminC = await createActiveAdmin();

    const [resA, resB] = await Promise.allSettled([
      setMembershipState(db, adminA.principal, {
        userId: adminB.userId,
        state: "suspended",
        reason: "Concurrent suspension A -> B",
        key: `susp-ab-${rid()}`,
      }),
      setMembershipState(db, adminB.principal, {
        userId: adminA.userId,
        state: "suspended",
        reason: "Concurrent suspension B -> A",
        key: `susp-ba-${rid()}`,
      }),
    ]);

    const fulfilled = [resA, resB].filter(r => r.status === "fulfilled");
    const rejected = [resA, resB].filter(r => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      code: "FORBIDDEN",
      message: "ACTOR_MEMBERSHIP_INACTIVE",
    });

    const states = await db.select({ userId: memberships.userId, state: memberships.state })
      .from(memberships)
      .where(eq(memberships.organizationId, f.organizationId));
    const stateByUser = new Map(states.map(s => [s.userId, s.state]));

    expect(stateByUser.get(adminC.userId)).toBe("active");
    const activePairCount = [adminA.userId, adminB.userId].filter(id => stateByUser.get(id) === "active").length;
    const suspendedPairCount = [adminA.userId, adminB.userId].filter(id => stateByUser.get(id) === "suspended").length;
    expect(activePairCount).toBe(1);
    expect(suspendedPairCount).toBe(1);
  });
});

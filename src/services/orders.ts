import { randomBytes, randomInt } from "node:crypto";
import { and, asc, eq, inArray, isNull, ne, sql, sum } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  containerAssignments, containers, customerAddresses, customerInvoiceLines, customerInvoices, documentVersions, evidenceAssets,
  garmentEvidence, garments, intakeManifestLines, intakeManifests, orderAdjustments, orderLines,
  orders, paymentIntents, quotes, refunds, seals, serviceWindows, slotReservations,
} from "../db/schema.js";
import { assertRole, authorize, hasRole, type Principal, ROLE_GROUPS } from "../core/context.js";
import { AppError, errors } from "../core/errors.js";
import { appendEvent } from "../core/events.js";
import { hashRequest, withIdempotency, withIdempotencyFlat } from "../core/idempotency.js";
import { nextState, type OrderState } from "../domain/order-state.js";
import { confirmSlot, releaseSlot } from "../domain/slot-reservation.js";
import { assertAcceptableQuote } from "./quotes.js";
import { hasActiveCourierOrderEntitlement } from "./courier-entitlement.js";
import { postRevenueRecognitionJournalTx, settlePendingRefundTx } from "./finance.js";
import type { DeclaredItem } from "../../shared/garment-taxonomy.js";

type QuoteSnapshot = {
  addressId?: string;
  termsVersion?: string;
  lines: Array<{ kind: string; serviceId?: string; tier?: "economy" | "protected"; quantity: number; unit: string; amountKopeks: number }>;
  declaredItems?: DeclaredItem[];
};

/**
 * A declared piece as it travels in the snapshot: the subtype, how many of it, and the value the
 * customer stated for it.
 *
 * The shared taxonomy type describes the normalized declaration, which is what the hash is built
 * from. The value is optional and rides along with the declaration, so the DTO says so instead of
 * leaving the extra field to be discovered at runtime.
 */
type DeclaredItemWithValue = DeclaredItem & {
  /** The value the customer stated, in kopeks. `null` means "not declared". */
  declaredValueKopeks?: number | null;
};

export async function createOrder(
  db: Db,
  principal: Principal,
  input: { quoteId: string; acceptedQuoteHash: string; termsVersion: string; key: string; now?: Date },
) {
  assertRole(principal, ...ROLE_GROUPS.customer, ...ROLE_GROUPS.dispatcher);
  const now = input.now ?? new Date();
  const result = await withIdempotency(db, {
    organizationId: principal.organizationId,
    scope: "order:create",
    key: input.key,
    actorId: principal.userId,
    requestHash: hashRequest({ ...input, principalId: principal.userId }),
  }, async tx => {
    const quote = await assertAcceptableQuote(tx as Db, principal, input.quoteId, input.acceptedQuoteHash, now);
    const [document] = await tx.select().from(documentVersions).where(and(
      eq(documentVersions.organizationId, principal.organizationId),
      eq(documentVersions.kind, "offer"),
      eq(documentVersions.version, input.termsVersion),
    )).limit(1);
    if (!document?.publishedAt) throw new AppError("VALIDATION_ERROR", "TERMS_NOT_PUBLISHED");
    const snapshot = quote.snapshotJson as QuoteSnapshot;
    if (!snapshot.termsVersion || snapshot.termsVersion !== input.termsVersion) {
      throw new AppError("CONFLICT_VERSION", "TERMS_VERSION_MISMATCH", {
        expected: snapshot.termsVersion ?? null,
        received: input.termsVersion,
      });
    }
    const serviceLines = snapshot.lines.filter(line => line.kind === "service");
    if (!serviceLines.length) throw new AppError("VALIDATION_ERROR", "NO_SERVICE_LINES");

    const publicNumber = `LA-${now.toISOString().slice(0, 10).replace(/-/g, "")}-${randomBytes(4).toString("hex").toUpperCase()}`;
    const handoffCode = randomInt(100000, 1000000).toString();
    const [order] = await tx.insert(orders).values({
      organizationId: principal.organizationId,
      customerId: quote.customerId,
      addressId: (() => {
        const addressId = (quote.snapshotJson as QuoteSnapshot).addressId;
        if (!addressId) throw new AppError("VALIDATION_ERROR", "CUSTOMER_ADDRESS_REQUIRED");
        return addressId;
      })(),
      quoteId: quote.id,
      publicNumber,
      lifecycleState: "draft",
      termsVersion: input.termsVersion,
      acceptedQuoteHash: input.acceptedQuoteHash,
      handoffCode,
    }).returning();

    await tx.insert(orderLines).values(serviceLines.map(line => ({
      orderId: order.id,
      serviceId: line.serviceId!,
      tier: line.tier!,
      quotedQuantity: line.quantity,
      unit: line.unit,
      quotedAmountKopeks: line.amountKopeks,
      tariffSnapshotJson: { quoteId: quote.id, tariffVersionId: quote.tariffVersionId, line },
    })));

    await tx.update(orders).set({ lifecycleState: nextState("draft", "confirm", principal), version: sql`${orders.version} + 1` })
      .where(eq(orders.id, order.id));
    await tx.update(quotes).set({ state: "accepted" }).where(eq(quotes.id, quote.id));
    await appendEvent(tx, {
      principal, aggregateType: "order", aggregateId: order.id, eventType: "order.confirmed",
      payload: { quoteId: quote.id, totalKopeks: quote.totalKopeks, termsVersion: input.termsVersion },
    });
    return {
      id: order.id,
      publicNumber: order.publicNumber,
      organizationId: order.organizationId,
      customerId: order.customerId,
      state: "confirmed" as const,
      totalKopeks: quote.totalKopeks,
      quoteId: quote.id,
    };
  });
  return { ...result.value, replayed: result.replayed };
}

export async function scheduleOrder(
  db: Db,
  principal: Principal,
  input: { orderId: string; pickupReservationId?: string; deliveryReservationId?: string; key: string; now?: Date },
) {
  assertRole(principal, ...ROLE_GROUPS.customer, ...ROLE_GROUPS.dispatcher);
  const result = await withIdempotency(db, {
    organizationId: principal.organizationId,
    scope: "order:schedule",
    key: input.key,
    actorId: principal.userId,
    requestHash: hashRequest({ ...input, actorId: principal.userId }),
    replayGuard: async tx => { await loadOrder(tx as Db, principal, input.orderId); },
  }, async tx => {
    // Consistent lock order across order/slot flows: `orders` FOR UPDATE -> `slot_reservations`.
    await tx.execute(sql`
      SELECT id FROM orders WHERE id = ${input.orderId} AND organization_id = ${principal.organizationId} FOR UPDATE
    `);
    const order = await loadOrder(tx as Db, principal, input.orderId);
    if (order.lifecycleState !== "confirmed") throw errors.transition(order.lifecycleState, "reserve_pickup");
    if (!input.pickupReservationId || !input.deliveryReservationId) {
      throw new AppError("VALIDATION_ERROR", "BOTH_RESERVATIONS_REQUIRED");
    }
    const [address] = await tx.select({ buildingId: customerAddresses.buildingId }).from(customerAddresses).where(and(
      eq(customerAddresses.id, order.addressId),
      eq(customerAddresses.organizationId, principal.organizationId),
    )).limit(1);
    if (!address) throw errors.notFound("address");

    // Each leg must be the order customer's own held capacity for the order's building and kind.
    await confirmLeg(tx as Db, principal, order, address.buildingId, input.pickupReservationId, "pickup", input.key, input.now);
    await confirmLeg(tx as Db, principal, order, address.buildingId, input.deliveryReservationId, "delivery", input.key, input.now);
    const updated = await tx.update(orders).set({
      lifecycleState: "scheduled",
      version: sql`${orders.version} + 1`,
    }).where(and(eq(orders.id, order.id), eq(orders.version, order.version)))
      .returning({ id: orders.id });
    if (!updated.length) throw errors.version(order.version);
    await appendEvent(tx, {
      principal, aggregateType: "order", aggregateId: order.id, eventType: "order.scheduled",
      payload: { pickupReservationId: input.pickupReservationId, deliveryReservationId: input.deliveryReservationId },
    });
    return { id: order.id, state: "scheduled" as const };
  });
  return { ...result.value, replayed: result.replayed };
}

type OrderRow = Awaited<ReturnType<typeof loadOrder>>;

async function confirmLeg(
  tx: Db,
  principal: Principal,
  order: OrderRow,
  buildingId: string,
  reservationId: string,
  kind: "pickup" | "delivery",
  key: string,
  now?: Date,
) {
  const [reservation] = await tx.select().from(slotReservations).where(and(
    eq(slotReservations.id, reservationId),
    eq(slotReservations.organizationId, principal.organizationId),
  )).limit(1);
  if (!reservation) throw errors.notFound("reservation");
  if (reservation.orderId && reservation.orderId !== order.id) throw errors.notFound("reservation");
  if (reservation.quoteId && reservation.quoteId !== order.quoteId) throw errors.notFound("reservation");
  if (reservation.principalId !== order.customerId) throw errors.notFound("reservation");
  if (reservation.state !== "held") {
    throw new AppError("INVALID_TRANSITION", "RESERVATION_NOT_CONFIRMABLE", { state: reservation.state });
  }
  const [window] = await tx.select().from(serviceWindows).where(and(
    eq(serviceWindows.id, reservation.windowId),
    eq(serviceWindows.organizationId, principal.organizationId),
    eq(serviceWindows.buildingId, buildingId),
    eq(serviceWindows.kind, kind),
  )).limit(1);
  if (!window) throw errors.notFound("window");
  await confirmSlot(tx, {
    principal, reservationId, key: `schedule-${key}-${reservationId}`, now,
  });
  await tx.update(slotReservations).set({ orderId: order.id }).where(eq(slotReservations.id, reservationId));
}

async function orderBuildingId(tx: Db, principal: Principal, order: OrderRow) {
  const [address] = await tx.select({ buildingId: customerAddresses.buildingId }).from(customerAddresses).where(and(
    eq(customerAddresses.id, order.addressId),
    eq(customerAddresses.organizationId, principal.organizationId),
  )).limit(1);
  if (!address) throw errors.notFound("address");
  return address.buildingId;
}

/** Releases every live hold of the order so a cancel/reschedule cannot strand capacity. */
async function releaseOrderReservations(tx: Db, principal: Principal, orderId: string, reason: string, key: string) {
  const live = await tx.select({ id: slotReservations.id }).from(slotReservations).where(and(
    eq(slotReservations.organizationId, principal.organizationId),
    eq(slotReservations.orderId, orderId),
    inArray(slotReservations.state, ["held", "confirmed"]),
  ));
  for (const reservation of live) {
    await releaseSlot(tx, {
      principal, reservationId: reservation.id, reason, key: `${key}-${reservation.id}`,
    });
  }
  return live.length;
}

export async function cancelOrder(
  db: Db,
  principal: Principal,
  input: {
    orderId: string;
    reason: string;
    key: string;
    expectedVersion?: number;
    /** Optional earned/agreed amount to retain for partially rendered services (staff only; defaults to 0). */
    retainedKopeks?: number;
    /** When true, creates `pending` refund obligation(s) without immediate settlement so a worker/retry settles them. */
    deferRefundSettlement?: boolean;
  },
) {
  assertRole(principal, "customer", ...ROLE_GROUPS.dispatcher, ...ROLE_GROUPS.admin, ...ROLE_GROUPS.finance);
  const retainedKopeks = input.retainedKopeks ?? 0;
  if (!Number.isInteger(retainedKopeks) || retainedKopeks < 0) {
    throw new AppError("VALIDATION_ERROR", "RETAINED_AMOUNT_INVALID");
  }
  if (retainedKopeks > 0 && !hasRole(principal, ...ROLE_GROUPS.dispatcher, ...ROLE_GROUPS.admin, ...ROLE_GROUPS.finance)) {
    throw errors.forbidden("only staff may specify a retained cancellation amount");
  }
  return withIdempotencyFlat(db, {
    organizationId: principal.organizationId, scope: "order:cancel", key: input.key, actorId: principal.userId,
    requestHash: hashRequest({ ...input, actorId: principal.userId }),
    replayGuard: async tx => { await loadOrder(tx as Db, principal, input.orderId); },
  }, async tx => {
    // Consistent lock order across order/finance flows: `orders` FOR UPDATE -> `payment_intents` FOR UPDATE.
    await tx.execute(sql`
      SELECT id FROM orders WHERE id = ${input.orderId} AND organization_id = ${principal.organizationId} FOR UPDATE
    `);
    const order = await loadOrder(tx, principal, input.orderId);
    if (input.expectedVersion !== undefined && order.version !== input.expectedVersion) {
      throw errors.version(order.version);
    }
    if (order.lifecycleState === "cancelled") {
      return {
        orderId: order.id,
        state: "cancelled" as const,
        releasedReservations: 0,
        owedRefundKopeks: 0,
        refundIds: [] as string[],
        refundSettlementState: "none" as const,
      };
    }
    // nextState enforces both the lifecycle edge and the role allowed to take it.
    nextState(order.lifecycleState as OrderState, "cancel", principal);

    const activeInvoices = await tx.select().from(customerInvoices).where(and(
      eq(customerInvoices.organizationId, principal.organizationId),
      eq(customerInvoices.orderId, order.id),
      ne(customerInvoices.state, "cancelled"),
    )).orderBy(asc(customerInvoices.createdAt), asc(customerInvoices.id));

    // Lock all payment intents of this order in deterministic order before reading/creating refunds.
    await tx.execute(sql`
      SELECT id FROM payment_intents
      WHERE order_id = ${order.id} AND organization_id = ${principal.organizationId}
      ORDER BY created_at ASC, id ASC
      FOR UPDATE
    `);
    const intents = await tx.select().from(paymentIntents).where(and(
      eq(paymentIntents.organizationId, principal.organizationId),
      eq(paymentIntents.orderId, order.id),
      inArray(paymentIntents.state, ["captured", "partially_refunded", "refunded"]),
    )).orderBy(asc(paymentIntents.createdAt), asc(paymentIntents.id));

    let capturedTotal = 0;
    let completedRefundsTotal = 0;
    let alreadyCommittedRefunds = 0;
    const intentRefundable = new Map<string, number>();
    for (const intent of intents) {
      capturedTotal += intent.amountKopeks;
      const [completedSumRow] = await tx.select({ total: sum(refunds.amountKopeks) }).from(refunds).where(and(
        eq(refunds.organizationId, principal.organizationId),
        eq(refunds.paymentIntentId, intent.id),
        eq(refunds.state, "completed"),
      ));
      completedRefundsTotal += Number(completedSumRow?.total ?? 0);
      const [refundSumRow] = await tx.select({ total: sum(refunds.amountKopeks) }).from(refunds).where(and(
        eq(refunds.organizationId, principal.organizationId),
        eq(refunds.paymentIntentId, intent.id),
        inArray(refunds.state, ["completed", "pending", "error"]),
      ));
      const committed = Number(refundSumRow?.total ?? 0);
      alreadyCommittedRefunds += committed;
      intentRefundable.set(intent.id, Math.max(0, intent.amountKopeks - committed));
    }
    const netCaptured = Math.max(0, capturedTotal - completedRefundsTotal);
    const availableUncommitted = Math.max(0, capturedTotal - alreadyCommittedRefunds);

    if (retainedKopeks > availableUncommitted) {
      throw new AppError("FINANCIAL_HOLD", "RETAINED_EXCEEDS_CAPTURED", {
        retainedKopeks, availableUncommitted, netCaptured,
      });
    }
    if (retainedKopeks > 0 && activeInvoices.length === 0) {
      throw new AppError("FINANCIAL_HOLD", "RETAINED_REQUIRES_INVOICE", { retainedKopeks });
    }
    const totalInvoiced = activeInvoices.reduce((acc, inv) => acc + inv.totalKopeks, 0);
    if (retainedKopeks > 0 && activeInvoices.length > 0 && retainedKopeks > totalInvoiced) {
      throw new AppError("VALIDATION_ERROR", "RETAINED_EXCEEDS_INVOICE", {
        retainedKopeks, totalInvoiced,
      });
    }

    const released = await releaseOrderReservations(tx, principal, order.id, input.reason, input.key);
    const updated = await tx.update(orders).set({
      lifecycleState: "cancelled", version: sql`${orders.version} + 1`,
    }).where(and(eq(orders.id, order.id), eq(orders.version, order.version)))
      .returning({ id: orders.id });
    if (!updated.length) throw errors.version(order.version);

    const owedRefundKopeks = Math.max(0, availableUncommitted - retainedKopeks);

    // Separate money movement from service obligation:
    // - Full cancellation (retainedKopeks === 0): void/cancel ALL non-cancelled customer invoices.
    // - Partial retention (retainedKopeks > 0): allocate retained amount across active invoices
    //   without inserting positive credit lines, and cancel any surplus invoices.
    let cancelledInvoices = 0;
    if (retainedKopeks === 0) {
      for (const inv of activeInvoices) {
        await tx.update(customerInvoices).set({ state: "cancelled" }).where(eq(customerInvoices.id, inv.id));
        cancelledInvoices += 1;
      }
    } else if (activeInvoices.length > 0) {
      let remainingToRetain = retainedKopeks;
      let remainingPaid = Math.max(0, availableUncommitted - owedRefundKopeks);
      for (const inv of activeInvoices) {
        if (remainingToRetain <= 0 || inv.totalKopeks <= 0) {
          await tx.update(customerInvoices).set({ state: "cancelled" }).where(eq(customerInvoices.id, inv.id));
          cancelledInvoices += 1;
          continue;
        }
        const targetTotal = Math.min(inv.totalKopeks, remainingToRetain);
        const creditDelta = inv.totalKopeks - targetTotal;
        if (creditDelta > 0) {
          await tx.insert(customerInvoiceLines).values({
            invoiceId: inv.id,
            kind: "credit",
            description: `Корректировка обязательства при отмене: ${input.reason}`,
            quantity: 1,
            amountKopeks: -creditDelta,
            tariffVersionId: null,
            taxMode: "none",
            source: "cancellation",
            actorId: principal.userId,
            consentId: null,
          });
        }
        const paidForInv = Math.min(targetTotal, remainingPaid);
        remainingPaid -= paidForInv;
        await tx.update(customerInvoices).set({
          totalKopeks: targetTotal,
          state: paidForInv >= targetTotal ? "paid" : "open",
        }).where(eq(customerInvoices.id, inv.id));
        remainingToRetain -= targetTotal;
      }
    }

    // Create idempotent refund obligation(s) for any captured funds above `retainedKopeks`.
    const refundIds: string[] = [];
    let remainingOwed = owedRefundKopeks;
    for (const intent of intents) {
      if (remainingOwed <= 0) break;
      const refundable = intentRefundable.get(intent.id) ?? 0;
      const refundAmount = Math.min(remainingOwed, refundable);
      if (refundAmount <= 0) continue;
      const refundKey = `cancel-refund:${order.id}:${intent.id}`;
      const inserted = await tx.insert(refunds).values({
        organizationId: principal.organizationId,
        paymentIntentId: intent.id,
        amountKopeks: refundAmount,
        state: "pending",
        reason: `Отмена заказа: ${input.reason}`,
        idempotencyKey: refundKey,
      }).onConflictDoNothing().returning({ id: refunds.id });
      let refundId = inserted[0]?.id;
      if (!refundId) {
        const [existingRefund] = await tx.select({ id: refunds.id }).from(refunds).where(and(
          eq(refunds.organizationId, principal.organizationId),
          eq(refunds.idempotencyKey, refundKey),
        )).limit(1);
        refundId = existingRefund?.id;
      }
      if (refundId) {
        refundIds.push(refundId);
        if (!input.deferRefundSettlement) {
          await settlePendingRefundTx(tx, principal, refundId);
        }
      }
      remainingOwed -= refundAmount;
    }

    const refundSettlementState = refundIds.length === 0
      ? ("none" as const)
      : input.deferRefundSettlement
        ? ("pending" as const)
        : ("completed" as const);

    // Settle customer advances into revenue for captured payments on cancelled orders (refunds
    // post to the contra-revenue `refunds` account, so recognizing gross captured clears `advances`
    // and leaves net revenue equal to the retained cancellation amount).
    const [capturedWithJournal] = await tx.select({ total: sum(paymentIntents.amountKopeks) })
      .from(paymentIntents)
      .where(and(
        eq(paymentIntents.organizationId, principal.organizationId),
        eq(paymentIntents.orderId, order.id),
        inArray(paymentIntents.state, ["captured", "partially_refunded", "refunded", "disputed", "chargeback_lost"]),
        sql`EXISTS (
          SELECT 1 FROM ledger_journals cap
          WHERE cap.organization_id = ${paymentIntents.organizationId}
            AND cap.source_type = 'payment_capture'
            AND cap.source_id = ${paymentIntents.id}::text
        )`,
      ));
    const recognizedOnCancel = Number(capturedWithJournal?.total ?? 0);
    if (recognizedOnCancel > 0) {
      await postRevenueRecognitionJournalTx(tx, {
        organizationId: principal.organizationId,
        orderId: order.id,
        amountKopeks: recognizedOnCancel,
      });
    }

    await appendEvent(tx, {
      principal, aggregateType: "order", aggregateId: order.id, eventType: "order.cancelled",
      payload: {
        from: order.lifecycleState,
        releasedReservations: released,
        cancelledInvoices,
        retainedKopeks,
        owedRefundKopeks,
        refundIds,
        refundSettlementState,
      },
      reason: input.reason,
    });
    return {
      orderId: order.id,
      state: "cancelled" as const,
      releasedReservations: released,
      retainedKopeks,
      owedRefundKopeks,
      refundIds,
      refundSettlementState,
    };
  });
}

export async function rescheduleOrder(
  db: Db,
  principal: Principal,
  input: {
    orderId: string;
    pickupReservationId: string;
    deliveryReservationId: string;
    key: string;
    expectedVersion?: number;
    now?: Date;
  },
) {
  assertRole(principal, "customer", ...ROLE_GROUPS.dispatcher);
  return withIdempotencyFlat(db, {
    organizationId: principal.organizationId, scope: "order:reschedule", key: input.key, actorId: principal.userId,
    requestHash: hashRequest({ ...input, actorId: principal.userId }),
    replayGuard: async tx => { await loadOrder(tx as Db, principal, input.orderId); },
  }, async tx => {
    // Consistent lock order across order/slot flows: `orders` FOR UPDATE -> `slot_reservations`.
    await tx.execute(sql`
      SELECT id FROM orders WHERE id = ${input.orderId} AND organization_id = ${principal.organizationId} FOR UPDATE
    `);
    const order = await loadOrder(tx, principal, input.orderId);
    if (input.expectedVersion !== undefined && order.version !== input.expectedVersion) {
      throw errors.version(order.version);
    }
    if (order.lifecycleState !== "scheduled") {
      throw new AppError("INVALID_TRANSITION", "ORDER_NOT_RESCHEDULABLE", { state: order.lifecycleState });
    }
    const buildingId = await orderBuildingId(tx, principal, order);
    await releaseOrderReservations(tx, principal, order.id, "reschedule", `reschedule-${input.key}`);
    await confirmLeg(tx, principal, order, buildingId, input.pickupReservationId, "pickup", input.key, input.now);
    await confirmLeg(tx, principal, order, buildingId, input.deliveryReservationId, "delivery", input.key, input.now);
    const updated = await tx.update(orders).set({ version: sql`${orders.version} + 1` })
      .where(and(eq(orders.id, order.id), eq(orders.version, order.version)))
      .returning({ id: orders.id });
    if (!updated.length) throw errors.version(order.version);
    await appendEvent(tx, {
      principal, aggregateType: "order", aggregateId: order.id, eventType: "order.rescheduled",
      payload: { pickupReservationId: input.pickupReservationId, deliveryReservationId: input.deliveryReservationId },
    });
    return { orderId: order.id, state: "scheduled" as const };
  });
}

export async function loadOrder(db: Db, principal: Principal, orderId: string) {
  const [order] = await db.select().from(orders).where(and(
    eq(orders.id, orderId),
    eq(orders.organizationId, principal.organizationId),
  )).limit(1);
  if (!order) throw errors.notFound("order");
  if (hasRole(principal, "customer") && order.customerId !== principal.userId) throw errors.notFound("order");
  return order;
}

/**
 * Read projection for `GET /orders/:id`. Staff see the business fields without the accepted
 * terms hash; a partner sees only orders assigned to it; a courier only stops assigned to them.
 * Customer addresses, lead contact data and evidence are never part of this projection.
 */
export async function loadOrderView(db: Db, principal: Principal, orderId: string) {
  const order = await loadOrder(db, principal, orderId);
  const staff = hasRole(
    principal,
    ...ROLE_GROUPS.admin, ...ROLE_GROUPS.dispatcher, ...ROLE_GROUPS.finance, ...ROLE_GROUPS.support,
  );
  const isOwnerCustomer = hasRole(principal, "customer") && order.customerId === principal.userId;

  const isAssignedPartner = hasRole(principal, ...ROLE_GROUPS.partner)
    && Boolean(principal.partnerId)
    && order.assignedPartnerId === principal.partnerId;

  if (!staff && !isOwnerCustomer) {
    if (hasRole(principal, ...ROLE_GROUPS.partner)) {
      authorize(principal, {
        resource: "order",
        action: "read",
        organizationId: order.organizationId,
        partnerId: order.assignedPartnerId,
        resourceId: order.id,
      });
    } else if (hasRole(principal, "courier")) {
      const entitled = await hasActiveCourierOrderEntitlement(db, principal, order.id);
      authorize(principal, {
        resource: "order",
        action: "read",
        organizationId: order.organizationId,
        allow: entitled,
        resourceId: order.id,
      });
    } else {
      throw errors.forbidden("no order view for this role");
    }
  }

  const [quoteRows, adjustmentRows, garmentRows, assignmentRows, manifestLines, addressRows] = await Promise.all([
    db.select({ totalKopeks: quotes.totalKopeks, snapshotJson: quotes.snapshotJson }).from(quotes).where(and(
      eq(quotes.id, order.quoteId),
      eq(quotes.organizationId, principal.organizationId),
    )).limit(1),
    db.select({
      id: orderAdjustments.id,
      proposedBy: orderAdjustments.proposedBy,
      reason: orderAdjustments.reason,
      deltaKopeks: orderAdjustments.deltaKopeks,
      state: orderAdjustments.state,
      version: orderAdjustments.version,
      detailsJson: orderAdjustments.detailsJson,
      createdAt: orderAdjustments.createdAt,
    }).from(orderAdjustments).where(and(
      eq(orderAdjustments.organizationId, principal.organizationId),
      eq(orderAdjustments.orderId, order.id),
    )).orderBy(asc(orderAdjustments.createdAt)),
    db.select({
      id: garments.id,
      itemCode: garments.itemCode,
      category: garments.category,
      description: garments.description,
      brandMark: garments.brandMark,
      declaredValueKopeks: garments.declaredValueKopeks,
      conditionJson: garments.conditionJson,
      status: garments.status,
      version: garments.version,
      createdAt: garments.createdAt,
    }).from(garments).where(and(
      eq(garments.organizationId, principal.organizationId),
      eq(garments.orderId, order.id),
    )).orderBy(asc(garments.createdAt)),
    db.select({
      id: containers.id,
      code: containers.code,
      kind: containers.kind,
      sealSerial: seals.serialNumber,
    }).from(containerAssignments)
      .innerJoin(containers, eq(containers.id, containerAssignments.containerId))
      .leftJoin(seals, eq(seals.id, containerAssignments.sealId))
      .where(and(
        eq(containerAssignments.organizationId, principal.organizationId),
        eq(containerAssignments.orderId, order.id),
        isNull(containerAssignments.unassignedAt),
      ))
      .orderBy(asc(containerAssignments.assignedAt)),
    db.select({
      containerId: intakeManifests.containerId,
      manifestWeightGrams: intakeManifests.weightGrams,
      description: intakeManifestLines.description,
      weightGrams: intakeManifestLines.weightGrams,
    }).from(intakeManifestLines)
      .innerJoin(intakeManifests, eq(intakeManifests.id, intakeManifestLines.manifestId))
      .where(and(
        eq(intakeManifests.organizationId, principal.organizationId),
        eq(intakeManifests.orderId, order.id),
      )),
    (isOwnerCustomer || staff) && order.addressId
      ? db.select({ id: customerAddresses.id, buildingId: customerAddresses.buildingId })
        .from(customerAddresses)
        .where(and(
          eq(customerAddresses.id, order.addressId),
          eq(customerAddresses.organizationId, principal.organizationId),
        ))
        .limit(1)
      : Promise.resolve([]),
  ]);

  const acceptedDelta = adjustmentRows
    .filter(adj => adj.state === "accepted")
    .reduce((sum, adj) => sum + Number(adj.deltaKopeks), 0);
  const totalKopeks = Number(quoteRows[0]?.totalKopeks ?? 0) + acceptedDelta;

  // What the customer declared at handover, straight out of the immutable quote
  // snapshot. The courier reconciles the accepted garments against this list.
  const quoteSnapshot = (quoteRows[0]?.snapshotJson ?? null) as QuoteSnapshot | null;
  const declaredItems: DeclaredItemWithValue[] = quoteSnapshot?.declaredItems ?? [];

  const weightByCode = new Map<string, number>();
  const weightByContainerId = new Map<string, number>();
  for (const line of manifestLines) {
    if (line.description.startsWith("bag:")) {
      const code = line.description.slice(4);
      weightByCode.set(code, (weightByCode.get(code) ?? 0) + line.weightGrams);
    }
    if (line.containerId && line.manifestWeightGrams > 0) {
      weightByContainerId.set(line.containerId, line.manifestWeightGrams);
    }
  }
  const containersView = assignmentRows.map(row => ({
    id: row.id,
    code: row.code,
    kind: row.kind,
    sealSerial: row.sealSerial ?? null,
    weightGrams: weightByCode.get(row.code) ?? weightByContainerId.get(row.id) ?? 0,
  }));

  const canSeeHandoff = isOwnerCustomer
    || hasRole(principal, ...ROLE_GROUPS.dispatcher, ...ROLE_GROUPS.support, ...ROLE_GROUPS.admin);

  // A weight proposal carries its own arithmetic, so the customer can see why the
  // difference is what it is instead of taking the number on faith.
  const adjustments = adjustmentRows.map(adj => {
    const details = (adj.detailsJson ?? {}) as {
      kind?: string;
      quotedGrams?: number;
      receivedGrams?: number;
      deltaGrams?: number;
    };
    return {
      id: adj.id,
      proposedBy: adj.proposedBy,
      reason: adj.reason,
      deltaKopeks: adj.deltaKopeks,
      state: adj.state,
      version: adj.version,
      createdAt: adj.createdAt,
      ...(details.kind === "weight_variance"
        ? {
          weight: {
            quotedGrams: details.quotedGrams ?? 0,
            receivedGrams: details.receivedGrams ?? 0,
            deltaGrams: details.deltaGrams ?? 0,
          },
        }
        : {}),
    };
  });

  const canSeeRetailFinancials = isOwnerCustomer || staff;
  const canSeeDeclaredValue = canSeeRetailFinancials || isAssignedPartner;
  const canSeeEvidenceLinks = isOwnerCustomer || staff || isAssignedPartner;

  const garmentIds = garmentRows.map(g => g.id);
  const evidenceByGarment = new Map<string, string[]>();
  if (canSeeEvidenceLinks && garmentIds.length > 0) {
    const linkedEvidence = await db.select({
      garmentId: garmentEvidence.garmentId,
      evidenceAssetId: garmentEvidence.evidenceAssetId,
    }).from(garmentEvidence)
      .innerJoin(evidenceAssets, eq(evidenceAssets.id, garmentEvidence.evidenceAssetId))
      .where(and(
        eq(garmentEvidence.organizationId, principal.organizationId),
        inArray(garmentEvidence.garmentId, garmentIds),
        isNull(evidenceAssets.deletedAt),
        ne(evidenceAssets.status, "expired"),
      ));
    for (const link of linkedEvidence) {
      const list = evidenceByGarment.get(link.garmentId) ?? [];
      list.push(link.evidenceAssetId);
      evidenceByGarment.set(link.garmentId, list);
    }
  }

  const garmentsView = garmentRows.map(garment => {
    const { declaredValueKopeks, ...rest } = garment;
    return {
      ...rest,
      ...(canSeeDeclaredValue ? { declaredValueKopeks } : {}),
      ...(canSeeEvidenceLinks ? { evidenceAssetIds: evidenceByGarment.get(garment.id) ?? [] } : {}),
    };
  });

  return {
    id: order.id,
    publicNumber: order.publicNumber,
    lifecycleState: order.lifecycleState,
    version: order.version,
    customerId: order.customerId,
    assignedPartnerId: order.assignedPartnerId,
    termsVersion: order.termsVersion,
    returnReason: order.returnReason ?? null,
    ...(canSeeRetailFinancials
      ? {
        totalKopeks,
        addressId: order.addressId ?? null,
        buildingId: addressRows[0]?.buildingId ?? null,
      }
      : {}),
    garments: garmentsView,
    declaredItems,
    containers: containersView,
    adjustments,
    createdAt: order.createdAt,
    ...(isOwnerCustomer ? { acceptedQuoteHash: order.acceptedQuoteHash } : {}),
    ...(canSeeHandoff
      ? {
        handoffCode: order.handoffCode ?? null,
        qrPayload: order.handoffCode ? `LND1:ORD:${order.id}:${order.handoffCode}` : null,
      }
      : {}),
  };
}

/**
 * "The same order again."
 *
 * A customer who ordered a wash of five kilograms last week usually wants the same
 * thing next week. This service hands the customer back the service lines of a past
 * order so that a new quote can be requested in one tap. It creates nothing: the price
 * is recalculated, the slots are booked anew and the customer confirms again — a repeat
 * order is a new order, never a silent copy.
 */
export async function repeatOrder(db: Db, principal: Principal, orderId: string) {
  const order = await loadOrder(db, principal, orderId);
  if (!hasRole(principal, "customer", ...ROLE_GROUPS.dispatcher)) throw errors.forbidden("repeat is a customer action");
  if (order.customerId !== principal.userId && !hasRole(principal, ...ROLE_GROUPS.dispatcher, ...ROLE_GROUPS.admin)) {
    throw errors.notFound("order");
  }

  const [quote] = await db.select({ snapshotJson: quotes.snapshotJson }).from(quotes).where(and(
    eq(quotes.id, order.quoteId),
    eq(quotes.organizationId, principal.organizationId),
  )).limit(1);
  if (!quote) throw errors.notFound("quote");

  const snapshot = (quote.snapshotJson ?? {}) as QuoteSnapshot;
  const lines = (snapshot.lines ?? [])
    .filter(line => line.kind === "service")
    .map(line => ({
      serviceId: line.serviceId ?? "",
      tier: line.tier ?? "economy",
      quantity: line.quantity,
      unit: line.unit,
    }));

  const [address] = await db.select({
    id: customerAddresses.id,
    buildingId: customerAddresses.buildingId,
    apartment: customerAddresses.apartment,
  }).from(customerAddresses).where(and(
    eq(customerAddresses.id, order.addressId),
    eq(customerAddresses.organizationId, principal.organizationId),
    eq(customerAddresses.customerId, order.customerId),
  )).limit(1);

  const addressAvailable = Boolean(address);
  return {
    sourceOrderId: order.id,
    publicNumber: order.publicNumber,
    buildingId: address?.buildingId ?? null,
    addressId: address?.id ?? null,
    originalAddressId: order.addressId,
    addressAvailable,
    lines,
    declaredItems: snapshot.declaredItems ?? [],
    note: "Повтор заказа — это новая котировка с новой ценой и новыми слотами. Старый заказ не меняется.",
  };
}

export async function transitionOrder(
  db: Db,
  principal: Principal,
  input: { orderId: string; command: string; reason?: string; key: string },
) {
  const result = await withIdempotency(db, {
    organizationId: principal.organizationId,
    scope: "order:transition",
    key: input.key,
    actorId: principal.userId,
    requestHash: hashRequest({ ...input, actorId: principal.userId }),
  }, async tx => {
    const order = await loadOrder(tx as Db, principal, input.orderId);
    const to = nextState(order.lifecycleState as OrderState, input.command, principal);
    const updated = await tx.update(orders).set({
      lifecycleState: to,
      version: sql`${orders.version} + 1`,
    }).where(and(eq(orders.id, order.id), eq(orders.version, order.version))).returning({ version: orders.version });
    if (!updated.length) throw errors.version(order.version);
    await appendEvent(tx, {
      principal, aggregateType: "order", aggregateId: order.id,
      eventType: `order.${input.command}`, reason: input.reason,
      payload: { from: order.lifecycleState, to, version: updated[0].version },
    });
    return { id: order.id, from: order.lifecycleState, to, version: updated[0].version };
  });
  return { ...result.value, replayed: result.replayed };
}

const SENSITIVE_TIMELINE_KEY = /(kopek|amount|price|tariff|quote|terms|invoice|payment|refund|payout|billing|fee|handoff|qr_?payload)/i;

function sanitizeTimelinePayload(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeTimelinePayload);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_TIMELINE_KEY.test(k)) continue;
      out[k] = sanitizeTimelinePayload(v);
    }
    return out;
  }
  return value;
}

export async function getOrderTimeline(db: Db, principal: Principal, orderId: string) {
  await loadOrderView(db, principal, orderId);
  const rows = await db.execute(sql`
    SELECT event_type, payload_json, created_at FROM outbox_events
    WHERE organization_id = ${principal.organizationId} AND aggregate_type = 'order'
      AND aggregate_id = ${orderId}
    ORDER BY created_at ASC,
      CASE WHEN (payload_json->>'version') ~ '^[0-9]+$' THEN (payload_json->>'version')::int ELSE 0 END ASC,
      id ASC
  `);
  const canSeeInternalBilling = hasRole(
    principal,
    "customer",
    ...ROLE_GROUPS.admin,
    ...ROLE_GROUPS.dispatcher,
    ...ROLE_GROUPS.finance,
    ...ROLE_GROUPS.support,
  );
  if (canSeeInternalBilling) return rows.rows;
  return (rows.rows as Array<Record<string, unknown>>).map(row => ({
    ...row,
    payload_json: sanitizeTimelinePayload(row.payload_json),
  }));
}

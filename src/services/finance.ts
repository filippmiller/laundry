import { and, asc, desc, eq, inArray, notInArray, or, sql, sum } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import {
  claims, compensations, customerApprovals, customerInvoiceLines, customerInvoices, fiscalReceipts,
  garments, intakeManifestLines, intakeManifests, ledgerAccounts, ledgerEntries, ledgerJournals,
  orderAdjustments, orderLines, orders, organizations, outboxEvents, partnerCreditNotes, partnerDisputes,
  partnerInvoiceLines, partnerInvoices, partnerPayouts, partners, partnerServiceAccruals, paymentEvents,
  paymentIntents, quotes, refunds, services, users,
} from "../db/schema.js";
import { assertRole, hasRole, type Principal, ROLE_GROUPS } from "../core/context.js";
import {
  assertCursorTimestamp, decodeKeysetCursor, encodeKeysetCursor, escapeLikePattern, pgCursorTimestampSql,
} from "../core/cursor.js";
import { AppError, errors } from "../core/errors.js";
import { appendEvent } from "../core/events.js";
import { hashRequest, withIdempotencyFlat } from "../core/idempotency.js";
import { expireDueHolds as expireDueHoldsDomain } from "../domain/slot-reservation.js";
import { releaseClaimHoldsIfNoPendingCompensationsTx } from "./claims.js";
import { loadOrder } from "./orders.js";
import { processOutboxBatch } from "./outbox.js";
import { queryPartnerBalance } from "./partner-payable.js";

const ACCOUNTS = [
  ["clearing", "Платежный клиринг"],
  ["advances", "Авансы покупателей"],
  ["revenue", "Выручка"],
  ["partner_payable", "Кредиторская задолженность прачечной"],
  ["processing_expense", "Затраты на обработку"],
  ["bank", "Банк"],
  ["payment_fees", "Комиссия эквайринга"],
  ["refunds", "Возвраты"],
  ["claims_expense", "Расходы по претензиям"],
  ["chargebacks", "Чарджбэки"],
] as const;

export async function ensureLedgerAccounts(db: Db | Tx, organizationId: string) {
  await db.insert(ledgerAccounts).values(ACCOUNTS.map(([code, name]) => ({
    organizationId, code, name,
  }))).onConflictDoNothing();
}

export type JournalLine = { accountCode: string; debitKopeks?: number; creditKopeks?: number };

export async function postJournal(
  tx: Tx,
  input: {
    organizationId: string;
    sourceType: string;
    sourceId: string;
    description: string;
    lines: JournalLine[];
    reversalOf?: string;
  },
) {
  const debit = input.lines.reduce((total, line) => total + (line.debitKopeks ?? 0), 0);
  const credit = input.lines.reduce((total, line) => total + (line.creditKopeks ?? 0), 0);
  if (debit !== credit || debit === 0) {
    throw new AppError("UNBALANCED_JOURNAL", "UNBALANCED_JOURNAL", { debit, credit });
  }
  for (const line of input.lines) {
    if ((line.debitKopeks ?? 0) < 0 || (line.creditKopeks ?? 0) < 0) {
      throw new AppError("VALIDATION_ERROR", "NEGATIVE_POSTING");
    }
  }
  await ensureLedgerAccounts(tx, input.organizationId);
  const [journal] = await tx.insert(ledgerJournals).values({
    organizationId: input.organizationId,
    sourceType: input.sourceType,
    sourceId: input.sourceId,
    description: input.description,
    reversalOf: input.reversalOf ?? null,
  }).returning();
  for (const line of input.lines) {
    const [account] = await tx.select().from(ledgerAccounts).where(and(
      eq(ledgerAccounts.organizationId, input.organizationId),
      eq(ledgerAccounts.code, line.accountCode),
    )).limit(1);
    await tx.insert(ledgerEntries).values({
      journalId: journal.id,
      accountId: account.id,
      debitKopeks: line.debitKopeks ?? 0,
      creditKopeks: line.creditKopeks ?? 0,
    });
  }
  return journal.id;
}

async function findExistingJournal(tx: Tx, organizationId: string, sourceType: string, sourceId: string) {
  const [existing] = await tx.select({ id: ledgerJournals.id }).from(ledgerJournals).where(and(
    eq(ledgerJournals.organizationId, organizationId),
    eq(ledgerJournals.sourceType, sourceType),
    eq(ledgerJournals.sourceId, sourceId),
  )).limit(1);
  return existing ?? null;
}

export async function postCaptureJournalTx(
  tx: Tx,
  input: { organizationId: string; sourceId: string; amountKopeks: number; description: string },
) {
  const existing = await findExistingJournal(tx, input.organizationId, "payment_capture", input.sourceId);
  if (existing) return existing.id;
  return postJournal(tx, {
    organizationId: input.organizationId,
    sourceType: "payment_capture",
    sourceId: input.sourceId,
    description: input.description,
    lines: [
      { accountCode: "clearing", debitKopeks: input.amountKopeks },
      { accountCode: "advances", creditKopeks: input.amountKopeks },
    ],
  });
}

export async function postRefundJournalTx(
  tx: Tx,
  input: { organizationId: string; sourceId: string; amountKopeks: number; description: string; reversalOf?: string },
) {
  const existing = await findExistingJournal(tx, input.organizationId, "refund", input.sourceId);
  if (existing) return existing.id;
  return postJournal(tx, {
    organizationId: input.organizationId,
    sourceType: "refund",
    sourceId: input.sourceId,
    description: input.description,
    lines: [
      { accountCode: "refunds", debitKopeks: input.amountKopeks },
      { accountCode: "clearing", creditKopeks: input.amountKopeks },
    ],
    reversalOf: input.reversalOf,
  });
}

export async function postRevenueRecognitionJournalTx(
  tx: Tx,
  input: { organizationId: string; orderId: string; amountKopeks: number; sourceId?: string; description?: string },
) {
  if (input.amountKopeks <= 0) return null;
  const sourceId = input.sourceId ?? input.orderId;
  const existing = await findExistingJournal(tx, input.organizationId, "revenue_recognition", sourceId);
  if (existing) return existing.id;
  return postJournal(tx, {
    organizationId: input.organizationId,
    sourceType: "revenue_recognition",
    sourceId,
    description: input.description ?? `Признание выручки по заказу ${input.orderId}`,
    lines: [
      { accountCode: "advances", debitKopeks: input.amountKopeks },
      { accountCode: "revenue", creditKopeks: input.amountKopeks },
    ],
  });
}

export async function postChargebackJournalTx(
  tx: Tx,
  input: { organizationId: string; orderId: string; paymentIntentId: string; amountKopeks: number; description?: string },
) {
  if (input.amountKopeks <= 0) return null;
  const existing = await findExistingJournal(tx, input.organizationId, "chargeback", input.paymentIntentId);
  if (existing) return existing.id;
  return postJournal(tx, {
    organizationId: input.organizationId,
    sourceType: "chargeback",
    sourceId: input.paymentIntentId,
    description: input.description ?? `Чарджбэк по платежу ${input.paymentIntentId} (заказ ${input.orderId})`,
    lines: [
      { accountCode: "chargebacks", debitKopeks: input.amountKopeks },
      { accountCode: "clearing", creditKopeks: input.amountKopeks },
    ],
  });
}

export async function createCustomerInvoice(db: Db, principal: Principal, input: { orderId: string; key: string }) {
  assertRole(principal, ...ROLE_GROUPS.finance, ...ROLE_GROUPS.worker, ...ROLE_GROUPS.customer);
  return withIdempotencyFlat(db, {
    organizationId: principal.organizationId, scope: "invoice:create", key: input.key, actorId: principal.userId,
    requestHash: hashRequest({ ...input, actorId: principal.userId }),
  }, async tx => {
    await tx.execute(sql`
      SELECT id FROM orders WHERE id = ${input.orderId} AND organization_id = ${principal.organizationId} FOR UPDATE
    `);
    const [order] = await tx.select().from(orders).where(and(
      eq(orders.id, input.orderId), eq(orders.organizationId, principal.organizationId),
    )).limit(1);
    if (!order) throw errors.notFound("order");
    if (hasRole(principal, "customer") && order.customerId !== principal.userId) throw errors.notFound("order");
    if (order.lifecycleState === "cancelled") {
      throw new AppError("INVALID_TRANSITION", "ORDER_CANCELLED", { orderId: order.id });
    }
    const [returnedGarment] = await tx.select({ id: garments.id }).from(garments).where(and(
      eq(garments.organizationId, principal.organizationId),
      eq(garments.orderId, order.id),
      eq(garments.status, "returned_unprocessed"),
    )).limit(1);
    const [returnEvent] = returnedGarment
      ? [returnedGarment]
      : await tx.select({ id: outboxEvents.id }).from(outboxEvents).where(and(
        eq(outboxEvents.organizationId, principal.organizationId),
        eq(outboxEvents.aggregateType, "order"),
        eq(outboxEvents.aggregateId, order.id),
        eq(outboxEvents.eventType, "order.return_unprocessed"),
      )).limit(1);
    if (returnEvent) {
      throw new AppError("FINANCIAL_HOLD", "ORDER_RETURNED_UNPROCESSED", { orderId: order.id });
    }
    const [existing] = await tx.select().from(customerInvoices).where(and(
      eq(customerInvoices.organizationId, principal.organizationId),
      eq(customerInvoices.orderId, order.id),
    )).limit(1);
    if (existing) {
      const existingLines = await tx.select({ id: customerInvoiceLines.id }).from(customerInvoiceLines)
        .where(eq(customerInvoiceLines.invoiceId, existing.id));
      return {
        invoiceId: existing.id,
        orderId: order.id,
        totalKopeks: existing.totalKopeks,
        lineCount: existingLines.length,
        existing: true as const,
      };
    }
    const [quote] = await tx.select().from(quotes).where(and(
      eq(quotes.id, order.quoteId), eq(quotes.organizationId, principal.organizationId),
    )).limit(1);
    if (!quote) throw errors.notFound("quote");
    const snapshot = quote.snapshotJson as { lines: Array<{ kind: string; description: string; quantity: number; unit: string; amountKopeks: number; source: string; tariffVersionId: string }> };
    const acceptedAdjustments = await tx.select().from(orderAdjustments).where(and(
      eq(orderAdjustments.organizationId, principal.organizationId),
      eq(orderAdjustments.orderId, order.id),
      eq(orderAdjustments.state, "accepted"),
    ));
    const adjustmentIds = acceptedAdjustments.map(adj => adj.id);
    const approvals = adjustmentIds.length
      ? await tx.select().from(customerApprovals).where(and(
        eq(customerApprovals.organizationId, principal.organizationId),
        eq(customerApprovals.orderId, order.id),
        inArray(customerApprovals.adjustmentId, adjustmentIds),
      ))
      : [];
    const approvalByAdjustment = new Map(
      approvals.filter(approval => approval.adjustmentId).map(approval => [approval.adjustmentId!, approval.id]),
    );
    const adjustmentKopeks = acceptedAdjustments.reduce((acc, adj) => acc + adj.deltaKopeks, 0);
    const totalKopeks = quote.totalKopeks + adjustmentKopeks;

    const [invoice] = await tx.insert(customerInvoices).values({
      organizationId: principal.organizationId,
      orderId: order.id,
      number: `INV-${order.publicNumber}`,
      totalKopeks,
    }).returning();
    const lineRows = [
      ...snapshot.lines.map(line => ({
        invoiceId: invoice.id,
        kind: line.kind,
        description: line.description,
        quantity: line.quantity,
        amountKopeks: line.amountKopeks,
        tariffVersionId: quote.tariffVersionId,
        taxMode: "none",
        source: line.source,
        actorId: principal.userId,
        consentId: null as string | null,
      })),
      ...acceptedAdjustments.map(adj => ({
        invoiceId: invoice.id,
        kind: "adjustment",
        description: adj.reason,
        quantity: 1,
        amountKopeks: adj.deltaKopeks,
        tariffVersionId: null as string | null,
        taxMode: "none",
        source: "adjustment",
        actorId: principal.userId,
        consentId: approvalByAdjustment.get(adj.id) ?? null,
      })),
    ];
    if (lineRows.length) {
      await tx.insert(customerInvoiceLines).values(lineRows);
    }
    await appendEvent(tx, {
      principal, aggregateType: "invoice", aggregateId: invoice.id,
      eventType: "invoice.created", payload: { orderId: order.id, totalKopeks },
    });
    return {
      invoiceId: invoice.id,
      orderId: order.id,
      totalKopeks,
      lineCount: lineRows.length,
      existing: false as const,
    };
  });
}

export async function capturePayment(
  db: Db,
  principal: Principal,
  input: { orderId: string; amountKopeks: number; key: string; providerEventId?: string },
) {
  assertRole(principal, ...ROLE_GROUPS.finance, ...ROLE_GROUPS.worker, "customer");
  return withIdempotencyFlat(db, {
    organizationId: principal.organizationId, scope: "finance:capture", key: input.key, actorId: principal.userId,
    requestHash: hashRequest({ ...input, actorId: principal.userId }),
  }, async tx => {
    // Serialize captures for one order: a second key must not double-capture the same invoice,
    // while an open supplemental invoice issued for an accepted adjustment remains collectible.
    await tx.execute(sql`
      SELECT id FROM orders WHERE id = ${input.orderId} AND organization_id = ${principal.organizationId} FOR UPDATE
    `);
    const [order] = await tx.select().from(orders).where(and(
      eq(orders.id, input.orderId), eq(orders.organizationId, principal.organizationId),
    )).limit(1);
    if (!order) throw errors.notFound("order");
    if (hasRole(principal, "customer") && order.customerId !== principal.userId) throw errors.notFound("order");
    if (order.lifecycleState === "cancelled") {
      throw new AppError("INVALID_TRANSITION", "ORDER_CANCELLED", { orderId: order.id });
    }
    const invoices = await tx.select().from(customerInvoices).where(and(
      eq(customerInvoices.organizationId, principal.organizationId),
      eq(customerInvoices.orderId, order.id),
    )).orderBy(asc(customerInvoices.createdAt));
    if (!invoices.length) throw new AppError("PAYMENT_PENDING", "INVOICE_REQUIRED");

    const [capturedTotals] = await tx.select({ total: sum(paymentIntents.amountKopeks) })
      .from(paymentIntents)
      .where(and(
        eq(paymentIntents.organizationId, principal.organizationId),
        eq(paymentIntents.orderId, order.id),
        inArray(paymentIntents.state, ["captured", "partially_refunded", "refunded"]),
      ));
    const capturedTotal = Number(capturedTotals?.total ?? 0);

    const invoice = invoices.find(inv => inv.state === "open");
    if (!invoice) {
      if (invoices.some(inv => inv.state === "paid") || capturedTotal > 0) {
        throw new AppError("FINANCIAL_HOLD", "ORDER_ALREADY_CAPTURED", { orderId: order.id });
      }
      // A voided invoice must never be captured: e.g. when a partner returns the order unprocessed
      // the open invoice is cancelled and the customer must not become payable for it.
      throw new AppError("FINANCIAL_HOLD", "INVOICE_NOT_PAYABLE", { state: invoices[0].state });
    }
    const totalPayable = invoices
      .filter(inv => inv.state !== "cancelled")
      .reduce((acc, inv) => acc + inv.totalKopeks, 0);
    if (capturedTotal >= totalPayable || capturedTotal + input.amountKopeks > totalPayable) {
      throw new AppError("FINANCIAL_HOLD", "ORDER_ALREADY_CAPTURED", { orderId: order.id });
    }
    if (input.amountKopeks !== invoice.totalKopeks) throw new AppError("VALIDATION_ERROR", "AMOUNT_MISMATCH");

    const [intent] = await tx.insert(paymentIntents).values({
      organizationId: principal.organizationId,
      orderId: order.id,
      provider: "fake",
      amountKopeks: input.amountKopeks,
      state: "captured",
      idempotencyKey: input.key,
      providerIntentId: input.providerEventId ?? `fake-${input.key}`,
    }).returning();
    await tx.update(customerInvoices).set({ state: "paid" }).where(eq(customerInvoices.id, invoice.id));
    await tx.insert(paymentEvents).values({
      organizationId: principal.organizationId,
      provider: "fake",
      providerEventId: input.providerEventId ?? `capture-${intent.id}`,
      paymentIntentId: intent.id,
      eventType: "captured",
      payloadHash: hashRequest({ intentId: intent.id, amountKopeks: input.amountKopeks }),
    }).onConflictDoNothing();
    await postCaptureJournalTx(tx, {
      organizationId: principal.organizationId,
      sourceId: intent.id,
      amountKopeks: input.amountKopeks,
      description: `Оплата заказа ${order.publicNumber}`,
    });
    if (order.lifecycleState === "closed") {
      const priorRecognition = await findExistingJournal(
        tx,
        principal.organizationId,
        "revenue_recognition",
        order.id,
      );
      await postRevenueRecognitionJournalTx(tx, {
        organizationId: principal.organizationId,
        orderId: order.id,
        sourceId: priorRecognition ? `${order.id}:${intent.id}` : order.id,
        amountKopeks: input.amountKopeks,
        description: `Признание выручки при доплате по закрытому заказу ${order.publicNumber}`,
      });
    }
    await tx.insert(fiscalReceipts).values({
      organizationId: principal.organizationId,
      invoiceId: invoice.id,
      state: "pending_registration",
      provider: "stub",
    });
    await appendEvent(tx, {
      principal, aggregateType: "payment", aggregateId: intent.id,
      eventType: "payment.captured", payload: { orderId: order.id, amountKopeks: input.amountKopeks, invoiceId: invoice.id },
    });
    return {
      paymentIntentId: intent.id,
      invoiceId: invoice.id,
      state: "captured" as const,
      fiscalState: "pending_registration" as const,
    };
  });
}

/**
 * Providers whose webhook contract is actually implemented. Only the local fake provider is
 * supported; a real acquirer must not be claimed until a signed adapter is reviewed.
 */
export const SUPPORTED_WEBHOOK_PROVIDERS = new Set(["fake"]);

export async function handlePaymentWebhook(
  db: Db,
  input: { provider: string; providerEventId: string; eventType: string; payload: Record<string, unknown> },
) {
  if (!SUPPORTED_WEBHOOK_PROVIDERS.has(input.provider)) {
    throw new AppError("DEPENDENCY_UNAVAILABLE", "PAYMENT_PROVIDER_NOT_CONFIGURED", { provider: input.provider });
  }
  const intentRef = input.payload.paymentIntentId;
  if (typeof intentRef !== "string" || !intentRef) {
    throw new AppError("VALIDATION_ERROR", "PAYMENT_INTENT_REQUIRED");
  }
  const [intent] = await db.select().from(paymentIntents).where(eq(paymentIntents.id, intentRef)).limit(1);
  if (!intent) throw errors.notFound("payment intent");
  // The tenant is derived from the stored intent, never trusted from the webhook body.
  const claimedOrg = input.payload.organizationId;
  if (claimedOrg !== undefined && claimedOrg !== intent.organizationId) {
    throw new AppError("VALIDATION_ERROR", "WEBHOOK_ORGANIZATION_MISMATCH");
  }
  const payloadHash = hashRequest(input.payload);
  const inserted = await db.insert(paymentEvents).values({
    organizationId: intent.organizationId,
    provider: input.provider,
    providerEventId: input.providerEventId,
    paymentIntentId: intent.id,
    eventType: input.eventType,
    payloadHash,
  }).onConflictDoNothing().returning({ id: paymentEvents.id });
  if (!inserted.length) return { status: "duplicate" as const };
  return { status: "recorded" as const, eventId: inserted[0].id };
}

export async function refundPayment(
  db: Db,
  principal: Principal,
  input: { paymentIntentId: string; amountKopeks: number; reason: string; key: string },
) {
  assertRole(principal, ...ROLE_GROUPS.finance);
  return withIdempotencyFlat(db, {
    organizationId: principal.organizationId, scope: "finance:refund", key: input.key, actorId: principal.userId,
    requestHash: hashRequest({ ...input, actorId: principal.userId }),
  }, async tx => {
    // Consistent lock order across order/finance flows: `orders` FOR UPDATE -> `payment_intents` FOR UPDATE.
    const [intentRef] = await tx.select({ orderId: paymentIntents.orderId }).from(paymentIntents).where(and(
      eq(paymentIntents.id, input.paymentIntentId),
      eq(paymentIntents.organizationId, principal.organizationId),
    )).limit(1);
    if (!intentRef) throw errors.notFound("payment intent");
    await tx.execute(sql`
      SELECT id FROM orders
      WHERE id = ${intentRef.orderId} AND organization_id = ${principal.organizationId}
      FOR UPDATE
    `);
    const locked = await tx.execute(sql`
      SELECT id FROM payment_intents
      WHERE id = ${input.paymentIntentId} AND organization_id = ${principal.organizationId}
      FOR UPDATE
    `);
    if (!(locked.rows as unknown[]).length) throw errors.notFound("payment intent");
    const [intent] = await tx.select().from(paymentIntents).where(and(
      eq(paymentIntents.id, input.paymentIntentId),
      eq(paymentIntents.organizationId, principal.organizationId),
    )).limit(1);
    if (!intent) throw errors.notFound("payment intent");
    if (!["captured", "partially_refunded"].includes(intent.state)) {
      throw new AppError("FINANCIAL_HOLD", "PAYMENT_NOT_REFUNDABLE", { state: intent.state });
    }
    const [totals] = await tx.select({ total: sum(refunds.amountKopeks) }).from(refunds).where(and(
      eq(refunds.organizationId, principal.organizationId),
      eq(refunds.paymentIntentId, intent.id),
      inArray(refunds.state, ["completed", "pending", "error"]),
    ));
    const alreadyRefunded = Number(totals?.total ?? 0);
    if (input.amountKopeks <= 0 || alreadyRefunded + input.amountKopeks > intent.amountKopeks) {
      throw new AppError("FINANCIAL_HOLD", "REFUND_EXCEEDS_CAPTURED", { alreadyRefunded, amount: input.amountKopeks });
    }
    const [refund] = await tx.insert(refunds).values({
      organizationId: principal.organizationId,
      paymentIntentId: intent.id,
      amountKopeks: input.amountKopeks,
      state: "completed",
      reason: input.reason,
      idempotencyKey: input.key,
    }).returning();
    await postRefundJournalTx(tx, {
      organizationId: principal.organizationId,
      sourceId: refund.id,
      amountKopeks: input.amountKopeks,
      description: `Возврат: ${input.reason}`,
      reversalOf: intent.id,
    });
    const [completedTotals] = await tx.select({ total: sum(refunds.amountKopeks) }).from(refunds).where(and(
      eq(refunds.organizationId, principal.organizationId),
      eq(refunds.paymentIntentId, intent.id),
      eq(refunds.state, "completed"),
    ));
    const completedTotal = Number(completedTotals?.total ?? 0);
    const nextState = completedTotal >= intent.amountKopeks ? "refunded" : "partially_refunded";
    await tx.update(paymentIntents).set({ state: nextState }).where(eq(paymentIntents.id, intent.id));
    await appendEvent(tx, {
      principal, aggregateType: "refund", aggregateId: refund.id,
      eventType: "payment.refunded", payload: { orderId: intent.orderId, amountKopeks: input.amountKopeks, paymentIntentId: intent.id },
      reason: input.reason,
    });
    return { refundId: refund.id, amountKopeks: input.amountKopeks, state: nextState };
  });
}

/**
 * Settles a `pending` or `error` refund obligation inside an already-open transaction whose caller
 * holds the `orders` FOR UPDATE lock (and `payment_intents` FOR UPDATE lock). Idempotent: an
 * already-completed refund is a no-op and never posts a duplicate journal.
 */
export async function settlePendingRefundTx(
  tx: Tx,
  principal: Principal,
  refundId: string,
) {
  const [refund] = await tx.select().from(refunds).where(and(
    eq(refunds.id, refundId),
    eq(refunds.organizationId, principal.organizationId),
  )).limit(1);
  if (!refund) throw errors.notFound("refund");
  if (refund.state === "completed") {
    return { refundId: refund.id, amountKopeks: refund.amountKopeks, state: "completed" as const, alreadyCompleted: true as const };
  }
  if (!["pending", "error"].includes(refund.state)) {
    throw new AppError("CONFLICT_VERSION", "REFUND_NOT_SETTLABLE", { state: refund.state });
  }
  const [intent] = await tx.select().from(paymentIntents).where(and(
    eq(paymentIntents.id, refund.paymentIntentId),
    eq(paymentIntents.organizationId, principal.organizationId),
  )).limit(1);
  if (!intent) throw errors.notFound("payment intent");
  if (intent.state === "disputed" || intent.state === "chargeback_lost") {
    throw new AppError("CONFLICT_VERSION", "PAYMENT_INTENT_DISPUTED", {
      paymentIntentId: intent.id,
      state: intent.state,
    });
  }

  await tx.update(refunds).set({ state: "completed" }).where(eq(refunds.id, refund.id));
  await postRefundJournalTx(tx, {
    organizationId: principal.organizationId,
    sourceId: refund.id,
    amountKopeks: refund.amountKopeks,
    description: `Возврат: ${refund.reason}`,
    reversalOf: intent.id,
  });
  const [completedTotals] = await tx.select({ total: sum(refunds.amountKopeks) }).from(refunds).where(and(
    eq(refunds.organizationId, principal.organizationId),
    eq(refunds.paymentIntentId, intent.id),
    eq(refunds.state, "completed"),
  ));
  const completedTotal = Number(completedTotals?.total ?? 0);
  const nextIntentState = completedTotal >= intent.amountKopeks ? "refunded" : "partially_refunded";
  if (!["disputed", "chargeback_lost"].includes(intent.state) && intent.state !== nextIntentState) {
    await tx.update(paymentIntents).set({ state: nextIntentState }).where(eq(paymentIntents.id, intent.id));
  }
  await appendEvent(tx, {
    principal,
    aggregateType: "refund",
    aggregateId: refund.id,
    eventType: "payment.refunded",
    payload: { amountKopeks: refund.amountKopeks, paymentIntentId: intent.id, orderId: intent.orderId },
    reason: refund.reason,
  });
  return { refundId: refund.id, amountKopeks: refund.amountKopeks, state: "completed" as const, intentState: nextIntentState };
}

/**
 * Idempotent processor for `pending` / `error` refund obligations (e.g. created when a captured
 * order is cancelled). Each obligation settles in its own transaction under the canonical lock
 * order (`orders` -> `payment_intents` -> `refunds`); on failure, the transaction rolls back
 * cleanly and the obligation is marked `error` so a subsequent retry converges without duplicating
 * journals.
 */
export async function processPendingRefunds(
  db: Db,
  principal: Principal,
  input: {
    orderId?: string;
    refundId?: string;
    limit?: number;
    afterApply?: (refundId: string, tx: Tx) => Promise<void> | void;
  } = {},
) {
  assertRole(principal, ...ROLE_GROUPS.finance, ...ROLE_GROUPS.admin, ...ROLE_GROUPS.worker);
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
  const candidates = await db.select({
    refundId: refunds.id,
    paymentIntentId: refunds.paymentIntentId,
    orderId: paymentIntents.orderId,
  }).from(refunds)
    .innerJoin(paymentIntents, eq(paymentIntents.id, refunds.paymentIntentId))
    .where(and(
      eq(refunds.organizationId, principal.organizationId),
      inArray(refunds.state, ["pending", "error"]),
      ...(input.refundId ? [eq(refunds.id, input.refundId)] : []),
      ...(input.orderId ? [eq(paymentIntents.orderId, input.orderId)] : []),
    ))
    .orderBy(asc(refunds.createdAt), asc(refunds.id))
    .limit(limit);

  let completed = 0;
  let errored = 0;
  for (const row of candidates) {
    try {
      await db.transaction(async tx => {
        await tx.execute(sql`
          SELECT id FROM orders WHERE id = ${row.orderId} AND organization_id = ${principal.organizationId} FOR UPDATE
        `);
        await tx.execute(sql`
          SELECT id FROM payment_intents WHERE id = ${row.paymentIntentId} AND organization_id = ${principal.organizationId} FOR UPDATE
        `);
        await tx.execute(sql`
          SELECT id FROM refunds WHERE id = ${row.refundId} AND organization_id = ${principal.organizationId} FOR UPDATE
        `);
        await settlePendingRefundTx(tx, principal, row.refundId);
        if (input.afterApply) {
          await input.afterApply(row.refundId, tx);
        }
      });
      completed += 1;
    } catch {
      await db.update(refunds).set({ state: "error" }).where(and(
        eq(refunds.id, row.refundId),
        eq(refunds.organizationId, principal.organizationId),
        inArray(refunds.state, ["pending", "error"]),
      ));
      errored += 1;
    }
  }
  return { scanned: candidates.length, completed, errored };
}

/** Customer/support/finance view of an order's money: no journal internals, no provider secrets. */
export async function orderFinance(db: Db, principal: Principal, orderId: string) {
  assertRole(principal, "customer", ...ROLE_GROUPS.support, ...ROLE_GROUPS.finance, ...ROLE_GROUPS.admin);
  const order = await loadOrder(db, principal, orderId);
  const orderInvoices = await db.select().from(customerInvoices).where(and(
    eq(customerInvoices.organizationId, principal.organizationId),
    eq(customerInvoices.orderId, order.id),
  )).orderBy(asc(customerInvoices.createdAt));
  const invoice = orderInvoices.find(inv => inv.state === "open") ?? orderInvoices[orderInvoices.length - 1] ?? null;
  const payments = await db.select({
    id: paymentIntents.id, amountKopeks: paymentIntents.amountKopeks,
    state: paymentIntents.state, provider: paymentIntents.provider, createdAt: paymentIntents.createdAt,
  }).from(paymentIntents).where(and(
    eq(paymentIntents.organizationId, principal.organizationId),
    eq(paymentIntents.orderId, order.id),
  )).orderBy(desc(paymentIntents.createdAt));
  const intentIds = payments.map(payment => payment.id);
  const refundRows = intentIds.length
    ? await db.select({
      id: refunds.id, paymentIntentId: refunds.paymentIntentId, amountKopeks: refunds.amountKopeks,
      state: refunds.state, reason: refunds.reason, createdAt: refunds.createdAt,
    }).from(refunds).where(and(
      eq(refunds.organizationId, principal.organizationId),
      inArray(refunds.paymentIntentId, intentIds),
    )).orderBy(desc(refunds.createdAt))
    : [];
  const fiscal = invoice
    ? await db.select({
      state: fiscalReceipts.state, provider: fiscalReceipts.provider, createdAt: fiscalReceipts.createdAt,
    }).from(fiscalReceipts).where(eq(fiscalReceipts.invoiceId, invoice.id)).orderBy(desc(fiscalReceipts.createdAt))
    : [];
  return {
    orderId: order.id,
    orderState: order.lifecycleState,
    invoice: invoice
      ? { id: invoice.id, number: invoice.number, totalKopeks: invoice.totalKopeks, state: invoice.state }
      : null,
    payments,
    refunds: refundRows,
    fiscalReceipts: fiscal,
    providerMode: "fake" as const,
    note: "Fiscal adapter state is not a cash receipt and carries no 54-FZ claim.",
  };
}

/** A partner sees only its own accruals and invoices; never another partner's money. */
export async function partnerAccruals(db: Db, principal: Principal, input: { limit?: number } = {}) {
  assertRole(principal, ...ROLE_GROUPS.partner);
  if (!principal.partnerId) throw errors.forbidden("partner scope required");
  const partnerId = principal.partnerId;
  const limit = Math.min(input.limit ?? 50, 100);
  const [[partnerRow], accruals, invoices] = await Promise.all([
    db.select({ name: partners.name }).from(partners).where(and(
      eq(partners.id, partnerId),
      eq(partners.organizationId, principal.organizationId),
    )).limit(1),
    db.select({
      id: partnerServiceAccruals.id,
      orderLineId: partnerServiceAccruals.orderLineId,
      orderId: orders.id,
      publicNumber: orders.publicNumber,
      serviceName: services.name,
      unit: orderLines.unit,
      qty: partnerServiceAccruals.quantity,
      quantity: partnerServiceAccruals.quantity,
      amountKopeks: partnerServiceAccruals.amountKopeks,
      status: partnerServiceAccruals.status,
      createdAt: partnerServiceAccruals.createdAt,
    }).from(partnerServiceAccruals)
      .leftJoin(orderLines, eq(partnerServiceAccruals.orderLineId, orderLines.id))
      .leftJoin(orders, eq(orderLines.orderId, orders.id))
      .leftJoin(services, eq(orderLines.serviceId, services.id))
      .where(and(
        eq(partnerServiceAccruals.organizationId, principal.organizationId),
        eq(partnerServiceAccruals.partnerId, principal.partnerId),
      )).orderBy(desc(partnerServiceAccruals.createdAt)).limit(limit),
    db.select({
      id: partnerInvoices.id, number: partnerInvoices.number, periodStart: partnerInvoices.periodStart,
      periodEnd: partnerInvoices.periodEnd, totalKopeks: partnerInvoices.totalKopeks,
      state: partnerInvoices.state, createdAt: partnerInvoices.createdAt,
    }).from(partnerInvoices).where(and(
      eq(partnerInvoices.organizationId, principal.organizationId),
      eq(partnerInvoices.partnerId, principal.partnerId),
    )).orderBy(desc(partnerInvoices.createdAt)).limit(limit),
  ]);
  const invoiceIds = invoices.map(inv => inv.id);
  const [lineRows, creditNoteRows] = invoiceIds.length
    ? await Promise.all([
      db.select({
        id: partnerInvoiceLines.id,
        invoiceId: partnerInvoiceLines.invoiceId,
        accrualId: partnerInvoiceLines.accrualId,
        amountKopeks: partnerInvoiceLines.amountKopeks,
        state: partnerInvoiceLines.state,
        qty: partnerServiceAccruals.quantity,
        accrualDisputed: partnerServiceAccruals.disputed,
        unit: orderLines.unit,
        serviceName: services.name,
        publicNumber: orders.publicNumber,
      }).from(partnerInvoiceLines)
        .innerJoin(partnerServiceAccruals, eq(partnerInvoiceLines.accrualId, partnerServiceAccruals.id))
        .leftJoin(orderLines, eq(partnerServiceAccruals.orderLineId, orderLines.id))
        .leftJoin(orders, eq(orderLines.orderId, orders.id))
        .leftJoin(services, eq(orderLines.serviceId, services.id))
        .where(inArray(partnerInvoiceLines.invoiceId, invoiceIds)),
      db.select({
        invoiceId: partnerCreditNotes.invoiceId,
        amountKopeks: partnerCreditNotes.amountKopeks,
      }).from(partnerCreditNotes).where(and(
        eq(partnerCreditNotes.organizationId, principal.organizationId),
        inArray(partnerCreditNotes.invoiceId, invoiceIds),
        eq(partnerCreditNotes.state, "approved"),
      )),
    ])
    : [[], []];
  const creditNotesByInvoice = new Map<string, number>();
  for (const note of creditNoteRows) {
    creditNotesByInvoice.set(
      note.invoiceId,
      (creditNotesByInvoice.get(note.invoiceId) ?? 0) + Number(note.amountKopeks ?? 0),
    );
  }
  const linesByInvoice = new Map<string, Array<{
    id: string;
    accrualId: string;
    description: string;
    serviceName: string | null;
    qty: number;
    unit: string | null;
    amountKopeks: number;
    status: string;
    disputed: boolean;
    disputeId: string | null;
    disputeState: PartnerDisputeState | null;
  }>>();
  // The dispute behind every billed line: the partner has to see which line is contested and
  // where the contest stands. An open dispute wins over a settled one on the same line.
  const disputeByLine = new Map<string, { id: string; state: PartnerDisputeState; open: boolean }>();
  const lineIds = lineRows.map(row => row.id);
  if (lineIds.length) {
    const disputeRows = await db.select({
      id: partnerDisputes.id,
      invoiceLineId: partnerDisputes.invoiceLineId,
      state: partnerDisputes.state,
      openedAt: partnerDisputes.openedAt,
    }).from(partnerDisputes).where(and(
      eq(partnerDisputes.organizationId, principal.organizationId),
      inArray(partnerDisputes.invoiceLineId, lineIds),
    )).orderBy(desc(partnerDisputes.openedAt));
    for (const dispute of disputeRows) {
      const open = dispute.state === "open" || dispute.state === "investigating";
      const existing = disputeByLine.get(dispute.invoiceLineId);
      if (!existing || (open && !existing.open)) {
        disputeByLine.set(dispute.invoiceLineId, {
          id: dispute.id,
          state: partnerDisputeState(dispute.state),
          open,
        });
      }
    }
  }
  for (const row of lineRows) {
    const list = linesByInvoice.get(row.invoiceId) ?? [];
    const dispute = disputeByLine.get(row.id);
    list.push({
      id: row.id,
      accrualId: row.accrualId,
      description: row.serviceName
        ? (row.publicNumber ? `${row.serviceName} · ${row.publicNumber}` : row.serviceName)
        : (row.publicNumber ? `Услуга партнёра · ${row.publicNumber}` : "Услуга партнёра"),
      serviceName: row.serviceName,
      qty: row.qty,
      unit: row.unit,
      amountKopeks: row.amountKopeks,
      status: row.state,
      disputed: row.accrualDisputed || row.state === "disputed",
      disputeId: dispute?.id ?? null,
      disputeState: dispute?.state ?? null,
    });
    linesByInvoice.set(row.invoiceId, list);
  }
  // One balance for the whole history of the partner, not for the page of accruals above:
  // the panel and the payout authorization have to read the same numbers.
  const balance = await queryPartnerBalance(db, principal.organizationId, partnerId);
  return {
    partnerId: principal.partnerId,
    partnerName: partnerRow?.name ?? null,
    accruals,
    invoices: invoices.map(inv => {
      const lines = linesByInvoice.get(inv.id) ?? [];
      const grossTotalKopeks = lines.length
        ? lines.reduce((sumKopeks, line) => sumKopeks + Number(line.amountKopeks ?? 0), 0)
        : Number(inv.totalKopeks ?? 0);
      const creditNoteKopeks = creditNotesByInvoice.get(inv.id) ?? 0;
      return {
        ...inv,
        grossTotalKopeks,
        totalKopeks: grossTotalKopeks - creditNoteKopeks,
        lines,
      };
    }),
    /** The lifetime accrual total of the partner — the sum over every non-voided accrual. */
    estimatedTotalKopeks: balance.accruedKopeks,
    /** The full balance of the partner, shared with the payout authorization. */
    balance,
    /**
     * What the platform owes the partner before payouts: the accrued work minus the amount
     * that is contested right now. The contested part is reported separately and is not
     * payable until the dispute is settled. Kept as an alias of
     * `balance.grossPayableKopeks` — the money that is still free to pay out is
     * `balance.availableKopeks`, which already subtracts paid and reserved payouts.
     */
    payableKopeks: balance.grossPayableKopeks,
    disputedKopeks: balance.disputedKopeks,
  };
}

export async function createPartnerInvoice(  db: Db,
  principal: Principal,
  input: { partnerId: string; periodStart: Date; periodEnd: Date; key: string },
) {
  assertRole(principal, ...ROLE_GROUPS.finance);
  return withIdempotencyFlat(db, {
    organizationId: principal.organizationId, scope: "finance:partner_invoice", key: input.key, actorId: principal.userId,
    requestHash: hashRequest({ ...input, periodStart: input.periodStart.toISOString(), periodEnd: input.periodEnd.toISOString() }),
  }, async tx => {
    // The partner must belong to the caller's tenant: the body chooses which partner record the
    // invoice points at, and identity comes from the session, never from the request.
    // Acquire `partners` FOR UPDATE before claiming accruals so invoice creation serializes
    // cleanly with dispute opening, dispute resolution, and partner payouts.
    const lockedPartner = await tx.execute(sql`
      SELECT id FROM partners
      WHERE id = ${input.partnerId} AND organization_id = ${principal.organizationId}
      FOR UPDATE
    `);
    if (!(lockedPartner.rows as unknown[]).length) throw errors.notFound("partner");
    // Claim the accruals with one conditional UPDATE. Two invoices built for the same period
    // must never bill the same work twice: the second transaction waits on the locked rows and
    // then re-evaluates the predicate, so it finds nothing left to claim. A contested accrual is
    // held out of the payable total until the dispute is resolved.
    const claimed = await tx.execute(sql`
      UPDATE partner_service_accruals
         SET status = 'accrued'
       WHERE organization_id = ${principal.organizationId}
         AND partner_id = ${input.partnerId}
         AND status = 'estimated'
         AND disputed = FALSE
         AND amount_kopeks <> 0
         AND created_at BETWEEN ${input.periodStart} AND ${input.periodEnd}
      RETURNING id, amount_kopeks
    `);
    const rows = claimed.rows as Array<{ id: string; amount_kopeks: number }>;
    const total = rows.reduce((sum, row) => sum + Number(row.amount_kopeks), 0);
    const [invoice] = await tx.insert(partnerInvoices).values({
      organizationId: principal.organizationId,
      partnerId: input.partnerId,
      number: `PINV-${input.key.slice(0, 12)}`,
      periodStart: input.periodStart,
      periodEnd: input.periodEnd,
      totalKopeks: total,
    }).returning();
    for (const row of rows) {
      await tx.insert(partnerInvoiceLines).values({
        invoiceId: invoice.id, accrualId: row.id, amountKopeks: Number(row.amount_kopeks),
      });
    }
    if (total !== 0) {
      const existing = await findExistingJournal(tx, principal.organizationId, "partner_invoice", invoice.id);
      if (!existing) {
        const amount = Math.abs(total);
        await postJournal(tx, {
          organizationId: principal.organizationId,
          sourceType: "partner_invoice",
          sourceId: invoice.id,
          description: `Счёт партнёра ${invoice.number}`,
          lines: total > 0
            ? [
              { accountCode: "processing_expense", debitKopeks: amount },
              { accountCode: "partner_payable", creditKopeks: amount },
            ]
            : [
              { accountCode: "partner_payable", debitKopeks: amount },
              { accountCode: "processing_expense", creditKopeks: amount },
            ],
        });
      }
    }
    await appendEvent(tx, {
      principal, aggregateType: "partner_invoice", aggregateId: invoice.id,
      eventType: "partner_invoice.created", payload: { partnerId: input.partnerId, totalKopeks: total },
    });
    return { invoiceId: invoice.id, totalKopeks: total, lineCount: rows.length };
  });
}

export async function disputePartnerLine(
  db: Db,
  principal: Principal,
  input: { lineId: string; reason: string; key: string },
) {
  assertRole(principal, "partner_finance", ...ROLE_GROUPS.finance);
  return withIdempotencyFlat(db, {
    organizationId: principal.organizationId, scope: "finance:partner_dispute", key: input.key, actorId: principal.userId,
    requestHash: hashRequest(input),
  }, async tx => {
    const [lineRef] = await tx.select().from(partnerInvoiceLines).where(eq(partnerInvoiceLines.id, input.lineId)).limit(1);
    if (!lineRef) throw errors.notFound("invoice line");
    const [invoice] = await tx.select().from(partnerInvoices).where(and(
      eq(partnerInvoices.id, lineRef.invoiceId), eq(partnerInvoices.organizationId, principal.organizationId),
    )).limit(1);
    if (!invoice) throw errors.notFound("invoice");
    // A partner's finance user may only dispute invoices issued to that partner.
    if (hasRole(principal, "partner_finance") && !hasRole(principal, ...ROLE_GROUPS.finance, ...ROLE_GROUPS.admin)) {
      if (invoice.partnerId !== principal.partnerId) throw errors.notFound("invoice");
    }
    // Canonical lock order: `partners` FOR UPDATE -> `partner_invoice_lines` FOR UPDATE
    // so payout creation/approval, dispute opening, and dispute resolution serialize cleanly.
    const lockedPartner = await tx.execute(sql`
      SELECT id FROM partners
      WHERE id = ${invoice.partnerId} AND organization_id = ${principal.organizationId}
      FOR UPDATE
    `);
    if (!(lockedPartner.rows as unknown[]).length) throw errors.notFound("partner");
    const lockedLine = await tx.execute(sql`
      SELECT id FROM partner_invoice_lines
      WHERE id = ${lineRef.id}
      FOR UPDATE
    `);
    if (!(lockedLine.rows as unknown[]).length) throw errors.notFound("invoice line");

    const [line] = await tx.select().from(partnerInvoiceLines).where(eq(partnerInvoiceLines.id, lineRef.id)).limit(1);
    if (!line) throw errors.notFound("invoice line");

    const [creditedRow] = await tx.select({ total: sum(partnerCreditNotes.amountKopeks) })
      .from(partnerCreditNotes)
      .where(and(
        eq(partnerCreditNotes.organizationId, principal.organizationId),
        eq(partnerCreditNotes.originalLineId, line.id),
        sql`${partnerCreditNotes.state} <> 'rejected'`,
      ));
    const alreadyCreditedKopeks = Number(creditedRow?.total ?? 0);
    const remainingCreditableKopeks = Math.max(0, line.amountKopeks - alreadyCreditedKopeks);
    if (line.amountKopeks <= 0 || remainingCreditableKopeks <= 0) {
      throw new AppError("CONFLICT_VERSION", "LINE_ALREADY_CREDITED", {
        lineId: line.id,
        lineAmountKopeks: line.amountKopeks,
        alreadyCreditedKopeks,
      });
    }

    const [existingOpenDispute] = await tx.select({ id: partnerDisputes.id, state: partnerDisputes.state })
      .from(partnerDisputes)
      .where(and(
        eq(partnerDisputes.organizationId, principal.organizationId),
        eq(partnerDisputes.invoiceLineId, line.id),
        inArray(partnerDisputes.state, ["open", "investigating"]),
      ))
      .limit(1);
    if (existingOpenDispute) {
      throw new AppError("CONFLICT_VERSION", "DISPUTE_ALREADY_OPEN", {
        lineId: line.id,
        disputeId: existingOpenDispute.id,
        state: existingOpenDispute.state,
      });
    }

    const [dispute] = await tx.insert(partnerDisputes).values({
      organizationId: principal.organizationId,
      invoiceLineId: line.id,
      openedBy: principal.userId,
      reason: input.reason,
    }).returning();
    await tx.update(partnerInvoiceLines).set({ state: "disputed" }).where(eq(partnerInvoiceLines.id, line.id));
    // The accrual carries the flag the payable analytics reads. Without it the contested amount
    // stays inside the payable total and a disputed line is still money the platform owes.
    await tx.update(partnerServiceAccruals).set({ disputed: true })
      .where(eq(partnerServiceAccruals.id, line.accrualId));
    await appendEvent(tx, {
      principal, aggregateType: "partner_invoice", aggregateId: invoice.id,
      eventType: "partner_invoice.disputed", payload: { disputeId: dispute.id, lineId: line.id }, reason: input.reason,
    });
    return { disputeId: dispute.id, invoiceId: invoice.id, state: "open" as const };
  });
}

export async function resolvePartnerDispute(
  db: Db,
  principal: Principal,
  input: {
    disputeId: string;
    outcome: "upheld" | "rejected" | "partial";
    creditKopeks?: number;
    reason: string;
    key: string;
  },
) {
  assertRole(principal, ...ROLE_GROUPS.finance, ...ROLE_GROUPS.admin);
  return withIdempotencyFlat(db, {
    organizationId: principal.organizationId,
    scope: "finance:partner_dispute_resolve",
    key: input.key,
    actorId: principal.userId,
    requestHash: hashRequest({ ...input, actorId: principal.userId }),
  }, async tx => {
    const [disputeRef] = await tx.select().from(partnerDisputes).where(and(
      eq(partnerDisputes.id, input.disputeId),
      eq(partnerDisputes.organizationId, principal.organizationId),
    )).limit(1);
    if (!disputeRef) throw errors.notFound("partner dispute");
    const [lineRef] = await tx.select().from(partnerInvoiceLines)
      .where(eq(partnerInvoiceLines.id, disputeRef.invoiceLineId)).limit(1);
    if (!lineRef) throw errors.notFound("invoice line");
    const [invoice] = await tx.select().from(partnerInvoices).where(and(
      eq(partnerInvoices.id, lineRef.invoiceId),
      eq(partnerInvoices.organizationId, principal.organizationId),
    )).limit(1);
    if (!invoice) throw errors.notFound("invoice");

    // Canonical lock order: `partners` FOR UPDATE -> `partner_invoice_lines` FOR UPDATE ->
    // `partner_disputes` FOR UPDATE so payout creation/approval, dispute opening, and dispute
    // resolution serialize cleanly on the partner's payable balance and line credit cap.
    const lockedPartner = await tx.execute(sql`
      SELECT id FROM partners
      WHERE id = ${invoice.partnerId} AND organization_id = ${principal.organizationId}
      FOR UPDATE
    `);
    if (!(lockedPartner.rows as unknown[]).length) throw errors.notFound("partner");
    const lockedLine = await tx.execute(sql`
      SELECT id FROM partner_invoice_lines
      WHERE id = ${lineRef.id}
      FOR UPDATE
    `);
    if (!(lockedLine.rows as unknown[]).length) throw errors.notFound("invoice line");
    await tx.execute(sql`
      SELECT id FROM partner_disputes
      WHERE id = ${input.disputeId} AND organization_id = ${principal.organizationId}
      FOR UPDATE
    `);

    const [dispute] = await tx.select().from(partnerDisputes).where(and(
      eq(partnerDisputes.id, input.disputeId),
      eq(partnerDisputes.organizationId, principal.organizationId),
    )).limit(1);
    if (!dispute) throw errors.notFound("partner dispute");
    if (!["open", "investigating"].includes(dispute.state)) {
      throw new AppError("CONFLICT_VERSION", "DISPUTE_NOT_OPEN", { state: dispute.state });
    }
    const [line] = await tx.select().from(partnerInvoiceLines)
      .where(eq(partnerInvoiceLines.id, dispute.invoiceLineId)).limit(1);
    if (!line) throw errors.notFound("invoice line");
    const [accrual] = await tx.select().from(partnerServiceAccruals).where(and(
      eq(partnerServiceAccruals.id, line.accrualId),
      eq(partnerServiceAccruals.organizationId, principal.organizationId),
    )).limit(1);
    if (!accrual) throw errors.notFound("partner service accrual");

    const [creditedRow] = await tx.select({ total: sum(partnerCreditNotes.amountKopeks) })
      .from(partnerCreditNotes)
      .where(and(
        eq(partnerCreditNotes.organizationId, principal.organizationId),
        eq(partnerCreditNotes.originalLineId, line.id),
        sql`${partnerCreditNotes.state} <> 'rejected'`,
      ));
    const alreadyCreditedKopeks = Number(creditedRow?.total ?? 0);
    const remainingCreditableKopeks = Math.max(0, line.amountKopeks - alreadyCreditedKopeks);

    let nextDisputeState: "resolved" | "rejected";
    let creditAmount = 0;
    let offsetQuantity = 0;

    if (input.outcome === "rejected") {
      nextDisputeState = "rejected";
    } else if (input.outcome === "upheld") {
      if (remainingCreditableKopeks <= 0) {
        throw new AppError("CONFLICT_VERSION", "LINE_ALREADY_CREDITED", {
          lineId: line.id,
          lineAmountKopeks: line.amountKopeks,
          alreadyCreditedKopeks,
        });
      }
      nextDisputeState = "resolved";
      creditAmount = remainingCreditableKopeks;
      offsetQuantity = alreadyCreditedKopeks === 0 ? -accrual.quantity : 0;
    } else {
      if (remainingCreditableKopeks <= 0) {
        throw new AppError("CONFLICT_VERSION", "LINE_ALREADY_CREDITED", {
          lineId: line.id,
          lineAmountKopeks: line.amountKopeks,
          alreadyCreditedKopeks,
        });
      }
      if (
        typeof input.creditKopeks !== "number"
        || !Number.isInteger(input.creditKopeks)
        || input.creditKopeks <= 0
        || input.creditKopeks >= remainingCreditableKopeks
      ) {
        throw new AppError("VALIDATION_ERROR", "CREDIT_AMOUNT_INVALID", {
          creditKopeks: input.creditKopeks,
          lineAmountKopeks: line.amountKopeks,
          remainingCreditableKopeks,
        });
      }
      nextDisputeState = "resolved";
      creditAmount = input.creditKopeks;
      offsetQuantity = 0;
    }

    await tx.update(partnerDisputes).set({ state: nextDisputeState }).where(eq(partnerDisputes.id, dispute.id));

    let creditNoteId: string | null = null;
    if (creditAmount > 0) {
      // Mark offsetting accrual as `credited` so createPartnerInvoice never claims it again and
      // double-reverses partner_payable when the draft credit note is approved.
      await tx.insert(partnerServiceAccruals).values({
        organizationId: principal.organizationId,
        partnerId: accrual.partnerId,
        orderLineId: accrual.orderLineId,
        contractId: accrual.contractId,
        contractPriceVersionId: accrual.contractPriceVersionId,
        quantity: offsetQuantity,
        amountKopeks: -creditAmount,
        status: "credited",
        disputed: false,
      });
      const [creditNote] = await tx.insert(partnerCreditNotes).values({
        organizationId: principal.organizationId,
        invoiceId: invoice.id,
        originalLineId: line.id,
        disputeId: dispute.id,
        amountKopeks: creditAmount,
        reason: input.reason,
        state: "draft",
      }).returning({ id: partnerCreditNotes.id });
      creditNoteId = creditNote.id;
    }

    const [otherOpenDispute] = await tx.select({ id: partnerDisputes.id })
      .from(partnerDisputes)
      .where(and(
        eq(partnerDisputes.organizationId, principal.organizationId),
        eq(partnerDisputes.invoiceLineId, line.id),
        inArray(partnerDisputes.state, ["open", "investigating"]),
        sql`${partnerDisputes.id} <> ${dispute.id}`,
      ))
      .limit(1);
    const hasOtherOpenDispute = Boolean(otherOpenDispute);
    const nextRemaining = remainingCreditableKopeks - creditAmount;
    const nextLineState = hasOtherOpenDispute
      ? "disputed"
      : (nextRemaining === 0 ? "credited" : "accepted");

    await tx.update(partnerInvoiceLines).set({ state: nextLineState }).where(eq(partnerInvoiceLines.id, line.id));
    await tx.update(partnerServiceAccruals).set({ disputed: hasOtherOpenDispute }).where(eq(partnerServiceAccruals.id, accrual.id));

    await appendEvent(tx, {
      principal,
      aggregateType: "partner_dispute",
      aggregateId: dispute.id,
      eventType: "partner_dispute.resolved",
      reason: input.reason,
      payload: {
        disputeId: dispute.id,
        invoiceId: invoice.id,
        lineId: line.id,
        outcome: input.outcome,
        creditKopeks: creditAmount,
        creditNoteId,
      },
    });

    return {
      disputeId: dispute.id,
      invoiceId: invoice.id,
      lineId: line.id,
      outcome: input.outcome,
      state: nextDisputeState,
      lineState: nextLineState,
      creditKopeks: creditAmount,
      creditNoteId,
    };
  });
}

/** The state a partner dispute is reported in. */
export type PartnerDisputeState = "open" | "investigating" | "resolved";

/** How the dispute was settled. `null` while the dispute is still open. */
export type PartnerDisputeOutcome = "upheld" | "rejected" | "partial" | null;

export type PartnerDisputeItem = {
  id: string;
  invoiceId: string;
  invoiceLineId: string;
  partnerId: string;
  reason: string;
  state: PartnerDisputeState;
  outcome: PartnerDisputeOutcome;
  creditKopeks: number;
  creditNoteId: string | null;
  amountKopeks: number;
  openedBy: string;
  openedAt: string;
  resolvedAt: string | null;
};

/** The partner-facing row: the partner learns what was decided, not which note carries it. */
export type PartnerScopedDisputeItem = Omit<PartnerDisputeItem, "creditNoteId">;

export type PartnerDisputeListOptions = {
  state?: "open" | "investigating" | "resolved";
  limit?: number;
  cursor?: string;
};

type DisputeDbState = "open" | "investigating" | "resolved" | "rejected";

/**
 * The database keeps a rejected dispute as its own state. To a reader a rejected dispute is a
 * settled one, so it is reported as `resolved` with the outcome `rejected`.
 */
function partnerDisputeState(state: string): PartnerDisputeState {
  if (state === "open" || state === "investigating") return state;
  return "resolved";
}

type PartnerDisputeRow = {
  id: string;
  invoiceId: string;
  invoiceLineId: string;
  partnerId: string;
  reason: string;
  state: string;
  amountKopeks: number;
  openedBy: string;
  openedAt: Date;
  cursorTs: string;
};

async function partnerDisputePage(
  db: Db,
  principal: Principal,
  input: PartnerDisputeListOptions,
  scope: { partnerId: string | null },
) {
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? 50), 1), 200);
  const decoded = input.cursor ? decodeKeysetCursor(input.cursor) : null;
  const stateFilter: DisputeDbState[] | null = input.state === "resolved"
    ? ["resolved", "rejected"]
    : input.state ? [input.state as DisputeDbState] : null;

  const rows = await db.select({
    id: partnerDisputes.id,
    invoiceId: partnerInvoices.id,
    invoiceLineId: partnerInvoiceLines.id,
    partnerId: partnerInvoices.partnerId,
    reason: partnerDisputes.reason,
    state: partnerDisputes.state,
    amountKopeks: partnerInvoiceLines.amountKopeks,
    openedBy: partnerDisputes.openedBy,
    openedAt: partnerDisputes.openedAt,
    cursorTs: pgCursorTimestampSql(partnerDisputes.openedAt),
  }).from(partnerDisputes)
    .innerJoin(partnerInvoiceLines, eq(partnerInvoiceLines.id, partnerDisputes.invoiceLineId))
    .innerJoin(partnerInvoices, and(
      eq(partnerInvoices.id, partnerInvoiceLines.invoiceId),
      eq(partnerInvoices.organizationId, principal.organizationId),
    ))
    .where(and(
      eq(partnerDisputes.organizationId, principal.organizationId),
      scope.partnerId ? eq(partnerInvoices.partnerId, scope.partnerId) : undefined,
      stateFilter ? inArray(partnerDisputes.state, stateFilter) : undefined,
      decoded
        ? sql`(${partnerDisputes.openedAt}, ${partnerDisputes.id}) < (${decoded.ts}::timestamptz, ${decoded.id})`
        : undefined,
    ))
    .orderBy(desc(partnerDisputes.openedAt), desc(partnerDisputes.id))
    .limit(limit + 1);

  // How many disputes the same filters match — the whole set, not the page. Without it a
  // reader cannot tell whether the cursor ends at the last dispute or somewhere in the middle.
  const [countRow] = await db.select({ count: sql<number>`count(*)::int` })
    .from(partnerDisputes)
    .innerJoin(partnerInvoiceLines, eq(partnerInvoiceLines.id, partnerDisputes.invoiceLineId))
    .innerJoin(partnerInvoices, and(
      eq(partnerInvoices.id, partnerInvoiceLines.invoiceId),
      eq(partnerInvoices.organizationId, principal.organizationId),
    ))
    .where(and(
      eq(partnerDisputes.organizationId, principal.organizationId),
      scope.partnerId ? eq(partnerInvoices.partnerId, scope.partnerId) : undefined,
      stateFilter ? inArray(partnerDisputes.state, stateFilter) : undefined,
    ));

  const hasMore = rows.length > limit;
  const pageRows: PartnerDisputeRow[] = hasMore ? rows.slice(0, limit) : rows;
  const last = pageRows[pageRows.length - 1];
  const nextCursor = hasMore && last ? encodeKeysetCursor(last.cursorTs, last.id) : null;

  const disputeIds = pageRows.map(row => row.id);
  const credits = new Map<string, { creditKopeks: number; creditNoteId: string | null }>();
  const resolutions = new Map<string, { outcome: PartnerDisputeOutcome; resolvedAt: string }>();
  if (disputeIds.length) {
    const notes = await db.select({
      id: partnerCreditNotes.id,
      disputeId: partnerCreditNotes.disputeId,
      amountKopeks: partnerCreditNotes.amountKopeks,
      state: partnerCreditNotes.state,
      createdAt: partnerCreditNotes.createdAt,
    }).from(partnerCreditNotes).where(and(
      eq(partnerCreditNotes.organizationId, principal.organizationId),
      inArray(partnerCreditNotes.disputeId, disputeIds),
    )).orderBy(asc(partnerCreditNotes.createdAt));
    for (const note of notes) {
      if (!note.disputeId || note.state === "rejected") continue;
      const current = credits.get(note.disputeId) ?? { creditKopeks: 0, creditNoteId: null };
      current.creditKopeks += Number(note.amountKopeks ?? 0);
      current.creditNoteId = current.creditNoteId ?? note.id;
      credits.set(note.disputeId, current);
    }
    // The decision itself (upheld / rejected / partial) and the moment it was taken live in the
    // domain event the resolution wrote; the dispute row itself keeps only its state.
    const events = await db.select({
      aggregateId: outboxEvents.aggregateId,
      payloadJson: outboxEvents.payloadJson,
      createdAt: outboxEvents.createdAt,
    }).from(outboxEvents).where(and(
      eq(outboxEvents.organizationId, principal.organizationId),
      eq(outboxEvents.aggregateType, "partner_dispute"),
      eq(outboxEvents.eventType, "partner_dispute.resolved"),
      inArray(outboxEvents.aggregateId, disputeIds),
    )).orderBy(asc(outboxEvents.createdAt));
    for (const event of events) {
      const payload = (event.payloadJson ?? {}) as { outcome?: unknown };
      const outcome = typeof payload.outcome === "string" && ["upheld", "rejected", "partial"].includes(payload.outcome)
        ? (payload.outcome as "upheld" | "rejected" | "partial")
        : null;
      resolutions.set(event.aggregateId, { outcome, resolvedAt: event.createdAt.toISOString() });
    }
  }

  const items: PartnerDisputeItem[] = pageRows.map(row => {
    const credit = credits.get(row.id) ?? { creditKopeks: 0, creditNoteId: null };
    const resolution = resolutions.get(row.id);
    const state = partnerDisputeState(row.state);
    const outcome: PartnerDisputeOutcome = state === "resolved"
      ? (resolution?.outcome ?? (credit.creditKopeks > 0 ? "partial" : "rejected"))
      : null;
    return {
      id: row.id,
      invoiceId: row.invoiceId,
      invoiceLineId: row.invoiceLineId,
      partnerId: row.partnerId,
      reason: row.reason,
      state,
      outcome,
      creditKopeks: credit.creditKopeks,
      creditNoteId: credit.creditNoteId,
      amountKopeks: Number(row.amountKopeks ?? 0),
      openedBy: row.openedBy,
      openedAt: row.openedAt.toISOString(),
      resolvedAt: resolution?.resolvedAt ?? null,
    };
  });

  return { items, nextCursor, totalCount: Number(countRow?.count ?? 0) };
}

/** Every partner dispute of this tenant, newest first. */
export async function listPartnerDisputes(
  db: Db,
  principal: Principal,
  input: PartnerDisputeListOptions = {},
) {
  assertRole(principal, ...ROLE_GROUPS.finance, ...ROLE_GROUPS.admin);
  const page = await partnerDisputePage(db, principal, input, { partnerId: null });
  return page;
}

/** The disputes of the caller's own partner only — never another partner's money. */
export async function listPartnerScopedDisputes(
  db: Db,
  principal: Principal,
  input: PartnerDisputeListOptions = {},
) {
  assertRole(principal, ...ROLE_GROUPS.partner);
  if (!principal.partnerId) throw errors.forbidden("partner scope required");
  const page = await partnerDisputePage(db, principal, input, { partnerId: principal.partnerId });
  const items: PartnerScopedDisputeItem[] = page.items.map(({ creditNoteId: _creditNoteId, ...item }) => item);
  return { items, nextCursor: page.nextCursor, totalCount: page.totalCount };
}

export type FinanceQueueBucket = "active" | "history" | "all";

type QueueCursor = {
  createdAt: string;
  id: string;
  priority?: 0 | 1;
};

function encodeQueueCursor(cursor: QueueCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

const QUEUE_CURSOR_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function decodeQueueCursor(raw: string): { createdAt: string; id: string; priority?: 0 | 1 } {
  if (!raw || raw.length > 256) {
    throw new AppError("VALIDATION_ERROR", "INVALID_CURSOR");
  }
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<QueueCursor>;
    if (typeof parsed.createdAt !== "string" || typeof parsed.id !== "string" || !QUEUE_CURSOR_UUID_RE.test(parsed.id)) {
      throw new Error("INVALID_CURSOR");
    }
    const createdAt = assertCursorTimestamp(parsed.createdAt);
    const priority = parsed.priority === 0 || parsed.priority === 1 ? parsed.priority : undefined;
    return { createdAt, id: parsed.id, priority };
  } catch {
    throw new AppError("VALIDATION_ERROR", "INVALID_CURSOR");
  }
}

const ACTIVE_PAYOUT_STATES = ["scheduled", "pending"] as const;
const ACTIVE_CREDIT_NOTE_STATES = ["draft", "pending"] as const;

async function partnerPayoutPage(
  db: Db,
  principal: Principal,
  input: { bucket?: FinanceQueueBucket; limit?: number; cursor?: string },
  scope: { partnerId: string | null },
) {
  const bucket: FinanceQueueBucket = input.bucket ?? "active";
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? 50), 1), 100);
  const parsedCursor = input.cursor ? decodeQueueCursor(input.cursor) : null;

  const baseConditions = [
    eq(partnerPayouts.organizationId, principal.organizationId),
    ...(scope.partnerId ? [eq(partnerPayouts.partnerId, scope.partnerId)] : []),
  ];
  if (bucket === "active") {
    baseConditions.push(inArray(partnerPayouts.state, [...ACTIVE_PAYOUT_STATES]));
  } else if (bucket === "history") {
    baseConditions.push(notInArray(partnerPayouts.state, [...ACTIVE_PAYOUT_STATES]));
  }

  const pageConditions = [...baseConditions];
  if (parsedCursor) {
    if (bucket === "all") {
      const priorityExpr = sql`CASE WHEN ${partnerPayouts.state} IN ('scheduled', 'pending') THEN 0 ELSE 1 END`;
      const p = parsedCursor.priority ?? 0;
      pageConditions.push(
        sql`(${priorityExpr} > ${p} OR (${priorityExpr} = ${p} AND (${partnerPayouts.createdAt}, ${partnerPayouts.id}) < (${parsedCursor.createdAt}::timestamptz, ${parsedCursor.id})))`,
      );
    } else {
      pageConditions.push(
        sql`(${partnerPayouts.createdAt}, ${partnerPayouts.id}) < (${parsedCursor.createdAt}::timestamptz, ${parsedCursor.id})`,
      );
    }
  }

  const [rows, [countRow]] = await Promise.all([
    bucket === "all"
      ? db.select({ row: partnerPayouts, cursorTs: pgCursorTimestampSql(partnerPayouts.createdAt) }).from(partnerPayouts)
        .where(and(...pageConditions))
        .orderBy(
          sql`CASE WHEN ${partnerPayouts.state} IN ('scheduled', 'pending') THEN 0 ELSE 1 END`,
          desc(partnerPayouts.createdAt),
          desc(partnerPayouts.id),
        )
        .limit(limit + 1)
      : db.select({ row: partnerPayouts, cursorTs: pgCursorTimestampSql(partnerPayouts.createdAt) }).from(partnerPayouts)
        .where(and(...pageConditions))
        .orderBy(desc(partnerPayouts.createdAt), desc(partnerPayouts.id))
        .limit(limit + 1),
    db.select({ count: sql<number>`count(*)::int` }).from(partnerPayouts).where(and(...baseConditions)),
  ]);

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const last = pageRows[pageRows.length - 1];
  const nextCursor = hasMore && last
    ? encodeQueueCursor({
      createdAt: last.cursorTs,
      id: last.row.id,
      ...(bucket === "all"
        ? { priority: ACTIVE_PAYOUT_STATES.includes(last.row.state as "scheduled" | "pending") ? 0 : 1 }
        : {}),
    })
    : null;

  return {
    bucket,
    items: pageRows.map(entry => entry.row),
    nextCursor,
    hasMore,
    totalCount: Number(countRow?.count ?? 0),
  };
}

/** Every partner payout of this tenant. */
export async function listPartnerPayouts(
  db: Db,
  principal: Principal,
  input: { bucket?: FinanceQueueBucket; limit?: number; cursor?: string } = {},
) {
  assertRole(principal, ...ROLE_GROUPS.finance, ...ROLE_GROUPS.admin);
  return partnerPayoutPage(db, principal, input, { partnerId: null });
}

/** The payouts of the caller's own partner only. */
export async function listPartnerScopedPayouts(
  db: Db,
  principal: Principal,
  input: { bucket?: FinanceQueueBucket; limit?: number; cursor?: string } = {},
) {
  assertRole(principal, ...ROLE_GROUPS.partner);
  if (!principal.partnerId) throw errors.forbidden("partner scope required");
  return partnerPayoutPage(db, principal, input, { partnerId: principal.partnerId });
}

async function partnerCreditNotePage(
  db: Db,
  principal: Principal,
  input: { bucket?: FinanceQueueBucket; limit?: number; cursor?: string },
  scope: { partnerId: string | null },
) {
  const bucket: FinanceQueueBucket = input.bucket ?? "active";
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? 50), 1), 100);
  const parsedCursor = input.cursor ? decodeQueueCursor(input.cursor) : null;

  const baseConditions = [
    eq(partnerCreditNotes.organizationId, principal.organizationId),
    ...(scope.partnerId
      ? [inArray(
        partnerCreditNotes.invoiceId,
        db.select({ id: partnerInvoices.id }).from(partnerInvoices).where(and(
          eq(partnerInvoices.organizationId, principal.organizationId),
          eq(partnerInvoices.partnerId, scope.partnerId),
        )),
      )]
      : []),
  ];
  if (bucket === "active") {
    baseConditions.push(inArray(partnerCreditNotes.state, [...ACTIVE_CREDIT_NOTE_STATES]));
  } else if (bucket === "history") {
    baseConditions.push(notInArray(partnerCreditNotes.state, [...ACTIVE_CREDIT_NOTE_STATES]));
  }

  const pageConditions = [...baseConditions];
  if (parsedCursor) {
    if (bucket === "all") {
      const priorityExpr = sql`CASE WHEN ${partnerCreditNotes.state} IN ('draft', 'pending') THEN 0 ELSE 1 END`;
      const p = parsedCursor.priority ?? 0;
      pageConditions.push(
        sql`(${priorityExpr} > ${p} OR (${priorityExpr} = ${p} AND (${partnerCreditNotes.createdAt}, ${partnerCreditNotes.id}) < (${parsedCursor.createdAt}::timestamptz, ${parsedCursor.id})))`,
      );
    } else {
      pageConditions.push(
        sql`(${partnerCreditNotes.createdAt}, ${partnerCreditNotes.id}) < (${parsedCursor.createdAt}::timestamptz, ${parsedCursor.id})`,
      );
    }
  }

  const [rows, [countRow]] = await Promise.all([
    bucket === "all"
      ? db.select({ row: partnerCreditNotes, cursorTs: pgCursorTimestampSql(partnerCreditNotes.createdAt) }).from(partnerCreditNotes)
        .where(and(...pageConditions))
        .orderBy(
          sql`CASE WHEN ${partnerCreditNotes.state} IN ('draft', 'pending') THEN 0 ELSE 1 END`,
          desc(partnerCreditNotes.createdAt),
          desc(partnerCreditNotes.id),
        )
        .limit(limit + 1)
      : db.select({ row: partnerCreditNotes, cursorTs: pgCursorTimestampSql(partnerCreditNotes.createdAt) }).from(partnerCreditNotes)
        .where(and(...pageConditions))
        .orderBy(desc(partnerCreditNotes.createdAt), desc(partnerCreditNotes.id))
        .limit(limit + 1),
    db.select({ count: sql<number>`count(*)::int` }).from(partnerCreditNotes).where(and(...baseConditions)),
  ]);

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const last = pageRows[pageRows.length - 1];
  const nextCursor = hasMore && last
    ? encodeQueueCursor({
      createdAt: last.cursorTs,
      id: last.row.id,
      ...(bucket === "all"
        ? { priority: ACTIVE_CREDIT_NOTE_STATES.includes(last.row.state as "draft" | "pending") ? 0 : 1 }
        : {}),
    })
    : null;

  return {
    bucket,
    items: pageRows.map(entry => entry.row),
    nextCursor,
    hasMore,
    totalCount: Number(countRow?.count ?? 0),
  };
}

/** Every partner credit note of this tenant. */
export async function listPartnerCreditNotes(
  db: Db,
  principal: Principal,
  input: { bucket?: FinanceQueueBucket; limit?: number; cursor?: string } = {},
) {
  assertRole(principal, ...ROLE_GROUPS.finance, ...ROLE_GROUPS.admin);
  return partnerCreditNotePage(db, principal, input, { partnerId: null });
}

/** The credit notes of the caller's own partner only. */
export async function listPartnerScopedCreditNotes(
  db: Db,
  principal: Principal,
  input: { bucket?: FinanceQueueBucket; limit?: number; cursor?: string } = {},
) {
  assertRole(principal, ...ROLE_GROUPS.partner);
  if (!principal.partnerId) throw errors.forbidden("partner scope required");
  return partnerCreditNotePage(db, principal, input, { partnerId: principal.partnerId });
}

/**
 * Releases the slot holds whose TTL has expired.
 *
 * The sweep itself lives in the domain (`src/domain/slot-reservation.ts`); this is the operations
 * surface around it, so a stand without a worker process can still free the capacity a stale
 * hold is keeping.
 */
export async function expireDueHolds(db: Db, principal: Principal) {
  assertRole(principal, ...ROLE_GROUPS.worker);
  const swept = await expireDueHoldsDomain(db, { principal });
  return { expired: swept.expired };
}

/**
 * Delivers the events that piled up in the outbox.
 *
 * The worker keeps draining on its own; this is the manual drain for a stand that runs without a
 * worker process.
 */
export async function drainOutbox(db: Db, principal: Principal) {
  assertRole(principal, ...ROLE_GROUPS.worker);
  return processOutboxBatch(db, principal);
}

const CHARGEBACK_STATES = ["disputed", "chargeback_lost"] as const;

export type ChargebackStateFilter = "all" | "disputed" | "chargeback_lost";

export async function listChargebacks(
  db: Db,
  principal: Principal,
  input: { limit?: number; cursor?: string; q?: string; state?: ChargebackStateFilter } = {},
) {
  assertRole(principal, ...ROLE_GROUPS.finance, ...ROLE_GROUPS.admin);
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? 50), 1), 100);
  const parsedCursor = input.cursor ? decodeQueueCursor(input.cursor) : null;
  const stateFilter: ChargebackStateFilter = input.state ?? "all";
  if (!["all", "disputed", "chargeback_lost"].includes(stateFilter)) {
    throw new AppError("VALIDATION_ERROR", "INVALID_STATE", { state: stateFilter });
  }
  const trimmedQ = input.q?.trim();
  const likePattern = trimmedQ ? `%${escapeLikePattern(trimmedQ)}%` : null;

  const baseWhere = and(
    eq(paymentIntents.organizationId, principal.organizationId),
    stateFilter === "all"
      ? inArray(paymentIntents.state, [...CHARGEBACK_STATES])
      : eq(paymentIntents.state, stateFilter),
    likePattern
      ? or(
        sql`${paymentIntents.id}::text ILIKE ${likePattern} ESCAPE '\\'`,
        sql`${paymentIntents.orderId}::text ILIKE ${likePattern} ESCAPE '\\'`,
        sql`${orders.publicNumber} ILIKE ${likePattern} ESCAPE '\\'`,
        sql`COALESCE(${paymentIntents.providerIntentId}, '') ILIKE ${likePattern} ESCAPE '\\'`,
        sql`${paymentIntents.provider} ILIKE ${likePattern} ESCAPE '\\'`,
      )
      : undefined,
  );

  const pageWhere = and(
    baseWhere,
    parsedCursor
      ? sql`(${paymentIntents.createdAt}, ${paymentIntents.id}) < (${parsedCursor.createdAt}::timestamptz, ${parsedCursor.id})`
      : undefined,
  );

  const [rows, [countRow]] = await Promise.all([
    db.select({
      row: {
        id: paymentIntents.id,
        organizationId: paymentIntents.organizationId,
        orderId: paymentIntents.orderId,
        orderPublicNumber: orders.publicNumber,
        provider: paymentIntents.provider,
        providerIntentId: paymentIntents.providerIntentId,
        amountKopeks: sql<number>`GREATEST(0, ${paymentIntents.amountKopeks} - COALESCE((
          SELECT SUM(${refunds.amountKopeks})
          FROM ${refunds}
          WHERE ${refunds.paymentIntentId} = ${paymentIntents.id}
            AND ${refunds.organizationId} = ${paymentIntents.organizationId}
            AND ${refunds.state} = 'completed'
        ), 0))::bigint`,
        state: paymentIntents.state,
        idempotencyKey: paymentIntents.idempotencyKey,
        createdAt: paymentIntents.createdAt,
      },
      cursorTs: pgCursorTimestampSql(paymentIntents.createdAt),
    })
      .from(paymentIntents)
      .innerJoin(orders, and(
        eq(orders.id, paymentIntents.orderId),
        eq(orders.organizationId, paymentIntents.organizationId),
      ))
      .where(pageWhere)
      .orderBy(desc(paymentIntents.createdAt), desc(paymentIntents.id))
      .limit(limit + 1),
    db.select({ count: sql<number>`count(*)::int` })
      .from(paymentIntents)
      .innerJoin(orders, and(
        eq(orders.id, paymentIntents.orderId),
        eq(orders.organizationId, paymentIntents.organizationId),
      ))
      .where(baseWhere),
  ]);

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const last = pageRows[pageRows.length - 1];
  const nextCursor = hasMore && last
    ? encodeQueueCursor({ createdAt: last.cursorTs, id: last.row.id })
    : null;

  return {
    items: pageRows.map(entry => ({
      ...entry.row,
      amountKopeks: Number(entry.row.amountKopeks),
    })),
    nextCursor,
    hasMore,
    totalCount: Number(countRow?.count ?? 0),
  };
}

export async function financeOverview(db: Db, principal: Principal) {
  assertRole(principal, ...ROLE_GROUPS.finance, ...ROLE_GROUPS.admin);
  const [
    invoices,
    intents,
    [intentsCountRow],
    chargebacksPage,
    refundRows,
    partnerInvoiceRows,
    pendingCompensations,
    receiptRows,
    partnerRows,
    payoutRows,
    creditNoteRows,
    deliveredOrders,
    partnerPayoutsActive,
    partnerPayoutsHistory,
    partnerCreditNotesActive,
    partnerCreditNotesHistory,
  ] = await Promise.all([
    db.select().from(customerInvoices)
      .where(eq(customerInvoices.organizationId, principal.organizationId))
      .orderBy(desc(customerInvoices.createdAt))
      .limit(50),
    db.select().from(paymentIntents)
      .where(eq(paymentIntents.organizationId, principal.organizationId))
      .orderBy(desc(paymentIntents.createdAt))
      .limit(50),
    db.select({ count: sql<number>`count(*)::int` }).from(paymentIntents)
      .where(eq(paymentIntents.organizationId, principal.organizationId)),
    listChargebacks(db, principal, { limit: 50 }),
    db.select().from(refunds)
      .where(eq(refunds.organizationId, principal.organizationId))
      .orderBy(desc(refunds.createdAt))
      .limit(50),
    db.select().from(partnerInvoices)
      .where(eq(partnerInvoices.organizationId, principal.organizationId))
      .orderBy(desc(partnerInvoices.createdAt))
      .limit(50),
    db.select().from(compensations)
      .where(and(
        eq(compensations.organizationId, principal.organizationId),
        notInArray(compensations.state, ["paid", "denied", "rejected", "cancelled"]),
      ))
      .orderBy(desc(compensations.createdAt))
      .limit(50),
    db.select().from(fiscalReceipts)
      .where(eq(fiscalReceipts.organizationId, principal.organizationId))
      .orderBy(desc(fiscalReceipts.createdAt))
      .limit(50),
    db.select({
      id: partners.id,
      name: partners.name,
      status: partners.status,
    }).from(partners)
      .where(eq(partners.organizationId, principal.organizationId))
      .orderBy(asc(partners.name)),
    db.select().from(partnerPayouts)
      .where(eq(partnerPayouts.organizationId, principal.organizationId))
      .orderBy(
        sql`CASE WHEN ${partnerPayouts.state} IN ('scheduled', 'pending') THEN 0 ELSE 1 END`,
        desc(partnerPayouts.createdAt),
        desc(partnerPayouts.id),
      )
      .limit(50),
    db.select().from(partnerCreditNotes)
      .where(eq(partnerCreditNotes.organizationId, principal.organizationId))
      .orderBy(
        sql`CASE WHEN ${partnerCreditNotes.state} IN ('draft', 'pending') THEN 0 ELSE 1 END`,
        desc(partnerCreditNotes.createdAt),
        desc(partnerCreditNotes.id),
      )
      .limit(50),
    db.select({
      id: orders.id,
      publicNumber: orders.publicNumber,
      lifecycleState: orders.lifecycleState,
      createdAt: orders.createdAt,
    }).from(orders)
      .where(and(
        eq(orders.organizationId, principal.organizationId),
        eq(orders.lifecycleState, "delivered"),
      ))
      .orderBy(desc(orders.createdAt))
      .limit(50),
    listPartnerPayouts(db, principal, { bucket: "active", limit: 50 }),
    listPartnerPayouts(db, principal, { bucket: "history", limit: 50 }),
    listPartnerCreditNotes(db, principal, { bucket: "active", limit: 50 }),
    listPartnerCreditNotes(db, principal, { bucket: "history", limit: 50 }),
  ]);
  const intentsTotal = Number(intentsCountRow?.count ?? intents.length);
  return {
    invoices,
    intents,
    intentsMeta: { total: intentsTotal, hasMore: intentsTotal > intents.length },
    chargebacks: chargebacksPage.items,
    chargebacksMeta: { total: chargebacksPage.totalCount, hasMore: chargebacksPage.hasMore },
    chargebacksPage,
    refunds: refundRows,
    partnerInvoices: partnerInvoiceRows,
    pendingCompensations,
    fiscalReceipts: receiptRows,
    partners: partnerRows,
    partnerPayouts: payoutRows,
    partnerCreditNotes: creditNoteRows,
    partnerPayoutsActive,
    partnerPayoutsHistory,
    partnerCreditNotesActive,
    partnerCreditNotesHistory,
    deliveredOrders,
  };
}

const DEMO_DISCLAIMER = "НЕ ЯВЛЯЕТСЯ ФИСКАЛЬНЫМ ЧЕКОМ 54-ФЗ · ДЕМО-ДОКУМЕНТ" as const;

export type RussianDocumentKind = "customer_invoice" | "intake_receipt" | "partner_act" | "upd_draft";

export type RussianDocumentLine = {
  name: string;
  qty: number;
  unit: string;
  amountKopeks: number;
};

export type RussianDocumentDto = {
  kind: RussianDocumentKind;
  title: string;
  number: string;
  issuedAt: string;
  legalSeller: string;
  counterparty: string;
  lines: RussianDocumentLine[];
  totalKopeks: number;
  disclaimer: typeof DEMO_DISCLAIMER;
};

function formatUnitRu(unit?: string | null) {
  switch (unit) {
    case "service": return "усл.";
    case "bag": return "мешок";
    case "item": return "шт.";
    case "kg": return "кг";
    case "gram": return "г";
    case "piece": return "шт.";
    default: return unit || "усл.";
  }
}

const SERVICE_TIER_CODE_RE = /^(protected|economy):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

function formatCustomerInvoiceLineName(
  description: string,
  serviceNameById: Map<string, string>,
  matched?: { serviceId?: string; tier?: string },
): string {
  const match = SERVICE_TIER_CODE_RE.exec(description.trim());
  const rawTier = match?.[1]?.toLowerCase() ?? matched?.tier;
  const serviceId = match?.[2] ?? matched?.serviceId;
  if (match || (rawTier === "protected" || rawTier === "economy")) {
    const tierLabel = rawTier === "protected" ? "Защищённый" : "Эконом";
    const serviceTitle = (serviceId ? serviceNameById.get(serviceId) : undefined) ?? "Стирка и уход";
    return `${serviceTitle} (тариф «${tierLabel}»)`;
  }
  return description;
}

function formatIntakeLineName(description: string): string {
  if (description.startsWith("bag:")) {
    const code = description.slice(4).trim();
    return code ? `Мешок № ${code}` : "Мешок";
  }
  return description;
}

function formatCustomerCounterparty(user?: { displayName: string | null; phone: string | null } | null) {
  if (!user) return "Клиент";
  if (user.displayName && user.phone) return `${user.displayName} (${user.phone})`;
  return user.displayName ?? user.phone ?? "Клиент";
}

async function buildCustomerInvoiceDoc(
  db: Db,
  organizationId: string,
  legalSeller: string,
  invoice: typeof customerInvoices.$inferSelect,
  asUpd: boolean,
): Promise<RussianDocumentDto> {
  const [order] = await db.select().from(orders).where(and(
    eq(orders.id, invoice.orderId), eq(orders.organizationId, organizationId),
  )).limit(1);
  if (!order) throw errors.notFound("order");
  const [[customer], [quote], lines] = await Promise.all([
    db.select({ displayName: users.displayName, phone: users.phone }).from(users).where(eq(users.id, order.customerId)).limit(1),
    db.select().from(quotes).where(and(eq(quotes.id, order.quoteId), eq(quotes.organizationId, organizationId))).limit(1),
    db.select().from(customerInvoiceLines).where(eq(customerInvoiceLines.invoiceId, invoice.id)),
  ]);
  const snapshotLines = (quote?.snapshotJson as {
    lines?: Array<{ serviceId?: string; tier?: string; description: string; unit?: string; amountKopeks: number }>;
  } | undefined)?.lines ?? [];
  const referencedServiceIds = [...new Set([
    ...snapshotLines.map(s => s.serviceId).filter((id): id is string => Boolean(id)),
    ...lines
      .map(l => SERVICE_TIER_CODE_RE.exec(l.description.trim())?.[2])
      .filter((id): id is string => Boolean(id)),
  ])];
  const serviceRows = referencedServiceIds.length > 0
    ? await db.select({ id: services.id, name: services.name }).from(services).where(and(
      eq(services.organizationId, organizationId),
      inArray(services.id, referencedServiceIds),
    ))
    : [];
  const serviceNameById = new Map(serviceRows.map(row => [row.id, row.name]));
  const docNumber = asUpd ? `УПД-${invoice.number}` : invoice.number;
  return {
    kind: asUpd ? "upd_draft" : "customer_invoice",
    title: asUpd ? `Черновик УПД № ${docNumber}` : `Счёт на оплату № ${docNumber}`,
    number: docNumber,
    issuedAt: invoice.createdAt.toISOString(),
    legalSeller,
    counterparty: formatCustomerCounterparty(customer),
    lines: lines.map((line, index) => {
      const matched = snapshotLines[index]?.description === line.description
        ? snapshotLines[index]
        : snapshotLines.find(s => s.description === line.description && s.amountKopeks === line.amountKopeks);
      return {
        name: formatCustomerInvoiceLineName(line.description, serviceNameById, matched),
        qty: line.quantity,
        unit: line.kind === "adjustment" ? "усл." : formatUnitRu(matched?.unit),
        amountKopeks: line.amountKopeks,
      };
    }),
    totalKopeks: invoice.totalKopeks,
    disclaimer: DEMO_DISCLAIMER,
  };
}

async function buildPartnerActDoc(
  db: Db,
  organizationId: string,
  legalSeller: string,
  pInvoice: typeof partnerInvoices.$inferSelect,
  asUpd: boolean,
): Promise<RussianDocumentDto> {
  const [[partner], pLines, creditNoteRows] = await Promise.all([
    db.select().from(partners).where(and(eq(partners.id, pInvoice.partnerId), eq(partners.organizationId, organizationId))).limit(1),
    db.select({
      lineId: partnerInvoiceLines.id,
      accrualId: partnerInvoiceLines.accrualId,
      amountKopeks: partnerInvoiceLines.amountKopeks,
      quantity: partnerServiceAccruals.quantity,
      unit: orderLines.unit,
      serviceName: services.name,
      publicNumber: orders.publicNumber,
    }).from(partnerInvoiceLines)
      .innerJoin(partnerServiceAccruals, eq(partnerInvoiceLines.accrualId, partnerServiceAccruals.id))
      .leftJoin(orderLines, eq(partnerServiceAccruals.orderLineId, orderLines.id))
      .leftJoin(orders, eq(orderLines.orderId, orders.id))
      .leftJoin(services, eq(orderLines.serviceId, services.id))
      .where(eq(partnerInvoiceLines.invoiceId, pInvoice.id)),
    db.select({
      amountKopeks: partnerCreditNotes.amountKopeks,
    }).from(partnerCreditNotes).where(and(
      eq(partnerCreditNotes.organizationId, organizationId),
      eq(partnerCreditNotes.invoiceId, pInvoice.id),
      eq(partnerCreditNotes.state, "approved"),
    )),
  ]);
  const grossKopeks = pLines.reduce((sumKopeks, line) => sumKopeks + Number(line.amountKopeks ?? 0), 0);
  const creditNoteKopeks = creditNoteRows.reduce((sumKopeks, note) => sumKopeks + Number(note.amountKopeks ?? 0), 0);
  const netTotalKopeks = grossKopeks - creditNoteKopeks;
  const lines: RussianDocumentLine[] = pLines.map(line => ({
    name: line.serviceName
      ? (line.publicNumber ? `${line.serviceName} (заказ ${line.publicNumber})` : line.serviceName)
      : (line.publicNumber ? `Услуга партнёра (заказ ${line.publicNumber})` : "Услуга партнёра"),
    qty: line.quantity,
    unit: formatUnitRu(line.unit),
    amountKopeks: line.amountKopeks,
  }));
  if (creditNoteKopeks > 0) {
    lines.push({
      name: "Корректировка по кредит-нотам",
      qty: 1,
      unit: formatUnitRu("service"),
      amountKopeks: -creditNoteKopeks,
    });
  }
  const docNumber = asUpd ? `УПД-${pInvoice.number}` : pInvoice.number;
  return {
    kind: asUpd ? "upd_draft" : "partner_act",
    title: asUpd ? `Черновик УПД № ${docNumber}` : `Акт выполненных работ № ${docNumber}`,
    number: docNumber,
    issuedAt: pInvoice.createdAt.toISOString(),
    legalSeller,
    counterparty: partner?.name ?? "Партнёр",
    lines,
    totalKopeks: netTotalKopeks,
    disclaimer: DEMO_DISCLAIMER,
  };
}

export async function renderRussianDocument(
  db: Db,
  principal: Principal,
  input: { kind: RussianDocumentKind; id: string },
): Promise<RussianDocumentDto> {
  assertRole(
    principal,
    "customer",
    ...ROLE_GROUPS.partner,
    ...ROLE_GROUPS.finance,
    ...ROLE_GROUPS.support,
    ...ROLE_GROUPS.admin,
  );
  const isOrgViewer = hasRole(principal, ...ROLE_GROUPS.finance, ...ROLE_GROUPS.support, ...ROLE_GROUPS.admin);

  if (!isOrgViewer) {
    if (input.kind === "upd_draft") {
      if (!hasRole(principal, ...ROLE_GROUPS.partner)) {
        throw errors.forbidden("upd_draft requires partner, finance, support or admin role");
      }
      if (!principal.partnerId) {
        throw errors.forbidden("partner scope required");
      }
    }
    if ((input.kind === "customer_invoice" || input.kind === "intake_receipt") && !hasRole(principal, "customer")) {
      throw errors.forbidden("customer document access denied");
    }
    if (input.kind === "partner_act" && !hasRole(principal, ...ROLE_GROUPS.partner)) {
      throw errors.forbidden("partner document access denied");
    }
  }

  const [org] = await db.select().from(organizations).where(eq(organizations.id, principal.organizationId)).limit(1);
  const legalSeller = org?.legalName ?? org?.name ?? "ООО «Демо»";

  if (input.kind === "customer_invoice") {
    const [invoice] = await db.select().from(customerInvoices).where(and(
      eq(customerInvoices.organizationId, principal.organizationId),
      or(eq(customerInvoices.id, input.id), eq(customerInvoices.orderId, input.id)),
    )).limit(1);
    if (!invoice) throw errors.notFound("customer_invoice");
    if (!isOrgViewer) {
      const [order] = await db.select({ customerId: orders.customerId }).from(orders).where(and(
        eq(orders.id, invoice.orderId), eq(orders.organizationId, principal.organizationId),
      )).limit(1);
      if (!order || order.customerId !== principal.userId) throw errors.notFound("customer_invoice");
    }
    return buildCustomerInvoiceDoc(db, principal.organizationId, legalSeller, invoice, false);
  }

  if (input.kind === "intake_receipt") {
    let [order] = await db.select().from(orders).where(and(
      eq(orders.id, input.id), eq(orders.organizationId, principal.organizationId),
    )).limit(1);
    let manifest: typeof intakeManifests.$inferSelect | undefined;
    if (!order) {
      [manifest] = await db.select().from(intakeManifests).where(and(
        eq(intakeManifests.id, input.id), eq(intakeManifests.organizationId, principal.organizationId),
      )).limit(1);
      if (manifest) {
        [order] = await db.select().from(orders).where(and(
          eq(orders.id, manifest.orderId), eq(orders.organizationId, principal.organizationId),
        )).limit(1);
      }
    }
    if (!order) throw errors.notFound("intake_receipt");
    if (!isOrgViewer && order.customerId !== principal.userId) throw errors.notFound("intake_receipt");

    if (!manifest) {
      [manifest] = await db.select().from(intakeManifests).where(and(
        eq(intakeManifests.organizationId, principal.organizationId),
        eq(intakeManifests.orderId, order.id),
      )).orderBy(desc(intakeManifests.createdAt)).limit(1);
    }

    const [[customer], [quote], [invoice], garmentRows, manifestLines] = await Promise.all([
      db.select({ displayName: users.displayName, phone: users.phone }).from(users).where(eq(users.id, order.customerId)).limit(1),
      db.select().from(quotes).where(and(eq(quotes.id, order.quoteId), eq(quotes.organizationId, principal.organizationId))).limit(1),
      db.select().from(customerInvoices).where(and(
        eq(customerInvoices.organizationId, principal.organizationId),
        eq(customerInvoices.orderId, order.id),
      )).limit(1),
      db.select().from(garments).where(and(
        eq(garments.organizationId, principal.organizationId),
        eq(garments.orderId, order.id),
      )),
      manifest
        ? db.select().from(intakeManifestLines).where(eq(intakeManifestLines.manifestId, manifest.id))
        : Promise.resolve([]),
    ]);

    const snapshotLines = (quote?.snapshotJson as {
      lines?: Array<{ description: string; quantity: number; unit?: string; amountKopeks: number }>;
    } | undefined)?.lines ?? [];

    let lines: RussianDocumentLine[];
    if (manifestLines.length > 0) {
      lines = manifestLines.map(line => ({
        name: formatIntakeLineName(line.description),
        qty: line.weightGrams > 0 ? line.weightGrams : line.quantity,
        unit: line.weightGrams > 0 ? formatUnitRu("gram") : formatUnitRu("piece"),
        amountKopeks: 0,
      }));
    } else if (garmentRows.length > 0) {
      lines = garmentRows.map(g => ({
        name: [g.category, g.description].filter(Boolean).join(" — ") || g.itemCode,
        qty: 1,
        unit: formatUnitRu("piece"),
        amountKopeks: g.declaredValueKopeks ?? 0,
      }));
    } else {
      lines = snapshotLines.map(line => ({
        name: line.description,
        qty: line.quantity,
        unit: formatUnitRu(line.unit),
        amountKopeks: line.amountKopeks,
      }));
    }

    const docNumber = manifest ? `КВ-${order.publicNumber}-${manifest.id.slice(0, 6)}` : `КВ-${order.publicNumber}`;
    return {
      kind: "intake_receipt",
      title: `Квитанция приёмки № ${docNumber}`,
      number: docNumber,
      issuedAt: (manifest?.createdAt ?? order.createdAt).toISOString(),
      legalSeller,
      counterparty: formatCustomerCounterparty(customer),
      lines,
      totalKopeks: invoice?.totalKopeks ?? quote?.totalKopeks ?? 0,
      disclaimer: DEMO_DISCLAIMER,
    };
  }

  if (input.kind === "partner_act") {
    const [pInvoice] = await db.select().from(partnerInvoices).where(and(
      eq(partnerInvoices.id, input.id), eq(partnerInvoices.organizationId, principal.organizationId),
    )).limit(1);
    if (!pInvoice) throw errors.notFound("partner_act");
    if (!isOrgViewer) {
      if (!principal.partnerId) throw errors.forbidden("partner scope required");
      if (pInvoice.partnerId !== principal.partnerId) throw errors.notFound("partner_act");
    }
    return buildPartnerActDoc(db, principal.organizationId, legalSeller, pInvoice, false);
  }

  // input.kind === "upd_draft"
  if (!isOrgViewer) {
    if (!principal.partnerId) throw errors.forbidden("partner scope required");
    const [pInvoice] = await db.select().from(partnerInvoices).where(and(
      eq(partnerInvoices.id, input.id),
      eq(partnerInvoices.organizationId, principal.organizationId),
      eq(partnerInvoices.partnerId, principal.partnerId),
    )).limit(1);
    if (!pInvoice) throw errors.notFound("upd_draft");
    return buildPartnerActDoc(db, principal.organizationId, legalSeller, pInvoice, true);
  }
  const [pInvoice] = await db.select().from(partnerInvoices).where(and(
    eq(partnerInvoices.id, input.id), eq(partnerInvoices.organizationId, principal.organizationId),
  )).limit(1);
  if (pInvoice) {
    return buildPartnerActDoc(db, principal.organizationId, legalSeller, pInvoice, true);
  }
  const [cInvoice] = await db.select().from(customerInvoices).where(and(
    eq(customerInvoices.organizationId, principal.organizationId),
    or(eq(customerInvoices.id, input.id), eq(customerInvoices.orderId, input.id)),
  )).limit(1);
  if (cInvoice) {
    return buildCustomerInvoiceDoc(db, principal.organizationId, legalSeller, cInvoice, true);
  }
  throw errors.notFound("upd_draft");
}

/** Finance/admin approval of a partner credit note; posts a balancing partner_payable adjustment. */
export async function approvePartnerCreditNote(
  db: Db,
  principal: Principal,
  input: { creditNoteId: string; key: string },
) {
  assertRole(principal, ...ROLE_GROUPS.finance, ...ROLE_GROUPS.admin);
  return withIdempotencyFlat(db, {
    organizationId: principal.organizationId,
    scope: "finance:partner_credit_note_approve",
    key: input.key,
    actorId: principal.userId,
    requestHash: hashRequest({ ...input, actorId: principal.userId }),
  }, async tx => {
    const locked = await tx.execute(sql`
      SELECT id FROM partner_credit_notes
      WHERE id = ${input.creditNoteId} AND organization_id = ${principal.organizationId}
      FOR UPDATE
    `);
    if (!(locked.rows as unknown[]).length) throw errors.notFound("partner credit note");
    const [note] = await tx.select().from(partnerCreditNotes).where(and(
      eq(partnerCreditNotes.id, input.creditNoteId),
      eq(partnerCreditNotes.organizationId, principal.organizationId),
    )).limit(1);
    if (!note) throw errors.notFound("partner credit note");
    if (note.state === "approved") {
      return { creditNoteId: note.id, state: "approved" as const, approvedBy: note.approvedBy, alreadyApproved: true as const };
    }
    if (note.state !== "draft") {
      throw new AppError("CONFLICT_VERSION", "CREDIT_NOTE_NOT_APPROVABLE", { state: note.state });
    }
    await tx.update(partnerCreditNotes).set({
      state: "approved",
      approvedBy: principal.userId,
    }).where(eq(partnerCreditNotes.id, note.id));
    if (note.amountKopeks > 0) {
      const existing = await findExistingJournal(tx, principal.organizationId, "partner_credit_note", note.id);
      if (!existing) {
        await postJournal(tx, {
          organizationId: principal.organizationId,
          sourceType: "partner_credit_note",
          sourceId: note.id,
          description: `Кредит-нота партнёра: ${note.reason}`,
          lines: [
            { accountCode: "partner_payable", debitKopeks: note.amountKopeks },
            { accountCode: "processing_expense", creditKopeks: note.amountKopeks },
          ],
        });
      }
    }
    await appendEvent(tx, {
      principal,
      aggregateType: "partner_credit_note",
      aggregateId: note.id,
      eventType: "partner_credit_note.approved",
      payload: { invoiceId: note.invoiceId, amountKopeks: note.amountKopeks },
    });
    return { creditNoteId: note.id, state: "approved" as const, approvedBy: principal.userId };
  });
}

/**
 * Computes a partner's available payable balance inside an open transaction whose caller holds
 * the `partners` FOR UPDATE lock. It is a thin adapter over `queryPartnerBalance`, the single
 * balance the partner panel reads too, so what is displayed and what may be paid out can never
 * diverge:
 * - `grossPayableKopeks`: non-voided accruals minus net disputed holds (where each disputed
 *   accrual holds only its remaining uncredited balance, never double-deducting prior partial credits)
 * - `paidKopeks`: already approved or paid payouts
 * - `reservedKopeks`: scheduled or pending payouts (excluding `excludePayoutId` when approving one)
 * - `availablePayableKopeks`: `grossPayableKopeks - paidKopeks - reservedKopeks`
 */
async function computePartnerBalanceTx(
  tx: Tx,
  organizationId: string,
  partnerId: string,
  excludePayoutId?: string,
) {
  const balance = await queryPartnerBalance(tx, organizationId, partnerId, { excludePayoutId });
  return {
    grossPayableKopeks: balance.grossPayableKopeks,
    paidKopeks: balance.paidKopeks,
    reservedKopeks: balance.reservedKopeks,
    availablePayableKopeks: balance.availableKopeks,
  };
}

/** Schedules a partner payout in `scheduled` state; requires a second finance/admin approver to release. */
export async function createPartnerPayout(
  db: Db,
  principal: Principal,
  input: { partnerId: string; amountKopeks: number; reference?: string; key: string },
) {
  assertRole(principal, ...ROLE_GROUPS.finance, ...ROLE_GROUPS.admin);
  if (!Number.isInteger(input.amountKopeks) || input.amountKopeks <= 0) {
    throw new AppError("VALIDATION_ERROR", "AMOUNT_INVALID");
  }
  return withIdempotencyFlat(db, {
    organizationId: principal.organizationId,
    scope: "finance:partner_payout_create",
    key: input.key,
    actorId: principal.userId,
    requestHash: hashRequest({ ...input, actorId: principal.userId }),
  }, async tx => {
    // Lock the partner row so concurrent payout requests serialize on the partner's available payable.
    const lockedPartner = await tx.execute(sql`
      SELECT id FROM partners
      WHERE id = ${input.partnerId} AND organization_id = ${principal.organizationId}
      FOR UPDATE
    `);
    if (!(lockedPartner.rows as unknown[]).length) throw errors.notFound("partner");
    const [partner] = await tx.select({ id: partners.id }).from(partners).where(and(
      eq(partners.id, input.partnerId),
      eq(partners.organizationId, principal.organizationId),
    )).limit(1);
    if (!partner) throw errors.notFound("partner");

    const balance = await computePartnerBalanceTx(tx, principal.organizationId, partner.id);
    if (input.amountKopeks > balance.availablePayableKopeks) {
      throw new AppError("FINANCIAL_HOLD", "PAYOUT_EXCEEDS_PAYABLE", {
        partnerId: partner.id,
        requestedKopeks: input.amountKopeks,
        ...balance,
      });
    }

    const [payout] = await tx.insert(partnerPayouts).values({
      organizationId: principal.organizationId,
      partnerId: partner.id,
      amountKopeks: input.amountKopeks,
      state: "scheduled",
      reference: input.reference ?? null,
      createdBy: principal.userId,
    }).returning();
    await appendEvent(tx, {
      principal,
      aggregateType: "partner_payout",
      aggregateId: payout.id,
      eventType: "partner_payout.created",
      payload: { partnerId: partner.id, amountKopeks: input.amountKopeks },
    });
    return {
      payoutId: payout.id,
      partnerId: partner.id,
      amountKopeks: payout.amountKopeks,
      state: "scheduled" as const,
      createdBy: principal.userId,
    };
  });
}

/**
 * Dual-control approval of a scheduled partner payout: the approver MUST be a different user
 * from `created_by`. Re-verifies available payable under the partner balance lock (`partners` ->
 * `partner_payouts`). Posts a balanced double-entry journal (`partner_payable` debit / `bank` credit).
 */
export async function approvePartnerPayout(
  db: Db,
  principal: Principal,
  input: { payoutId: string; key: string },
) {
  assertRole(principal, ...ROLE_GROUPS.finance, ...ROLE_GROUPS.admin);
  return withIdempotencyFlat(db, {
    organizationId: principal.organizationId,
    scope: "finance:partner_payout_approve",
    key: input.key,
    actorId: principal.userId,
    requestHash: hashRequest({ ...input, actorId: principal.userId }),
  }, async tx => {
    const [payoutRef] = await tx.select({ partnerId: partnerPayouts.partnerId }).from(partnerPayouts).where(and(
      eq(partnerPayouts.id, input.payoutId),
      eq(partnerPayouts.organizationId, principal.organizationId),
    )).limit(1);
    if (!payoutRef) throw errors.notFound("partner payout");
    // Consistent lock order: `partners` FOR UPDATE -> `partner_payouts` FOR UPDATE.
    await tx.execute(sql`
      SELECT id FROM partners
      WHERE id = ${payoutRef.partnerId} AND organization_id = ${principal.organizationId}
      FOR UPDATE
    `);
    const locked = await tx.execute(sql`
      SELECT id FROM partner_payouts
      WHERE id = ${input.payoutId} AND organization_id = ${principal.organizationId}
      FOR UPDATE
    `);
    if (!(locked.rows as unknown[]).length) throw errors.notFound("partner payout");
    const [payout] = await tx.select().from(partnerPayouts).where(and(
      eq(partnerPayouts.id, input.payoutId),
      eq(partnerPayouts.organizationId, principal.organizationId),
    )).limit(1);
    if (!payout) throw errors.notFound("partner payout");
    if (payout.state === "approved") {
      return {
        payoutId: payout.id,
        state: "approved" as const,
        approvedBy: payout.approvedBy,
        alreadyApproved: true as const,
      };
    }
    if (payout.state !== "scheduled") {
      throw new AppError("CONFLICT_VERSION", "PAYOUT_NOT_APPROVABLE", { state: payout.state });
    }
    if (!payout.createdBy || payout.createdBy === principal.userId) {
      throw new AppError("FORBIDDEN", "DUAL_CONTROL_REQUIRED", { payoutId: payout.id });
    }
    const balance = await computePartnerBalanceTx(tx, principal.organizationId, payout.partnerId, payout.id);
    if (payout.amountKopeks > balance.availablePayableKopeks) {
      throw new AppError("FINANCIAL_HOLD", "PAYOUT_EXCEEDS_PAYABLE", {
        payoutId: payout.id,
        partnerId: payout.partnerId,
        requestedKopeks: payout.amountKopeks,
        ...balance,
      });
    }
    const approvedAt = new Date();
    await tx.update(partnerPayouts).set({
      state: "approved",
      approvedBy: principal.userId,
      approvedAt,
    }).where(eq(partnerPayouts.id, payout.id));

    const existing = await findExistingJournal(tx, principal.organizationId, "partner_payout", payout.id);
    if (!existing) {
      await postJournal(tx, {
        organizationId: principal.organizationId,
        sourceType: "partner_payout",
        sourceId: payout.id,
        description: `Выплата партнёру ${payout.reference ?? payout.id.slice(0, 8)}`,
        lines: [
          { accountCode: "partner_payable", debitKopeks: payout.amountKopeks },
          { accountCode: "bank", creditKopeks: payout.amountKopeks },
        ],
      });
    }
    await appendEvent(tx, {
      principal,
      aggregateType: "partner_payout",
      aggregateId: payout.id,
      eventType: "partner_payout.approved",
      payload: { partnerId: payout.partnerId, amountKopeks: payout.amountKopeks },
    });
    return {
      payoutId: payout.id,
      state: "approved" as const,
      approvedBy: principal.userId,
      approvedAt,
    };
  });
}

/** Cancels a scheduled/pending partner payout under canonical lock order (`partners` -> `partner_payouts`). */
export async function cancelPartnerPayout(
  db: Db,
  principal: Principal,
  input: { payoutId: string; reason: string; idempotencyKey: string },
): Promise<{ payoutId: string; state: string; releasedKopeks: number; replayed: boolean }> {
  assertRole(principal, "platform_finance", "platform_admin");
  const trimmedReason = input.reason.trim();
  if (trimmedReason.length < 3) {
    throw new AppError("VALIDATION_ERROR", "CANCEL_REASON_REQUIRED");
  }
  return withIdempotencyFlat(db, {
    organizationId: principal.organizationId,
    scope: "finance:partner_payout_cancel",
    key: input.idempotencyKey,
    actorId: principal.userId,
    requestHash: hashRequest({
      actorId: principal.userId,
      payoutId: input.payoutId,
      reason: input.reason,
    }),
  }, async tx => {
    const [payoutRef] = await tx.select({ partnerId: partnerPayouts.partnerId }).from(partnerPayouts).where(and(
      eq(partnerPayouts.id, input.payoutId),
      eq(partnerPayouts.organizationId, principal.organizationId),
    )).limit(1);
    if (!payoutRef) throw errors.notFound("partner payout");
    // Canonical lock order: `partners` FOR UPDATE -> `partner_payouts` FOR UPDATE.
    await tx.execute(sql`
      SELECT id FROM partners
      WHERE id = ${payoutRef.partnerId} AND organization_id = ${principal.organizationId}
      FOR UPDATE
    `);
    const locked = await tx.execute(sql`
      SELECT id FROM partner_payouts
      WHERE id = ${input.payoutId} AND organization_id = ${principal.organizationId}
      FOR UPDATE
    `);
    if (!(locked.rows as unknown[]).length) throw errors.notFound("partner payout");
    const [payout] = await tx.select().from(partnerPayouts).where(and(
      eq(partnerPayouts.id, input.payoutId),
      eq(partnerPayouts.organizationId, principal.organizationId),
    )).limit(1);
    if (!payout) throw errors.notFound("partner payout");
    if (payout.state === "approved" || payout.state === "paid") {
      throw new AppError("INVALID_TRANSITION", "PAYOUT_ALREADY_FINALIZED", { state: payout.state });
    }
    if (payout.state === "cancelled") {
      return {
        payoutId: payout.id,
        state: "cancelled",
        releasedKopeks: 0,
      };
    }
    if (payout.state !== "scheduled" && payout.state !== "pending") {
      throw new AppError("INVALID_TRANSITION", "PAYOUT_NOT_CANCELLABLE", { state: payout.state });
    }
    await tx.update(partnerPayouts).set({ state: "cancelled" }).where(eq(partnerPayouts.id, payout.id));
    await appendEvent(tx, {
      principal,
      aggregateType: "partner_payout",
      aggregateId: payout.id,
      eventType: "partner_payout.cancelled",
      reason: trimmedReason,
      payload: {
        payoutId: payout.id,
        partnerId: payout.partnerId,
        releasedKopeks: payout.amountKopeks,
        reason: trimmedReason,
      },
    });
    return {
      payoutId: payout.id,
      state: "cancelled",
      releasedKopeks: payout.amountKopeks,
    };
  });
}

/** Settles an approved claim compensation and posts a balanced `claims_expense` / `clearing` journal. */
export async function settleClaimCompensation(
  db: Db,
  principal: Principal,
  input: { claimId: string; compensationId?: string; key: string },
) {
  assertRole(principal, ...ROLE_GROUPS.finance, ...ROLE_GROUPS.admin);
  return withIdempotencyFlat(db, {
    organizationId: principal.organizationId,
    scope: "finance:claim_compensation_settle",
    key: input.key,
    actorId: principal.userId,
    requestHash: hashRequest({ ...input, actorId: principal.userId }),
  }, async tx => {
    // Canonical lock order: `claims` FOR UPDATE -> `compensations` FOR UPDATE before checking state/posting journals.
    const lockedClaim = await tx.execute(sql`
      SELECT id FROM claims
      WHERE id = ${input.claimId} AND organization_id = ${principal.organizationId}
      FOR UPDATE
    `);
    if (!(lockedClaim.rows as unknown[]).length) throw errors.notFound("claim");
    const [claim] = await tx.select({ id: claims.id }).from(claims).where(and(
      eq(claims.id, input.claimId),
      eq(claims.organizationId, principal.organizationId),
    )).limit(1);
    if (!claim) throw errors.notFound("claim");

    const lockedCompRows = await tx.select().from(compensations).where(and(
      eq(compensations.organizationId, principal.organizationId),
      eq(compensations.claimId, claim.id),
      ...(input.compensationId ? [eq(compensations.id, input.compensationId)] : []),
    )).orderBy(asc(compensations.id)).for("update");
    const compRows = [...lockedCompRows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

    const target = compRows.find(row => row.state === "approved") ?? compRows.find(row => row.state === "paid");
    if (!target) {
      throw new AppError("FINANCIAL_HOLD", "COMPENSATION_NOT_APPROVED", { claimId: claim.id });
    }
    if (target.state === "paid") {
      return {
        claimId: claim.id,
        compensationId: target.id,
        amountKopeks: target.amountKopeks,
        state: "paid" as const,
        alreadySettled: true as const,
      };
    }

    await tx.update(compensations).set({ state: "paid" }).where(eq(compensations.id, target.id));
    const existing = await findExistingJournal(tx, principal.organizationId, "claim_compensation", target.id);
    const journalId = existing?.id ?? await postJournal(tx, {
      organizationId: principal.organizationId,
      sourceType: "claim_compensation",
      sourceId: target.id,
      description: `Выплата компенсации по претензии ${claim.id.slice(0, 8)}`,
      lines: [
        { accountCode: "claims_expense", debitKopeks: target.amountKopeks },
        { accountCode: "clearing", creditKopeks: target.amountKopeks },
      ],
    });
    await appendEvent(tx, {
      principal,
      aggregateType: "claim",
      aggregateId: claim.id,
      eventType: "claim.compensation_settled",
      payload: { compensationId: target.id, amountKopeks: target.amountKopeks, journalId },
    });
    await releaseClaimHoldsIfNoPendingCompensationsTx(tx, principal.organizationId, claim.id);
    return {
      claimId: claim.id,
      compensationId: target.id,
      amountKopeks: target.amountKopeks,
      journalId,
      state: "paid" as const,
    };
  });
}

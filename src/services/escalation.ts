import { and, asc, desc, eq, inArray, lt, notInArray, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { orderEscalations, orders, outboxEvents, partners, users } from "../db/schema.js";
import { assertRole, type Principal, ROLE_GROUPS } from "../core/context.js";
import { decodeKeysetCursor, encodeKeysetCursor, pgCursorTimestampSql } from "../core/cursor.js";
import { AppError, errors } from "../core/errors.js";
import { appendEvent } from "../core/events.js";
import { hashRequest, withIdempotencyFlat } from "../core/idempotency.js";

/** Default and maximum page size for ops stuck-orders and open-escalations queues (lnd-evpz). */
export const DEFAULT_OPS_QUEUE_LIMIT = 50;
export const MAX_OPS_QUEUE_LIMIT = 100;

/**
 * The lifecycle states an order can no longer leave. A delivered, closed or cancelled order is
 * finished, not jammed — it must never show up as a stuck order.
 */
const TERMINAL_ORDER_STATES = ["delivered", "closed", "cancelled"] as const;

/** How long an order may stand still before the dispatcher is told about it. */
export const DEFAULT_IDLE_MINUTES = 30;

/**
 * The shortest text that can explain a jam. "завис на хабе" is a reason, "x" is not: the
 * escalation is the only record of why the order stopped, so an empty or meaningless reason
 * would leave the jam exactly as ownerless as it was before.
 */
const MIN_REASON_LENGTH = 3;

/** The states an escalation can be in. */
export type EscalationState = "open" | "resolved";

/**
 * The domain events of an escalation. They are written against the order, so the order's
 * timeline shows the whole story — but they are not progress, and the stuck list ignores them.
 */
const ESCALATION_EVENT_TYPES = ["order.escalated", "order.escalation_resolved"] as const;

export type StuckOrderEscalation = {
  id: string;
  reason: string;
  /** The person who owns the jam — the author of the escalation unless it was handed over. */
  assigneeId: string | null;
  /** The name of the responsible person. A null name means "nobody is named yet". */
  assigneeName: string | null;
  /** The dispatcher who noticed the jam and opened the escalation. */
  escalatedBy: string;
  escalatedByName: string | null;
  createdAt: string;
};

/**
 * An open escalation of the tenant, together with the order it belongs to.
 *
 * The escalation outlives the movement of its order: once a factory is assigned the order
 * leaves the idle queue, but the escalation stays open and still has to be closed explicitly.
 * This projection is the queue of those escalations, so the closing path stays reachable
 * whatever happened to the order since.
 */
export type OpenEscalation = {
  id: string;
  orderId: string;
  publicNumber: string;
  lifecycleState: string;
  customerName: string | null;
  partnerId: string | null;
  partnerName: string | null;
  reason: string;
  assigneeId: string | null;
  assigneeName: string | null;
  escalatedBy: string;
  escalatedByName: string | null;
  createdAt: string;
};

export type StuckOrder = {
  orderId: string;
  publicNumber: string;
  lifecycleState: string;
  /** How long the order has stood still, in whole minutes. */
  idleMinutes: number;
  /** When the order was last touched — the newer of its creation and its last domain event. */
  lastActivityAt: string;
  /** The customer's display name. The phone number never leaves the database for this list. */
  customerName: string | null;
  partnerId: string | null;
  partnerName: string | null;
  /** The open escalation of this order, if there is one. */
  escalation: StuckOrderEscalation | null;
};

function escalationState(value: string): EscalationState {
  return value === "resolved" ? "resolved" : "open";
}

/** The driver hands a timestamp back as a Date; a raw aggregate may hand over a string. */
function toDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * The display names of the people an escalation names — the responsible one and the author.
 *
 * A name is only reported when the user row actually carries one: an empty display name is
 * not a name, and the interface has to be able to say "nobody is named" honestly.
 */
async function loadPeopleNames(db: Db | Tx, ids: Array<string | null>) {
  const wanted = [...new Set(ids.filter((id): id is string => Boolean(id)))];
  if (!wanted.length) return new Map<string, string>();
  const rows = await db.select({ id: users.id, displayName: users.displayName })
    .from(users)
    .where(inArray(users.id, wanted));
  const names = new Map<string, string>();
  for (const row of rows) {
    const name = row.displayName?.trim();
    if (name) names.set(row.id, name);
  }
  return names;
}

/**
 * The order of a tenant that stopped moving, and the escalations that are still open.
 *
 * Two queues, because they answer two different questions:
 *
 * - `items` — the orders that stand still. "Last activity" is the newer of the order's creation
 *   and its newest domain event: every transition of an order writes an event, so the newest
 *   event is the honest answer — the creation time alone would report every order that ever
 *   moved as idle since the day it was placed. A terminal order is never stuck, so delivered,
 *   closed and cancelled orders are left out entirely.
 * - `escalations` — every open escalation of the tenant, whatever happened to its order since.
 *   The escalation is a record of a jam, not a property of an idle order: once a factory is
 *   assigned the order leaves `items`, but the escalation stays open and still has to be closed
 *   explicitly. Keeping the two queues apart is what makes that closing path reachable.
 */
export type ListStuckOrdersInput = {
  minutes?: number;
  onlyEscalated?: boolean;
  limit?: number;
  itemsLimit?: number;
  itemsCursor?: string;
  escalationsLimit?: number;
  escalationsCursor?: string;
};

export async function listStuckOrders(
  db: Db,
  principal: Principal,
  input: ListStuckOrdersInput = {},
) {
  assertRole(principal, ...ROLE_GROUPS.dispatcher, ...ROLE_GROUPS.finance);
  const minutes = Math.min(Math.max(Math.trunc(input.minutes ?? DEFAULT_IDLE_MINUTES), 1), 24 * 60);
  const clampLimit = (value?: number) =>
    Math.min(Math.max(Math.trunc(value ?? DEFAULT_OPS_QUEUE_LIMIT), 1), MAX_OPS_QUEUE_LIMIT);
  const sharedLimit = input.limit !== undefined ? clampLimit(input.limit) : DEFAULT_OPS_QUEUE_LIMIT;
  const itemsLimit = input.itemsLimit !== undefined ? clampLimit(input.itemsLimit) : sharedLimit;
  const escalationsLimit = input.escalationsLimit !== undefined ? clampLimit(input.escalationsLimit) : sharedLimit;
  const decodedEscalationsCursor = input.escalationsCursor ? decodeKeysetCursor(input.escalationsCursor) : null;
  const decodedItemsCursor = input.itemsCursor ? decodeKeysetCursor(input.itemsCursor) : null;

  const now = Date.now();
  const cutoff = new Date(now - minutes * 60_000);

  // Queue 1: open escalations of the tenant, deterministically keyset-paginated by
  // (created_at DESC, id DESC) so every open escalation remains reachable across pages (LND-R5-06).
  const escalationsBaseWhere = and(
    eq(orderEscalations.organizationId, principal.organizationId),
    eq(orderEscalations.state, "open"),
    eq(orders.organizationId, principal.organizationId),
  );
  const escalationsWhere = decodedEscalationsCursor
    ? and(
      escalationsBaseWhere,
      sql`(${orderEscalations.createdAt}, ${orderEscalations.id}) < (${decodedEscalationsCursor.ts}::timestamptz, ${decodedEscalationsCursor.id}::uuid)`,
    )
    : escalationsBaseWhere;

  const [[escCountRow], openEscalationsRows] = await Promise.all([
    db.select({ count: sql<number>`count(*)::int` })
      .from(orderEscalations)
      .innerJoin(orders, eq(orders.id, orderEscalations.orderId))
      .where(escalationsBaseWhere),
    db.select({
      id: orderEscalations.id,
      orderId: orderEscalations.orderId,
      reason: orderEscalations.reason,
      assigneeId: orderEscalations.assigneeId,
      escalatedBy: orderEscalations.escalatedBy,
      createdAt: orderEscalations.createdAt,
      createdAtText: pgCursorTimestampSql(orderEscalations.createdAt),
      publicNumber: orders.publicNumber,
      lifecycleState: orders.lifecycleState,
      customerName: users.displayName,
      assignedPartnerId: orders.assignedPartnerId,
      partnerName: partners.name,
    }).from(orderEscalations)
      .innerJoin(orders, eq(orders.id, orderEscalations.orderId))
      .leftJoin(users, eq(users.id, orders.customerId))
      .leftJoin(partners, eq(partners.id, orders.assignedPartnerId))
      .where(escalationsWhere)
      .orderBy(desc(orderEscalations.createdAt), desc(orderEscalations.id))
      .limit(escalationsLimit + 1),
  ]);

  const escalationsTotalCount = escCountRow?.count ?? 0;
  const escalationsHasMore = openEscalationsRows.length > escalationsLimit;
  const openEscalations = escalationsHasMore
    ? openEscalationsRows.slice(0, escalationsLimit)
    : openEscalationsRows;
  const lastEscalation = openEscalations[openEscalations.length - 1];
  const escalationsNextCursor = escalationsHasMore && lastEscalation
    ? encodeKeysetCursor(lastEscalation.createdAtText, lastEscalation.id)
    : null;

  // Queue 2: idle non-terminal orders, deterministically keyset-paginated by
  // (last_activity ASC, orders.id ASC) — longest-idle orders first.
  const lastActivitySql = sql<Date>`GREATEST(${orders.createdAt}, COALESCE((
    SELECT MAX(${outboxEvents.createdAt})
    FROM ${outboxEvents}
    WHERE ${outboxEvents.aggregateType} = 'order'
      AND ${outboxEvents.organizationId} = ${principal.organizationId}
      AND ${outboxEvents.aggregateId} = ${orders.id}
      AND ${outboxEvents.eventType} NOT IN (${sql.join(ESCALATION_EVENT_TYPES.map(t => sql`${t}`), sql`, `)})
  ), ${orders.createdAt}))`;

  const hasOpenEscalationSql = sql`EXISTS (
    SELECT 1 FROM ${orderEscalations}
    WHERE ${orderEscalations.organizationId} = ${principal.organizationId}
      AND ${orderEscalations.orderId} = ${orders.id}
      AND ${orderEscalations.state} = 'open'
  )`;

  const itemsBaseConditions = [
    eq(orders.organizationId, principal.organizationId),
    notInArray(orders.lifecycleState, [...TERMINAL_ORDER_STATES]),
    lt(orders.createdAt, cutoff),
    sql`${lastActivitySql} <= ${cutoff}`,
  ];
  if (input.onlyEscalated) {
    itemsBaseConditions.push(hasOpenEscalationSql);
  }
  const itemsBaseWhere = and(...itemsBaseConditions);
  const itemsWhere = decodedItemsCursor
    ? and(
      itemsBaseWhere,
      sql`(${lastActivitySql}, ${orders.id}) > (${decodedItemsCursor.ts}::timestamptz, ${decodedItemsCursor.id}::uuid)`,
    )
    : itemsBaseWhere;

  const [[itemsCountRow], itemRows] = await Promise.all([
    db.select({ count: sql<number>`count(*)::int` })
      .from(orders)
      .where(itemsBaseWhere),
    db.select({
      id: orders.id,
      publicNumber: orders.publicNumber,
      lifecycleState: orders.lifecycleState,
      createdAt: orders.createdAt,
      lastActivityAt: lastActivitySql,
      lastActivityText: sql<string>`to_char((${lastActivitySql}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      customerName: users.displayName,
      assignedPartnerId: orders.assignedPartnerId,
      partnerName: partners.name,
    }).from(orders)
      .leftJoin(users, eq(users.id, orders.customerId))
      .leftJoin(partners, eq(partners.id, orders.assignedPartnerId))
      .where(itemsWhere)
      .orderBy(asc(lastActivitySql), asc(orders.id))
      .limit(itemsLimit + 1),
  ]);

  const itemsTotalCount = itemsCountRow?.count ?? 0;
  const itemsHasMore = itemRows.length > itemsLimit;
  const pagedItems = itemsHasMore ? itemRows.slice(0, itemsLimit) : itemRows;
  const lastItem = pagedItems[pagedItems.length - 1];
  const itemsNextCursor = itemsHasMore && lastItem
    ? encodeKeysetCursor(lastItem.lastActivityText, lastItem.id)
    : null;

  // Load open escalations specifically for the returned page of idle orders so pagination of
  // `escalations` never strips escalation metadata from `items`.
  const pageOrderIds = pagedItems.map(row => row.id);
  const itemEscalationRows = pageOrderIds.length
    ? await db.select({
      id: orderEscalations.id,
      orderId: orderEscalations.orderId,
      reason: orderEscalations.reason,
      assigneeId: orderEscalations.assigneeId,
      escalatedBy: orderEscalations.escalatedBy,
      createdAt: orderEscalations.createdAt,
    }).from(orderEscalations)
      .where(and(
        eq(orderEscalations.organizationId, principal.organizationId),
        eq(orderEscalations.state, "open"),
        inArray(orderEscalations.orderId, pageOrderIds),
      ))
    : [];

  const peopleNames = await loadPeopleNames(db, [
    ...openEscalations.flatMap(row => [row.assigneeId, row.escalatedBy]),
    ...itemEscalationRows.flatMap(row => [row.assigneeId, row.escalatedBy]),
  ]);

  const escalations: OpenEscalation[] = openEscalations.map(row => ({
    id: row.id,
    orderId: row.orderId,
    publicNumber: row.publicNumber,
    lifecycleState: row.lifecycleState,
    customerName: row.customerName?.trim() ? row.customerName : null,
    partnerId: row.assignedPartnerId ?? null,
    partnerName: row.partnerName ?? null,
    reason: row.reason,
    assigneeId: row.assigneeId ?? null,
    assigneeName: row.assigneeId ? peopleNames.get(row.assigneeId) ?? null : null,
    escalatedBy: row.escalatedBy,
    escalatedByName: peopleNames.get(row.escalatedBy) ?? null,
    createdAt: (toDate(row.createdAt) ?? new Date(0)).toISOString(),
  }));

  const openEscalationByOrder = new Map<string, StuckOrderEscalation>(
    itemEscalationRows.map(row => [
      row.orderId,
      {
        id: row.id,
        reason: row.reason,
        assigneeId: row.assigneeId ?? null,
        assigneeName: row.assigneeId ? peopleNames.get(row.assigneeId) ?? null : null,
        escalatedBy: row.escalatedBy,
        escalatedByName: peopleNames.get(row.escalatedBy) ?? null,
        createdAt: (toDate(row.createdAt) ?? new Date(0)).toISOString(),
      },
    ]),
  );

  const items: StuckOrder[] = pagedItems.map(candidate => {
    const lastActivity = toDate(candidate.lastActivityAt) ?? toDate(candidate.createdAt) ?? new Date(0);
    const idleMinutes = Math.max(minutes, Math.floor((now - lastActivity.getTime()) / 60_000));
    return {
      orderId: candidate.id,
      publicNumber: candidate.publicNumber,
      lifecycleState: candidate.lifecycleState,
      idleMinutes,
      lastActivityAt: lastActivity.toISOString(),
      customerName: candidate.customerName?.trim() ? candidate.customerName : null,
      partnerId: candidate.assignedPartnerId ?? null,
      partnerName: candidate.partnerName ?? null,
      escalation: openEscalationByOrder.get(candidate.id) ?? null,
    };
  });

  return {
    thresholdMinutes: minutes,
    items,
    itemsNextCursor,
    itemsHasMore,
    itemsTotalCount,
    escalations,
    escalationsNextCursor,
    escalationsHasMore,
    escalationsTotalCount,
  };
}

/** Loads an order of the tenant or fails with 404 — a foreign order must stay invisible. */
async function loadOrder(tx: Db | Tx, principal: Principal, orderId: string) {
  const [order] = await tx.select({
    id: orders.id,
    publicNumber: orders.publicNumber,
    lifecycleState: orders.lifecycleState,
  }).from(orders).where(and(
    eq(orders.id, orderId),
    eq(orders.organizationId, principal.organizationId),
  )).limit(1);
  if (!order) throw errors.notFound("order");
  return order;
}

/**
 * Escalates a stuck order: it names the person who noticed the jam, the reason and, when the
 * dispatcher knows it, the person who owns the fix.
 *
 * The author of the escalation owns the jam by policy: whoever noticed that the order stopped
 * is the one who has to close the case, unless the escalation is handed over to somebody else
 * explicitly. An escalation without a responsible person is a record nobody has to close, so
 * the author is written into `assignee_id` when no other person is named.
 *
 * The order is locked for the transaction, so two dispatchers pressing the button at the same
 * moment cannot open two escalations of the same order. The second request returns the
 * escalation that is already open instead of a second jam record.
 */
export async function escalateOrder(
  db: Db,
  principal: Principal,
  input: { orderId: string; reason: string; assigneeId?: string | null; key: string },
) {
  assertRole(principal, ...ROLE_GROUPS.dispatcher);
  const reason = input.reason?.trim() ?? "";
  if (reason.length < MIN_REASON_LENGTH) {
    throw new AppError("VALIDATION_ERROR", "ESCALATION_REASON_REQUIRED");
  }
  // The author is the responsible person unless the dispatcher named somebody else.
  const assigneeId = input.assigneeId ?? principal.userId;

  return withIdempotencyFlat(db, {
    organizationId: principal.organizationId,
    scope: "orders:escalation",
    key: input.key,
    actorId: principal.userId,
    requestHash: hashRequest({ orderId: input.orderId, reason, assigneeId, actorId: principal.userId }),
    replayGuard: async tx => { await loadOrder(tx, principal, input.orderId); },
  }, async tx => {
    const [order] = await tx.select({ id: orders.id }).from(orders).where(and(
      eq(orders.id, input.orderId),
      eq(orders.organizationId, principal.organizationId),
    )).for("update").limit(1);
    if (!order) throw errors.notFound("order");

    if (assigneeId) {
      const [assignee] = await tx.select({ id: users.id }).from(users)
        .where(eq(users.id, assigneeId)).limit(1);
      if (!assignee) throw errors.notFound("user");
    }

    const [alreadyOpen] = await tx.select({
      id: orderEscalations.id,
      state: orderEscalations.state,
      reason: orderEscalations.reason,
      assigneeId: orderEscalations.assigneeId,
      escalatedBy: orderEscalations.escalatedBy,
      createdAt: orderEscalations.createdAt,
    }).from(orderEscalations).where(and(
      eq(orderEscalations.organizationId, principal.organizationId),
      eq(orderEscalations.orderId, order.id),
      eq(orderEscalations.state, "open"),
    )).for("update").limit(1);
    if (alreadyOpen) {
      // The order is already escalated. A second open escalation would hide the real one,
      // so the existing record is returned and the jam keeps a single owner.
      const names = await loadPeopleNames(tx, [alreadyOpen.assigneeId, alreadyOpen.escalatedBy]);
      return {
        escalationId: alreadyOpen.id,
        orderId: order.id,
        state: escalationState(alreadyOpen.state),
        reason: alreadyOpen.reason,
        assigneeId: alreadyOpen.assigneeId ?? null,
        assigneeName: alreadyOpen.assigneeId ? names.get(alreadyOpen.assigneeId) ?? null : null,
        escalatedBy: alreadyOpen.escalatedBy,
        escalatedByName: names.get(alreadyOpen.escalatedBy) ?? null,
        created: false,
        createdAt: (toDate(alreadyOpen.createdAt) ?? new Date(0)).toISOString(),
      };
    }

    const [escalation] = await tx.insert(orderEscalations).values({
      organizationId: principal.organizationId,
      orderId: order.id,
      escalatedBy: principal.userId,
      reason,
      assigneeId,
      state: "open",
    }).returning();

    await appendEvent(tx, {
      principal,
      aggregateType: "order",
      aggregateId: order.id,
      eventType: "order.escalated",
      payload: { escalationId: escalation.id, reason, assigneeId },
      reason,
    });

    const names = await loadPeopleNames(tx, [assigneeId, principal.userId]);
    return {
      escalationId: escalation.id,
      orderId: order.id,
      state: "open" as EscalationState,
      reason,
      assigneeId,
      assigneeName: names.get(assigneeId) ?? null,
      escalatedBy: principal.userId,
      escalatedByName: names.get(principal.userId) ?? null,
      created: true,
      createdAt: (toDate(escalation.createdAt) ?? new Date(0)).toISOString(),
    };
  });
}

/**
 * Closes an escalation: it records what was done, who did it and when, so the jam leaves a
 * trace instead of simply disappearing from the list.
 */
export async function resolveEscalation(
  db: Db,
  principal: Principal,
  input: { escalationId: string; resolution: string; key: string },
) {
  assertRole(principal, ...ROLE_GROUPS.dispatcher);
  const resolution = input.resolution?.trim() ?? "";
  if (resolution.length < MIN_REASON_LENGTH) {
    throw new AppError("VALIDATION_ERROR", "ESCALATION_RESOLUTION_REQUIRED");
  }

  return withIdempotencyFlat(db, {
    organizationId: principal.organizationId,
    scope: "orders:escalation:resolve",
    key: input.key,
    actorId: principal.userId,
    requestHash: hashRequest({ escalationId: input.escalationId, resolution, actorId: principal.userId }),
    replayGuard: async tx => {
      const [escalation] = await tx.select({ id: orderEscalations.id }).from(orderEscalations).where(and(
        eq(orderEscalations.id, input.escalationId),
        eq(orderEscalations.organizationId, principal.organizationId),
      )).limit(1);
      if (!escalation) throw errors.notFound("escalation");
    },
  }, async tx => {
    const [escalation] = await tx.select({
      id: orderEscalations.id,
      orderId: orderEscalations.orderId,
      state: orderEscalations.state,
    }).from(orderEscalations).where(and(
      eq(orderEscalations.id, input.escalationId),
      eq(orderEscalations.organizationId, principal.organizationId),
    )).for("update").limit(1);
    if (!escalation) throw errors.notFound("escalation");
    if (escalation.state !== "open") {
      throw new AppError("CONFLICT_VERSION", "ESCALATION_ALREADY_RESOLVED", { state: escalation.state });
    }

    const resolvedAt = new Date();
    const [resolved] = await tx.update(orderEscalations).set({
      state: "resolved",
      resolution,
      resolvedBy: principal.userId,
      resolvedAt,
      updatedAt: resolvedAt,
    }).where(and(
      eq(orderEscalations.id, escalation.id),
      eq(orderEscalations.state, "open"),
    )).returning({ id: orderEscalations.id });
    if (!resolved) throw new AppError("CONFLICT_VERSION", "ESCALATION_ALREADY_RESOLVED");

    await appendEvent(tx, {
      principal,
      aggregateType: "order",
      aggregateId: escalation.orderId,
      eventType: "order.escalation_resolved",
      payload: { escalationId: escalation.id, resolution },
      reason: resolution,
    });

    return {
      escalationId: escalation.id,
      orderId: escalation.orderId,
      state: "resolved" as EscalationState,
      resolution,
      resolvedBy: principal.userId,
      resolvedAt: resolvedAt.toISOString(),
    };
  });
}

import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { memberships, membershipRoles, orderEscalations, orders, partners, users } from "../db/schema.js";
import { assertRole, type Principal, ROLE_GROUPS } from "../core/context.js";
import { decodeKeysetCursor, encodeKeysetCursor, pgCursorTimestampSql } from "../core/cursor.js";
import { AppError, errors } from "../core/errors.js";
import { appendEvent } from "../core/events.js";
import { hashRequest, withIdempotencyFlat } from "../core/idempotency.js";

/** Default and maximum page size for ops stuck-orders and open-escalations queues (lnd-evpz). */
export const DEFAULT_OPS_QUEUE_LIMIT = 50;
export const MAX_OPS_QUEUE_LIMIT = 100;

/** Roles eligible to own and resolve an order escalation (matches resolveEscalation). */
const ESCALATION_ASSIGNEE_ROLES = ROLE_GROUPS.dispatcher;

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
 * The domain events of an escalation (`order.escalated`, `order.escalation_resolved`) are written
 * against the order so the timeline shows the whole story, but the stuck-order LATERAL query and
 * `outbox_order_activity_idx` partial index exclude them as non-progress events.
 */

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
async function loadPeopleNames(db: Db | Tx, organizationId: string, ids: Array<string | null>) {
  const wanted = [...new Set(ids.filter((id): id is string => Boolean(id)))];
  if (!wanted.length) return new Map<string, string>();
  const rows = await db.selectDistinct({ id: users.id, displayName: users.displayName })
    .from(users)
    .innerJoin(memberships, and(
      eq(memberships.userId, users.id),
      eq(memberships.organizationId, organizationId),
    ))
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
  const clampQueueLimit = (value?: number) =>
    Math.min(Math.max(Math.trunc(value ?? DEFAULT_OPS_QUEUE_LIMIT), 0), MAX_OPS_QUEUE_LIMIT);
  const sharedLimit = input.limit !== undefined ? clampLimit(input.limit) : DEFAULT_OPS_QUEUE_LIMIT;
  const itemsLimit = input.itemsLimit !== undefined ? clampQueueLimit(input.itemsLimit) : sharedLimit;
  const escalationsLimit = input.escalationsLimit !== undefined ? clampQueueLimit(input.escalationsLimit) : sharedLimit;
  const decodedEscalationsCursor = input.escalationsCursor ? decodeKeysetCursor(input.escalationsCursor) : null;
  const decodedItemsCursor = input.itemsCursor ? decodeKeysetCursor(input.itemsCursor) : null;

  const now = Date.now();
  const cutoff = new Date(now - minutes * 60_000);

  // Queue 1: open escalations of the tenant, deterministically keyset-paginated by
  // (created_at DESC, id DESC) so every open escalation remains reachable across pages (LND-R5-06).
  // When escalationsLimit === 0 (e.g., paging only `items`), skip the escalations queries completely.
  let escalationsTotalCount = 0;
  let escalationsHasMore = false;
  let escalationsNextCursor: string | null = null;
  let openEscalations: Array<{
    id: string;
    orderId: string;
    reason: string;
    assigneeId: string | null;
    escalatedBy: string;
    createdAt: Date;
    createdAtText: string;
    publicNumber: string;
    lifecycleState: string;
    customerName: string | null;
    assignedPartnerId: string | null;
    partnerName: string | null;
  }> = [];

  if (escalationsLimit > 0) {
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

    escalationsTotalCount = escCountRow?.count ?? 0;
    escalationsHasMore = openEscalationsRows.length > escalationsLimit;
    openEscalations = escalationsHasMore
      ? openEscalationsRows.slice(0, escalationsLimit)
      : openEscalationsRows;
    const lastEscalation = openEscalations[openEscalations.length - 1];
    escalationsNextCursor = escalationsHasMore && lastEscalation
      ? encodeKeysetCursor(lastEscalation.createdAtText, lastEscalation.id)
      : null;
  }

  // Queue 2: idle non-terminal orders, deterministically keyset-paginated by
  // (last_activity ASC, orders.id ASC) — longest-idle orders first.
  // Uses a LATERAL lookup with static SQL literals matching `outbox_order_activity_idx` so
  // PostgreSQL uses an index scan even under generic plans and computes last_activity once per order.
  // When itemsLimit === 0 (e.g., paging only `escalations`), skip the idle-order queries completely.
  type PagedItemRow = {
    id: string;
    publicNumber: string;
    lifecycleState: string;
    createdAt: Date | string;
    lastActivityAt: Date | string;
    lastActivityText: string;
    customerName: string | null;
    assignedPartnerId: string | null;
    partnerName: string | null;
  };
  let itemsTotalCount = 0;
  let itemsHasMore = false;
  let itemsNextCursor: string | null = null;
  let pagedItems: PagedItemRow[] = [];

  if (itemsLimit > 0) {
    const onlyEscalatedClause = input.onlyEscalated
      ? sql`AND EXISTS (
          SELECT 1 FROM order_escalations oe_esc
          WHERE oe_esc.organization_id = ${principal.organizationId}::uuid
            AND oe_esc.order_id = o.id
            AND oe_esc.state = 'open'
        )`
      : sql``;
    const cursorClause = decodedItemsCursor
      ? sql`AND (GREATEST(o.created_at, COALESCE(la.created_at, o.created_at)), o.id) > (${decodedItemsCursor.ts}::timestamptz, ${decodedItemsCursor.id}::uuid)`
      : sql``;

    const [itemsCountResult, itemRowsResult] = await Promise.all([
      db.execute<{ count: number }>(sql`
        SELECT count(*)::int AS count
        FROM orders o
        LEFT JOIN LATERAL (
          SELECT oe.created_at
          FROM outbox_events oe
          WHERE oe.organization_id = ${principal.organizationId}::uuid
            AND oe.aggregate_type = 'order'
            AND oe.aggregate_id = o.id
            AND oe.event_type NOT IN ('order.escalated', 'order.escalation_resolved')
          ORDER BY oe.created_at DESC NULLS LAST
          LIMIT 1
        ) la ON true
        WHERE o.organization_id = ${principal.organizationId}::uuid
          AND o.lifecycle_state NOT IN ('delivered', 'closed', 'cancelled')
          AND o.created_at < ${cutoff}
          AND GREATEST(o.created_at, COALESCE(la.created_at, o.created_at)) <= ${cutoff}
          ${onlyEscalatedClause}
      `),
      db.execute<PagedItemRow>(sql`
        SELECT
          o.id,
          o.public_number AS "publicNumber",
          o.lifecycle_state AS "lifecycleState",
          o.created_at AS "createdAt",
          GREATEST(o.created_at, COALESCE(la.created_at, o.created_at)) AS "lastActivityAt",
          to_char(GREATEST(o.created_at, COALESCE(la.created_at, o.created_at)) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "lastActivityText",
          u.display_name AS "customerName",
          o.assigned_partner_id AS "assignedPartnerId",
          p.name AS "partnerName"
        FROM orders o
        LEFT JOIN LATERAL (
          SELECT oe.created_at
          FROM outbox_events oe
          WHERE oe.organization_id = ${principal.organizationId}::uuid
            AND oe.aggregate_type = 'order'
            AND oe.aggregate_id = o.id
            AND oe.event_type NOT IN ('order.escalated', 'order.escalation_resolved')
          ORDER BY oe.created_at DESC NULLS LAST
          LIMIT 1
        ) la ON true
        LEFT JOIN users u ON u.id = o.customer_id
        LEFT JOIN partners p ON p.id = o.assigned_partner_id
        WHERE o.organization_id = ${principal.organizationId}::uuid
          AND o.lifecycle_state NOT IN ('delivered', 'closed', 'cancelled')
          AND o.created_at < ${cutoff}
          AND GREATEST(o.created_at, COALESCE(la.created_at, o.created_at)) <= ${cutoff}
          ${onlyEscalatedClause}
          ${cursorClause}
        ORDER BY GREATEST(o.created_at, COALESCE(la.created_at, o.created_at)) ASC, o.id ASC
        LIMIT ${itemsLimit + 1}
      `),
    ]);

    const itemsCountRow = itemsCountResult.rows[0];
    const itemRows = itemRowsResult.rows;
    itemsTotalCount = Number(itemsCountRow?.count ?? 0);
    itemsHasMore = itemRows.length > itemsLimit;
    pagedItems = itemsHasMore ? itemRows.slice(0, itemsLimit) : itemRows;
    const lastItem = pagedItems[pagedItems.length - 1];
    itemsNextCursor = itemsHasMore && lastItem
      ? encodeKeysetCursor(lastItem.lastActivityText, lastItem.id)
      : null;
  }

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

  const peopleNames = await loadPeopleNames(db, principal.organizationId, [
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
      // Lock the assignee's active membership in this tenant (FOR SHARE) so concurrent
      // suspension or role revocation serializes cleanly against escalation assignment.
      const activeMemberships = await tx.select({ id: memberships.id })
        .from(memberships)
        .where(and(
          eq(memberships.organizationId, principal.organizationId),
          eq(memberships.userId, assigneeId),
          eq(memberships.state, "active"),
        ))
        .for("share");
      if (activeMemberships.length === 0) throw errors.notFound("user");

      const eligibleRoles = await tx.select({ role: membershipRoles.role })
        .from(membershipRoles)
        .where(and(
          inArray(membershipRoles.membershipId, activeMemberships.map(m => m.id)),
          inArray(membershipRoles.role, ESCALATION_ASSIGNEE_ROLES),
        ))
        .for("share")
        .limit(1);
      if (eligibleRoles.length === 0) {
        throw new AppError("VALIDATION_ERROR", "ASSIGNEE_NOT_ELIGIBLE", {
          allowedRoles: ESCALATION_ASSIGNEE_ROLES,
        });
      }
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
      const names = await loadPeopleNames(tx, principal.organizationId, [alreadyOpen.assigneeId, alreadyOpen.escalatedBy]);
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

    const names = await loadPeopleNames(tx, principal.organizationId, [assigneeId, principal.userId]);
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

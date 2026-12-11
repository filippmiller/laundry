import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import {
  claimDecisions, claimItems, claims, compensations, evidenceAssets, evidenceLegalHolds, garments, orders,
} from "../db/schema.js";
import { assertRole, hasRole, type Principal, ROLE_GROUPS } from "../core/context.js";
import { decodeKeysetCursor, encodeKeysetCursor, escapeLikePattern, pgCursorTimestampSql } from "../core/cursor.js";
import { AppError, errors } from "../core/errors.js";
import { appendEvent } from "../core/events.js";
import { hashRequest, withIdempotencyFlat } from "../core/idempotency.js";

/** Evidence purposes that may legally be attached to a customer claim. */
const CLAIM_EVIDENCE_PURPOSES = new Set(["intake_condition", "delivery_proof", "claim_evidence", "qc"]);

/** Claim types allowed before physical custody / intake (or after cancellation). */
export const NON_PHYSICAL_CLAIM_TYPES = new Set(["billing", "delay", "service_quality"]);

const PRE_CUSTODY_OR_CANCELLED_ORDER_STATES = new Set([
  "confirmed",
  "scheduled",
  "pickup_assigned",
  "cancelled",
]);

/**
 * Releases active legal holds on a claim if and only if no compensations remain in
 * `proposed` or `approved` state. Follows canonical lock order:
 * `claims` FOR UPDATE -> `compensations` FOR UPDATE -> `evidence_assets` FOR UPDATE (id ASC).
 */
export async function releaseClaimHoldsIfNoPendingCompensationsTx(
  tx: Tx,
  organizationId: string,
  claimId: string,
): Promise<number> {
  const [claim] = await tx.select({
    id: claims.id,
    state: claims.state,
  }).from(claims).where(and(
    eq(claims.id, claimId),
    eq(claims.organizationId, organizationId),
  )).for("update").limit(1);
  if (!claim) return 0;
  if (claim.state !== "resolved" && claim.state !== "denied_with_reason") {
    return 0;
  }

  const compRows = await tx.select({
    id: compensations.id,
    state: compensations.state,
  }).from(compensations).where(and(
    eq(compensations.organizationId, organizationId),
    eq(compensations.claimId, claimId),
  )).orderBy(asc(compensations.id)).for("update");

  const hasPendingCompensation = compRows.some(
    row => row.state === "proposed" || row.state === "approved",
  );
  if (hasPendingCompensation) return 0;

  const activeHolds = await tx.select({
    id: evidenceLegalHolds.id,
    assetId: evidenceLegalHolds.assetId,
  }).from(evidenceLegalHolds).where(and(
    eq(evidenceLegalHolds.organizationId, organizationId),
    eq(evidenceLegalHolds.claimId, claimId),
    isNull(evidenceLegalHolds.releasedAt),
  ));
  if (activeHolds.length === 0) return 0;

  const assetIds = [...new Set(activeHolds.map(h => h.assetId))].sort();
  await tx.select({ id: evidenceAssets.id }).from(evidenceAssets).where(and(
    eq(evidenceAssets.organizationId, organizationId),
    inArray(evidenceAssets.id, assetIds),
  )).orderBy(asc(evidenceAssets.id)).for("update");

  const released = await tx.update(evidenceLegalHolds)
    .set({ releasedAt: new Date() })
    .where(and(
      eq(evidenceLegalHolds.organizationId, organizationId),
      eq(evidenceLegalHolds.claimId, claimId),
      isNull(evidenceLegalHolds.releasedAt),
    ))
    .returning({ id: evidenceLegalHolds.id });
  return released.length;
}

export async function openClaim(
  db: Db,
  principal: Principal,
  input: {
    orderId: string; claimType: string; description: string;
    garmentIds?: string[]; evidenceIds?: string[]; key: string;
  },
) {
  assertRole(principal, "customer", ...ROLE_GROUPS.support, ...ROLE_GROUPS.dispatcher);
  return withIdempotencyFlat(db, {
    organizationId: principal.organizationId, scope: "claim:open", key: input.key, actorId: principal.userId,
    requestHash: hashRequest({ ...input, actorId: principal.userId }),
    replayGuard: async tx => {
      const [order] = await tx.select().from(orders).where(and(
        eq(orders.id, input.orderId), eq(orders.organizationId, principal.organizationId),
      )).limit(1);
      if (!order) throw errors.notFound("order");
      if (hasRole(principal, "customer") && order.customerId !== principal.userId) throw errors.notFound("order");
    },
  }, async tx => {
    const [order] = await tx.select().from(orders).where(and(
      eq(orders.id, input.orderId), eq(orders.organizationId, principal.organizationId),
    )).for("share").limit(1);
    if (!order) throw errors.notFound("order");
    if (hasRole(principal, "customer") && order.customerId !== principal.userId) throw errors.notFound("order");
    if (order.lifecycleState === "draft") {
      throw new AppError("INVALID_TRANSITION", "CLAIM_NOT_ELIGIBLE_FOR_ORDER_STATE", {
        state: order.lifecycleState,
      });
    }
    if (
      PRE_CUSTODY_OR_CANCELLED_ORDER_STATES.has(order.lifecycleState)
      && !NON_PHYSICAL_CLAIM_TYPES.has(input.claimType)
    ) {
      throw new AppError("INVALID_TRANSITION", "CLAIM_NOT_ELIGIBLE_FOR_ORDER_STATE", {
        state: order.lifecycleState,
        claimType: input.claimType,
      });
    }

    // Claim items must be garments of this exact order, never another order's inventory.
    if (input.garmentIds?.length) {
      const claimedGarments = await tx.select({ id: garments.id }).from(garments).where(and(
        eq(garments.organizationId, principal.organizationId),
        eq(garments.orderId, order.id),
        inArray(garments.id, input.garmentIds),
      ));
      if (claimedGarments.length !== new Set(input.garmentIds).size) throw errors.notFound("garment");
    }

    // Evidence is bound to the order owner, a verified/held state and a claim-appropriate purpose.
    // Lock candidate rows in deterministic id ASC order FOR UPDATE so concurrent deleteEvidence
    // cannot tombstone an asset between eligibility check and legal hold insertion.
    const evidenceScope = and(
      eq(evidenceAssets.organizationId, principal.organizationId),
      eq(evidenceAssets.ownerType, "order"),
      eq(evidenceAssets.ownerId, order.id),
      isNull(evidenceAssets.deletedAt),
      inArray(evidenceAssets.status, ["verified", "legal_hold", "retained"]),
      inArray(evidenceAssets.purpose, [...CLAIM_EVIDENCE_PURPOSES]),
    );
    const evidenceWhere = input.evidenceIds?.length
      ? and(evidenceScope, inArray(evidenceAssets.id, input.evidenceIds))
      : evidenceScope;
    const lockedCandidates = await tx.select().from(evidenceAssets)
      .where(evidenceWhere)
      .orderBy(asc(evidenceAssets.id))
      .for("update");
    const evidence = lockedCandidates.filter(
      asset => asset.deletedAt === null && ["verified", "legal_hold", "retained"].includes(asset.status),
    );
    if (input.evidenceIds?.length && evidence.length !== new Set(input.evidenceIds).size) {
      throw errors.notFound("evidence asset");
    }

    const [claim] = await tx.insert(claims).values({
      organizationId: principal.organizationId,
      orderId: order.id,
      openedBy: principal.userId,
      claimType: input.claimType,
      description: input.description,
      state: "opened",
      dueAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    }).returning();
    for (const garmentId of input.garmentIds ?? []) {
      await tx.insert(claimItems).values({ claimId: claim.id, garmentId, issue: input.claimType });
    }
    for (const asset of evidence) {
      // The `evidence_legal_holds_sync` trigger already keeps the counter and the status in step
      // with the hold rows. Counting it here as well made every hold count twice, so the counter
      // could never come back down.
      await tx.insert(evidenceLegalHolds).values({
        organizationId: principal.organizationId,
        assetId: asset.id,
        claimId: claim.id,
        reason: `claim:${claim.id}`,
        placedBy: principal.userId,
      });
    }
    await appendEvent(tx, {
      principal, aggregateType: "claim", aggregateId: claim.id, eventType: "claim.opened",
      payload: { orderId: order.id, claimType: input.claimType, evidenceIds: evidence.map(asset => asset.id) },
    });
    return { claimId: claim.id, orderId: order.id, state: "opened" as const };
  });
}

/** Scoped claims list with stable keyset pagination on (openedAt, id), optional search and accurate totalCount. */
export async function listClaimsPage(
  db: Db,
  principal: Principal,
  input: { limit?: number; cursor?: string; query?: string; state?: string } = {},
) {
  assertRole(principal, "customer", ...ROLE_GROUPS.support, ...ROLE_GROUPS.admin);
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? 50), 1), 100);
  const decoded = input.cursor ? decodeKeysetCursor(input.cursor) : null;
  const trimmedQuery = input.query?.trim();
  const likePattern = trimmedQuery ? `%${escapeLikePattern(trimmedQuery)}%` : null;
  const stateFilter = input.state?.trim() || null;

  const customerOnly = hasRole(principal, "customer")
    && !hasRole(principal, ...ROLE_GROUPS.support, ...ROLE_GROUPS.admin);

  const baseWhere = and(
    eq(claims.organizationId, principal.organizationId),
    customerOnly
      ? or(
        eq(claims.openedBy, principal.userId),
        eq(orders.customerId, principal.userId),
      )
      : undefined,
    stateFilter ? sql`${claims.state} = ${stateFilter}` : undefined,
    likePattern
      ? or(
        sql`${claims.description} ILIKE ${likePattern} ESCAPE '\\'`,
        sql`${claims.claimType} ILIKE ${likePattern} ESCAPE '\\'`,
        sql`${orders.publicNumber} ILIKE ${likePattern} ESCAPE '\\'`,
      )
      : undefined,
  );

  const pageWhere = and(
    baseWhere,
    decoded
      ? sql`(${claims.openedAt}, ${claims.id}) < (${decoded.ts}::timestamptz, ${decoded.id})`
      : undefined,
  );

  const [[countRow], rows] = await Promise.all([
    db.select({ count: sql<number>`count(*)::int` })
      .from(claims)
      .innerJoin(orders, and(eq(orders.id, claims.orderId), eq(orders.organizationId, claims.organizationId)))
      .where(baseWhere),
    db.select({
      id: claims.id,
      organizationId: claims.organizationId,
      orderId: claims.orderId,
      orderPublicNumber: orders.publicNumber,
      openedBy: claims.openedBy,
      claimType: claims.claimType,
      state: claims.state,
      description: claims.description,
      version: claims.version,
      dueAt: claims.dueAt,
      openedAt: claims.openedAt,
      cursorTs: pgCursorTimestampSql(claims.openedAt),
    }).from(claims)
      .innerJoin(orders, and(eq(orders.id, claims.orderId), eq(orders.organizationId, claims.organizationId)))
      .where(pageWhere)
      .orderBy(desc(claims.openedAt), desc(claims.id))
      .limit(limit + 1),
  ]);

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const last = pageRows[pageRows.length - 1];
  const nextCursor = hasMore && last ? encodeKeysetCursor(last.cursorTs, last.id) : null;
  return {
    items: pageRows.map(({ cursorTs: _cursorTs, ...row }) => row),
    totalCount: countRow?.count ?? 0,
    hasMore,
    nextCursor,
  };
}

/** Claim detail for its customer or support staff, with items, decisions and held evidence ids. */
export async function getClaim(db: Db, principal: Principal, claimId: string) {
  assertRole(principal, "customer", ...ROLE_GROUPS.support, ...ROLE_GROUPS.admin, ...ROLE_GROUPS.dispatcher);
  const [claim] = await db.select().from(claims).where(and(
    eq(claims.id, claimId),
    eq(claims.organizationId, principal.organizationId),
  )).limit(1);
  if (!claim) throw errors.notFound("claim");
  const [order] = await db.select({
    customerId: orders.customerId,
    publicNumber: orders.publicNumber,
  }).from(orders).where(and(
    eq(orders.id, claim.orderId),
    eq(orders.organizationId, principal.organizationId),
  )).limit(1);
  const staff = hasRole(principal, ...ROLE_GROUPS.support, ...ROLE_GROUPS.admin, ...ROLE_GROUPS.dispatcher);
  if (!staff && order?.customerId !== principal.userId) throw errors.notFound("claim");
  const [items, decisions, holds, claimCompensations] = await Promise.all([
    db.select().from(claimItems).where(eq(claimItems.claimId, claim.id)),
    db.select().from(claimDecisions).where(eq(claimDecisions.claimId, claim.id)),
    db.select({
      id: evidenceLegalHolds.id,
      assetId: evidenceLegalHolds.assetId,
      reason: evidenceLegalHolds.reason,
      createdAt: evidenceLegalHolds.createdAt,
      releasedAt: evidenceLegalHolds.releasedAt,
    }).from(evidenceLegalHolds).where(eq(evidenceLegalHolds.claimId, claim.id)),
    db.select().from(compensations).where(and(
      eq(compensations.organizationId, principal.organizationId),
      eq(compensations.claimId, claim.id),
    )).orderBy(desc(compensations.createdAt)),
  ]);
  return {
    claim: {
      ...claim,
      orderPublicNumber: order?.publicNumber ?? null,
    },
    orderPublicNumber: order?.publicNumber ?? null,
    items,
    decisions,
    evidenceHolds: holds,
    compensations: claimCompensations,
  };
}

export async function decideClaim(
  db: Db,
  principal: Principal,
  input: { claimId: string; outcome: "resolved" | "denied_with_reason"; rationale: string; releaseLegalHold?: boolean; key: string },
) {
  assertRole(principal, "claims_approver", "platform_admin");
  return withIdempotencyFlat(db, {
    organizationId: principal.organizationId, scope: "claim:decision", key: input.key, actorId: principal.userId,
    requestHash: hashRequest(input),
  }, async tx => {
    const [claim] = await tx.select().from(claims).where(and(
      eq(claims.id, input.claimId), eq(claims.organizationId, principal.organizationId),
    )).for("update").limit(1);
    if (!claim) throw errors.notFound("claim");
    if (!["opened", "triage", "investigating", "decision_pending", "escalated", "reopened"].includes(claim.state)) {
      throw new AppError("CONFLICT_VERSION", "CLAIM_NOT_DECIDABLE", { state: claim.state });
    }
    if (input.rationale.trim().length < 10) throw new AppError("VALIDATION_ERROR", "RATIONALE_REQUIRED");
    await tx.insert(claimDecisions).values({
      claimId: claim.id,
      version: claim.version + 1,
      outcome: input.outcome,
      rationale: input.rationale,
      approvedBy: principal.userId,
    });
    await tx.update(claims).set({ state: input.outcome, version: claim.version + 1 })
      .where(and(eq(claims.id, claim.id), eq(claims.version, claim.version)));
    let releasedHoldCount = 0;
    if (input.outcome === "denied_with_reason" || input.releaseLegalHold === true) {
      releasedHoldCount = await releaseClaimHoldsIfNoPendingCompensationsTx(
        tx,
        principal.organizationId,
        claim.id,
      );
    }
    await appendEvent(tx, {
      principal, aggregateType: "claim", aggregateId: claim.id, eventType: "claim.decided",
      payload: {
        orderId: claim.orderId,
        outcome: input.outcome,
        previousVersion: claim.version,
        releasedHoldCount,
      },
      reason: input.rationale,
    });
    return { claimId: claim.id, state: input.outcome, version: claim.version + 1, releasedHoldCount };
  });
}

export async function reopenClaim(db: Db, principal: Principal, input: { claimId: string; reason: string; key: string }) {
  assertRole(principal, ...ROLE_GROUPS.support, ...ROLE_GROUPS.admin);
  return withIdempotencyFlat(db, {
    organizationId: principal.organizationId, scope: "claim:reopen", key: input.key, actorId: principal.userId,
    requestHash: hashRequest(input),
  }, async tx => {
    const [claim] = await tx.select().from(claims).where(and(
      eq(claims.id, input.claimId), eq(claims.organizationId, principal.organizationId),
    )).for("update").limit(1);
    if (!claim) throw errors.notFound("claim");
    if (!["resolved", "denied_with_reason"].includes(claim.state)) throw errors.transition(claim.state, "reopen");
    const [updated] = await tx.update(claims).set({ state: "reopened", version: claim.version + 1 })
      .where(and(eq(claims.id, claim.id), eq(claims.version, claim.version)))
      .returning({ id: claims.id });
    if (!updated) throw errors.version(claim.version);

    // Re-place active legal holds on the claim's previously held evidence (or current order
    // evidence if none were held) AND direct claim attachments (`ownerType = "claim"`),
    // locking candidate evidence_assets in deterministic id ASC order FOR UPDATE.
    const priorHolds = await tx.select({
      assetId: evidenceLegalHolds.assetId,
      releasedAt: evidenceLegalHolds.releasedAt,
    }).from(evidenceLegalHolds).where(and(
      eq(evidenceLegalHolds.organizationId, principal.organizationId),
      eq(evidenceLegalHolds.claimId, claim.id),
    ));
    const alreadyActiveAssetIds = new Set(
      priorHolds.filter(h => h.releasedAt === null).map(h => h.assetId),
    );
    const priorAssetIds = [...new Set(priorHolds.map(h => h.assetId))];

    const directClaimFilter = and(
      eq(evidenceAssets.ownerType, "claim"),
      eq(evidenceAssets.ownerId, claim.id),
    );
    const orderOwnedFilter = and(
      eq(evidenceAssets.ownerType, "order"),
      eq(evidenceAssets.ownerId, claim.orderId),
      inArray(evidenceAssets.purpose, [...CLAIM_EVIDENCE_PURPOSES]),
    );
    const candidateScope = priorAssetIds.length > 0
      ? or(inArray(evidenceAssets.id, priorAssetIds), directClaimFilter)
      : or(orderOwnedFilter, directClaimFilter);

    const candidateAssets = await tx.select({
      id: evidenceAssets.id,
      status: evidenceAssets.status,
      deletedAt: evidenceAssets.deletedAt,
    }).from(evidenceAssets).where(and(
      eq(evidenceAssets.organizationId, principal.organizationId),
      isNull(evidenceAssets.deletedAt),
      inArray(evidenceAssets.status, ["verified", "legal_hold", "retained"]),
      candidateScope,
    )).orderBy(asc(evidenceAssets.id)).for("update");

    let reheldCount = 0;
    for (const asset of candidateAssets) {
      if (asset.deletedAt !== null || !["verified", "legal_hold", "retained"].includes(asset.status)) {
        continue;
      }
      if (alreadyActiveAssetIds.has(asset.id)) continue;
      await tx.insert(evidenceLegalHolds).values({
        organizationId: principal.organizationId,
        assetId: asset.id,
        claimId: claim.id,
        reason: `claim:${claim.id}:reopen`,
        placedBy: principal.userId,
      });
      reheldCount += 1;
    }

    await appendEvent(tx, {
      principal, aggregateType: "claim", aggregateId: claim.id, eventType: "claim.reopened",
      payload: { previousState: claim.state, reheldCount }, reason: input.reason,
    });
    return { claimId: claim.id, state: "reopened" as const, version: claim.version + 1, reheldCount };
  });
}

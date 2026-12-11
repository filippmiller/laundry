import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import {
  auditEvents, memberships, membershipRoles, partners, sessions, users,
} from "../db/schema.js";
import { assertRole, type Principal, type Role } from "../core/context.js";
import { decodeKeysetCursor, encodeKeysetCursor, escapeLikePattern, pgCursorTimestampSql } from "../core/cursor.js";
import { AppError, errors } from "../core/errors.js";
import { hashRequest, withIdempotencyFlat } from "../core/idempotency.js";

const ADMIN_ROLES: Role[] = ["platform_admin"];
const AUDIT_ROLES: Role[] = ["platform_admin", "security_auditor"];
const PRIVILEGED_ROLES = new Set<Role>([
  "platform_admin",
  "security_auditor",
  "claims_approver",
  "platform_finance",
]);

async function writeAudit(
  tx: Db,
  principal: Principal,
  input: { action: string; resourceType: string; resourceId?: string | null; reason?: string; scope?: Record<string, unknown> },
) {
  await tx.insert(auditEvents).values({
    organizationId: principal.organizationId,
    actorId: principal.userId,
    action: input.action,
    resourceType: input.resourceType,
    resourceId: input.resourceId ?? null,
    scopeJson: input.scope ?? {},
    reason: input.reason ?? null,
    requestId: principal.requestId,
  });
}

export async function listMembersPage(
  db: Db,
  principal: Principal,
  input: { limit?: number; cursor?: string; query?: string; state?: string } = {},
) {
  assertRole(principal, ...AUDIT_ROLES);
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? 100), 1), 200);
  const decoded = input.cursor ? decodeKeysetCursor(input.cursor) : null;
  const trimmedQuery = input.query?.trim();
  const likePattern = trimmedQuery ? `%${escapeLikePattern(trimmedQuery)}%` : null;
  const stateFilter = input.state?.trim() || null;

  const baseWhere = and(
    eq(memberships.organizationId, principal.organizationId),
    stateFilter ? sql`${memberships.state} = ${stateFilter}` : undefined,
    likePattern
      ? or(
        sql`${users.phone} ILIKE ${likePattern} ESCAPE '\\'`,
        sql`${users.displayName} ILIKE ${likePattern} ESCAPE '\\'`,
        sql`${partners.name} ILIKE ${likePattern} ESCAPE '\\'`,
      )
      : undefined,
  );
  const pageWhere = and(
    baseWhere,
    decoded
      ? sql`(${memberships.createdAt}, ${memberships.id}) < (${decoded.ts}::timestamptz, ${decoded.id})`
      : undefined,
  );

  const [[countRow], rows] = await Promise.all([
    db.select({ count: sql<number>`count(*)::int` })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .leftJoin(partners, eq(partners.id, memberships.partnerId))
      .where(baseWhere),
    db.select({
      userId: memberships.userId,
      membershipId: memberships.id,
      phone: users.phone,
      displayName: users.displayName,
      state: memberships.state,
      partnerId: memberships.partnerId,
      partnerName: partners.name,
      createdAt: memberships.createdAt,
      cursorTs: pgCursorTimestampSql(memberships.createdAt),
    }).from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .leftJoin(partners, eq(partners.id, memberships.partnerId))
      .where(pageWhere)
      .orderBy(desc(memberships.createdAt), desc(memberships.id))
      .limit(limit + 1),
  ]);

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const membershipIds = pageRows.map(r => r.membershipId);
  const roles = membershipIds.length > 0
    ? await db.select({
      membershipId: membershipRoles.membershipId, role: membershipRoles.role,
    }).from(membershipRoles)
      .where(inArray(membershipRoles.membershipId, membershipIds))
    : [];

  const byMembership = new Map<string, Role[]>();
  for (const row of roles) {
    byMembership.set(row.membershipId, [...(byMembership.get(row.membershipId) ?? []), row.role]);
  }
  const last = pageRows[pageRows.length - 1];
  const nextCursor = hasMore && last ? encodeKeysetCursor(last.cursorTs, last.membershipId) : null;
  return {
    items: pageRows.map(({ cursorTs: _cursorTs, ...row }) => ({ ...row, roles: byMembership.get(row.membershipId) ?? [] })),
    totalCount: countRow?.count ?? 0,
    hasMore,
    nextCursor,
  };
}

export async function listMembers(
  db: Db,
  principal: Principal,
  input: { limit?: number; cursor?: string; query?: string; state?: string } = {},
) {
  const page = await listMembersPage(db, principal, input);
  return page.items;
}

async function membershipFor(db: Db, principal: Principal, userId: string) {
  const [membership] = await db.select().from(memberships).where(and(
    eq(memberships.organizationId, principal.organizationId),
    eq(memberships.userId, userId),
  )).limit(1);
  if (!membership) throw errors.notFound("membership");
  return membership;
}

async function revokeUserSessions(tx: Db, organizationId: string, userId: string) {
  await tx.update(sessions).set({ revokedAt: new Date() }).where(and(
    eq(sessions.userId, userId),
    eq(sessions.organizationId, organizationId),
    isNull(sessions.revokedAt),
  ));
}

export async function grantRole(
  db: Db,
  principal: Principal,
  input: { userId: string; role: Role; reason: string; key: string },
) {
  assertRole(principal, ...ADMIN_ROLES);
  if (input.userId === principal.userId) {
    throw new AppError(
      "FORBIDDEN",
      PRIVILEGED_ROLES.has(input.role) ? "SELF_ROLE_GRANT" : "SELF_ACTION_FORBIDDEN",
    );
  }
  return withIdempotencyFlat(db, {
    organizationId: principal.organizationId, scope: "admin:grant_role", key: input.key, actorId: principal.userId,
    requestHash: hashRequest({ ...input, actorId: principal.userId }),
  }, async tx => {
    await lockOrgAndVerifyAdminActor(tx, principal);
    const membership = await membershipFor(tx, principal, input.userId);
    await tx.insert(membershipRoles).values({ membershipId: membership.id, role: input.role }).onConflictDoNothing();
    await writeAudit(tx, principal, {
      action: "admin.role_granted", resourceType: "membership", resourceId: membership.id,
      reason: input.reason, scope: { userId: input.userId, role: input.role },
    });
    return { userId: input.userId, role: input.role, granted: true };
  });
}

async function assertNotLastActiveAdmin(
  tx: Db,
  organizationId: string,
  targetMembershipId: string,
) {
  // Lock active platform_admin memberships before counting so concurrent revocations or suspensions
  // serialize instead of leaving the tenant without a single active administrator.
  const activeAdmins = await tx.select({
    id: membershipRoles.id,
    membershipId: memberships.id,
  }).from(membershipRoles)
    .innerJoin(memberships, eq(memberships.id, membershipRoles.membershipId))
    .where(and(
      eq(memberships.organizationId, organizationId),
      eq(memberships.state, "active"),
      eq(membershipRoles.role, "platform_admin"),
    ))
    .for("update");
  const targetIsActiveAdmin = activeAdmins.some(row => row.membershipId === targetMembershipId);
  if (!targetIsActiveAdmin) return;
  if (activeAdmins.length - 1 < 1) {
    throw new AppError("FORBIDDEN", "LAST_ADMIN");
  }
}

async function lockOrgAndVerifyAdminActor(tx: Tx, principal: Principal) {
  // Use a transaction-scoped advisory lock rather than `organizations FOR UPDATE`:
  // `withIdempotencyFlat` inserts into `idempotency_records` first, which holds `FOR KEY SHARE`
  // on `organizations(id)` via its FK; two concurrent admin calls upgrading `FOR KEY SHARE` to
  // `FOR UPDATE` would deadlock (`40P01`). A 64-bit advisory lock serializes org admin mutations
  // cleanly without colliding with FK locks.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('admin-org:' || ${principal.organizationId}, 0))`);
  const [actorAdmin] = await tx.select({ membershipId: memberships.id })
    .from(memberships)
    .innerJoin(membershipRoles, eq(membershipRoles.membershipId, memberships.id))
    .where(and(
      eq(memberships.organizationId, principal.organizationId),
      eq(memberships.userId, principal.userId),
      eq(memberships.state, "active"),
      eq(membershipRoles.role, "platform_admin"),
    ))
    .limit(1);
  if (!actorAdmin) {
    throw new AppError("FORBIDDEN", "ACTOR_MEMBERSHIP_INACTIVE");
  }
}

export async function revokeRole(
  db: Db,
  principal: Principal,
  input: { userId: string; role: Role; reason: string; key: string },
) {
  assertRole(principal, ...ADMIN_ROLES);
  if (input.userId === principal.userId) {
    if (input.role === "platform_admin") {
      // Preserve LAST_ADMIN error precedence when removing the sole active administrator,
      // then still fail-closed with SELF_ACTION_FORBIDDEN so self-revocation is never allowed.
      const membership = await membershipFor(db, principal, input.userId);
      await assertNotLastActiveAdmin(db, principal.organizationId, membership.id);
    }
    throw new AppError("FORBIDDEN", "SELF_ACTION_FORBIDDEN");
  }
  return withIdempotencyFlat(db, {
    organizationId: principal.organizationId, scope: "admin:revoke_role", key: input.key, actorId: principal.userId,
    requestHash: hashRequest({ ...input, actorId: principal.userId }),
  }, async tx => {
    await lockOrgAndVerifyAdminActor(tx, principal);
    const membership = await membershipFor(tx, principal, input.userId);
    if (input.role === "platform_admin") {
      await assertNotLastActiveAdmin(tx, principal.organizationId, membership.id);
    }
    const removed = await tx.delete(membershipRoles).where(and(
      eq(membershipRoles.membershipId, membership.id),
      eq(membershipRoles.role, input.role),
    )).returning({ id: membershipRoles.id });
    if (removed.length > 0) {
      await revokeUserSessions(tx, principal.organizationId, input.userId);
    }
    await writeAudit(tx, principal, {
      action: "admin.role_revoked", resourceType: "membership", resourceId: membership.id,
      reason: input.reason, scope: { userId: input.userId, role: input.role, removed: removed.length },
    });
    return { userId: input.userId, role: input.role, removed: removed.length > 0 };
  });
}

export async function setMembershipState(
  db: Db,
  principal: Principal,
  input: { userId: string; state: "active" | "suspended" | "revoked"; reason: string; key: string },
) {
  assertRole(principal, ...ADMIN_ROLES);
  if (input.userId === principal.userId) {
    throw new AppError(
      "FORBIDDEN",
      input.state !== "active" ? "SELF_SUSPENSION" : "SELF_ACTION_FORBIDDEN",
    );
  }
  return withIdempotencyFlat(db, {
    organizationId: principal.organizationId,
    scope: "admin:set_membership_state",
    key: input.key,
    actorId: principal.userId,
    requestHash: hashRequest({ ...input, actorId: principal.userId }),
  }, async tx => {
    await lockOrgAndVerifyAdminActor(tx, principal);
    const membership = await membershipFor(tx, principal, input.userId);
    if (input.state !== "active") {
      await assertNotLastActiveAdmin(tx, principal.organizationId, membership.id);
    }
    await tx.update(memberships)
      .set({ state: input.state })
      .where(eq(memberships.id, membership.id));
    if (input.state !== "active") {
      await revokeUserSessions(tx, principal.organizationId, input.userId);
    }
    await writeAudit(tx, principal, {
      action: "admin.membership_state",
      resourceType: "membership",
      resourceId: membership.id,
      reason: input.reason,
      scope: { userId: input.userId, state: input.state },
    });
    return { userId: input.userId, state: input.state };
  });
}

export async function revokeSession(
  db: Db,
  principal: Principal,
  input: { sessionId: string; reason: string; key: string },
) {
  assertRole(principal, ...ADMIN_ROLES);
  return withIdempotencyFlat(db, {
    organizationId: principal.organizationId, scope: "admin:revoke_session", key: input.key, actorId: principal.userId,
    requestHash: hashRequest({ ...input, actorId: principal.userId }),
  }, async tx => {
    await lockOrgAndVerifyAdminActor(tx, principal);
    const [session] = await tx.select().from(sessions).where(and(
      eq(sessions.id, input.sessionId),
      eq(sessions.organizationId, principal.organizationId),
    )).limit(1);
    if (!session) throw errors.notFound("session");
    if (principal.sessionId && session.id === principal.sessionId) {
      throw new AppError("FORBIDDEN", "SELF_ACTION_FORBIDDEN");
    }
    await tx.update(sessions).set({ revokedAt: new Date() }).where(eq(sessions.id, session.id));
    await writeAudit(tx, principal, {
      action: "admin.session_revoked", resourceType: "session", resourceId: session.id,
      reason: input.reason, scope: { userId: session.userId },
    });
    return { sessionId: session.id, revoked: true };
  });
}

export async function listAuditEvents(db: Db, principal: Principal, input: { limit?: number } = {}) {
  assertRole(principal, ...AUDIT_ROLES);
  return db.select().from(auditEvents)
    .where(eq(auditEvents.organizationId, principal.organizationId))
    .orderBy(desc(auditEvents.occurredAt))
    .limit(Math.min(input.limit ?? 100, 200));
}

/** Admin-only role catalog helper: never returns memberships of another tenant. */
export async function memberRoles(db: Db, principal: Principal, userId: string) {
  assertRole(principal, ...ADMIN_ROLES);
  const membership = await membershipFor(db, principal, userId);
  return db.select({ role: membershipRoles.role }).from(membershipRoles)
    .where(eq(membershipRoles.membershipId, membership.id));
}

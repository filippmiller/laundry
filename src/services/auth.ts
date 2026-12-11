import { randomBytes, createHash, createHmac, timingSafeEqual } from "node:crypto";
import { and, eq, gt, isNull } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  memberships, membershipRoles, organizations, sessions, users,
} from "../db/schema.js";
import type { Principal, Role } from "../core/context.js";
import { AppError, errors } from "../core/errors.js";
import { PREVIEW_TENANT_NAME, isPreviewProfileEnabled } from "../core/preview.js";

export function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export function isPreviewEnabled(): boolean {
  return process.env.NODE_ENV !== "production" || process.env.PREVIEW_MODE === "enabled";
}

/**
 * Does this deployment actually enforce a preview access key?
 *
 * The landing page used to guess this from the presence of demo data, which made the key field
 * appear on a deployment that accepts any key. The server states the truth instead: the field is
 * shown exactly when a key is configured and checked.
 */
export function previewKeyRequired(): boolean {
  return Boolean(process.env.PREVIEW_ACCESS_KEY);
}

export function verifyPreviewKey(givenKey: string | undefined): boolean {
  const expected = process.env.PREVIEW_ACCESS_KEY;
  if (!expected) return process.env.NODE_ENV !== "production";
  const actualBuf = Buffer.from(givenKey ?? "");
  const expectedBuf = Buffer.from(expected);
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

export const PREVIEW_GRANT_COOKIE = "laundry_preview_grant";

/**
 * Signs a short-lived preview access grant token (`${expiresAtEpochSec}.${hmacHex}`)
 * using `PREVIEW_ACCESS_KEY` so a browser reload preserves preview unlock without
 * re-sending the raw access key on every request.
 */
export function signPreviewGrant(ttlSeconds = 8 * 3600): string {
  const secret = process.env.PREVIEW_ACCESS_KEY;
  if (!secret) {
    throw new Error("PREVIEW_ACCESS_KEY is required to sign preview grant");
  }
  const expiresAtEpochSec = Math.floor(Date.now() / 1000) + Math.floor(ttlSeconds);
  const payload = String(expiresAtEpochSec);
  const hmacHex = createHmac("sha256", secret).update(payload).digest("hex");
  return `${payload}.${hmacHex}`;
}

/**
 * Verifies a signed preview grant cookie token against `PREVIEW_ACCESS_KEY` in constant time.
 * Returns `false` whenever `PREVIEW_ACCESS_KEY` is unset, the signature mismatches, or expired.
 */
export function verifyPreviewGrant(token: string | undefined): boolean {
  const secret = process.env.PREVIEW_ACCESS_KEY;
  if (!secret || !token) return false;
  const dotIdx = token.indexOf(".");
  if (dotIdx <= 0 || dotIdx === token.length - 1) return false;
  const expiresRaw = token.slice(0, dotIdx);
  const givenHex = token.slice(dotIdx + 1);
  if (!/^\d+$/.test(expiresRaw) || !/^[0-9a-f]{64}$/.test(givenHex)) return false;
  const expiresAtEpochSec = Number(expiresRaw);
  if (!Number.isSafeInteger(expiresAtEpochSec) || expiresAtEpochSec <= Math.floor(Date.now() / 1000)) {
    return false;
  }
  const expectedHex = createHmac("sha256", secret).update(expiresRaw).digest("hex");
  const actualBuf = Buffer.from(givenHex, "utf8");
  const expectedBuf = Buffer.from(expectedHex, "utf8");
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

export async function ensureOrganization(db: Db, organizationId: string) {
  const [org] = await db.select().from(organizations).where(eq(organizations.id, organizationId)).limit(1);
  if (!org) throw errors.notFound("organization");
  return org;
}

export async function ensureSystemPrincipal(db: Db, organizationId: string): Promise<Principal> {
  await ensureOrganization(db, organizationId);
  const phone = `system:${organizationId}`;
  let [user] = await db.select().from(users).where(eq(users.phone, phone)).limit(1);
  if (!user) {
    [user] = await db.insert(users).values({ phone, displayName: "Системный работник" }).returning();
  }
  let [membership] = await db.select().from(memberships).where(and(
    eq(memberships.organizationId, organizationId),
    eq(memberships.userId, user.id),
  )).limit(1);
  if (!membership) {
    [membership] = await db.insert(memberships).values({ organizationId, userId: user.id }).returning();
  }
  const [existingRole] = await db.select().from(membershipRoles).where(and(
    eq(membershipRoles.membershipId, membership.id),
    eq(membershipRoles.role, "system_worker"),
  )).limit(1);
  if (!existingRole) {
    await db.insert(membershipRoles).values({ membershipId: membership.id, role: "system_worker" });
  }
  return {
    organizationId, userId: user.id, roles: ["system_worker"],
    requestId: `worker-${Date.now()}`,
  };
}

export async function demoLogin(
  db: Db,
  input: {
    organizationId: string;
    phone: string;
    displayName?: string;
    roles: Role[];
    partnerId?: string | null;
    ttlMinutes?: number;
    previewKey?: string;
    previewGrantCookie?: string;
  },
  options?: { previewAuthorized?: boolean },
) {
  const previewAuthorized = process.env.PREVIEW_MODE === "enabled" && options?.previewAuthorized === true;
  if (process.env.NODE_ENV === "production" && !previewAuthorized) {
    throw new AppError("UNAUTHORIZED", "DEMO_AUTH_DISABLED");
  }
  if (previewKeyRequired()) {
    const authorized = verifyPreviewKey(input.previewKey) || verifyPreviewGrant(input.previewGrantCookie);
    if (!authorized) {
      throw new AppError("FORBIDDEN", "PREVIEW_KEY_REQUIRED");
    }
  }
  if (!input.roles.length) throw new AppError("VALIDATION_ERROR", "ROLE_REQUIRED");
  await ensureOrganization(db, input.organizationId);
  let [user] = await db.select().from(users).where(eq(users.phone, input.phone)).limit(1);
  if (!user) {
    [user] = await db.insert(users).values({
      phone: input.phone, displayName: input.displayName ?? input.phone,
    }).returning();
  }
  let [membership] = await db.select().from(memberships).where(and(
    eq(memberships.organizationId, input.organizationId),
    eq(memberships.userId, user.id),
  )).limit(1);
  if (!membership) {
    [membership] = await db.insert(memberships).values({
      organizationId: input.organizationId, userId: user.id, partnerId: input.partnerId ?? null,
    }).returning();
  }
  for (const role of input.roles) {
    await db.insert(membershipRoles).values({ membershipId: membership.id, role }).onConflictDoNothing();
  }
  const token = randomBytes(32).toString("base64url");
  const [createdSession] = await db.insert(sessions).values({
    userId: user.id,
    organizationId: input.organizationId,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + (input.ttlMinutes ?? 12 * 60) * 60_000),
  }).returning({ id: sessions.id });
  return { token, sessionId: createdSession.id, userId: user.id, organizationId: input.organizationId, roles: input.roles };
}

/**
 * Sign-in for the isolated preview deployment.
 *
 * In production the ordinary demo login is disabled, so a public preview instance would have
 * no way in at all. This is the fenced replacement: it exists only when the preview profile
 * is switched on, it only ever touches the seeded demo tenant, the identity must be one the
 * demo seed created, and the granted roles must be roles that identity actually holds — the
 * client cannot ask for anything else.
 */
export async function previewDemoLogin(
  db: Db,
  input: {
    organizationId: string;
    phone: string;
    roles: Role[];
    previewKey?: string;
    previewGrantCookie?: string;
  },
) {
  if (!isPreviewProfileEnabled()) throw new AppError("NOT_FOUND");
  if (previewKeyRequired()) {
    const authorized = verifyPreviewKey(input.previewKey) || verifyPreviewGrant(input.previewGrantCookie);
    if (!authorized) {
      throw new AppError("FORBIDDEN", "PREVIEW_KEY_REQUIRED");
    }
  }

  const [tenant] = await db.select().from(organizations)
    .where(eq(organizations.name, PREVIEW_TENANT_NAME)).limit(1);
  if (!tenant) throw errors.notFound("preview tenant");
  if (input.organizationId !== tenant.id) throw errors.notFound("preview tenant");

  const [membership] = await db.select({
    userId: memberships.userId,
    membershipId: memberships.id,
    state: memberships.state,
  })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(and(
      eq(memberships.organizationId, tenant.id),
      eq(users.phone, input.phone),
    ))
    .limit(1);
  if (!membership) throw new AppError("FORBIDDEN", "PREVIEW_IDENTITY_NOT_ALLOWED");
  if (membership.state !== "active") throw errors.forbidden("preview identity is not active");

  const held = await db.select({ role: membershipRoles.role }).from(membershipRoles)
    .where(eq(membershipRoles.membershipId, membership.membershipId));
  const heldRoles = held.map(row => row.role);
  // The client may narrow the roles it wants, but it can never widen them.
  const granted = input.roles.length
    ? input.roles.filter(role => heldRoles.includes(role))
    : heldRoles;
  if (!granted.length) throw new AppError("FORBIDDEN", "PREVIEW_ROLE_NOT_ALLOWED");

  const token = randomBytes(32).toString("base64url");
  const [createdSession] = await db.insert(sessions).values({
    userId: membership.userId,
    organizationId: tenant.id,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + 12 * 60 * 60 * 1000),
  }).returning({ id: sessions.id });
  return { token, sessionId: createdSession.id, userId: membership.userId, organizationId: tenant.id, roles: granted };
}

export async function principalFromToken(db: Db, token: string | undefined, requestId: string): Promise<Principal> {
  if (!token) throw errors.unauthorized();
  const [session] = await db.select().from(sessions).where(and(
    eq(sessions.tokenHash, hashToken(token)),
    gt(sessions.expiresAt, new Date()),
    isNull(sessions.revokedAt),
  )).limit(1);
  if (!session) throw errors.unauthorized();
  const [membership] = await db.select().from(memberships).where(and(
    eq(memberships.organizationId, session.organizationId),
    eq(memberships.userId, session.userId),
    eq(memberships.state, "active"),
  )).limit(1);
  if (!membership) throw errors.forbidden();
  const roles = await db.select({ role: membershipRoles.role }).from(membershipRoles)
    .where(eq(membershipRoles.membershipId, membership.id));
  if (roles.length === 0) throw errors.forbidden("no active roles");
  return {
    userId: session.userId,
    organizationId: session.organizationId,
    partnerId: membership.partnerId,
    roles: roles.map(row => row.role),
    sessionId: session.id,
    requestId,
  };
}

export async function getUserIdentityProfile(db: Db, userId: string): Promise<{ displayName: string | null; phone: string | null }> {
  const [user] = await db.select({
    displayName: users.displayName,
    phone: users.phone,
  }).from(users).where(eq(users.id, userId)).limit(1);
  return {
    displayName: user?.displayName ?? null,
    phone: user?.phone ?? null,
  };
}

export async function logout(db: Db, token: string | undefined) {
  if (!token) return { ok: true };
  await db.update(sessions).set({ revokedAt: new Date() }).where(eq(sessions.tokenHash, hashToken(token)));
  return { ok: true };
}

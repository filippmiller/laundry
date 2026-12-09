import { and, desc, eq, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { notifications, orders, supportMessageDrafts, supportMessages, supportThreads } from "../db/schema.js";
import { assertRole, hasRole, type Principal, ROLE_GROUPS } from "../core/context.js";
import { decodeKeysetCursor, encodeKeysetCursor, escapeLikePattern, pgCursorTimestampSql } from "../core/cursor.js";
import { AppError, errors } from "../core/errors.js";
import { appendEvent, supportTransitionDedupeKey } from "../core/events.js";
import { hashRequest, withIdempotencyFlat } from "../core/idempotency.js";

const SUPPORT_ROLES = [...ROLE_GROUPS.support, ...ROLE_GROUPS.admin] as const;

function isSupport(principal: Principal) {
  return hasRole(principal, ...SUPPORT_ROLES);
}

async function loadThread(db: Db, principal: Principal, threadId: string, options: { lock?: boolean } = {}) {
  const query = db.select().from(supportThreads).where(and(
    eq(supportThreads.id, threadId),
    eq(supportThreads.organizationId, principal.organizationId),
  )).limit(1);
  const [thread] = options.lock ? await query.for("update") : await query;
  if (!thread) throw errors.notFound("thread");
  let customerId: string | null = null;
  if (thread.orderId) {
    const [order] = await db.select({ customerId: orders.customerId }).from(orders).where(and(
      eq(orders.id, thread.orderId),
      eq(orders.organizationId, principal.organizationId),
    )).limit(1);
    customerId = order?.customerId ?? null;
  }
  const support = isSupport(principal);
  if (!support && customerId !== principal.userId) throw errors.notFound("thread");
  return { thread, support, customerId };
}

export async function openThread(
  db: Db,
  principal: Principal,
  input: { orderId?: string; subject: string; body: string; key: string },
) {
  assertRole(principal, "customer", ...SUPPORT_ROLES);
  if (input.subject.trim().length < 3 || input.body.trim().length < 3) {
    throw new AppError("VALIDATION_ERROR", "THREAD_CONTENT_REQUIRED");
  }
  return withIdempotencyFlat(db, {
    organizationId: principal.organizationId, scope: "support:open", key: input.key, actorId: principal.userId,
    requestHash: hashRequest({ ...input, actorId: principal.userId }),
  }, async tx => {
    const support = isSupport(principal);
    if (!support && !input.orderId) {
      throw new AppError("VALIDATION_ERROR", "ORDER_REQUIRED_FOR_CUSTOMER_THREAD");
    }
    if (input.orderId) {
      // Whoever opens the thread, the order has to belong to this tenant: the body chooses the
      // anchor and a thread pointing at a foreign order is invisible to everyone afterwards.
      const [order] = await tx.select({ id: orders.id, customerId: orders.customerId }).from(orders).where(and(
        eq(orders.id, input.orderId),
        eq(orders.organizationId, principal.organizationId),
      )).limit(1);
      if (!order) throw errors.notFound("order");
      // A customer thread must be anchored to their own order so it can be scoped later.
      if (!support && order.customerId !== principal.userId) throw errors.notFound("order");
    }
    const [thread] = await tx.insert(supportThreads).values({
      organizationId: principal.organizationId,
      orderId: input.orderId ?? null,
      subject: input.subject,
      state: "open",
    }).returning();
    await tx.insert(supportMessages).values({
      threadId: thread.id, authorId: principal.userId, body: input.body,
    });
    await appendEvent(tx, {
      principal, aggregateType: "support_thread", aggregateId: thread.id,
      eventType: "support.opened", payload: { orderId: input.orderId ?? null },
    });
    return { threadId: thread.id, state: "open" as const };
  });
}

export async function postMessage(
  db: Db,
  principal: Principal,
  input: { threadId: string; body: string; key: string },
) {
  assertRole(principal, "customer", ...SUPPORT_ROLES);
  if (input.body.trim().length < 1) throw new AppError("VALIDATION_ERROR", "MESSAGE_REQUIRED");
  return withIdempotencyFlat(db, {
    organizationId: principal.organizationId, scope: "support:message", key: input.key, actorId: principal.userId,
    requestHash: hashRequest({ ...input, actorId: principal.userId }),
  }, async tx => {
    const { thread, support } = await loadThread(tx, principal, input.threadId, { lock: true });
    if (thread.state !== "open") throw new AppError("INVALID_TRANSITION", "THREAD_CLOSED", { state: thread.state });
    const [message] = await tx.insert(supportMessages).values({
      threadId: thread.id, authorId: principal.userId, body: input.body,
    }).returning();
    await appendEvent(tx, {
      principal, aggregateType: "support_thread", aggregateId: thread.id,
      eventType: support ? "support.reply_staff" : "support.reply_customer",
      payload: { messageId: message.id },
    });
    return { threadId: thread.id, messageId: message.id, authorRole: support ? "support" : "customer" };
  });
}

export async function listThreadsPage(
  db: Db,
  principal: Principal,
  input: { limit?: number; cursor?: string; query?: string; state?: string } = {},
) {
  assertRole(principal, "customer", ...SUPPORT_ROLES);
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? 50), 1), 100);
  const decoded = input.cursor ? decodeKeysetCursor(input.cursor) : null;
  const trimmedQuery = input.query?.trim();
  const likePattern = trimmedQuery ? `%${escapeLikePattern(trimmedQuery)}%` : null;
  const stateFilter = input.state?.trim() || null;

  const support = isSupport(principal);
  const baseWhere = and(
    eq(supportThreads.organizationId, principal.organizationId),
    support ? undefined : eq(orders.customerId, principal.userId),
    stateFilter ? eq(supportThreads.state, stateFilter) : undefined,
    likePattern
      ? or(
        sql`${supportThreads.subject} ILIKE ${likePattern} ESCAPE '\\'`,
        sql`${orders.publicNumber} ILIKE ${likePattern} ESCAPE '\\'`,
      )
      : undefined,
  );
  const pageWhere = and(
    baseWhere,
    decoded
      ? sql`(${supportThreads.createdAt}, ${supportThreads.id}) < (${decoded.ts}::timestamptz, ${decoded.id})`
      : undefined,
  );

  const [[countRow], rows] = await Promise.all([
    support
      ? db.select({ count: sql<number>`count(*)::int` })
        .from(supportThreads)
        .leftJoin(orders, and(
          eq(orders.id, supportThreads.orderId),
          eq(orders.organizationId, supportThreads.organizationId),
        ))
        .where(baseWhere)
      : db.select({ count: sql<number>`count(*)::int` })
        .from(supportThreads)
        .innerJoin(orders, and(
          eq(orders.id, supportThreads.orderId),
          eq(orders.organizationId, supportThreads.organizationId),
        ))
        .where(baseWhere),
    support
      ? db.select({
        id: supportThreads.id,
        organizationId: supportThreads.organizationId,
        orderId: supportThreads.orderId,
        orderPublicNumber: orders.publicNumber,
        subject: supportThreads.subject,
        state: supportThreads.state,
        createdAt: supportThreads.createdAt,
        cursorTs: pgCursorTimestampSql(supportThreads.createdAt),
      }).from(supportThreads)
        .leftJoin(orders, and(
          eq(orders.id, supportThreads.orderId),
          eq(orders.organizationId, supportThreads.organizationId),
        ))
        .where(pageWhere)
        .orderBy(desc(supportThreads.createdAt), desc(supportThreads.id))
        .limit(limit + 1)
      : db.select({
        id: supportThreads.id,
        orderId: supportThreads.orderId,
        orderPublicNumber: orders.publicNumber,
        subject: supportThreads.subject,
        state: supportThreads.state,
        createdAt: supportThreads.createdAt,
        cursorTs: pgCursorTimestampSql(supportThreads.createdAt),
      }).from(supportThreads)
        .innerJoin(orders, and(
          eq(orders.id, supportThreads.orderId),
          eq(orders.organizationId, supportThreads.organizationId),
        ))
        .where(pageWhere)
        .orderBy(desc(supportThreads.createdAt), desc(supportThreads.id))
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

export async function listThreads(
  db: Db,
  principal: Principal,
  input: { limit?: number; cursor?: string; query?: string; state?: string } = {},
) {
  const page = await listThreadsPage(db, principal, input);
  return page.items;
}

export async function getThread(
  db: Db,
  principal: Principal,
  threadId: string,
  options: { limit?: number; beforeCursor?: string } = {},
) {
  assertRole(principal, "customer", ...SUPPORT_ROLES);
  const { thread, support, customerId } = await loadThread(db, principal, threadId);
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 500), 1), 500);
  const decoded = options.beforeCursor ? decodeKeysetCursor(options.beforeCursor) : null;

  const [[countRow], fetched] = await Promise.all([
    db.select({ count: sql<number>`count(*)::int` })
      .from(supportMessages)
      .where(eq(supportMessages.threadId, thread.id)),
    db.select({
      id: supportMessages.id,
      body: supportMessages.body,
      createdAt: supportMessages.createdAt,
      authorId: supportMessages.authorId,
      cursorTs: pgCursorTimestampSql(supportMessages.createdAt),
    }).from(supportMessages)
      .where(and(
        eq(supportMessages.threadId, thread.id),
        decoded
          ? sql`(${supportMessages.createdAt}, ${supportMessages.id}) < (${decoded.ts}::timestamptz, ${decoded.id})`
          : undefined,
      ))
      .orderBy(desc(supportMessages.createdAt), desc(supportMessages.id))
      .limit(limit + 1),
  ]);

  const hasEarlier = fetched.length > limit;
  const pageDesc = hasEarlier ? fetched.slice(0, limit) : fetched;
  const messages = pageDesc.reverse();
  const oldest = messages[0];
  const earlierCursor = hasEarlier && oldest ? encodeKeysetCursor(oldest.cursorTs, oldest.id) : null;

  return {
    thread,
    messages: messages.map(message => ({
      id: message.id,
      body: message.body,
      createdAt: message.createdAt,
      isMine: message.authorId === principal.userId,
      authorKind: (customerId && message.authorId === customerId ? "customer" : "support") as "customer" | "support",
    })),
    hasEarlier,
    earlierCursor,
    totalMessages: countRow?.count ?? messages.length,
    viewer: support ? "support" : "customer",
  };
}

export async function closeThread(
  db: Db,
  principal: Principal,
  input: { threadId: string; reason: string; key: string },
) {
  assertRole(principal, ...SUPPORT_ROLES);
  return withIdempotencyFlat(db, {
    organizationId: principal.organizationId, scope: "support:close", key: input.key, actorId: principal.userId,
    requestHash: hashRequest({ ...input, actorId: principal.userId }),
  }, async tx => {
    const { thread, customerId } = await loadThread(tx, principal, input.threadId, { lock: true });
    if (thread.state === "closed") return { threadId: thread.id, state: "closed" as const };
    await tx.update(supportThreads).set({ state: "closed" }).where(eq(supportThreads.id, thread.id));
    const event = await appendEvent(tx, {
      principal, aggregateType: "support_thread", aggregateId: thread.id,
      eventType: "support.closed", reason: input.reason,
    });
    // The customer has to learn that the conversation is over without opening the thread again.
    // The dedupe key names the transition and not the thread: closing the same thread again
    // (after a reopening) has to tell the customer again, while the outbox copy of this very
    // event has to stay silent - and it does, because both copies carry the id of the same event.
    if (customerId) {
      await tx.insert(notifications).values({
        organizationId: principal.organizationId,
        recipientId: customerId,
        orderId: thread.orderId,
        channel: "push",
        template: "support_closed",
        payloadJson: { threadId: thread.id, subject: thread.subject, reason: input.reason },
        dedupeKey: supportTransitionDedupeKey(thread.id, "closed", event.id),
      }).onConflictDoNothing();
    }
    // A closed thread has no answer left to write: the pending drafts go with it.
    await tx.delete(supportMessageDrafts).where(and(
      eq(supportMessageDrafts.organizationId, principal.organizationId),
      eq(supportMessageDrafts.threadId, thread.id),
    ));
    return { threadId: thread.id, state: "closed" as const };
  });
}

/**
 * Reopens a closed thread.
 *
 * A closed thread was a dead end: the customer could not continue the conversation and had to
 * open a new one, which split the history. Reopening keeps the thread and its messages together.
 */
export async function reopenThread(
  db: Db,
  principal: Principal,
  input: { threadId: string; key: string },
) {
  assertRole(principal, ...SUPPORT_ROLES);
  return withIdempotencyFlat(db, {
    organizationId: principal.organizationId, scope: "support:reopen", key: input.key, actorId: principal.userId,
    requestHash: hashRequest({ ...input, actorId: principal.userId }),
  }, async tx => {
    const { thread, customerId } = await loadThread(tx, principal, input.threadId, { lock: true });
    if (thread.state !== "closed") throw errors.transition(thread.state, "open");
    await tx.update(supportThreads).set({ state: "open" }).where(eq(supportThreads.id, thread.id));
    const event = await appendEvent(tx, {
      principal, aggregateType: "support_thread", aggregateId: thread.id,
      eventType: "support.reopened",
      payload: { previousState: thread.state, customerId: customerId ?? null },
    });
    // The customer asked to continue the conversation; the notice says the thread is open again.
    // The key names this reopening, so a later reopening notifies again and the outbox copy of
    // this very event does not.
    if (customerId) {
      await tx.insert(notifications).values({
        organizationId: principal.organizationId,
        recipientId: customerId,
        orderId: thread.orderId,
        channel: "push",
        template: "support_reopened",
        payloadJson: { threadId: thread.id, subject: thread.subject },
        dedupeKey: supportTransitionDedupeKey(thread.id, "reopened", event.id),
      }).onConflictDoNothing();
    }
    return { threadId: thread.id, state: "open" as const };
  });
}

const PG_INT4_MAX = 2_147_483_647;
const DRAFT_VERSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function formatDraftVersion(id: string, version: number): string {
  return `${id}:${version}`;
}

export function parseDraftVersion(raw: string): { id: string; version: number } | null {
  const trimmed = raw.trim();
  const sep = trimmed.lastIndexOf(":");
  if (sep <= 0) return null;
  const id = trimmed.slice(0, sep);
  const verStr = trimmed.slice(sep + 1);
  if (!DRAFT_VERSION_UUID_RE.test(id)) return null;
  if (!/^[1-9]\d*$/.test(verStr)) return null;
  const version = Number(verStr);
  if (!Number.isSafeInteger(version) || version < 1 || version > PG_INT4_MAX) return null;
  return { id, version };
}

function serializeDraftRow(draft: {
  id: string;
  threadId: string;
  body: string;
  version: number;
  updatedAt: Date;
}) {
  return {
    threadId: draft.threadId,
    body: draft.body,
    version: draft.version,
    draftVersion: formatDraftVersion(draft.id, draft.version),
    updatedAt: draft.updatedAt.toISOString(),
  };
}

/**
 * Saves the reply the support agent is writing.
 *
 * The draft belongs to its author and to nobody else: one row per (thread, author), readable only
 * by the author. It is stored on the server so a reload or a switch to another thread does not
 * throw the text away.
 *
 * Supports optimistic compare-and-swap via `expectedVersion`:
 * - `expectedVersion === null`: assert no draft exists yet (INSERT ... ON CONFLICT DO NOTHING).
 * - `expectedVersion: "<id>:<version>"`: conditional UPDATE matching both `id` and `version`.
 * - `expectedVersion === undefined`: legacy upsert bumping `version + 1`.
 */
export async function putThreadDraft(
  db: Db,
  principal: Principal,
  input: { threadId: string; body: string; key: string; expectedVersion?: string | null },
) {
  assertRole(principal, ...SUPPORT_ROLES);
  if (input.body.trim().length < 1) throw new AppError("VALIDATION_ERROR", "DRAFT_BODY_REQUIRED");
  const parsedExpected =
    typeof input.expectedVersion === "string"
      ? parseDraftVersion(input.expectedVersion)
      : null;
  if (typeof input.expectedVersion === "string" && !parsedExpected) {
    throw new AppError("VALIDATION_ERROR", "INVALID_DRAFT_VERSION");
  }
  return withIdempotencyFlat(db, {
    organizationId: principal.organizationId, scope: "support:draft", key: input.key, actorId: principal.userId,
    requestHash: hashRequest({ ...input, actorId: principal.userId }),
  }, async tx => {
    const { thread } = await loadThread(tx, principal, input.threadId, { lock: true });
    if (thread.state !== "open") {
      throw new AppError("INVALID_TRANSITION", "THREAD_CLOSED", { state: thread.state });
    }

    const loadCurrentDraft = async () => {
      const [existing] = await tx.select({
        id: supportMessageDrafts.id,
        threadId: supportMessageDrafts.threadId,
        body: supportMessageDrafts.body,
        version: supportMessageDrafts.version,
        updatedAt: supportMessageDrafts.updatedAt,
      }).from(supportMessageDrafts).where(and(
        eq(supportMessageDrafts.organizationId, principal.organizationId),
        eq(supportMessageDrafts.threadId, input.threadId),
        eq(supportMessageDrafts.authorId, principal.userId),
      )).limit(1);
      return existing ? serializeDraftRow(existing) : null;
    };

    if (input.expectedVersion === null) {
      const inserted = await tx.insert(supportMessageDrafts).values({
        organizationId: principal.organizationId,
        threadId: input.threadId,
        authorId: principal.userId,
        body: input.body,
        version: 1,
      }).onConflictDoNothing({
        target: [supportMessageDrafts.threadId, supportMessageDrafts.authorId],
      }).returning({
        id: supportMessageDrafts.id,
        threadId: supportMessageDrafts.threadId,
        body: supportMessageDrafts.body,
        version: supportMessageDrafts.version,
        updatedAt: supportMessageDrafts.updatedAt,
      });
      if (!inserted.length) {
        const currentDraft = await loadCurrentDraft();
        throw new AppError("DRAFT_VERSION_CONFLICT", "DRAFT_VERSION_CONFLICT", { currentDraft });
      }
      return serializeDraftRow(inserted[0]);
    }

    if (parsedExpected) {
      const updated = await tx.update(supportMessageDrafts).set({
        body: input.body,
        version: sql`${supportMessageDrafts.version} + 1`,
        updatedAt: new Date(),
      }).where(and(
        eq(supportMessageDrafts.organizationId, principal.organizationId),
        eq(supportMessageDrafts.threadId, input.threadId),
        eq(supportMessageDrafts.authorId, principal.userId),
        eq(supportMessageDrafts.id, parsedExpected.id),
        eq(supportMessageDrafts.version, parsedExpected.version),
      )).returning({
        id: supportMessageDrafts.id,
        threadId: supportMessageDrafts.threadId,
        body: supportMessageDrafts.body,
        version: supportMessageDrafts.version,
        updatedAt: supportMessageDrafts.updatedAt,
      });
      if (!updated.length) {
        const currentDraft = await loadCurrentDraft();
        throw new AppError("DRAFT_VERSION_CONFLICT", "DRAFT_VERSION_CONFLICT", { currentDraft });
      }
      return serializeDraftRow(updated[0]);
    }

    const [draft] = await tx.insert(supportMessageDrafts).values({
      organizationId: principal.organizationId,
      threadId: input.threadId,
      authorId: principal.userId,
      body: input.body,
      version: 1,
    }).onConflictDoUpdate({
      target: [supportMessageDrafts.threadId, supportMessageDrafts.authorId],
      set: {
        body: input.body,
        version: sql`${supportMessageDrafts.version} + 1`,
        updatedAt: new Date(),
      },
    }).returning({
      id: supportMessageDrafts.id,
      threadId: supportMessageDrafts.threadId,
      body: supportMessageDrafts.body,
      version: supportMessageDrafts.version,
      updatedAt: supportMessageDrafts.updatedAt,
    });
    return serializeDraftRow(draft);
  });
}

/** Reads the caller's own draft of a thread; another author's draft is invisible. */
export async function getThreadDraft(
  db: Db,
  principal: Principal,
  input: { threadId: string },
) {
  assertRole(principal, ...SUPPORT_ROLES);
  const [draft] = await db.select({
    id: supportMessageDrafts.id,
    threadId: supportMessageDrafts.threadId,
    body: supportMessageDrafts.body,
    version: supportMessageDrafts.version,
    updatedAt: supportMessageDrafts.updatedAt,
  }).from(supportMessageDrafts).where(and(
    eq(supportMessageDrafts.organizationId, principal.organizationId),
    eq(supportMessageDrafts.threadId, input.threadId),
    eq(supportMessageDrafts.authorId, principal.userId),
  )).limit(1);
  if (!draft) return null;
  return serializeDraftRow(draft);
}

/**
 * Deletes the caller's own draft.
 *
 * When `expectedVersion` is provided (and `forceDiscard` is not set), executes atomic conditional
 * DELETE matching both `id` and `version`; if a newer draft exists on the server, throws 409
 * `DRAFT_VERSION_CONFLICT` with `{ currentDraftVersion, currentDraft }` WITHOUT deleting it.
 */
export async function deleteThreadDraft(
  db: Db,
  principal: Principal,
  input: { threadId: string; key: string; expectedVersion?: string; forceDiscard?: boolean },
) {
  assertRole(principal, ...SUPPORT_ROLES);
  const parsedExpected =
    typeof input.expectedVersion === "string"
      ? parseDraftVersion(input.expectedVersion)
      : null;
  if (typeof input.expectedVersion === "string" && !parsedExpected) {
    throw new AppError("VALIDATION_ERROR", "INVALID_DRAFT_VERSION");
  }
  return withIdempotencyFlat(db, {
    organizationId: principal.organizationId, scope: "support:draft_delete", key: input.key, actorId: principal.userId,
    requestHash: hashRequest({ ...input, actorId: principal.userId }),
  }, async tx => {
    const conditions = [
      eq(supportMessageDrafts.organizationId, principal.organizationId),
      eq(supportMessageDrafts.threadId, input.threadId),
      eq(supportMessageDrafts.authorId, principal.userId),
    ];
    if (parsedExpected && !input.forceDiscard) {
      conditions.push(
        eq(supportMessageDrafts.id, parsedExpected.id),
        eq(supportMessageDrafts.version, parsedExpected.version),
      );
    }
    const deleted = await tx.delete(supportMessageDrafts).where(and(...conditions)).returning({
      id: supportMessageDrafts.id,
    });
    if (deleted.length > 0) {
      return { threadId: input.threadId, deleted: true, conflict: false, currentDraftVersion: null };
    }
    if (parsedExpected && !input.forceDiscard) {
      const [existing] = await tx.select({
        id: supportMessageDrafts.id,
        threadId: supportMessageDrafts.threadId,
        body: supportMessageDrafts.body,
        version: supportMessageDrafts.version,
        updatedAt: supportMessageDrafts.updatedAt,
      }).from(supportMessageDrafts).where(and(
        eq(supportMessageDrafts.organizationId, principal.organizationId),
        eq(supportMessageDrafts.threadId, input.threadId),
        eq(supportMessageDrafts.authorId, principal.userId),
      )).limit(1);
      if (existing) {
        const currentDraft = serializeDraftRow(existing);
        throw new AppError("DRAFT_VERSION_CONFLICT", "DRAFT_VERSION_CONFLICT", {
          currentDraftVersion: currentDraft.draftVersion,
          currentDraft,
        });
      }
    }
    return { threadId: input.threadId, deleted: false, conflict: false, currentDraftVersion: null };
  });
}

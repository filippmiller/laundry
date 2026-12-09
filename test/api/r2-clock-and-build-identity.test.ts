import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { buildApp } from "../../src/api/server.js";
import { createDb, type Db } from "../../src/db/client.js";
import { serviceWindows } from "../../src/db/schema.js";
import { holdSlot } from "../../src/domain/slot-reservation.js";
import { createQuote } from "../../src/services/quotes.js";
import { createOrder } from "../../src/services/orders.js";
import { makePrincipal, seedAddress, seedCatalog, seedDeliveryWindow, seedWindow } from "../fixtures.js";
import { login, uniquePhone } from "./_fixtures.js";

describe.skipIf(!process.env.TEST_DATABASE_URL)("RC-B / LND-REL-01 & LND-REL-02: session-bound intent, draft CAS, clocks & build identity", () => {
  let db: Db;
  let close: () => Promise<void>;
  let app: ReturnType<typeof buildApp>;

  beforeAll(async () => {
    const created = createDb(process.env.TEST_DATABASE_URL!, { max: 4 });
    db = created.db;
    close = () => created.pool.end();
    app = buildApp(db);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await close();
  });

  it("LND-R2-03: controlled clocks hold future windows and expire quotes deterministically across UTC boundaries", async () => {
    const boundaryClocks = [
      new Date("2026-12-07T08:00:00.000Z"),
      new Date("2026-12-31T23:55:00.000Z"),
      new Date("2027-01-01T00:05:00.000Z"),
    ];

    for (const clockNow of boundaryClocks) {
      const f = await seedWindow(db, { capacity: 2 });
      const deliveryWindowId = await seedDeliveryWindow(db, f);
      const catalog = await seedCatalog(db, f.organizationId);
      await seedAddress(db, f.organizationId, f.userId, f.buildingId);
      const principal = makePrincipal(f.organizationId, f.userId, ["customer"]);

      const startsAt = new Date(clockNow.getTime() + 2 * 60 * 60 * 1000);
      const endsAt = new Date(clockNow.getTime() + 4 * 60 * 60 * 1000);
      const [win] = await db.insert(serviceWindows).values({
        organizationId: f.organizationId,
        buildingId: f.buildingId,
        kind: "pickup",
        startsAt,
        endsAt,
        capacityOrders: 2,
      }).returning();

      const hold = await holdSlot(db, {
        principal,
        windowId: win.id,
        ttlMinutes: 15,
        key: `r203-hold-${randomUUID()}`,
        now: clockNow,
      });
      expect(hold.reservationId).toBeTruthy();

      await expect(
        holdSlot(db, {
          principal,
          windowId: win.id,
          ttlMinutes: 15,
          key: `r203-hold-late-${randomUUID()}`,
          now: new Date(endsAt.getTime() + 1_000),
        }),
      ).rejects.toThrow("WINDOW_NOT_FOUND");

      const quote = await createQuote(db, principal, {
        buildingId: f.buildingId,
        pickupWindowId: f.windowId,
        deliveryWindowId,
        tariffVersionId: catalog.tariffVersionId,
        lines: [{ serviceId: catalog.serviceId, tier: "economy", quantity: 3_000, unit: "gram" }],
        key: `r203-quote-${randomUUID()}`,
        now: clockNow,
      });
      const quoteExpiresMs = Date.parse(quote.expiresAt);
      expect(quoteExpiresMs).toBeGreaterThan(clockNow.getTime());

      await expect(
        createOrder(db, principal, {
          quoteId: quote.id,
          acceptedQuoteHash: quote.quoteHash,
          termsVersion: catalog.termsVersion,
          key: `r203-order-expired-${randomUUID()}`,
          now: new Date(quoteExpiresMs + 1_000),
        }),
      ).rejects.toThrow("QUOTE_EXPIRED");
    }
  });

  it("WP02: /health/ready stays minimal while authenticated /ops/build-identity returns non-secret build + 0032 migration receipt", async () => {
    const readyRes = await app.inject({ method: "GET", url: "/api/v1/health/ready" });
    expect(readyRes.statusCode).toBe(200);
    const readyBody = readyRes.json() as Record<string, unknown>;
    expect(readyBody.status).toBe("ok");
    expect(readyBody.service).toBe("laundry");
    expect(readyBody.evidenceStorageWritable).toBe(true);
    expect(typeof readyBody.buildId).toBe("string");
    expect(readyBody.appliedMigrationsCount).toBeUndefined();
    expect(readyBody.migrationJournal).toBeUndefined();

    const unauthRes = await app.inject({ method: "GET", url: "/api/v1/ops/build-identity" });
    expect(unauthRes.statusCode).toBe(401);

    const f = await seedWindow(db);
    const admin = await login(app, {
      organizationId: f.organizationId,
      phone: uniquePhone(),
      roles: ["platform_admin"],
    });
    const authRes = await app.inject({
      method: "GET",
      url: "/api/v1/ops/build-identity",
      headers: { cookie: admin.cookie },
    });
    expect(authRes.statusCode).toBe(200);
    const identity = authRes.json() as {
      service: string;
      gitSha: string;
      gitTree: string;
      buildId: string;
      migrationJournal: { count: number; latestTag: string | null };
      providerModes: { payment: string; fiscal: string; otp: string };
    };
    expect(identity.service).toBe("api");
    expect(identity.gitSha.length).toBeGreaterThan(0);
    expect(identity.gitTree.length).toBeGreaterThan(0);
    expect(identity.migrationJournal.count).toBeGreaterThanOrEqual(33);
    expect(identity.migrationJournal.latestTag).toMatch(/^0032_/);
    expect(identity.providerModes.payment).toBeTruthy();
  });

  it("LND-REL-01 (RC-B1): authHook rejects cross-actor AND same-actor stale X-Session-Id (incl. /auth/logout) BEFORE DB/idempotency/audit/outbox side effects", async () => {
    const f = await seedWindow(db);
    const fOtherTenant = await seedWindow(db);
    const phoneA = uniquePhone();
    const sessionA1 = await login(app, {
      organizationId: f.organizationId,
      phone: phoneA,
      roles: ["customer_support", "platform_finance"],
    });
    const sessionA2 = await login(app, {
      organizationId: f.organizationId,
      phone: phoneA,
      roles: ["customer_support", "platform_finance"],
    });
    const sessionB = await login(app, {
      organizationId: f.organizationId,
      phone: uniquePhone(),
      roles: ["customer_support"],
    });
    const sessionOtherTenant = await login(app, {
      organizationId: fOtherTenant.organizationId,
      phone: uniquePhone(),
      roles: ["customer_support"],
    });

    const a1Body = sessionA1.body as { userId: string; sessionId?: string };
    const a2Body = sessionA2.body as { userId: string; sessionId?: string };
    const bBody = sessionB.body as { userId: string; sessionId?: string };
    expect(a1Body.sessionId).toBeTruthy();
    expect(a2Body.sessionId).toBeTruthy();
    expect(a1Body.sessionId).not.toBe(a2Body.sessionId);

    // GET /me returns sessionId
    const meRes = await app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { cookie: sessionA2.cookie },
    });
    expect(meRes.statusCode).toBe(200);
    expect((meRes.json() as { sessionId?: string }).sessionId).toBe(a2Body.sessionId);

    const scopeA = `${f.organizationId}:${a1Body.userId}`;
    const scopeB = `${f.organizationId}:${bBody.userId}`;

    // Create a support thread as A2
    const createRes = await app.inject({
      method: "POST",
      url: "/api/v1/support/threads",
      headers: {
        cookie: sessionA2.cookie,
        "idempotency-key": `rc-b1-thread-${randomUUID()}`,
        "x-actor-scope": scopeA,
        "x-session-id": a2Body.sessionId!,
      },
      payload: { subject: "Session-bound intent test", body: "Initial" },
    });
    expect(createRes.statusCode).toBe(200);
    const threadId = (createRes.json() as { threadId?: string; thread?: { id: string } }).threadId
      ?? (createRes.json() as { thread?: { id: string } }).thread?.id;
    expect(threadId).toBeTruthy();

    const snapshotSideEffectCounts = async () => {
      const r = await db.execute<{ idem: string; audit: string; outbox: string; drafts: string }>(sql`
        SELECT
          (SELECT count(*)::text FROM idempotency_records WHERE organization_id IN (${f.organizationId}, ${fOtherTenant.organizationId})) AS idem,
          (SELECT count(*)::text FROM audit_events WHERE organization_id IN (${f.organizationId}, ${fOtherTenant.organizationId})) AS audit,
          (SELECT count(*)::text FROM outbox_events WHERE organization_id IN (${f.organizationId}, ${fOtherTenant.organizationId})) AS outbox,
          (SELECT count(*)::text FROM support_message_drafts WHERE thread_id = ${threadId}) AS drafts
      `);
      return r.rows[0];
    };

    const beforeCounts = await snapshotSideEffectCounts();

    // 1. Stale Session A1 retries /auth/logout while browser cookie now holds User B -> 409, User B stays logged in!
    const staleLogoutOverB = await app.inject({
      method: "POST",
      url: "/api/v1/auth/logout",
      headers: {
        cookie: sessionB.cookie,
        "x-actor-scope": scopeA,
        "x-session-id": a1Body.sessionId!,
      },
      payload: {},
    });
    expect(staleLogoutOverB.statusCode).toBe(409);
    expect((staleLogoutOverB.json() as { error?: { code?: string } }).error?.code).toBe("SESSION_ACTOR_MISMATCH");

    // Verify User B's session is STILL alive!
    const meB = await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie: sessionB.cookie } });
    expect(meB.statusCode).toBe(200);
    expect((meB.json() as { userId: string }).userId).toBe(bBody.userId);

    // 2. Stale Session A1 retries /auth/logout while cookie holds SAME actor's NEW Session A2 -> 409, A2 stays alive!
    const staleLogoutOverA2 = await app.inject({
      method: "POST",
      url: "/api/v1/auth/logout",
      headers: {
        cookie: sessionA2.cookie,
        "x-actor-scope": scopeA,
        "x-session-id": a1Body.sessionId!,
      },
      payload: {},
    });
    expect(staleLogoutOverA2.statusCode).toBe(409);
    const meA2StillAlive = await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie: sessionA2.cookie } });
    expect(meA2StillAlive.statusCode).toBe(200);

    // 3. Stale Session A1 mutation (Support PUT draft) under A2 cookie AND under B cookie AND under cross-tenant cookie -> 409, ZERO side effects!
    for (const targetCookie of [sessionA2.cookie, sessionB.cookie, sessionOtherTenant.cookie]) {
      const rej = await app.inject({
        method: "PUT",
        url: `/api/v1/support/threads/${threadId}/draft`,
        headers: {
          cookie: targetCookie,
          "idempotency-key": `rc-b1-rej-${randomUUID()}`,
          "x-actor-scope": scopeA,
          "x-session-id": a1Body.sessionId!,
        },
        payload: { body: "Must not persist" },
      });
      expect(rej.statusCode).toBe(409);
      expect((rej.json() as { error?: { code?: string } }).error?.code).toBe("SESSION_ACTOR_MISMATCH");
    }

    // 4. Stale Session A1 finance mutation under B cookie -> 409 BEFORE idempotency/audit/outbox
    const rejFinance = await app.inject({
      method: "POST",
      url: "/api/v1/ops/outbox/drain",
      headers: {
        cookie: sessionB.cookie,
        "idempotency-key": `rc-b1-fin-${randomUUID()}`,
        "x-actor-scope": scopeA,
        "x-session-id": a1Body.sessionId!,
      },
      payload: {},
    });
    expect(rejFinance.statusCode).toBe(409);

    const afterCounts = await snapshotSideEffectCounts();
    expect(afterCounts).toEqual(beforeCounts);

    // 5. Positive control: logout with matching A1 cookie + A1 headers succeeds and revokes A1 cleanly
    const validLogoutA1 = await app.inject({
      method: "POST",
      url: "/api/v1/auth/logout",
      headers: {
        cookie: sessionA1.cookie,
        "x-actor-scope": scopeA,
        "x-session-id": a1Body.sessionId!,
      },
      payload: {},
    });
    expect(validLogoutA1.statusCode).toBe(200);
    const meA1Gone = await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie: sessionA1.cookie } });
    expect(meA1Gone.statusCode).toBe(401);

    // Matching B write still succeeds cleanly
    const validB = await app.inject({
      method: "PUT",
      url: `/api/v1/support/threads/${threadId}/draft`,
      headers: {
        cookie: sessionB.cookie,
        "idempotency-key": `rc-b1-valid-b-${randomUUID()}`,
        "x-actor-scope": scopeB,
        "x-session-id": bBody.sessionId!,
      },
      payload: { body: "Valid B draft", expectedVersion: null },
    });
    expect(validB.statusCode).toBe(200);
  });

  it("LND-REL-02 (RC-B2): PostgreSQL atomic CAS on PUT and DELETE /support/threads/:id/draft prevents stale overwrites, stale deletes, and ABA collisions", async () => {
    const f = await seedWindow(db);
    const support = await login(app, {
      organizationId: f.organizationId,
      phone: uniquePhone(),
      roles: ["customer_support"],
    });
    const createRes = await app.inject({
      method: "POST",
      url: "/api/v1/support/threads",
      headers: { cookie: support.cookie, "idempotency-key": `cas-thread-${randomUUID()}` },
      payload: { subject: "Draft CAS PG test", body: "Customer question" },
    });
    const threadId = (createRes.json() as { threadId?: string }).threadId!;

    // 1. Concurrent initial create with expectedVersion: null -> exactly ONE wins (200), the other gets 409 DRAFT_VERSION_CONFLICT!
    const [create1, create2] = await Promise.all([
      app.inject({
        method: "PUT",
        url: `/api/v1/support/threads/${threadId}/draft`,
        headers: { cookie: support.cookie, "idempotency-key": `cas-c1-${randomUUID()}` },
        payload: { body: "Draft from Tab A", expectedVersion: null },
      }),
      app.inject({
        method: "PUT",
        url: `/api/v1/support/threads/${threadId}/draft`,
        headers: { cookie: support.cookie, "idempotency-key": `cas-c2-${randomUUID()}` },
        payload: { body: "Draft from Tab B", expectedVersion: null },
      }),
    ]);
    const createStatuses = [create1.statusCode, create2.statusCode].sort();
    expect(createStatuses).toEqual([200, 409]);
    const winner1 = create1.statusCode === 200 ? create1 : create2;
    const loser1 = create1.statusCode === 409 ? create1 : create2;
    const v1 = winner1.json() as { body: string; version: number; draftVersion: string };
    expect(v1.version).toBe(1);
    expect((loser1.json() as { error?: { code?: string; details?: { currentDraft?: { draftVersion: string } } } }).error?.code)
      .toBe("DRAFT_VERSION_CONFLICT");

    // 2. Tab B updates v1 -> v2
    const putV2 = await app.inject({
      method: "PUT",
      url: `/api/v1/support/threads/${threadId}/draft`,
      headers: { cookie: support.cookie, "idempotency-key": `cas-v2-${randomUUID()}` },
      payload: { body: "Tab B newer text v2", expectedVersion: v1.draftVersion },
    });
    expect(putV2.statusCode).toBe(200);
    const v2 = putV2.json() as { body: string; version: number; draftVersion: string };
    expect(v2.version).toBe(2);

    // 3. Stale Tab A PUT using v1 -> 409 DRAFT_VERSION_CONFLICT, v2 NOT overwritten
    const stalePut = await app.inject({
      method: "PUT",
      url: `/api/v1/support/threads/${threadId}/draft`,
      headers: { cookie: support.cookie, "idempotency-key": `cas-stale-put-${randomUUID()}` },
      payload: { body: "Stale Tab A overwrite", expectedVersion: v1.draftVersion },
    });
    expect(stalePut.statusCode).toBe(409);

    // 4. Stale Tab A DELETE using v1 -> 409 DRAFT_VERSION_CONFLICT, v2 PRESERVED!
    const staleDel = await app.inject({
      method: "DELETE",
      url: `/api/v1/support/threads/${threadId}/draft?expectedVersion=${encodeURIComponent(v1.draftVersion)}`,
      headers: { cookie: support.cookie, "idempotency-key": `cas-stale-del-${randomUUID()}` },
    });
    expect(staleDel.statusCode).toBe(409);
    expect((staleDel.json() as { error?: { code?: string; details?: { currentDraftVersion?: string } } }).error?.code)
      .toBe("DRAFT_VERSION_CONFLICT");

    const getStillV2 = await app.inject({
      method: "GET",
      url: `/api/v1/support/threads/${threadId}/draft`,
      headers: { cookie: support.cookie },
    });
    expect((getStillV2.json() as { body: string; draftVersion: string }).body).toBe("Tab B newer text v2");

    // 5. Positive control: DELETE with matching v2 succeeds!
    const validDel = await app.inject({
      method: "DELETE",
      url: `/api/v1/support/threads/${threadId}/draft?expectedVersion=${encodeURIComponent(v2.draftVersion)}`,
      headers: { cookie: support.cookie, "idempotency-key": `cas-valid-del-${randomUUID()}` },
    });
    expect(validDel.statusCode).toBe(200);
    expect((validDel.json() as { deleted: boolean }).deleted).toBe(true);

    // 6. ABA protection: re-creating a draft produces a brand-new row UUID so old v1.draftVersion (<oldId>:1) gets 409!
    const recreated = await app.inject({
      method: "PUT",
      url: `/api/v1/support/threads/${threadId}/draft`,
      headers: { cookie: support.cookie, "idempotency-key": `cas-aba-create-${randomUUID()}` },
      payload: { body: "Recreated ABA draft", expectedVersion: null },
    });
    expect(recreated.statusCode).toBe(200);
    const vAba = recreated.json() as { draftVersion: string; version: number };
    expect(vAba.version).toBe(1);
    expect(vAba.draftVersion).not.toBe(v1.draftVersion);

    const abaStaleDel = await app.inject({
      method: "DELETE",
      url: `/api/v1/support/threads/${threadId}/draft?expectedVersion=${encodeURIComponent(v1.draftVersion)}`,
      headers: { cookie: support.cookie, "idempotency-key": `cas-aba-del-${randomUUID()}` },
    });
    expect(abaStaleDel.statusCode).toBe(409);
  });
});

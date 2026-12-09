import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiError, api, apiRaw } from "../../apps/web/src/api.js";
import {
  applyRemoteSessionEvent,
  getActiveActorScope,
  getActiveSessionId,
  getActiveSessionIdentity,
  getSessionGeneration,
  invalidateAuthSession,
  invalidateAuthSessionLocal,
  resetSessionLifecycleForTests,
  setAuthSession,
  subscribeSessionInvalidation,
} from "../../apps/web/src/lib/session-lifecycle.js";
import {
  getOwnerUploadSnapshot,
  resetEvidenceUploadStore,
  startEvidenceUploadBatch,
} from "../../apps/web/src/components/evidence-upload-store.js";

describe("RC-B1 / N00-C01..C04 & Q01..Q02: session-lifecycle, fail-closed api/apiRaw, and upload-store invalidation", () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    resetSessionLifecycleForTests();
    resetEvidenceUploadStore();
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    resetSessionLifecycleForTests();
    resetEvidenceUploadStore();
  });

  it("N00-C04: same-actor new session (different sessionId) bumps generation, and stale Session 1 invalidate NEVER clears Session 2", () => {
    const events: Array<{ gen: number; scope: string | null; source: string; sid?: string | null }> = [];
    const unsub = subscribeSessionInvalidation((gen, scope, source, sid) => {
      events.push({ gen, scope, source, sid });
    });
    try {
      const gen1 = setAuthSession({ actorScope: "org-1:user-a", sessionId: "sess-a1" });
      expect(getActiveActorScope()).toBe("org-1:user-a");
      expect(getActiveSessionId()).toBe("sess-a1");

      // Re-login as SAME actor with NEW sessionId -> MUST bump generation!
      const gen2 = setAuthSession({ actorScope: "org-1:user-a", sessionId: "sess-a2" });
      expect(gen2).toBeGreaterThan(gen1);
      expect(getActiveSessionId()).toBe("sess-a2");

      // Delayed remote invalidate from Session 1 of SAME actor MUST be ignored!
      const appliedStale = applyRemoteSessionEvent({
        eventId: "remote-stale-1",
        senderId: "other-tab",
        type: "invalidate",
        actorScope: null,
        departingActorScope: "org-1:user-a",
        departingSessionId: "sess-a1",
        seq: 1,
        ts: Date.now() - 5_000,
      });
      expect(appliedStale).toBe(false);
      expect(getActiveSessionId()).toBe("sess-a2");
      expect(getSessionGeneration()).toBe(gen2);

      // Unscoped remote invalidate (null departingActorScope & null departingSessionId) MUST be ignored!
      const appliedUnscoped = applyRemoteSessionEvent({
        eventId: "remote-unscoped-1",
        senderId: "other-tab",
        type: "invalidate",
        actorScope: null,
        departingActorScope: null,
        departingSessionId: null,
        seq: 99,
        ts: Date.now() + 10_000,
      });
      expect(appliedUnscoped).toBe(false);
      expect(getActiveSessionId()).toBe("sess-a2");

      // Matching remote invalidate for Session 2 DOES clear Session 2 cleanly!
      const appliedCurrent = applyRemoteSessionEvent({
        eventId: "remote-curr-2",
        senderId: "other-tab",
        type: "invalidate",
        actorScope: null,
        departingActorScope: "org-1:user-a",
        departingSessionId: "sess-a2",
        seq: 100,
        ts: Date.now(),
      });
      expect(appliedCurrent).toBe(true);
      expect(getActiveSessionIdentity()).toBeNull();
    } finally {
      unsub();
    }
  });

  it("N00-C02 & Q02: api() and apiRaw() fail closed on missing or explicit null actorScope, separate bootstrap /me from protected /me, and attach X-Actor-Scope + X-Session-Id", async () => {
    const captured: Array<{ url: string; headers: Record<string, string> }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      captured.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
      });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true }),
      };
    }) as unknown as typeof fetch;

    // 1. Protected call with no active session -> fails closed with 409 SESSION_SCOPE_MISSING (0 network calls)
    await expect(api("/support/threads")).rejects.toMatchObject({ code: "SESSION_SCOPE_MISSING", status: 409 });
    await expect(api("/me")).rejects.toMatchObject({ code: "SESSION_SCOPE_MISSING", status: 409 });
    await expect(apiRaw("/admin/members")).rejects.toMatchObject({ code: "SESSION_SCOPE_MISSING", status: 409 });
    expect(captured).toHaveLength(0);

    // 2. Explicit bootstrap /me and public /dev/seed & /track/ work without active session
    await api("/me", { authMode: "bootstrap" });
    await api("/dev/seed", { method: "POST", body: {} });
    await api("/track/LA-0001");
    expect(captured.map(c => c.url)).toEqual(["/api/v1/me", "/api/v1/dev/seed", "/api/v1/track/LA-0001"]);
    expect(captured[0].headers["X-Actor-Scope"]).toBeUndefined();

    // 3. Explicit actorScope: null on protected call MUST fail closed even when active session exists!
    setAuthSession({ actorScope: "org-1:user-a", sessionId: "sess-a1" });
    await expect(api("/support/threads", { actorScope: null })).rejects.toMatchObject({
      code: "SESSION_SCOPE_MISSING",
      status: 409,
    });
    await expect(apiRaw("/evidence/11111111-2222-4333-8444-555555555555/content", { actorScope: null })).rejects.toMatchObject({
      code: "SESSION_SCOPE_MISSING",
      status: 409,
    });

    // 4. Normal protected calls via api() and apiRaw() attach X-Actor-Scope + X-Session-Id
    await api("/support/threads");
    await apiRaw("/evidence/11111111-2222-4333-8444-555555555555/content");
    expect(captured[3].headers["X-Actor-Scope"]).toBe("org-1:user-a");
    expect(captured[3].headers["X-Session-Id"]).toBe("sess-a1");
    expect(captured[4].headers["X-Actor-Scope"]).toBe("org-1:user-a");
    expect(captured[4].headers["X-Session-Id"]).toBe("sess-a1");
  });

  it("LND-REL-01: post-fetch session generation change aborts late protected responses, and 409/401 invalidates only matching generation", async () => {
    setAuthSession({ actorScope: "org-1:user-a", sessionId: "sess-a1" });

    // Late response after session switches mid-flight -> throws AbortError
    globalThis.fetch = (async () => {
      setAuthSession({ actorScope: "org-1:user-b", sessionId: "sess-b1" });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ stale: true }),
      };
    }) as unknown as typeof fetch;

    await expect(api("/support/threads")).rejects.toMatchObject({ name: "AbortError" });
    // Session B remains active!
    expect(getActiveSessionId()).toBe("sess-b1");

    // 409 SESSION_ACTOR_MISMATCH on current generation invalidates local session
    globalThis.fetch = (async () => ({
      ok: false,
      status: 409,
      json: async () => ({ error: { code: "SESSION_ACTOR_MISMATCH", message: "SESSION_ACTOR_MISMATCH" } }),
    })) as unknown as typeof fetch;

    await expect(api("/support/threads")).rejects.toBeInstanceOf(ApiError);
    expect(getActiveSessionIdentity()).toBeNull();

    // Late invalidateAuthSessionLocal with stale generation does NOT clobber newer session
    const genNew = setAuthSession({ actorScope: "org-1:user-c", sessionId: "sess-c1" });
    invalidateAuthSessionLocal(genNew - 1);
    expect(getActiveSessionId()).toBe("sess-c1");
  });

  it("LND-R2-02: evidence-upload-store automatically aborts active batches on session invalidation", () => {
    setAuthSession({ actorScope: "org-1:courier-a", sessionId: "sess-ca1" });
    const { abortController } = startEvidenceUploadBatch("order:o-1", 2);
    expect(abortController.signal.aborted).toBe(false);
    expect(getOwnerUploadSnapshot("order:o-1").uploadingCount).toBe(1);

    invalidateAuthSession();
    expect(abortController.signal.aborted).toBe(true);
    expect(getOwnerUploadSnapshot("order:o-1").uploadingCount).toBe(0);
  });
});

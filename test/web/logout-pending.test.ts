import { beforeEach, describe, expect, it } from "vitest";
import {
  PENDING_LOGOUT_KEY,
  bootstrapSessionWithPendingLogout,
  getPendingLogoutIdentity,
  performServerLogout,
  setPendingLogoutStorage,
  type LogoutStorage,
} from "../../apps/web/src/auth-logout.js";

function createMemoryStorage(): LogoutStorage {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
  };
}

function makeHttpError(code: string, status: number): Error & { code: string; status: number } {
  return Object.assign(new Error(code), { code, status });
}

describe("LND-PRO-010 / LND-REL-01: session-bound pending logout state and startup recovery", () => {
  let storage: LogoutStorage;

  beforeEach(() => {
    storage = createMemoryStorage();
  });

  it("(a) keeps v2 scoped PENDING_LOGOUT_KEY set and returns { completed: false } on network error", async () => {
    const result = await performServerLogout({
      storage,
      actorScope: "org-1:user-a",
      sessionId: "sess-a1",
      request: async () => {
        throw new Error("Failed to fetch");
      },
    });

    expect(result.completed).toBe(false);
    expect(result.error).toBe("Failed to fetch");
    expect(getPendingLogoutIdentity(storage)).toEqual({
      actorScope: "org-1:user-a",
      sessionId: "sess-a1",
    });
  });

  it("(b) startup with scoped PENDING_LOGOUT_KEY calls /auth/logout with original actorScope+sessionId BEFORE /me and does NOT restore me if logout fails again", async () => {
    setPendingLogoutStorage(true, storage, "org-1:user-a", "sess-a1");
    const calls: Array<{ path: string; actorScope?: string | null; sessionId?: string | null }> = [];

    const boot = await bootstrapSessionWithPendingLogout<{ userId: string }>({
      storage,
      request: async <T>(path: string, opts?: { actorScope?: string | null; sessionId?: string | null }) => {
        calls.push({ path, actorScope: opts?.actorScope, sessionId: opts?.sessionId });
        if (path === "/auth/logout") {
          throw new Error("Network offline");
        }
        return { userId: "user-1" } as T;
      },
    });

    expect(calls).toEqual([{ path: "/auth/logout", actorScope: "org-1:user-a", sessionId: "sess-a1" }]);
    expect(boot.me).toBeNull();
    expect(boot.pendingLogout).toBe(true);
    expect(boot.logoutError).toBe("Network offline");
    expect(getPendingLogoutIdentity(storage)).toEqual({
      actorScope: "org-1:user-a",
      sessionId: "sess-a1",
    });
  });

  it("(c) clears PENDING_LOGOUT_KEY when scoped /auth/logout succeeds, returns 401, or returns 409 SESSION_ACTOR_MISMATCH", async () => {
    setPendingLogoutStorage(true, storage, "org-1:user-a", "sess-a1");
    const calls: string[] = [];

    const bootSuccess = await bootstrapSessionWithPendingLogout<{ userId: string }>({
      storage,
      request: async <T>(path: string) => {
        calls.push(path);
        if (path === "/auth/logout") {
          return {} as T;
        }
        if (path === "/me") {
          throw makeHttpError("UNAUTHORIZED", 401);
        }
        return {} as T;
      },
    });

    expect(calls).toEqual(["/auth/logout", "/me"]);
    expect(bootSuccess.pendingLogout).toBe(false);
    expect(bootSuccess.logoutError).toBeNull();
    expect(bootSuccess.me).toBeNull();
    expect(storage.getItem(PENDING_LOGOUT_KEY)).toBeNull();

    // 401 from /auth/logout clears matching pending marker
    setPendingLogoutStorage(true, storage, "org-1:user-a", "sess-a1");
    const retry401 = await performServerLogout({
      storage,
      actorScope: "org-1:user-a",
      sessionId: "sess-a1",
      request: async () => {
        throw makeHttpError("UNAUTHORIZED", 401);
      },
    });
    expect(retry401).toEqual({ completed: true, error: null });
    expect(storage.getItem(PENDING_LOGOUT_KEY)).toBeNull();

    // 409 SESSION_ACTOR_MISMATCH (another user or new same-actor session now owns cookie) clears matching marker safely
    setPendingLogoutStorage(true, storage, "org-1:user-a", "sess-a1");
    const retry409 = await performServerLogout({
      storage,
      actorScope: "org-1:user-a",
      sessionId: "sess-a1",
      request: async () => {
        throw makeHttpError("SESSION_ACTOR_MISMATCH", 409);
      },
    });
    expect(retry409).toEqual({ completed: true, error: null });
    expect(storage.getItem(PENDING_LOGOUT_KEY)).toBeNull();
  });

  it("(d) N00-C01: legacy unscoped marker '1' is quarantined/cleared WITHOUT issuing an unscoped /auth/logout", async () => {
    storage.setItem(PENDING_LOGOUT_KEY, "1");
    const calls: string[] = [];

    const boot = await bootstrapSessionWithPendingLogout<{ userId: string }>({
      storage,
      request: async <T>(path: string) => {
        calls.push(path);
        return { userId: "user-b" } as T;
      },
    });

    expect(calls).toEqual(["/me"]);
    expect(boot.me).toEqual({ userId: "user-b" });
    expect(boot.pendingLogout).toBe(false);
    expect(storage.getItem(PENDING_LOGOUT_KEY)).toBeNull();
  });
});

export const PENDING_LOGOUT_KEY = "laundry:pending-logout";

export type PendingLogoutIdentity = {
  actorScope: string;
  sessionId: string | null;
};

export interface LogoutStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type LogoutRequestFn = <T = unknown>(
  path: string,
  options?: {
    method?: string;
    body?: unknown;
    actorScope?: string | null;
    sessionId?: string | null;
    authMode?: "protected" | "bootstrap" | "public";
    signal?: AbortSignal;
  },
) => Promise<T>;

const PENDING_LOGOUT_V2_PREFIX = "v2:";

function defaultStorage(): LogoutStorage | null {
  try {
    return typeof globalThis !== "undefined" && "localStorage" in globalThis
      ? (globalThis.localStorage as LogoutStorage)
      : null;
  } catch {
    return null;
  }
}

function isUnauthorizedError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "status" in err &&
    (err as { status?: unknown }).status === 401
  );
}

function isSessionAlreadyEndedError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const rec = err as { status?: unknown; code?: unknown; serverMessage?: unknown };
  if (rec.status === 401) return true;
  if (
    rec.status === 409 &&
    (rec.code === "SESSION_ACTOR_MISMATCH" ||
      rec.code === "ACTOR_SESSION_MISMATCH" ||
      (rec.code === "CONFLICT_VERSION" && rec.serverMessage === "ACTOR_SESSION_MISMATCH"))
  ) {
    return true;
  }
  return false;
}

function extractLogoutErrorMessage(err: unknown): string {
  if (typeof err === "object" && err !== null) {
    const record = err as { serverMessage?: unknown; code?: unknown; message?: unknown };
    if (typeof record.serverMessage === "string" && record.serverMessage.length > 0) {
      return record.serverMessage;
    }
    if (typeof record.code === "string" && record.code.length > 0) {
      return record.code;
    }
    if (typeof record.message === "string" && record.message.length > 0) {
      return record.message;
    }
  }
  return "NETWORK_ERROR";
}

function normalizeScope(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function getPendingLogoutIdentity(
  storage: LogoutStorage | null = defaultStorage(),
): PendingLogoutIdentity | null {
  try {
    const raw = storage?.getItem(PENDING_LOGOUT_KEY);
    if (typeof raw !== "string" || raw.trim().length === 0) return null;
    if (raw.startsWith(PENDING_LOGOUT_V2_PREFIX)) {
      const parsed = JSON.parse(raw.slice(PENDING_LOGOUT_V2_PREFIX.length)) as {
        actorScope?: unknown;
        sessionId?: unknown;
      } | null;
      if (!parsed || typeof parsed !== "object") return null;
      const actorScope = normalizeScope(parsed.actorScope);
      const sessionId = normalizeScope(parsed.sessionId);
      // Require BOTH actorScope and sessionId so a stale retry can never revoke a newer same-actor session.
      if (!actorScope || !sessionId) return null;
      return { actorScope, sessionId };
    }
    // Legacy unscoped "1", legacy actor-only "scope:..." without sessionId, or malformed markers
    // must never trigger an automatic logout that could revoke a replacement same-actor session.
    return null;
  } catch {
    return null;
  }
}

export function getPendingLogoutScope(
  storage: LogoutStorage | null = defaultStorage(),
): string | null {
  return getPendingLogoutIdentity(storage)?.actorScope ?? null;
}

export function clearLegacyUnscopedPendingLogout(
  storage: LogoutStorage | null = defaultStorage(),
): void {
  try {
    if (!storage) return;
    const raw = storage.getItem(PENDING_LOGOUT_KEY);
    if (raw === null || raw === undefined) return;
    if (getPendingLogoutIdentity(storage) === null) {
      storage.removeItem(PENDING_LOGOUT_KEY);
    }
  } catch {
    // Ignore storage access errors.
  }
}

export function hasPendingLogout(storage: LogoutStorage | null = defaultStorage()): boolean {
  try {
    if (getPendingLogoutIdentity(storage) !== null) return true;
    clearLegacyUnscopedPendingLogout(storage);
    return false;
  } catch {
    return false;
  }
}

export function setPendingLogoutStorage(
  pending: boolean,
  storage: LogoutStorage | null = defaultStorage(),
  actorScope?: string | null,
  sessionId?: string | null,
): void {
  try {
    if (!storage) return;
    if (pending) {
      const normalizedScope = normalizeScope(actorScope);
      if (!normalizedScope) {
        // Never persist an unscoped pending-logout marker.
        clearLegacyUnscopedPendingLogout(storage);
        return;
      }
      const normalizedSessionId = normalizeScope(sessionId);
      storage.setItem(
        PENDING_LOGOUT_KEY,
        `${PENDING_LOGOUT_V2_PREFIX}${JSON.stringify({
          actorScope: normalizedScope,
          sessionId: normalizedSessionId,
        })}`,
      );
    } else {
      storage.removeItem(PENDING_LOGOUT_KEY);
    }
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
}

function clearPendingLogoutIfMatches(
  storage: LogoutStorage | null,
  actorScope: string,
  sessionId: string | null,
): void {
  try {
    if (!storage) return;
    const current = getPendingLogoutIdentity(storage);
    if (!current) {
      clearLegacyUnscopedPendingLogout(storage);
      return;
    }
    if (current.actorScope === actorScope && current.sessionId === sessionId) {
      storage.removeItem(PENDING_LOGOUT_KEY);
    }
  } catch {
    // Ignore storage errors.
  }
}

export async function performServerLogout(deps: {
  request: LogoutRequestFn;
  storage?: LogoutStorage | null;
  actorScope?: string | null;
  sessionId?: string | null;
}): Promise<{ completed: boolean; error: string | null }> {
  const storage = deps.storage !== undefined ? deps.storage : defaultStorage();
  const stored = getPendingLogoutIdentity(storage);
  const explicitScope = normalizeScope(deps.actorScope);
  const explicitSessionId = normalizeScope(deps.sessionId);
  const effectiveScope = explicitScope ?? stored?.actorScope ?? null;
  const effectiveSessionId = explicitScope !== null ? explicitSessionId : (stored?.sessionId ?? null);

  if (!effectiveScope) {
    clearLegacyUnscopedPendingLogout(storage);
    return { completed: true, error: null };
  }

  try {
    await deps.request("/auth/logout", {
      method: "POST",
      body: {},
      actorScope: effectiveScope,
      sessionId: effectiveSessionId,
      authMode: "protected",
    });
    clearPendingLogoutIfMatches(storage, effectiveScope, effectiveSessionId);
    return { completed: true, error: null };
  } catch (err) {
    if (isSessionAlreadyEndedError(err)) {
      clearPendingLogoutIfMatches(storage, effectiveScope, effectiveSessionId);
      return { completed: true, error: null };
    }
    if (typeof DOMException !== "undefined" && err instanceof DOMException && err.name === "AbortError") {
      return { completed: true, error: null };
    }
    const message = extractLogoutErrorMessage(err);
    setPendingLogoutStorage(true, storage, effectiveScope, effectiveSessionId);
    return { completed: false, error: message };
  }
}

export async function bootstrapSessionWithPendingLogout<TMe>(deps: {
  request: LogoutRequestFn;
  storage?: LogoutStorage | null;
  signal?: AbortSignal;
}): Promise<{
  me: TMe | null;
  pendingLogout: boolean;
  logoutError: string | null;
  bootstrapError?: string | null;
}> {
  const storage = deps.storage !== undefined ? deps.storage : defaultStorage();
  clearLegacyUnscopedPendingLogout(storage);

  if (hasPendingLogout(storage)) {
    const res = await performServerLogout({ request: deps.request, storage });
    if (!res.completed) {
      return {
        me: null,
        pendingLogout: true,
        logoutError: res.error,
      };
    }
  }

  try {
    const me = await deps.request<TMe>("/me", {
      authMode: "bootstrap",
      ...(deps.signal ? { signal: deps.signal } : {}),
    });
    return { me, pendingLogout: false, logoutError: null, bootstrapError: null };
  } catch (err) {
    if (isUnauthorizedError(err)) {
      return { me: null, pendingLogout: false, logoutError: null, bootstrapError: null };
    }
    return {
      me: null,
      pendingLogout: false,
      logoutError: null,
      bootstrapError: extractLogoutErrorMessage(err),
    };
  }
}

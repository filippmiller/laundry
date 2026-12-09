/**
 * Central authentication session lifecycle for the web app (LND-REL-01, N00-C01..C04).
 *
 * Owned by the authentication layer (`App.tsx`), independent of whether any
 * particular workspace (e.g. Support, EvidenceUploader) is currently mounted.
 * Logout initiation, principal/tenant/session change, or session loss synchronously
 * bumps `sessionGeneration`, broadcasts the transition to sibling tabs in the
 * same browser profile via a shared monotonic sequence (`seq`), and notifies
 * subscribers so background controllers and upload queues immediately stop
 * initiating writes under a stale session.
 */

export type SessionIdentity = { actorScope: string; sessionId: string | null };

export type SessionInvalidationSource = "local" | "remote";

export type SessionInvalidationListener = (
  generation: number,
  nextActorScope: string | null,
  source: SessionInvalidationSource,
  nextSessionId?: string | null,
) => void;

export type CrossTabSessionEvent = {
  eventId: string;
  senderId: string;
  type: "set" | "invalidate";
  actorScope: string | null;
  sessionId?: string | null;
  departingActorScope?: string | null;
  departingSessionId?: string | null;
  seq: number;
  ts: number;
};

export const SESSION_CHANNEL_NAME = "laundry-auth-session";
export const SESSION_STORAGE_KEY = "laundry:auth-session-event";
export const SESSION_SEQ_STORAGE_KEY = "laundry:auth-session-seq";

const TAB_INSTANCE_ID =
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `tab-${Date.now()}-${Math.random().toString(36).slice(2)}`;

let sessionGeneration = 1;
let activeActorScope: string | null = null;
let activeSessionId: string | null = null;
let lastAppliedSeq = 0;
const invalidationListeners = new Set<SessionInvalidationListener>();
const seenEventIds = new Set<string>();
let eventSeq = 0;
let broadcastChannel: BroadcastChannel | null = null;
let crossTabSyncInitialized = false;

function normalizeString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeIdentityInput(
  next: string | SessionIdentity | null,
): { actorScope: string | null; sessionId: string | null } {
  if (next === null) {
    return { actorScope: null, sessionId: null };
  }
  if (typeof next === "string") {
    const scope = normalizeString(next);
    return scope ? { actorScope: scope, sessionId: null } : { actorScope: null, sessionId: null };
  }
  const scope = normalizeString(next.actorScope);
  if (!scope) {
    return { actorScope: null, sessionId: null };
  }
  return {
    actorScope: scope,
    sessionId: normalizeString(next.sessionId),
  };
}

function getSharedStorage(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
    if (typeof globalThis !== "undefined" && "localStorage" in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
    return null;
  } catch {
    return null;
  }
}

function nextMonotonicSeq(): number {
  const storage = getSharedStorage();
  let storedSeq = 0;
  try {
    const raw = storage?.getItem(SESSION_SEQ_STORAGE_KEY);
    if (raw) {
      const parsed = Number(raw);
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        storedSeq = parsed;
      }
    }
  } catch {
    // Ignore storage read errors.
  }
  const nextSeq = Math.max(lastAppliedSeq, storedSeq) + 1;
  lastAppliedSeq = nextSeq;
  try {
    storage?.setItem(SESSION_SEQ_STORAGE_KEY, String(nextSeq));
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
  return nextSeq;
}

function nextEventId(): string {
  eventSeq += 1;
  return `${TAB_INSTANCE_ID}:${eventSeq}:${Date.now()}`;
}

function recordSeenEvent(eventId: string): boolean {
  if (seenEventIds.has(eventId)) return false;
  seenEventIds.add(eventId);
  if (seenEventIds.size > 200) {
    const first = seenEventIds.values().next().value;
    if (first !== undefined) seenEventIds.delete(first);
  }
  return true;
}

function notifySubscribers(source: SessionInvalidationSource): void {
  for (const listener of invalidationListeners) {
    try {
      listener(sessionGeneration, activeActorScope, source, activeSessionId);
    } catch {
      // Never let a subscriber error block session invalidation for other subscribers.
    }
  }
}

function ensureCrossTabSync(): void {
  if (crossTabSyncInitialized || typeof window === "undefined") return;
  crossTabSyncInitialized = true;
  if (!broadcastChannel && typeof window.BroadcastChannel === "function") {
    try {
      broadcastChannel = new window.BroadcastChannel(SESSION_CHANNEL_NAME);
      broadcastChannel.addEventListener("message", ev => {
        applyRemoteSessionEvent(ev.data as Partial<CrossTabSessionEvent> | null);
      });
    } catch {
      broadcastChannel = null;
    }
  }
  try {
    window.addEventListener("storage", ev => {
      if (ev.key !== SESSION_STORAGE_KEY || !ev.newValue) return;
      try {
        const parsed = JSON.parse(ev.newValue) as Partial<CrossTabSessionEvent>;
        applyRemoteSessionEvent(parsed);
      } catch {
        // Ignore malformed storage payloads.
      }
    });
  } catch {
    // Ignore environments without window storage events.
  }
}

function broadcastCrossTabEvent(
  type: "set" | "invalidate",
  actorScope: string | null,
  sessionId: string | null,
  departingActorScope: string | null,
  departingSessionId: string | null,
  seq: number,
): void {
  if (typeof window === "undefined") return;
  const payload: CrossTabSessionEvent = {
    eventId: nextEventId(),
    senderId: TAB_INSTANCE_ID,
    type,
    actorScope,
    sessionId,
    departingActorScope,
    departingSessionId,
    seq,
    ts: Date.now(),
  };
  recordSeenEvent(payload.eventId);
  if (broadcastChannel) {
    try {
      broadcastChannel.postMessage(payload);
    } catch {
      // Ignore closed/unsupported channel errors.
    }
  }
  try {
    window.localStorage?.setItem(SESSION_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
}

/**
 * Applies a session event received from another tab in the same browser profile.
 * Never re-broadcasts. Same-identity hydration in a newly opened tab is a no-op;
 * logout, actor/tenant switch, or same-actor new session invalidates this tab locally
 * and clears `activeActorScope`/`activeSessionId` so stale workspaces cannot adopt
 * the new session.
 */
export function applyRemoteSessionEvent(raw: Partial<CrossTabSessionEvent> | null | undefined): boolean {
  if (!raw || typeof raw.eventId !== "string" || typeof raw.senderId !== "string") return false;
  if (raw.type !== "set" && raw.type !== "invalidate") return false;
  if (raw.senderId === TAB_INSTANCE_ID) return false;
  if (!recordSeenEvent(raw.eventId)) return false;

  if (raw.type === "set") {
    const normalizedScope = normalizeString(raw.actorScope);
    const normalizedSessionId = normalizedScope ? normalizeString(raw.sessionId) : null;
    if (normalizedScope === activeActorScope && normalizedSessionId === activeSessionId) {
      return false;
    }
    if (typeof raw.seq === "number" && raw.seq > 0 && raw.seq < lastAppliedSeq) {
      return false;
    }
    if (typeof raw.seq === "number" && raw.seq > 0) {
      lastAppliedSeq = Math.max(lastAppliedSeq, raw.seq);
    }
    sessionGeneration += 1;
    activeActorScope = null;
    activeSessionId = null;
    notifySubscribers("remote");
    return true;
  }

  // raw.type === "invalidate"
  const departingSessionId = normalizeString(raw.departingSessionId);
  const departingActorScope = normalizeString(raw.departingActorScope);

  // Never allow an unscoped invalidate to clear any session.
  if (departingSessionId === null && departingActorScope === null) {
    return false;
  }

  if (activeSessionId !== null) {
    if (departingSessionId === null || departingSessionId !== activeSessionId) {
      return false;
    }
  } else if (activeActorScope !== null) {
    if (departingActorScope === null || departingActorScope !== activeActorScope) {
      return false;
    }
  }

  if (typeof raw.seq === "number" && raw.seq > 0) {
    lastAppliedSeq = Math.max(lastAppliedSeq, raw.seq);
  }
  sessionGeneration += 1;
  activeActorScope = null;
  activeSessionId = null;
  notifySubscribers("remote");
  return true;
}

ensureCrossTabSync();

export function getSessionGeneration(): number {
  return sessionGeneration;
}

export function getActiveActorScope(): string | null {
  return activeActorScope;
}

export function getActiveSessionId(): string | null {
  return activeSessionId;
}

export function getActiveSessionIdentity(): SessionIdentity | null {
  if (activeActorScope === null) return null;
  return {
    actorScope: activeActorScope,
    sessionId: activeSessionId,
  };
}

/**
 * Sets or transitions the active authenticated session (`orgId:userId` + optional `sessionId` or `null`).
 * Any change in actor scope OR sessionId (same-actor new session) bumps `sessionGeneration`,
 * advances the shared monotonic `seq`, broadcasts to sibling tabs, and notifies all listeners.
 */
export function setAuthSession(next: string | SessionIdentity | null): number {
  const { actorScope: nextScope, sessionId: nextSessionId } = normalizeIdentityInput(next);
  if (nextScope === activeActorScope && nextSessionId === activeSessionId) {
    return sessionGeneration;
  }
  sessionGeneration += 1;
  activeActorScope = nextScope;
  activeSessionId = nextSessionId;
  const seq = nextMonotonicSeq();
  broadcastCrossTabEvent("set", activeActorScope, activeSessionId, null, null, seq);
  notifySubscribers("local");
  return sessionGeneration;
}

/**
 * Invalidates the current auth session (logout initiation or current-session revocation)
 * and broadcasts a scoped `"invalidate"` event to sibling tabs.
 */
export function invalidateAuthSession(expected?: Partial<SessionIdentity>): number {
  if (expected) {
    const expectedScope = normalizeString(expected.actorScope);
    const expectedSessionId = normalizeString(expected.sessionId);
    if (activeActorScope !== null && expectedScope !== null && expectedScope !== activeActorScope) {
      return sessionGeneration;
    }
    if (activeSessionId !== null && expectedSessionId !== null && expectedSessionId !== activeSessionId) {
      return sessionGeneration;
    }
  }
  const departingActorScope = activeActorScope ?? normalizeString(expected?.actorScope);
  const departingSessionId = activeSessionId ?? normalizeString(expected?.sessionId);
  sessionGeneration += 1;
  activeActorScope = null;
  activeSessionId = null;
  const seq = nextMonotonicSeq();
  broadcastCrossTabEvent("invalidate", null, null, departingActorScope, departingSessionId, seq);
  notifySubscribers("local");
  return sessionGeneration;
}

/**
 * Invalidates ONLY this tab's local session (e.g. after receiving 409 SESSION_ACTOR_MISMATCH
 * or 401 on a protected call), without broadcasting an invalidation that could disrupt another
 * tab's active session. When `expectedGeneration` is supplied, a late error from an older
 * generation is ignored so it cannot clear a newly established session.
 */
export function invalidateAuthSessionLocal(expectedGeneration?: number): number {
  if (expectedGeneration !== undefined && expectedGeneration !== sessionGeneration) {
    return sessionGeneration;
  }
  sessionGeneration += 1;
  activeActorScope = null;
  activeSessionId = null;
  notifySubscribers("remote");
  return sessionGeneration;
}

export function subscribeSessionInvalidation(listener: SessionInvalidationListener): () => void {
  invalidationListeners.add(listener);
  return () => {
    invalidationListeners.delete(listener);
  };
}

/** Test helper to reset session lifecycle state cleanly between unit tests. */
export function resetSessionLifecycleForTests(): void {
  sessionGeneration = 1;
  activeActorScope = null;
  activeSessionId = null;
  lastAppliedSeq = 0;
  eventSeq = 0;
  seenEventIds.clear();
  const storage = getSharedStorage();
  try {
    storage?.removeItem(SESSION_STORAGE_KEY);
    storage?.removeItem(SESSION_SEQ_STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
}

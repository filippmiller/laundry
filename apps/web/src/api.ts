import type { DemoConfig } from "./types.js";
import {
  getActiveSessionIdentity,
  getSessionGeneration,
  invalidateAuthSessionLocal,
} from "./lib/session-lifecycle.js";

export type { DemoConfig };

export type ApiAuthMode = "protected" | "bootstrap" | "public";

export type ApiOptions = {
  method?: string;
  body?: unknown;
  key?: string;
  idempotencyKey?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  actorScope?: string | null;
  sessionId?: string | null;
  authMode?: ApiAuthMode;
};

export class ApiError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly details?: unknown,
    readonly serverMessage?: string,
  ) {
    super(code);
  }
}

const PUBLIC_API_PATHS = new Set([
  "/health",
  "/health/ready",
  "/preview/config",
  "/openapi.json",
  "/dev/seed",
  "/auth/demo-login",
  "/auth/otp/request",
  "/auth/otp/verify",
  "/auth/preview-unlock",
]);

function isPublicApiPath(path: string): boolean {
  const pathname = path.split("?")[0];
  return PUBLIC_API_PATHS.has(pathname) || pathname.startsWith("/track/");
}

function normalizeOptionalString(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export async function apiRaw(path: string, options: ApiOptions = {}): Promise<Response> {
  const method = (options.method ?? "GET").toUpperCase();
  const pathname = path.split("?")[0];
  const requestedMode: ApiAuthMode = options.authMode ?? (isPublicApiPath(path) ? "public" : "protected");
  // Restrict "public" and "bootstrap" modes to eligible endpoints so protected callers cannot bypass scope binding.
  const mode: ApiAuthMode =
    requestedMode === "public" && isPublicApiPath(path)
      ? "public"
      : requestedMode === "bootstrap" && pathname === "/me"
        ? "bootstrap"
        : "protected";
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  // Auto-attach idempotency key on mutating calls unless explicitly suppressed.
  const idemKey = options.key ?? options.idempotencyKey;
  if (idemKey) {
    headers["Idempotency-Key"] = idemKey;
  } else if (method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE") {
    headers["Idempotency-Key"] = newKey();
  }

  if (mode === "protected") {
    let effectiveScope: string | null = null;
    let effectiveSessionId: string | null = null;
    if ("actorScope" in options) {
      effectiveScope = normalizeOptionalString(options.actorScope);
      if (!effectiveScope) {
        throw new ApiError("SESSION_SCOPE_MISSING", 409);
      }
      if ("sessionId" in options) {
        effectiveSessionId = normalizeOptionalString(options.sessionId);
      } else {
        const active = getActiveSessionIdentity();
        effectiveSessionId = active && active.actorScope === effectiveScope ? active.sessionId : null;
      }
    } else {
      const active = getActiveSessionIdentity();
      if (!active || !active.actorScope.trim()) {
        throw new ApiError("SESSION_SCOPE_MISSING", 409);
      }
      effectiveScope = active.actorScope;
      effectiveSessionId = active.sessionId;
    }

    if (!("X-Actor-Scope" in headers)) {
      headers["X-Actor-Scope"] = effectiveScope;
    }
    if (effectiveSessionId && !("X-Session-Id" in headers)) {
      headers["X-Session-Id"] = effectiveSessionId;
    }
  }

  const requestGen = getSessionGeneration();
  const response = await fetch(`/api/v1${path}`, {
    method,
    headers,
    credentials: "include",
    signal: options.signal,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });

  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    const code = typeof payload?.error?.code === "string"
      ? payload.error.code
      : typeof payload?.error?.message === "string"
        ? payload.error.message
        : "REQUEST_FAILED";
    const serverMessage = typeof payload?.error?.message === "string" ? payload.error.message : undefined;
    if (
      response.status === 409 &&
      (code === "SESSION_ACTOR_MISMATCH" ||
        code === "ACTOR_SESSION_MISMATCH" ||
        (code === "CONFLICT_VERSION" && serverMessage === "ACTOR_SESSION_MISMATCH"))
    ) {
      // Do not bump sessionGeneration on an expected 409 during unauthenticated bootstrap logout cleanup
      // (when no active local session exists), so a concurrent bootstrap /me result is not discarded.
      if (!(pathname === "/auth/logout" && getActiveSessionIdentity() === null)) {
        invalidateAuthSessionLocal(requestGen);
      }
    }
    if (mode === "protected" && response.status === 401) {
      if (!(pathname === "/auth/logout" && getActiveSessionIdentity() === null)) {
        invalidateAuthSessionLocal(requestGen);
      }
    }
    throw new ApiError(code, response.status, payload?.error?.details, serverMessage);
  }

  if (mode === "protected" && pathname !== "/auth/logout" && getSessionGeneration() !== requestGen) {
    throw new DOMException("Session changed", "AbortError");
  }

  return response;
}

export async function api<T>(
  path: string,
  options: ApiOptions = {},
): Promise<T> {
  const pathname = path.split("?")[0];
  const mode: ApiAuthMode = options.authMode ?? (isPublicApiPath(path) ? "public" : "protected");
  const requestGen = getSessionGeneration();
  const response = await apiRaw(path, options);
  if (response.status === 204 || response.status === 205) {
    return {} as T;
  }
  // Do NOT swallow body read failures on 2xx responses: if the TCP connection drops after
  // HTTP 200 headers arrive, callers (e.g. offline evidence fallback) must observe a network
  // failure rather than an empty `{}` object.
  const rawBody = await response.text();
  if (mode === "protected" && pathname !== "/auth/logout" && getSessionGeneration() !== requestGen) {
    throw new DOMException("Session changed", "AbortError");
  }
  if (!rawBody.trim()) {
    throw new TypeError("Network response body was empty or truncated JSON");
  }
  try {
    return JSON.parse(rawBody) as T;
  } catch {
    throw new TypeError("Network response body was truncated or malformed JSON");
  }
}

export const newKey = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

export const money = (kopeks: number) =>
  new Intl.NumberFormat("ru-RU", { style: "currency", currency: "RUB" }).format((kopeks ?? 0) / 100);

export const dt = (iso: string | Date | null | undefined) => {
  if (!iso) return "—";
  return new Date(iso).toLocaleString("ru-RU", {
    day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit",
  });
};

export async function sha256FileHex(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, "0")).join("");
}

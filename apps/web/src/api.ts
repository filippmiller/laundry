import type { DemoConfig } from "./types.js";

export type { DemoConfig };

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

export async function api<T>(
  path: string,
  options: { method?: string; body?: unknown; key?: string; idempotencyKey?: string; headers?: Record<string, string>; signal?: AbortSignal } = {},
): Promise<T> {
  const method = (options.method ?? "GET").toUpperCase();
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  // Auto-attach idempotency key on mutating calls unless explicitly suppressed.
  const idemKey = options.key ?? options.idempotencyKey;
  if (idemKey) {
    headers["Idempotency-Key"] = idemKey;
  } else if (method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE") {
    headers["Idempotency-Key"] = newKey();
  }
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
    throw new ApiError(code, response.status, payload?.error?.details, serverMessage);
  }
  if (response.status === 204 || response.status === 205) {
    return {} as T;
  }
  // Do NOT swallow body read failures on 2xx responses: if the TCP connection drops after
  // HTTP 200 headers arrive, callers (e.g. offline evidence fallback) must observe a network
  // failure rather than an empty `{}` object.
  const rawBody = await response.text();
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

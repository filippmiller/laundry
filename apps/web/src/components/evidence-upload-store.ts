import { subscribeSessionInvalidation } from "../lib/session-lifecycle.js";

export type OwnerUploadEntry = {
  activeBatches: Map<number, { abortController: AbortController; fileCount: number }>;
  lastError: string | null;
  cancelled: boolean;
  completionVersion: number;
};

export type OwnerUploadSnapshot = {
  ownerKey: string;
  uploadingCount: number;
  lastError: string | null;
  cancelled: boolean;
  activeBatchGenerations: number[];
  completionVersion: number;
};

const ownerEntries = new Map<string, OwnerUploadEntry>();
const listeners = new Set<() => void>();
const inFlightQueuedUploads = new Set<string>();
const confirmedQueuedUploads = new Set<string>();
let nextBatchGeneration = 0;

subscribeSessionInvalidation(() => {
  inFlightQueuedUploads.clear();
  confirmedQueuedUploads.clear();
  if (ownerEntries.size === 0) return;
  for (const entry of ownerEntries.values()) {
    for (const batch of entry.activeBatches.values()) {
      try {
        batch.abortController.abort();
      } catch {
        // Ignore already-aborted controllers.
      }
    }
    entry.activeBatches.clear();
  }
  ownerEntries.clear();
  notifyListeners();
});

function queuedUploadClaimKey(actorKey: string | undefined, rowId: string): string {
  return `${actorKey ?? ""}:${rowId}`;
}

/**
 * Module-level claim preventing concurrent duplicate uploads of the same queued row across
 * component remounts (which would trigger 409 IDEMPOTENCY_IN_PROGRESS on the server).
 */
export function tryClaimQueuedEvidenceUpload(actorKey: string | undefined, rowId: string): boolean {
  const key = queuedUploadClaimKey(actorKey, rowId);
  if (inFlightQueuedUploads.has(key) || confirmedQueuedUploads.has(key)) {
    return false;
  }
  inFlightQueuedUploads.add(key);
  return true;
}

export function releaseQueuedEvidenceUpload(actorKey: string | undefined, rowId: string): void {
  inFlightQueuedUploads.delete(queuedUploadClaimKey(actorKey, rowId));
}

/**
 * Marks a queued row as server-confirmed for the current session even if local IndexedDB deletion
 * throws, so an already-committed upload is never re-queued or retried as a fresh failure.
 */
export function markQueuedEvidenceConfirmed(actorKey: string | undefined, rowId: string): void {
  const key = queuedUploadClaimKey(actorKey, rowId);
  inFlightQueuedUploads.delete(key);
  confirmedQueuedUploads.add(key);
}

export function isQueuedEvidenceConfirmed(actorKey: string | undefined, rowId: string): boolean {
  return confirmedQueuedUploads.has(queuedUploadClaimKey(actorKey, rowId));
}

function notifyListeners() {
  for (const listener of listeners) {
    listener();
  }
}

function getOrCreateEntry(ownerKey: string): OwnerUploadEntry {
  let entry = ownerEntries.get(ownerKey);
  if (!entry) {
    entry = {
      activeBatches: new Map(),
      lastError: null,
      cancelled: false,
      completionVersion: 0,
    };
    ownerEntries.set(ownerKey, entry);
  }
  return entry;
}

export function evidenceOwnerKey(ownerType: string, ownerId: string): string {
  return ownerId ? `${ownerType}:${ownerId}` : "";
}

export function subscribeEvidenceUploads(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getOwnerUploadSnapshot(ownerKey: string): OwnerUploadSnapshot {
  if (!ownerKey) {
    return {
      ownerKey: "",
      uploadingCount: 0,
      lastError: null,
      cancelled: false,
      activeBatchGenerations: [],
      completionVersion: 0,
    };
  }
  const entry = ownerEntries.get(ownerKey);
  if (!entry) {
    return {
      ownerKey,
      uploadingCount: 0,
      lastError: null,
      cancelled: false,
      activeBatchGenerations: [],
      completionVersion: 0,
    };
  }
  return {
    ownerKey,
    uploadingCount: entry.activeBatches.size,
    lastError: entry.lastError,
    cancelled: entry.cancelled,
    activeBatchGenerations: [...entry.activeBatches.keys()],
    completionVersion: entry.completionVersion,
  };
}

/**
 * Starts a new upload batch for an owner, returning a unique generation ID and AbortController.
 * Preserved across navigation (A -> B -> A) so returning to A keeps submit blocked until the
 * batch completes or is explicitly cancelled.
 */
export function startEvidenceUploadBatch(
  ownerKey: string,
  fileCount: number,
): { generation: number; abortController: AbortController } {
  const generation = ++nextBatchGeneration;
  const abortController = new AbortController();
  const entry = getOrCreateEntry(ownerKey);
  entry.activeBatches.set(generation, { abortController, fileCount });
  entry.lastError = null;
  entry.cancelled = false;
  notifyListeners();
  return { generation, abortController };
}

/**
 * Records an upload error for a specific owner without disturbing other owners.
 */
export function setEvidenceUploadError(ownerKey: string, message: string | null): void {
  if (!ownerKey) return;
  const entry = getOrCreateEntry(ownerKey);
  entry.lastError = message;
  notifyListeners();
}

/**
 * Completes ONLY the specified (ownerKey, generation) batch.
 * An older batch finishing can never decrement or remove a newer batch's entry.
 */
export function finishEvidenceUploadBatch(ownerKey: string, generation: number): void {
  const entry = ownerEntries.get(ownerKey);
  if (!entry) return;
  if (entry.activeBatches.delete(generation)) {
    entry.completionVersion += 1;
    notifyListeners();
  }
}

/**
 * Explicitly cancels all in-flight batches for an owner and records visible cancellation state.
 */
export function cancelEvidenceUploadBatches(ownerKey: string, reason = "Загрузка файлов отменена пользователем."): number {
  const entry = ownerEntries.get(ownerKey);
  if (!entry || entry.activeBatches.size === 0) return 0;
  const count = entry.activeBatches.size;
  const batches = [...entry.activeBatches.values()];
  entry.activeBatches.clear();
  entry.cancelled = true;
  entry.lastError = reason;
  for (const batch of batches) {
    batch.abortController.abort();
  }
  notifyListeners();
  return count;
}

/**
 * Clears visible error/cancellation banners for an owner without cancelling active batches.
 */
export function clearEvidenceUploadError(ownerKey: string): void {
  const entry = ownerEntries.get(ownerKey);
  if (!entry) return;
  if (entry.lastError !== null || entry.cancelled) {
    entry.lastError = null;
    entry.cancelled = false;
    notifyListeners();
  }
}

/** Test helper to reset store state between unit tests. */
export function resetEvidenceUploadStore(): void {
  for (const entry of ownerEntries.values()) {
    for (const batch of entry.activeBatches.values()) {
      batch.abortController.abort();
    }
  }
  ownerEntries.clear();
  inFlightQueuedUploads.clear();
  confirmedQueuedUploads.clear();
  notifyListeners();
}

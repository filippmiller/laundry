/**
 * The offline queue for photo evidence.
 *
 * The courier photographs a garment in a stairwell, where there is no network. The scans of the
 * route were already queued offline (`apps/web/src/offline.ts`), but a photo used to be lost: the
 * uploader only knew how to talk to the server. A queued photo keeps the bytes in IndexedDB and
 * uploads them as soon as the connection is back, so the intake proof survives the walk home.
 */

const DB_NAME = "laundry_evidence_queue";
const STORE = "evidence";
const DB_VERSION = 2;
export const LEGACY_QUARANTINE_ACTOR_KEY = "__legacy_quarantine__";

let activeActorKey: string | undefined;
const activeUploadControllers = new Set<AbortController>();
const activeActorListeners = new Set<() => void>();

export function subscribeActiveEvidenceActorKey(listener: () => void): () => void {
  activeActorListeners.add(listener);
  return () => {
    activeActorListeners.delete(listener);
  };
}

export function registerEvidenceUploadAbort(controller: AbortController): () => void {
  if (controller.signal.aborted) {
    return () => {};
  }
  activeUploadControllers.add(controller);
  return () => {
    activeUploadControllers.delete(controller);
  };
}

export function abortActiveEvidenceUploads(): void {
  const controllers = [...activeUploadControllers];
  activeUploadControllers.clear();
  for (const controller of controllers) {
    if (!controller.signal.aborted) {
      controller.abort();
    }
  }
}

export function setActiveEvidenceActorKey(actorKey: string | undefined): void {
  const nextActorKey = actorKey?.trim() ? actorKey.trim() : undefined;
  const changed = activeActorKey !== nextActorKey;
  if (activeActorKey !== undefined && changed) {
    abortActiveEvidenceUploads();
  }
  activeActorKey = nextActorKey;
  if (changed) {
    for (const listener of [...activeActorListeners]) {
      listener();
    }
  }
}

export function getActiveEvidenceActorKey(): string | undefined {
  return activeActorKey;
}

export type QueuedEvidence = {
  /** Client-side id; the key of the record. */
  id: string;
  /** Actor attribution (`${organizationId}:${userId}`) so shared devices isolate queues. */
  actorKey?: string;
  ownerType: string;
  ownerId: string;
  purpose: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  /** The bytes themselves. */
  blob: Blob;
  /** Raw byte buffer persisted in IndexedDB (WebKit rejects File/Blob in IDB structured clone). */
  bytes?: ArrayBuffer;
  createdAt: string;
  attempts: number;
  lastError?: string | null;
  /** When the last attempt to send the photo failed; absent while no attempt failed yet. */
  lastAttemptAt?: string | null;
  /** Stable keys reused across retries so aborted/retried uploads never duplicate server assets. */
  objectKey?: string;
  registerKey?: string;
  uploadKey?: string;
};

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      const tx = request.transaction;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: "id" });
        store.createIndex("actorKey", "actorKey", { unique: false });
        return;
      }
      if (tx) {
        const store = tx.objectStore(STORE);
        if (!store.indexNames.contains("actorKey")) {
          store.createIndex("actorKey", "actorKey", { unique: false });
        }
        // Quarantine unattributed legacy v1 records on upgrade so they are preserved for
        // recovery while completely isolated from every active user.
        const cursorReq = store.openCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor) return;
          const value = cursor.value as Partial<QueuedEvidence> | undefined;
          if (value && !value.actorKey?.trim()) {
            cursor.update({
              ...value,
              actorKey: LEGACY_QUARANTINE_ACTOR_KEY,
            });
          }
          cursor.continue();
        };
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("EVIDENCE_QUEUE_BLOCKED"));
  });
}

function newId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/** Is the browser able to keep a queue at all? Private modes may refuse IndexedDB. */
export function evidenceQueueAvailable(): boolean {
  return typeof indexedDB !== "undefined";
}

type StoredQueuedEvidence = Omit<QueuedEvidence, "blob" | "bytes"> & {
  blob?: Blob;
  bytes?: ArrayBuffer | Uint8Array;
};

function hydrateQueuedEvidence(row: StoredQueuedEvidence): QueuedEvidence {
  if (row.blob instanceof Blob) {
    return row as QueuedEvidence;
  }
  const type = row.mimeType || "application/octet-stream";
  const blob = row.bytes instanceof ArrayBuffer
    ? new Blob([row.bytes], { type })
    : row.bytes instanceof Uint8Array
      ? new Blob([new Uint8Array(row.bytes)], { type })
      : new Blob([], { type });
  const normalizedBytes = row.bytes instanceof ArrayBuffer
    ? row.bytes
    : row.bytes instanceof Uint8Array
      ? new Uint8Array(row.bytes).buffer
      : undefined;
  return {
    ...row,
    bytes: normalizedBytes,
    blob,
  };
}

export async function enqueueEvidence(
  entry: Omit<QueuedEvidence, "id" | "createdAt" | "attempts">,
  actorKey?: string,
): Promise<QueuedEvidence> {
  const resolvedActorKey = (actorKey ?? entry.actorKey ?? activeActorKey)?.trim() || undefined;
  if (!resolvedActorKey) {
    throw new Error("Cannot enqueue offline evidence without an active actorKey");
  }
  const bytes = entry.bytes ?? await entry.blob.arrayBuffer();
  const id = newId();
  const createdAt = new Date().toISOString();
  const storedRecord: StoredQueuedEvidence = {
    ...entry,
    actorKey: resolvedActorKey,
    id,
    createdAt,
    attempts: 0,
    bytes,
  };
  delete storedRecord.blob;
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).put(storedRecord);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
  return {
    ...entry,
    actorKey: resolvedActorKey,
    id,
    createdAt,
    attempts: 0,
    bytes,
  };
}

export async function listQueuedEvidence(
  ownerType?: string,
  ownerId?: string,
  actorKey?: string,
  options?: { includeAll?: boolean },
): Promise<QueuedEvidence[]> {
  if (!evidenceQueueAvailable()) return [];
  const resolvedActorKey = actorKey?.trim() ? actorKey.trim() : undefined;
  if (resolvedActorKey === undefined && !options?.includeAll) {
    return [];
  }
  const db = await openDb();
  let rows: StoredQueuedEvidence[] = [];
  try {
    rows = await new Promise<StoredQueuedEvidence[]>((resolve, reject) => {
      const tx = db.transaction(STORE, "readonly");
      const store = tx.objectStore(STORE);
      const request =
        resolvedActorKey !== undefined && !options?.includeAll
          ? store.index("actorKey").getAll(IDBKeyRange.only(resolvedActorKey))
          : store.getAll();
      request.onsuccess = () => resolve((request.result as StoredQueuedEvidence[]) ?? []);
      request.onerror = () => reject(request.error);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
  return rows
    .filter(row => (ownerType ? row.ownerType === ownerType : true))
    .filter(row => (ownerId ? row.ownerId === ownerId : true))
    .filter(row => (resolvedActorKey !== undefined ? row.actorKey === resolvedActorKey : true))
    .map(hydrateQueuedEvidence)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export const queuedEvidence = listQueuedEvidence;

export async function removeQueuedEvidence(ids: string[]): Promise<void> {
  if (!ids.length || !evidenceQueueAvailable()) return;
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      for (const id of ids) tx.objectStore(STORE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export async function markEvidenceAttempt(id: string, error: string | null): Promise<void> {
  if (!evidenceQueueAvailable()) return;
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      const request = store.get(id);
      request.onsuccess = () => {
        const record = request.result as QueuedEvidence | undefined;
        if (record) {
          // The moment of the attempt is kept next to the reason: the courier has to see that the
          // photo failed recently, not that it failed once in an unknown past.
          store.put({
            ...record,
            attempts: record.attempts + 1,
            lastError: error,
            lastAttemptAt: new Date().toISOString(),
          });
        }
      };
      request.onerror = () => reject(request.error);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

/** Lists quarantined pre-upgrade (v1) records, optionally filtered by owner and purpose. */
export async function listLegacyQuarantinedEvidence(
  ownerType?: string,
  ownerId?: string,
  purpose?: string,
): Promise<QueuedEvidence[]> {
  if (!evidenceQueueAvailable()) return [];
  const db = await openDb();
  let rows: StoredQueuedEvidence[] = [];
  try {
    rows = await new Promise<StoredQueuedEvidence[]>((resolve, reject) => {
      const tx = db.transaction(STORE, "readonly");
      const request = tx
        .objectStore(STORE)
        .index("actorKey")
        .getAll(IDBKeyRange.only(LEGACY_QUARANTINE_ACTOR_KEY));
      request.onsuccess = () => resolve((request.result as StoredQueuedEvidence[]) ?? []);
      request.onerror = () => reject(request.error);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
  return rows
    .filter(row => (ownerType ? row.ownerType === ownerType : true))
    .filter(row => (ownerId ? row.ownerId === ownerId : true))
    .filter(row => (!purpose || row.purpose === purpose))
    .map(hydrateQueuedEvidence)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Reassigns quarantined pre-upgrade (v1) records for a given owner (and optional purpose) to the current actor. */
export async function claimLegacyQuarantinedEvidence(
  ownerType: "order" | "claim" | "custody_event",
  ownerId: string,
  targetActorKey: string,
  purpose?: string,
): Promise<number> {
  const resolvedActorKey = targetActorKey.trim();
  if (!evidenceQueueAvailable() || !resolvedActorKey) return 0;
  const db = await openDb();
  let claimed = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      const cursorReq = store.index("actorKey").openCursor(IDBKeyRange.only(LEGACY_QUARANTINE_ACTOR_KEY));
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) return;
        const value = cursor.value as QueuedEvidence | undefined;
        if (
          value
          && value.actorKey === LEGACY_QUARANTINE_ACTOR_KEY
          && value.ownerType === ownerType
          && value.ownerId === ownerId
          && (!purpose || value.purpose === purpose)
        ) {
          cursor.update({ ...value, actorKey: resolvedActorKey });
          claimed += 1;
        }
        cursor.continue();
      };
      cursorReq.onerror = () => reject(cursorReq.error);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
  return claimed;
}

/** Atomically deletes only still-quarantined pre-upgrade (v1) records for a given owner (and optional purpose). */
export async function discardLegacyQuarantinedEvidence(
  ownerType: "order" | "claim" | "custody_event",
  ownerId: string,
  purpose?: string,
): Promise<number> {
  if (!evidenceQueueAvailable()) return 0;
  const db = await openDb();
  let removed = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      const cursorReq = store.index("actorKey").openCursor(IDBKeyRange.only(LEGACY_QUARANTINE_ACTOR_KEY));
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) return;
        const value = cursor.value as QueuedEvidence | undefined;
        if (
          value
          && value.actorKey === LEGACY_QUARANTINE_ACTOR_KEY
          && value.ownerType === ownerType
          && value.ownerId === ownerId
          && (!purpose || value.purpose === purpose)
        ) {
          cursor.delete();
          removed += 1;
        }
        cursor.continue();
      };
      cursorReq.onerror = () => reject(cursorReq.error);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
  return removed;
}

/** Drops queued photos for a given actor (or all records when actorKey is omitted). */
export async function resetEvidenceQueue(actorKey?: string): Promise<void> {
  if (!evidenceQueueAvailable()) return;
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      if (!actorKey) {
        store.clear();
      } else {
        const cursorReq = store.openCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor) return;
          const value = cursor.value as QueuedEvidence | undefined;
          if (value?.actorKey === actorKey) {
            cursor.delete();
          }
          cursor.continue();
        };
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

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
  if (activeActorKey !== undefined && activeActorKey !== nextActorKey) {
    abortActiveEvidenceUploads();
  }
  activeActorKey = nextActorKey;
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

export async function enqueueEvidence(
  entry: Omit<QueuedEvidence, "id" | "createdAt" | "attempts">,
  actorKey?: string,
): Promise<QueuedEvidence> {
  const resolvedActorKey = actorKey ?? entry.actorKey ?? activeActorKey;
  const record: QueuedEvidence = {
    ...entry,
    ...(resolvedActorKey ? { actorKey: resolvedActorKey } : {}),
    id: newId(),
    createdAt: new Date().toISOString(),
    attempts: 0,
  };
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
  return record;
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
  let rows: QueuedEvidence[] = [];
  try {
    rows = await new Promise<QueuedEvidence[]>((resolve, reject) => {
      const tx = db.transaction(STORE, "readonly");
      const request = tx.objectStore(STORE).getAll();
      request.onsuccess = () => resolve((request.result as QueuedEvidence[]) ?? []);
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

/** Reassigns quarantined pre-upgrade (v1) records for a given owner to the current actor. */
export async function claimLegacyQuarantinedEvidence(
  ownerType: "order" | "claim" | "custody_event",
  ownerId: string,
  targetActorKey: string,
): Promise<number> {
  if (!evidenceQueueAvailable() || !targetActorKey) return 0;
  const db = await openDb();
  let claimed = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      const cursorReq = store.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) return;
        const value = cursor.value as QueuedEvidence | undefined;
        if (
          value
          && value.actorKey === LEGACY_QUARANTINE_ACTOR_KEY
          && value.ownerType === ownerType
          && value.ownerId === ownerId
        ) {
          cursor.update({ ...value, actorKey: targetActorKey });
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

/** Atomically deletes only still-quarantined pre-upgrade (v1) records for a given owner. */
export async function discardLegacyQuarantinedEvidence(
  ownerType: "order" | "claim" | "custody_event",
  ownerId: string,
): Promise<number> {
  if (!evidenceQueueAvailable()) return 0;
  const db = await openDb();
  let removed = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      const cursorReq = store.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) return;
        const value = cursor.value as QueuedEvidence | undefined;
        if (
          value
          && value.actorKey === LEGACY_QUARANTINE_ACTOR_KEY
          && value.ownerType === ownerType
          && value.ownerId === ownerId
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

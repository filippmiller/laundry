import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { AlertTriangle, Camera, FileCheck2, RefreshCw, Trash2, Upload, X } from "lucide-react";
import { ApiError, api, dt } from "../api";
import { getActiveSessionIdentity, getSessionGeneration } from "../lib/session-lifecycle";
import { validateEvidenceRegisterAck, validateEvidenceUploadAck } from "./evidence-ack";
import { EVIDENCE_PURPOSE_LABELS, formatError, stateLabel } from "../labels";
import { Badge, type BadgeTone, Button, Card, CardBody, CardHeader } from "./ui";
import {
  cancelEvidenceUploadBatches,
  clearEvidenceUploadError,
  evidenceOwnerKey,
  finishEvidenceUploadBatch,
  getOwnerUploadSnapshot,
  isQueuedEvidenceConfirmed,
  markQueuedEvidenceConfirmed,
  releaseQueuedEvidenceUpload,
  setEvidenceUploadError,
  startEvidenceUploadBatch,
  subscribeEvidenceUploads,
  tryClaimQueuedEvidenceUpload,
} from "./evidence-upload-store";
import {
  discardLegacyQuarantinedEvidence,
  enqueueEvidence,
  evidenceQueueAvailable,
  getActiveEvidenceActorKey,
  listLegacyQuarantinedEvidence,
  listQueuedEvidence,
  markEvidenceAttempt,
  registerEvidenceUploadAbort,
  removeQueuedEvidence,
  subscribeActiveEvidenceActorKey,
  type LegacyQuarantinedEvidenceSummary,
  type QueuedEvidence,
} from "./evidence-offline-queue";
import {
  deriveEvidenceQueueRows,
  describeQueueError,
  evidencePendingIds,
  evidenceRemovableIds,
  evidenceRetryIds,
  forgetSentPhotos,
  recordSentPhotos,
  sentPhotosFor,
  type EvidenceQueueRow,
  type OwnerScopedPhotos,
} from "./evidence-queue-state";

export type EvidenceOwnerType = "order" | "claim" | "custody_event";
export type EvidencePurpose = "intake_condition" | "delivery_proof" | "claim_evidence" | "qc";

export type EvidenceUploadState = {
  ownerId: string;
  uploadedIds: string[];
  uploadingCount: number;
  hasError: boolean;
};

export type EvidenceUploaderProps = {
  ownerType: EvidenceOwnerType;
  ownerId: string;
  purpose: EvidencePurpose;
  actorKey?: string;
  title?: string;
  refreshKey?: number;
  notify: (n: { kind: "ok" | "error"; text: string } | null) => void;
  onUploadedIdsChange?: (ids: string[]) => void;
  onUploadStateChange?: (state: EvidenceUploadState) => void;
};

type EvidenceAssetItem = {
  id: string;
  sha256: string;
  purpose: string;
  mimeType: string;
  sizeBytes: number;
  status: string;
  createdAt?: string;
};

const ALLOWED_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/pdf",
] as const;

const ALLOWED_MIME_SET = new Set<string>(ALLOWED_MIME_TYPES);
const MAX_EVIDENCE_BYTES = 15 * 1024 * 1024;

const EVIDENCE_STATUS_LABELS: Record<string, string> = {
  pending_upload: "Ожидает загрузки",
  verified: "Проверено",
  retained: "Сохранено",
  legal_hold: "Юр. удержание",
  quarantined: "Карантин",
  expired: "Истекло",
};

const EVIDENCE_STATUS_TONES: Record<string, BadgeTone> = {
  pending_upload: "warn",
  verified: "ok",
  retained: "info",
  legal_hold: "warn",
  quarantined: "danger",
  expired: "neutral",
};

/** How long a photo the server accepted stays on screen before it leaves the queue for good. */
const SENT_VISIBLE_MS = 5000;

/** The photos that wait for the network, with the state each of them is in. */
type EvidenceQueueView = {
  ownerKey: string;
  /** The records that still wait in IndexedDB. */
  items: QueuedEvidence[];
  /** The records whose upload is running right now. */
  inFlightIds: string[];
  /**
   * The records the server accepted a moment ago; they leave the queue right after.
   *
   * They are kept per owner: the courier may open the next order while the upload of the
   * previous one is still running, and the row that says "sent" belongs to the order the photo
   * was attached to — not to the one that happens to be open when the answer arrives.
   */
  sentByOwner: OwnerScopedPhotos<QueuedEvidence>;
};

const EMPTY_QUEUE_VIEW: EvidenceQueueView = {
  ownerKey: "",
  items: [],
  inFlightIds: [],
  sentByOwner: {},
};

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

/**
 * Did the request fail because the network is gone (rather than because the server said no)?
 * Only this kind of failure may send the file to the local queue; a rejected file has to be
 * reported as an error.
 */
function isNetworkFailure(err: unknown): boolean {
  if (err instanceof TypeError) return true; // fetch() rejects with TypeError on a network/protocol error.
  if (err instanceof DOMException && err.name === "NetworkError") return true;
  const message = err instanceof Error ? err.message.toLowerCase() : "";
  return message.includes("network") || message.includes("failed to fetch") || message.includes("offline");
}

/**
 * Statuses that mean "the server refused this particular file": the next photo of the queue
 * still has to go. Anything else says nothing about the next file — no network, an unwell
 * server, a timeout — so the rest of the queue waits for the next attempt instead of piling up
 * failures.
 */
const PER_FILE_REJECTION_STATUSES = new Set([400, 413, 415, 422]);

function isPerFileRejection(err: unknown): boolean {
  return err instanceof ApiError && PER_FILE_REJECTION_STATUSES.has(err.status);
}

function normalizeEvidenceList(raw: unknown): EvidenceAssetItem[] {
  const rows = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as Record<string, unknown>).assets)
      ? ((raw as Record<string, unknown>).assets as unknown[])
      : [];

  return rows
    .filter((row): row is Record<string, unknown> => Boolean(row && typeof row === "object"))
    .map(row => ({
      id: String(row.id ?? row.evidenceId ?? ""),
      sha256: String(row.sha256 ?? ""),
      purpose: String(row.purpose ?? "other"),
      mimeType: String(row.mimeType ?? ""),
      sizeBytes: Number(row.sizeBytes ?? 0),
      status: String(row.status ?? "pending_upload"),
      createdAt: typeof row.createdAt === "string" ? row.createdAt : undefined,
    }))
    .filter(item => item.id.length > 0);
}

export type StableEvidenceUploadIdentity = {
  id: string;
  objectKey: string;
  registerKey: string;
  uploadKey: string;
};

function sanitizeEvidenceFileName(fileName: string): string {
  return (
    (fileName || "file")
      .replace(/[^a-zA-Z0-9._-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 80) || "file"
  );
}

/**
 * Allocates a logical upload identity and all three stable keys BEFORE the very first network
 * attempt so that an online->offline fallback or retry after response loss replays the exact
 * same server registration and upload idempotently without creating duplicate assets.
 */
export function createStableEvidenceUploadIdentity(
  ownerType: EvidenceOwnerType,
  ownerId: string,
  fileName: string,
): StableEvidenceUploadIdentity {
  const id =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const safeName = sanitizeEvidenceFileName(fileName);
  return {
    id,
    objectKey: `evidence/${ownerType}/${ownerId}/${id}-${safeName}`.slice(0, 300),
    registerKey: `ev-reg:${id}`,
    uploadKey: `ev-up:${id}`,
  };
}

function buildObjectKey(ownerType: EvidenceOwnerType, ownerId: string, fileName: string): string {
  const safeName = sanitizeEvidenceFileName(fileName);
  return `evidence/${ownerType}/${ownerId}/${Date.now()}-${safeName}`.slice(0, 300);
}

function buildStableQueuedObjectKey(
  row: Pick<QueuedEvidence, "id" | "ownerType" | "ownerId" | "fileName">,
): string {
  const safeName = sanitizeEvidenceFileName(row.fileName);
  return `evidence/${row.ownerType}/${row.ownerId}/queued-${row.id}-${safeName}`.slice(0, 300);
}

async function sha256BufferHex(buffer: ArrayBuffer): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(hash))
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

export function EvidenceUploader({
  ownerType,
  ownerId,
  purpose,
  actorKey: actorKeyProp,
  title = "Фото- и документ-доказательства",
  refreshKey = 0,
  notify,
  onUploadedIdsChange,
  onUploadStateChange,
}: EvidenceUploaderProps) {
  const inputId = useId();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const onUploadedIdsChangeRef = useRef(onUploadedIdsChange);
  const onUploadStateChangeRef = useRef(onUploadStateChange);

  const currentOwnerKey = evidenceOwnerKey(ownerType, ownerId);
  const currentActorKey = useCallback(
    () => actorKeyProp ?? getActiveEvidenceActorKey(),
    [actorKeyProp],
  );
  const captureSessionContext = useCallback(() => {
    const identity = getActiveSessionIdentity();
    return {
      actorKey: currentActorKey(),
      actorScope: identity?.actorScope ?? null,
      sessionId: identity?.sessionId ?? null,
      generation: getSessionGeneration(),
    };
  }, [currentActorKey]);
  const isSessionContextValid = useCallback(
    (ctx: {
      actorKey: string | undefined;
      actorScope: string | null;
      sessionId: string | null;
      generation: number;
    }) => {
      if (currentActorKey() !== ctx.actorKey) return false;
      if (getSessionGeneration() !== ctx.generation) return false;
      const now = getActiveSessionIdentity();
      return (now?.actorScope ?? null) === ctx.actorScope && (now?.sessionId ?? null) === ctx.sessionId;
    },
    [currentActorKey],
  );
  const activeOwnerRef = useRef({ ownerType, ownerId, ownerKey: currentOwnerKey });
  const requestGenRef = useRef(0);
  const selectingFilesRef = useRef(false);
  const inFlightFlushIdsRef = useRef(new Set<string>());
  const [selectingFiles, setSelectingFiles] = useState(false);

  const [assetsState, setAssetsState] = useState<{ ownerKey: string; items: EvidenceAssetItem[] }>({
    ownerKey: currentOwnerKey,
    items: [],
  });
  const [loadingState, setLoadingState] = useState<{ ownerKey: string; active: boolean }>({
    ownerKey: currentOwnerKey,
    active: false,
  });
  const [uploadSnapshot, setUploadSnapshot] = useState(() => getOwnerUploadSnapshot(currentOwnerKey));
  const lastCompletionVersionRef = useRef(uploadSnapshot.completionVersion);
  const [deletingState, setDeletingState] = useState<{ ownerKey: string; id: string | null }>({
    ownerKey: currentOwnerKey,
    id: null,
  });
  const [loadErrorState, setLoadErrorState] = useState<{
    ownerKey: string;
    loadError: string | null;
  }>({
    ownerKey: currentOwnerKey,
    loadError: null,
  });
  // Photos that waited for the network on this device.
  const [queueView, setQueueView] = useState<EvidenceQueueView>({
    ownerKey: currentOwnerKey,
    items: [],
    inFlightIds: [],
    sentByOwner: {},
  });

  useEffect(() => {
    const initial = getOwnerUploadSnapshot(currentOwnerKey);
    lastCompletionVersionRef.current = initial.completionVersion;
    setUploadSnapshot(initial);
    return subscribeEvidenceUploads(() => {
      setUploadSnapshot(getOwnerUploadSnapshot(currentOwnerKey));
    });
  }, [currentOwnerKey]);

  const assets = assetsState.ownerKey === currentOwnerKey ? assetsState.items : [];
  const loading = loadingState.ownerKey === currentOwnerKey ? loadingState.active : false;
  const uploadingCount = uploadSnapshot.ownerKey === currentOwnerKey ? uploadSnapshot.uploadingCount : 0;
  const uploading = uploadingCount > 0;
  const deletingId = deletingState.ownerKey === currentOwnerKey ? deletingState.id : null;
  const loadError = loadErrorState.ownerKey === currentOwnerKey ? loadErrorState.loadError : null;
  const uploadError = uploadSnapshot.ownerKey === currentOwnerKey ? uploadSnapshot.lastError : null;
  const hasError = Boolean(loadError || uploadError);

  // The queue belongs to one owner: while another one is open, nothing of it is shown.
  const queue = queueView.ownerKey === currentOwnerKey ? queueView : EMPTY_QUEUE_VIEW;
  const queuedCount = queue.items.length;

  useEffect(() => {
    onUploadedIdsChangeRef.current = onUploadedIdsChange;
  }, [onUploadedIdsChange]);

  useEffect(() => {
    onUploadStateChangeRef.current = onUploadStateChange;
  }, [onUploadStateChange]);

  const verifiedIds = useMemo(
    () => assets.filter(a => a.status === "verified").map(a => a.id),
    [assets],
  );

  useEffect(() => {
    onUploadedIdsChangeRef.current?.(verifiedIds);
  }, [ownerId, verifiedIds]);

  useEffect(() => {
    onUploadStateChangeRef.current?.({
      ownerId,
      uploadedIds: verifiedIds,
      uploadingCount,
      hasError,
    });
  }, [ownerId, verifiedIds, uploadingCount, hasError]);

  const loadAssets = useCallback(
    async (options?: { reportErrorToast?: boolean }) => {
      const targetOwnerKey = evidenceOwnerKey(ownerType, ownerId);
      const sessionCtx = captureSessionContext();
      const gen = ++requestGenRef.current;
      if (!ownerId) {
        setAssetsState({ ownerKey: targetOwnerKey, items: [] });
        setLoadErrorState({ ownerKey: targetOwnerKey, loadError: null });
        setLoadingState({ ownerKey: targetOwnerKey, active: false });
        return;
      }
      setLoadingState({ ownerKey: targetOwnerKey, active: true });
      setLoadErrorState({ ownerKey: targetOwnerKey, loadError: null });
      try {
        const res = await api<unknown>(`/evidence/${ownerType}/${ownerId}`, {
          actorScope: sessionCtx.actorScope,
          sessionId: sessionCtx.sessionId,
        });
        if (
          requestGenRef.current !== gen
          || activeOwnerRef.current.ownerKey !== targetOwnerKey
          || !isSessionContextValid(sessionCtx)
        ) {
          return;
        }
        setAssetsState({ ownerKey: targetOwnerKey, items: normalizeEvidenceList(res) });
      } catch (err) {
        if (
          requestGenRef.current !== gen
          || activeOwnerRef.current.ownerKey !== targetOwnerKey
          || !isSessionContextValid(sessionCtx)
        ) {
          return;
        }
        const message = formatError(err);
        setLoadErrorState({ ownerKey: targetOwnerKey, loadError: message });
        if (options?.reportErrorToast || !(err instanceof ApiError && err.status === 403)) {
          notify({ kind: "error", text: message });
        }
      } finally {
        if (
          requestGenRef.current === gen
          && activeOwnerRef.current.ownerKey === targetOwnerKey
          && isSessionContextValid(sessionCtx)
        ) {
          setLoadingState({ ownerKey: targetOwnerKey, active: false });
        }
      }
    },
    [ownerType, ownerId, notify, captureSessionContext, isSessionContextValid],
  );

  useEffect(() => {
    activeOwnerRef.current = { ownerType, ownerId, ownerKey: currentOwnerKey };
    requestGenRef.current += 1;
    setAssetsState({ ownerKey: currentOwnerKey, items: [] });
    setLoadErrorState({ ownerKey: currentOwnerKey, loadError: null });
    setDeletingState({ ownerKey: currentOwnerKey, id: null });
    setLoadingState({ ownerKey: currentOwnerKey, active: false });
  }, [ownerType, ownerId, currentOwnerKey]);

  useEffect(() => {
    void loadAssets();
  }, [loadAssets, refreshKey]);

  // When a background upload batch finishes for this owner (including after A -> B -> A remount),
  // automatically re-fetch assets so uploadedIds / onUploadStateChange reflect the newly verified files.
  useEffect(() => {
    if (
      currentOwnerKey
      && uploadSnapshot.ownerKey === currentOwnerKey
      && uploadSnapshot.completionVersion > lastCompletionVersionRef.current
    ) {
      lastCompletionVersionRef.current = uploadSnapshot.completionVersion;
      void loadAssets();
    }
  }, [currentOwnerKey, uploadSnapshot.ownerKey, uploadSnapshot.completionVersion, loadAssets]);

  const handleCancelUploads = () => {
    if (!currentOwnerKey) return;
    const cancelledCount = cancelEvidenceUploadBatches(currentOwnerKey);
    if (cancelledCount > 0) {
      notify({ kind: "error", text: "Загрузка файлов отменена." });
    }
  };

  /**
   * Registers the file on the server and uploads its bytes. The SHA-256 is computed from the
   * bytes themselves, so a queued photo is hashed the same way when it is finally sent.
   */
  const uploadEvidenceFile = useCallback(async (
    file: Blob,
    fileName: string,
    mimeType: string,
    sizeBytes: number,
    targetOwnerType: EvidenceOwnerType,
    targetOwnerId: string,
    signal: AbortSignal | undefined,
    targetSessionCtx: {
      actorKey: string | undefined;
      actorScope: string | null;
      sessionId: string | null;
      generation: number;
    },
    stableKeys?: { objectKey?: string; registerKey?: string; uploadKey?: string },
    purposeOverride?: string,
    preloadedBytes?: ArrayBuffer,
  ) => {
    const ensureUploadActive = () => {
      if (signal?.aborted || !isSessionContextValid(targetSessionCtx)) {
        throw new DOMException("Aborted", "AbortError");
      }
    };
    ensureUploadActive();
    const buffer = preloadedBytes ?? await file.arrayBuffer();
    ensureUploadActive();
    const sha256 = await sha256BufferHex(buffer);
    const objectKey = stableKeys?.objectKey ?? buildObjectKey(targetOwnerType, targetOwnerId, fileName);
    ensureUploadActive();
    const expectedActor = targetSessionCtx.actorKey ?? targetSessionCtx.actorScope ?? undefined;
    const actorHeaders = expectedActor ? { "X-Expected-Actor": expectedActor } : undefined;
    const regRes = await api<{ evidenceId?: string; id?: string; status?: string }>("/evidence", {
      method: "POST",
      signal,
      actorScope: targetSessionCtx.actorScope,
      sessionId: targetSessionCtx.sessionId,
      ...(actorHeaders ? { headers: actorHeaders } : {}),
      key: stableKeys?.registerKey,
      body: {
        ownerType: targetOwnerType,
        ownerId: targetOwnerId,
        objectKey,
        sha256,
        purpose: purposeOverride ?? purpose,
        mimeType,
        sizeBytes,
        ...(stableKeys?.registerKey ? { key: stableKeys.registerKey } : {}),
      },
    });
    const evidenceId = validateEvidenceRegisterAck(regRes);
    const contentBase64 = arrayBufferToBase64(buffer);
    ensureUploadActive();
    const uploadRes = await api<unknown>(`/evidence/${evidenceId}/upload`, {
      method: "POST",
      signal,
      actorScope: targetSessionCtx.actorScope,
      sessionId: targetSessionCtx.sessionId,
      ...(actorHeaders ? { headers: actorHeaders } : {}),
      key: stableKeys?.uploadKey,
      body: {
        contentBase64,
        mimeType,
        ...(stableKeys?.uploadKey ? { key: stableKeys.uploadKey } : {}),
      },
    });
    validateEvidenceUploadAck(uploadRes, evidenceId, sha256);
    return evidenceId;
  }, [purpose, isSessionContextValid]);

  /** Puts files into the on-device queue; returns queued count and any per-file failures. */
  const queueFiles = async (
    files: File[],
    targetOwnerType: EvidenceOwnerType,
    targetOwnerId: string,
    targetSessionCtx: {
      actorKey: string | undefined;
      actorScope: string | null;
      sessionId: string | null;
      generation: number;
    },
    preassigned?: Array<{ identity?: StableEvidenceUploadIdentity; bytes?: ArrayBuffer }>,
  ): Promise<{ queued: number; failed: Array<{ fileName: string; reason: string }> }> => {
    if (!evidenceQueueAvailable()) {
      return {
        queued: 0,
        failed: files.map(file => ({
          fileName: file.name,
          reason: "Локальная очередь IndexedDB недоступна в этом браузере.",
        })),
      };
    }
    let queued = 0;
    const failed: Array<{ fileName: string; reason: string }> = [];
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      if (!isSessionContextValid(targetSessionCtx)) {
        failed.push({ fileName: file.name, reason: "сессия пользователя изменилась" });
        continue;
      }
      if (!ALLOWED_MIME_SET.has(file.type)) {
        failed.push({ fileName: file.name, reason: "неподдерживаемый формат (допустимы JPEG, PNG, WebP, PDF)" });
        continue;
      }
      if (file.size <= 0) {
        failed.push({ fileName: file.name, reason: "файл пустой" });
        continue;
      }
      if (file.size > MAX_EVIDENCE_BYTES) {
        failed.push({ fileName: file.name, reason: "размер превышает 15 МБ" });
        continue;
      }
      try {
        const assigned = preassigned?.[i];
        const identity =
          assigned?.identity ?? createStableEvidenceUploadIdentity(targetOwnerType, targetOwnerId, file.name);
        await enqueueEvidence({
          id: identity.id,
          ...(targetSessionCtx.actorKey ? { actorKey: targetSessionCtx.actorKey } : {}),
          ownerType: targetOwnerType,
          ownerId: targetOwnerId,
          purpose,
          fileName: file.name,
          mimeType: file.type,
          sizeBytes: file.size,
          blob: file,
          ...(assigned?.bytes ? { bytes: assigned.bytes } : {}),
          objectKey: identity.objectKey,
          registerKey: identity.registerKey,
          uploadKey: identity.uploadKey,
        }, targetSessionCtx.actorKey);
        queued += 1;
      } catch (err) {
        failed.push({ fileName: file.name, reason: formatError(err) });
      }
    }
    return { queued, failed };
  };

  /**
   * Reads the on-device queue, so every photo of it can be shown with its own state instead of
   * a single number.
   */
  const [legacyQuarantinedItems, setLegacyQuarantinedItems] = useState<LegacyQuarantinedEvidenceSummary[]>([]);

  const refreshQueue = useCallback(async () => {
    const targetOwnerKey = currentOwnerKey;
    const sessionCtx = captureSessionContext();
    const targetActorKey = sessionCtx.actorKey;
    if (!evidenceQueueAvailable() || !ownerType || !ownerId) {
      setQueueView(prev => ({ ...prev, ownerKey: targetOwnerKey, items: [] }));
      setLegacyQuarantinedItems([]);
      return;
    }
    try {
      const [rows, legacyRows] = await Promise.all([
        listQueuedEvidence(ownerType, ownerId, targetActorKey),
        targetActorKey
          ? listLegacyQuarantinedEvidence(ownerType, ownerId, purpose)
          : Promise.resolve([]),
      ]);
      // The courier may have opened another order or logged out while the queue was read.
      if (activeOwnerRef.current.ownerKey !== targetOwnerKey || !isSessionContextValid(sessionCtx)) return;
      const staleConfirmedIds = rows
        .filter(row => isQueuedEvidenceConfirmed(targetActorKey, row.id))
        .map(row => row.id);
      if (staleConfirmedIds.length > 0) {
        void removeQueuedEvidence(staleConfirmedIds).catch(() => undefined);
      }
      const visibleRows = staleConfirmedIds.length > 0
        ? rows.filter(row => !isQueuedEvidenceConfirmed(targetActorKey, row.id))
        : rows;
      setQueueView(prev => ({ ...prev, ownerKey: targetOwnerKey, items: visibleRows }));
      setLegacyQuarantinedItems(legacyRows);
    } catch {
      if (activeOwnerRef.current.ownerKey !== targetOwnerKey || !isSessionContextValid(sessionCtx)) return;
      setQueueView(prev => ({ ...prev, ownerKey: targetOwnerKey, items: [] }));
      setLegacyQuarantinedItems([]);
    }
  }, [ownerType, ownerId, purpose, currentOwnerKey, captureSessionContext, isSessionContextValid]);

  const handleDiscardLegacyQuarantined = useCallback(async () => {
    if (!ownerType || !ownerId) return;
    try {
      await discardLegacyQuarantinedEvidence(ownerType, ownerId, purpose);
      await refreshQueue();
    } catch (err) {
      notify({ kind: "error", text: formatError(err) });
    }
  }, [ownerType, ownerId, purpose, refreshQueue, notify]);

  /**
   * Keeps the accepted photos on screen for a moment, so the courier sees them leave the queue.
   *
   * The owner is part of the call on purpose: the upload of the previous order may finish after
   * the courier opened the next one, and its row belongs to the previous order. Writing it into
   * a shared list would show "Отправлено" under an order the photo was never attached to.
   */
  const markQueueSent = useCallback((ownerKey: string, items: QueuedEvidence[]) => {
    if (!items.length) return;
    const ids = new Set(items.map(item => item.id));
    setQueueView(prev => ({
      ...prev,
      sentByOwner: recordSentPhotos(prev.sentByOwner, ownerKey, items),
    }));
    if (typeof window === "undefined") return;
    window.setTimeout(() => {
      setQueueView(prev => ({
        ...prev,
        sentByOwner: forgetSentPhotos(prev.sentByOwner, ownerKey, ids),
      }));
    }, SENT_VISIBLE_MS);
  }, []);

  /** Sends everything that waited in the queue as soon as the network is back. */
  const flushQueuedEvidence = useCallback(async () => {
    if (!evidenceQueueAvailable() || !ownerType || !ownerId) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    // The owner and session are captured before the first await: the courier may open another order
    // or log out while an upload runs, so results never leak into a new session.
    const flushOwnerKey = evidenceOwnerKey(ownerType, ownerId);
    const sessionCtx = captureSessionContext();
    const flushActorKey = sessionCtx.actorKey;
    const isSameActor = () => isSessionContextValid(sessionCtx);
    const abortController = new AbortController();
    const unregisterAbort = registerEvidenceUploadAbort(abortController);
    const isStopped = () => abortController.signal.aborted || !isSameActor();
    const uploaded: QueuedEvidence[] = [];
    try {
      let rows: QueuedEvidence[] = [];
      try {
        rows = await listQueuedEvidence(ownerType, ownerId, flushActorKey);
      } catch {
        return;
      }
      if (isStopped()) return;
      if (!rows.length) {
        await refreshQueue();
        return;
      }
      const pending = new Set(evidencePendingIds(rows));
      const failed: QueuedEvidence[] = [];
      for (const row of rows) {
        if (isStopped()) break;
        if (isQueuedEvidenceConfirmed(flushActorKey, row.id)) {
          // Server already confirmed this row in this session; retry local IDB cleanup independently.
          await removeQueuedEvidence([row.id]).catch(() => undefined);
          continue;
        }
        if (!pending.has(row.id)) continue;
        if (row.actorKey && flushActorKey && row.actorKey !== flushActorKey) continue;
        if (inFlightFlushIdsRef.current.has(row.id)) continue;
        if (!tryClaimQueuedEvidenceUpload(flushActorKey, row.id)) continue;
        inFlightFlushIdsRef.current.add(row.id);
        let rowUploaded = false;
        setQueueView(prev => ({
          ...prev,
          inFlightIds: prev.inFlightIds.includes(row.id) ? prev.inFlightIds : [...prev.inFlightIds, row.id],
        }));
        try {
          await uploadEvidenceFile(
            row.blob,
            row.fileName,
            row.mimeType,
            row.sizeBytes,
            row.ownerType as EvidenceOwnerType,
            row.ownerId,
            abortController.signal,
            sessionCtx,
            {
              objectKey: row.objectKey ?? buildStableQueuedObjectKey(row),
              registerKey: row.registerKey ?? `ev-reg:${row.id}`,
              uploadKey: row.uploadKey ?? `ev-up:${row.id}`,
            },
            row.purpose,
          );
          rowUploaded = true;
          markQueuedEvidenceConfirmed(flushActorKey, row.id);
          uploaded.push(row);
          // Remove each server-confirmed row immediately in its own try/catch so an IndexedDB
          // deletion error never downgrades a confirmed upload into a failed retry.
          try {
            await removeQueuedEvidence([row.id]);
          } catch {
            // Kept marked as confirmed for this session in module store; idempotent keys protect reload.
          }
        } catch (err) {
          if (isStopped() || (err instanceof DOMException && err.name === "AbortError")) break;
          const message = describeQueueError(formatError(err)) ?? "Причина ошибки неизвестна.";
          await markEvidenceAttempt(row.id, message).catch(() => undefined);
          failed.push(row);
          // The connection or the server is gone: the rest of the queue waits for the next attempt.
          if (!isPerFileRejection(err)) break;
          // The server refused this file alone, so the next photo still has to go.
        } finally {
          if (!rowUploaded) {
            inFlightFlushIdsRef.current.delete(row.id);
            releaseQueuedEvidenceUpload(flushActorKey, row.id);
          }
          if (isSameActor()) {
            setQueueView(prev => ({ ...prev, inFlightIds: prev.inFlightIds.filter(id => id !== row.id) }));
          }
        }
      }
      if (isStopped()) return;
      if (uploaded.length) {
        markQueueSent(flushOwnerKey, uploaded);
        await refreshQueue();
        if (isStopped()) return;
        await loadAssets({ reportErrorToast: true }).catch(() => undefined);
        if (isStopped()) return;
        notify({
          kind: "ok",
          text: `Отправлено файлов из очереди: ${uploaded.length}.`,
        });
      } else {
        await refreshQueue();
      }
      if (isStopped()) return;
      if (failed.length) {
        notify({
          kind: "error",
          text: `Не отправлено файлов: ${failed.length}. Причина — в очереди.`,
        });
      }
    } finally {
      for (const row of uploaded) {
        inFlightFlushIdsRef.current.delete(row.id);
      }
      unregisterAbort();
    }
  }, [ownerType, ownerId, captureSessionContext, isSessionContextValid, refreshQueue, loadAssets, notify, uploadEvidenceFile, markQueueSent]);

  useEffect(() => {
    void refreshQueue();
  }, [refreshQueue]);

  useEffect(() => {
    return subscribeActiveEvidenceActorKey(() => {
      setQueueView({
        ownerKey: currentOwnerKey,
        items: [],
        inFlightIds: [],
        sentByOwner: {},
      });
      setLegacyQuarantinedItems([]);
      void refreshQueue();
    });
  }, [currentOwnerKey, refreshQueue]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleOnline = () => void flushQueuedEvidence();
    window.addEventListener("online", handleOnline);
    return () => window.removeEventListener("online", handleOnline);
  }, [flushQueuedEvidence]);

  /** One row per queued photo: the state it is in and what may be done with it. */
  const queueRows = useMemo(() => {
    const actorKey = currentActorKey();
    const byId = new Map<string, QueuedEvidence>();
    const confirmedIds = new Set<string>();
    for (const item of queue.items) {
      byId.set(item.id, item);
      if (isQueuedEvidenceConfirmed(actorKey, item.id)) {
        confirmedIds.add(item.id);
      }
    }
    // The accepted photos are read per owner: the row of the previous order must not show up
    // under the order that is open now.
    const sentItems = sentPhotosFor(queueView.sentByOwner, currentOwnerKey);
    for (const item of sentItems) {
      byId.set(item.id, item);
      confirmedIds.add(item.id);
    }
    return deriveEvidenceQueueRows(
      [...byId.values()],
      queue.inFlightIds,
      [...confirmedIds],
    );
  }, [queue.items, queue.inFlightIds, queueView.sentByOwner, currentOwnerKey, currentActorKey]);

  /** Sends one photo of the queue again and tells the courier what came of it. */
  const retryQueuedEvidence = async (row: EvidenceQueueRow) => {
    if (inFlightFlushIdsRef.current.has(row.id)) return;
    const record = queue.items.find(item => item.id === row.id);
    if (!record) return;
    const targetOwnerKey = currentOwnerKey;
    const sessionCtx = captureSessionContext();
    const targetActorKey = sessionCtx.actorKey;
    if (record.actorKey && targetActorKey && record.actorKey !== targetActorKey) return;
    if (isQueuedEvidenceConfirmed(targetActorKey, row.id)) {
      // Server already confirmed this row, only local IndexedDB cleanup failed previously:
      // retry local removal independently without re-uploading (even when attempts === 0).
      await removeQueuedEvidence([record.id]).catch(() => undefined);
      await refreshQueue();
      return;
    }
    if (!evidenceRetryIds(queue.items).includes(row.id)) return;
    if (!tryClaimQueuedEvidenceUpload(targetActorKey, row.id)) return;
    inFlightFlushIdsRef.current.add(row.id);
    const isSameActor = () => isSessionContextValid(sessionCtx);
    const abortController = new AbortController();
    const unregisterAbort = registerEvidenceUploadAbort(abortController);
    const isStopped = () => abortController.signal.aborted || !isSameActor();
    let rowUploaded = false;
    setQueueView(prev => ({
      ...prev,
      inFlightIds: prev.inFlightIds.includes(row.id) ? prev.inFlightIds : [...prev.inFlightIds, row.id],
    }));
    try {
      await uploadEvidenceFile(
        record.blob,
        record.fileName,
        record.mimeType,
        record.sizeBytes,
        record.ownerType as EvidenceOwnerType,
        record.ownerId,
        abortController.signal,
        sessionCtx,
        {
          objectKey: record.objectKey ?? buildStableQueuedObjectKey(record),
          registerKey: record.registerKey ?? `ev-reg:${record.id}`,
          uploadKey: record.uploadKey ?? `ev-up:${record.id}`,
        },
        record.purpose,
      );
      rowUploaded = true;
      markQueuedEvidenceConfirmed(targetActorKey, record.id);
      try {
        await removeQueuedEvidence([record.id]);
      } catch {
        // Already confirmed on server; keep marked confirmed without failing retry.
      }
      if (isStopped()) return;
      markQueueSent(targetOwnerKey, [record]);
      await refreshQueue();
      if (isStopped()) return;
      await loadAssets({ reportErrorToast: true }).catch(() => undefined);
      if (isStopped() || activeOwnerRef.current.ownerKey !== targetOwnerKey) return;
      notify({ kind: "ok", text: `Файл «${record.fileName}» отправлен.` });
    } catch (err) {
      if (isStopped() || (err instanceof DOMException && err.name === "AbortError")) return;
      const message = describeQueueError(formatError(err)) ?? "Причина ошибки неизвестна.";
      await markEvidenceAttempt(record.id, message).catch(() => undefined);
      await refreshQueue();
      if (isStopped() || activeOwnerRef.current.ownerKey !== targetOwnerKey) return;
      notify({ kind: "error", text: `Не удалось отправить «${record.fileName}»: ${message}` });
    } finally {
      inFlightFlushIdsRef.current.delete(row.id);
      if (!rowUploaded) {
        releaseQueuedEvidenceUpload(targetActorKey, row.id);
      }
      unregisterAbort();
      if (isSameActor()) {
        setQueueView(prev => ({ ...prev, inFlightIds: prev.inFlightIds.filter(id => id !== row.id) }));
      }
    }
  };

  /** Drops a photo that will never be sent, so it does not hold the queue hostage. */
  const removeFromQueue = async (row: EvidenceQueueRow) => {
    if (!evidenceRemovableIds(queue.items).includes(row.id)) return;
    const targetOwnerKey = currentOwnerKey;
    try {
      await removeQueuedEvidence([row.id]);
      setQueueView(prev => ({
        ...prev,
        sentByOwner: forgetSentPhotos(prev.sentByOwner, targetOwnerKey, [row.id]),
      }));
      await refreshQueue();
      if (activeOwnerRef.current.ownerKey !== targetOwnerKey) return;
      notify({ kind: "ok", text: `Файл «${row.fileName}» удалён из очереди.` });
    } catch (err) {
      if (activeOwnerRef.current.ownerKey !== targetOwnerKey) return;
      notify({ kind: "error", text: `Не удалось удалить «${row.fileName}»: ${formatError(err)}` });
    }
  };

  const handleFilesSelected = async (event: React.ChangeEvent<HTMLInputElement>) => {
    if (selectingFilesRef.current) return;
    const inputEl = event.currentTarget;
    const fileList = inputEl.files;
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList);
    selectingFilesRef.current = true;
    setSelectingFiles(true);
    let shouldClearInput = true;

    try {
      if (!ownerId) {
        notify({ kind: "error", text: "Не выбран объект для привязки доказательства." });
        return;
      }

      if (typeof crypto === "undefined" || !crypto.subtle || typeof crypto.subtle.digest !== "function") {
        notify({
          kind: "error",
          text: "Браузер не поддерживает Web Crypto API (crypto.subtle) для расчёта SHA-256. Откройте приложение по HTTPS или на localhost.",
        });
        return;
      }

      const targetOwnerType = ownerType;
      const targetOwnerId = ownerId;
      const targetOwnerKey = evidenceOwnerKey(targetOwnerType, targetOwnerId);
      const sessionCtx = captureSessionContext();
      const isSameOwner = () =>
        activeOwnerRef.current.ownerKey === targetOwnerKey && isSessionContextValid(sessionCtx);

      // No network in the stairwell: the photo is kept on the device and uploaded when the
      // connection returns, instead of being lost with the page.
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        const { queued, failed } = await queueFiles(files, targetOwnerType, targetOwnerId, sessionCtx);
        if (failed.length > 0) {
          shouldClearInput = false;
          if (isSameOwner()) {
            const failedSummary = failed.map(item => `«${item.fileName}» (${item.reason})`).join(", ");
            notify({
              kind: "error",
              text:
                queued > 0
                  ? `В очередь сохранено файлов: ${queued}. Не удалось сохранить ${failed.length}: ${failedSummary}.`
                  : `Не удалось сохранить в офлайн-очередь (${failed.length}): ${failedSummary}.`,
            });
            if (queued > 0) {
              await refreshQueue();
            }
          }
        } else if (queued > 0 && isSameOwner()) {
          notify({
            kind: "ok",
            text: `Сети нет: файлов сохранено в очереди — ${queued}. Они уйдут автоматически, когда связь появится.`,
          });
          await refreshQueue();
        }
        return;
      }

      const { generation, abortController } = startEvidenceUploadBatch(targetOwnerKey, files.length);
      const unregisterAbort = registerEvidenceUploadAbort(abortController);
      const isCancelled = () => abortController.signal.aborted || !isSessionContextValid(sessionCtx);
      let uploadedCount = 0;

      try {
        for (const file of files) {
          if (isCancelled()) return;
          if (!ALLOWED_MIME_SET.has(file.type)) {
            const msg = `Файл «${file.name}»: неподдерживаемый формат. Допустимы JPEG, PNG, WebP и PDF.`;
            setEvidenceUploadError(targetOwnerKey, msg);
            if (isSameOwner()) notify({ kind: "error", text: msg });
            continue;
          }
          if (file.size <= 0) {
            const msg = `Файл «${file.name}» пустой и не может быть загружен.`;
            setEvidenceUploadError(targetOwnerKey, msg);
            if (isSameOwner()) notify({ kind: "error", text: msg });
            continue;
          }
          if (file.size > MAX_EVIDENCE_BYTES) {
            const msg = `Файл «${file.name}» превышает максимальный размер 15 МБ.`;
            setEvidenceUploadError(targetOwnerKey, msg);
            if (isSameOwner()) notify({ kind: "error", text: msg });
            continue;
          }

          // Allocate stable logical upload identity and read bytes ONCE before the initial online
          // attempt so offline fallback and retries reuse the exact same objectKey/registerKey/uploadKey.
          const uploadIdentity = createStableEvidenceUploadIdentity(targetOwnerType, targetOwnerId, file.name);
          const preloadedBytes = await file.arrayBuffer();
          if (isCancelled()) return;
          try {
            await uploadEvidenceFile(
              file,
              file.name,
              file.type,
              file.size,
              targetOwnerType,
              targetOwnerId,
              abortController.signal,
              sessionCtx,
              {
                objectKey: uploadIdentity.objectKey,
                registerKey: uploadIdentity.registerKey,
                uploadKey: uploadIdentity.uploadKey,
              },
              purpose,
              preloadedBytes,
            );
          } catch (err) {
            if (isCancelled() || (err instanceof DOMException && err.name === "AbortError")) return;
            // A network failure must not throw the photo away: it goes to the local queue with the
            // exact same logical upload identity and idempotency keys as the initial online attempt.
            if (isNetworkFailure(err)) {
              const { queued, failed } = await queueFiles(
                [file],
                targetOwnerType,
                targetOwnerId,
                sessionCtx,
                [{ identity: uploadIdentity, bytes: preloadedBytes }],
              );
              if (queued > 0) {
                await refreshQueue();
                if (isSameOwner()) {
                  notify({
                    kind: "ok",
                    text: "Связь пропала: файл сохранён на устройстве и уйдёт автоматически.",
                  });
                }
                continue;
              }
              if (failed.length > 0) {
                shouldClearInput = false;
                throw new Error(`Не удалось сохранить «${failed[0].fileName}» в очередь: ${failed[0].reason}`);
              }
            }
            throw err;
          }
          if (isCancelled()) return;

          uploadedCount += 1;
        }

        if (uploadedCount > 0 && !isCancelled() && isSameOwner()) {
          await loadAssets({ reportErrorToast: true });
          if (isCancelled() || !isSameOwner()) return;
          notify({
            kind: "ok",
            text:
              uploadedCount === 1
                ? "Файл доказательства загружен и проверен по SHA-256."
                : `Загружено и проверено файлов: ${uploadedCount}.`,
          });
        }
      } catch (err) {
        if (isCancelled() || (err instanceof DOMException && err.name === "AbortError")) {
          return;
        }
        shouldClearInput = false;
        const msg = formatError(err);
        setEvidenceUploadError(targetOwnerKey, msg);
        if (isSameOwner()) {
          await loadAssets().catch(() => {});
          if (isSameOwner()) {
            notify({ kind: "error", text: msg });
          }
        }
      } finally {
        unregisterAbort();
        finishEvidenceUploadBatch(targetOwnerKey, generation);
      }
    } finally {
      selectingFilesRef.current = false;
      setSelectingFiles(false);
      // Clear after reading file bytes: WebKit invalidates File handles the moment `input.value = ""` runs.
      // Preserve selection when offline enqueue failed so the user does not lose the file selection silently.
      if (shouldClearInput) {
        inputEl.value = "";
      }
    }
  };

  const handleDelete = async (asset: EvidenceAssetItem) => {
    const targetOwnerKey = currentOwnerKey;
    const sessionCtx = captureSessionContext();
    const isSameOwner = () =>
      activeOwnerRef.current.ownerKey === targetOwnerKey && isSessionContextValid(sessionCtx);
    setDeletingState({ ownerKey: targetOwnerKey, id: asset.id });
    try {
      await api(`/evidence/${asset.id}`, {
        method: "DELETE",
        actorScope: sessionCtx.actorScope,
        sessionId: sessionCtx.sessionId,
      });
      if (!isSameOwner()) return;
      setAssetsState(prev =>
        prev.ownerKey === targetOwnerKey
          ? { ownerKey: targetOwnerKey, items: prev.items.filter(item => item.id !== asset.id) }
          : prev,
      );
      notify({ kind: "ok", text: `Доказательство #${asset.id.slice(0, 8)} удалено.` });
    } catch (err) {
      if (isSameOwner()) {
        notify({ kind: "error", text: formatError(err) });
      }
    } finally {
      if (isSameOwner()) {
        setDeletingState({ ownerKey: targetOwnerKey, id: null });
      }
    }
  };

  const verifiedCount = assets.filter(a => a.status === "verified").length;

  return (
    <Card quiet>
      <CardHeader
        title={
          <span className="row row--tight">
            <FileCheck2 size={18} aria-hidden="true" />
            <span>{title}</span>
          </span>
        }
        subtitle={`Допустимы JPEG, PNG, WebP, PDF до 15 МБ · Проверено: ${verifiedCount}${
          queuedCount > 0 ? ` · в очереди без сети: ${queuedCount}` : ""
        }`}
        actions={
          <div className="button-row">
            <input className="u-hidden"
              ref={fileInputRef}
              id={inputId}
              type="file"
              accept={ALLOWED_MIME_TYPES.join(",")}
              multiple
              disabled={uploading || selectingFiles || !ownerId}
              onChange={e => void handleFilesSelected(e)}
            />
            <input className="u-hidden"
              ref={cameraInputRef}
              id={`${inputId}-camera`}
              type="file"
              accept="image/jpeg,image/png,image/webp"
              capture="environment"
              disabled={uploading || selectingFiles || !ownerId}
              onChange={e => void handleFilesSelected(e)}
            />
            <Button
              type="button"
              variant="secondary"
              size="sm"
              leadingIcon={<Camera size={15} aria-hidden="true" />}
              disabled={selectingFiles || !ownerId}
              onClick={() => cameraInputRef.current?.click()}
            >
              Снять фото
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              leadingIcon={<Upload size={15} aria-hidden="true" />}
              disabled={selectingFiles || !ownerId}
              onClick={() => fileInputRef.current?.click()}
            >
              {uploading ? `Загрузка (${uploadingCount})...` : "Загрузить фото / PDF"}
            </Button>
            {legacyQuarantinedItems.length > 0 && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => void handleDiscardLegacyQuarantined()}
              >
                Удалить старую очередь ({legacyQuarantinedItems.length})
              </Button>
            )}
            {queuedCount > 0 && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                leadingIcon={<RefreshCw size={15} aria-hidden="true" />}
                onClick={() => void flushQueuedEvidence()}
              >
                Отправить очередь ({queuedCount})
              </Button>
            )}
            {uploading && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                leadingIcon={<X size={15} aria-hidden="true" />}
                onClick={handleCancelUploads}
              >
                Отменить загрузку
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              leadingIcon={<RefreshCw size={15} aria-hidden="true" />}
              disabled={loading || uploading || !ownerId}
              onClick={() => void loadAssets({ reportErrorToast: true })}
            >
              Обновить
            </Button>
          </div>
        }
      />
      <CardBody>
        {legacyQuarantinedItems.length > 0 && (
          <div className="alert-banner" role="status">
            <AlertTriangle size={16} aria-hidden="true" />
            <span>
              В карантине сохранены старые офлайн-фото до обновления без привязки к аккаунту (
              {legacyQuarantinedItems.length}
              ). Для защиты данных на общих устройствах обычный пользователь не может восстановить,
              просмотреть или отправить их — сделайте фото заново или удалите старую очередь.
            </span>
          </div>
        )}
        {loadError && (
          <div className="alert-banner" role="alert">
            <AlertTriangle size={16} aria-hidden="true" />
            <span>Не удалось загрузить список доказательств: {loadError}</span>
          </div>
        )}
        {uploadError && (
          <div className="alert-banner" role="alert">
            <AlertTriangle size={16} aria-hidden="true" />
            <span>{uploadError}</span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => clearEvidenceUploadError(currentOwnerKey)}
            >
              Скрыть
            </Button>
          </div>
        )}

        {queueRows.length > 0 && (
          <div className="stack">
            <div className="row row--tight">
              <strong>Очередь без сети</strong>
              <Badge tone="neutral">{queuedCount}</Badge>
            </div>
            <ul className="list">
              {queueRows.map(row => (
                <li key={row.id} className="list-item">
                  <div className="stack stack--tight">
                    <div className="row row--tight">
                      <Badge tone={row.tone}>{row.label}</Badge>
                      <span>{row.fileName}</span>
                    </div>
                    <span className="muted">
                      {row.mimeType || "Файл"} · {formatFileSize(row.sizeBytes)} · {dt(row.createdAt)}
                      {row.attempts > 0 ? ` · попыток отправки: ${row.attempts}` : ""}
                      {row.lastAttemptAt ? ` · последняя попытка: ${dt(row.lastAttemptAt)}` : ""}
                    </span>
                    {row.errorText ? (
                      <span className="u-c-var-status-danger-ink">Причина: {row.errorText}</span>
                    ) : null}
                  </div>

                  <div className="button-row">
                    {row.canRetry ? (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        leadingIcon={<RefreshCw size={14} aria-hidden="true" />}
                        onClick={() => void retryQueuedEvidence(row)}
                      >
                        Повторить
                      </Button>
                    ) : null}
                    {row.canRemove ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        leadingIcon={<Trash2 size={14} aria-hidden="true" />}
                        onClick={() => void removeFromQueue(row)}
                      >
                        Удалить из очереди
                      </Button>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}

        {assets.length === 0 ? (
          <p className="muted">
            {loading ? "Загрузка списка доказательств..." : "Загруженные файлы отсутствуют."}
          </p>
        ) : (
          <ul className="list">
            {assets.map(asset => {
              const isLegalHold = asset.status === "legal_hold";
              const isDeleting = deletingId === asset.id;
              return (
                <li key={asset.id} className="list-item">
                  <div className="stack stack--tight">
                    <div className="row row--tight">
                      <Badge tone="info">
                        {stateLabel(EVIDENCE_PURPOSE_LABELS, asset.purpose)}
                      </Badge>
                      <Badge tone={EVIDENCE_STATUS_TONES[asset.status] ?? "neutral"}>
                        {stateLabel(EVIDENCE_STATUS_LABELS, asset.status)}
                      </Badge>
                      <code>#{asset.id.slice(0, 8)}</code>
                      {asset.sha256 ? (
                        <span className="muted">
                          SHA-256: <code>{asset.sha256.slice(0, 12)}…</code>
                        </span>
                      ) : null}
                    </div>
                    <span className="muted">
                      {asset.mimeType || "Файл"} · {formatFileSize(asset.sizeBytes)}
                      {asset.createdAt ? ` · ${dt(asset.createdAt)}` : ""}
                    </span>
                  </div>

                  <div className="button-row">
                    {(asset.status === "verified" || asset.status === "legal_hold" || asset.status === "retained") && (
                      <a
                        className="ghost btn--sm"
                        href={`/api/v1/evidence/${asset.id}/content`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        Открыть
                      </a>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      leadingIcon={<Trash2 size={14} aria-hidden="true" />}
                      disabled={isDeleting || uploading || isLegalHold}
                      title={isLegalHold ? "Удаление запрещено: юридическое удержание" : "Удалить файл"}
                      onClick={() => void handleDelete(asset)}
                    >
                      {isDeleting ? "Удаление..." : "Удалить"}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </CardBody>
    </Card>
  );
}

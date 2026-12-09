/**
 * Autosave of the reply draft in the support workspace.
 *
 * The unfinished answer of a support operator is stored on the server, so it survives a reload, a
 * second tab and a handover between colleagues. That only works if the client never confuses
 * "the stored draft has not arrived yet" with "the operator cleared the draft": a DELETE issued in
 * that window destroys a draft nobody ever touched.
 *
 * The state machine therefore lives in this plain module instead of inside a React hook. The web
 * app has no jsdom and no @testing-library/react, so a hook cannot be rendered in a test — this
 * module can be exercised directly.
 *
 * Rules the controller enforces:
 * - Nothing is written while the stored draft of a thread is still loading — not even a DELETE.
 * - A draft counts as saved only after the server acknowledged the write. A failed write leaves
 *   the text unsaved, reports the error and can be retried.
 * - Writes use optimistic CAS (`expectedVersion`) so a stale tab never silently overwrites or
 *   deletes a newer cross-tab draft (409 `DRAFT_VERSION_CONFLICT` pauses retries and surfaces the
 *   conflict for explicit operator resolution).
 * - Automated post-send cleanup (`markSent`) NEVER issues an unconditional DELETE or `forceDiscard`:
 *   it deletes only a pinned `capturedServerVersion`, this tab's own acknowledged `ownPutVersion`
 *   for `ownPutRevision <= sentRevision`, or an ambiguous-PUT draft verified via one reconciling GET.
 * - A locally typed answer always wins over the stored one, so a late draft response never
 *   overwrites the work of the operator.
 * - Only one write per thread runs at a time, and every write is followed by a reconciliation:
 *   the text of the box is compared with the confirmed state of the server, so a change that
 *   happened during the write is written away instead of being left behind as a "dirty" box
 *   without a pending save.
 * - The confirmation of a sent message only clears the revision that was really sent. Text the
 *   operator typed while the message was on its way stays in the box and is saved.
 */

export type SupportDraftStatus = "loading" | "clean" | "dirty" | "saving" | "saved" | "error";

export type SupportDraftConflict = {
  body: string;
  draftVersion: string;
  updatedAt: string;
};

export type SupportDraftSnapshot = {
  /** The thread the snapshot describes. `null` while no thread is open. */
  threadId: string | null;
  status: SupportDraftStatus;
  /** The text that is in the reply box. */
  body: string;
  /** The text the server has confirmed for this thread. */
  savedBody: string;
  /** The message of the last failed attempt, if any. */
  error: string | null;
  /** Which step failed: the load of the stored draft or the write of the current one. */
  errorScope: "load" | "save" | null;
  /** The revision of the text in the reply box. Every keystroke raises it by one. */
  revision: number;
  /** Opaque server draft version token (`<draftId>:<version>`) when known. */
  serverVersion: string | null;
  /** Server draft returned on a 409 `DRAFT_VERSION_CONFLICT`, if any. */
  conflictDraft: SupportDraftConflict | null;
};

export type SupportDraftApiFn = (
  path: string,
  options?: { method?: string; body?: unknown; key?: string },
) => Promise<unknown>;

export type SupportDraftTimer = {
  setTimeout: (callback: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
};

export type SupportDraftController = {
  getSnapshot: () => SupportDraftSnapshot;
  subscribe: (listener: (snapshot: SupportDraftSnapshot) => void) => () => void;
  /** Opens a thread: activates it and loads the draft the server stores for it. */
  openThread: (threadId: string) => Promise<void>;
  /** Reports the text of the reply box of the active thread. */
  setBody: (body: string) => void;
  /** Repeats the failed step of the active thread: the draft load or the draft write. */
  retry: () => Promise<void>;
  /**
   * Reports that the answer of exactly `sentRevision` was sent.
   *
   * Only that revision may be cleared: a text the operator typed while the message was on its way
   * belongs to them and stays in the box. The server must not keep the sent answer as a draft
   * any more, but that cleanup waits for a running write — a late PUT would bring the sent answer
   * back — and never clobbers a newer cross-tab draft.
   */
  markSent: (threadId: string, sentRevision: number, capturedServerVersion?: string | null) => void;
  /**
   * Drops the draft of a thread that does not need it any more — the thread was closed.
   *
   * Deliberate user discard: uses conditional `expectedVersion` when known, or `forceDiscard=true`
   * when version is unknown.
   */
  discardDraft: (threadId: string) => void;
  /** Returns the currently known server version token for a thread, or `null`. */
  getServerVersion: (threadId: string) => string | null;
  /** Adopts `conflictDraft.draftVersion` as `serverVersion` and retries PUT with local text. */
  resolveConflictOverwrite: (threadId: string) => Promise<void>;
  /** Replaces local body with `conflictDraft.body` and sets `serverVersion = conflictDraft.draftVersion`. */
  resolveConflictAdoptServer: (threadId: string) => void;
  /** Re-attaches UI callbacks after a workspace remount without spawning a second writer. */
  reattach: (onError?: (message: string) => void) => void;
  /** Detaches UI listeners and flushes pending debounced writes without aborting in-flight saves or sent-cleanups. */
  dispose: () => void;
  /** Permanently invalidates this controller (logout / session change): cancels timers and blocks all new writes/flushes. */
  abortAll: () => void;
};

type ThreadRecord = {
  threadId: string;
  /** The text in the reply box. */
  body: string;
  /** The text the server has confirmed. */
  savedBody: string;
  /** Does the client know what the server stores for this thread? */
  serverKnown: boolean;
  /** Has the draft load settled — successfully or not? */
  loadSettled: boolean;
  /** Did the operator touch the reply box? A local answer wins over the stored one. */
  edited: boolean;
  status: SupportDraftStatus;
  error: string | null;
  /** Which step produced the last error: the load or the write. */
  errorScope: "load" | "save" | null;
  timer: unknown;
  saving: boolean;
  /** A write was requested while another one was still running. */
  saveQueued: boolean;
  /** The revision of the text in the reply box. Every keystroke raises it by one. */
  revision: number;
  /** The latest local revision confirmed to match the server, including an unchanged edit. */
  ackedRevision: number;
  /** Monotonic generation of openThread() loads for this thread. */
  loadEpoch: number;
  /** Monotonic count of server-confirmed writes (PUT/DELETE) for this thread. */
  writeCompletedEpoch: number;
  /** Monotonic generator for explicit cleanup intents (markSent / discardDraft). */
  intentEpoch: number;
  /** Non-zero when the server must not keep the sent/closed draft; holds the intent epoch. */
  dropDraftEpoch: number;
  /** The cleanup epoch whose DELETE attempt failed; typing cannot replay it, only explicit retry(). */
  failedCleanupEpoch: number;
  /** True when a PUT rejected with an ambiguous server outcome; cleared only by a confirmed write or reconciling GET. */
  ambiguousPut: boolean;
  /** Trimmed body attempted by the ambiguous PUT so post-send reconciliation can verify server ownership. */
  ambiguousPutBody: string | null;
  /** The write that failed last, so it is not repeated in a loop. */
  failedAction: "put" | "delete" | null;
  /** A failed manual clear is not permission to delete a newer draft returned by a later load. */
  failedManualDelete: boolean;
  /** Server-issued `<draftId>:<version>` token for the current server draft, when known. */
  serverVersion: string | null;
  /** Server-issued `<draftId>:<version>` token acknowledged by THIS tab's own PUT (never from a late GET). */
  ownPutVersion: string | null;
  /** Local revision corresponding to `ownPutVersion`. */
  ownPutRevision: number;
  /** Local revision captured at the start of an in-flight PUT, or `null` when idle. */
  inFlightPutRevision: number | null;
  /** Server draft surfaced on a 409 `DRAFT_VERSION_CONFLICT`. */
  conflictDraft: SupportDraftConflict | null;
  /** Pinned server version token targeted by the active markSent/discardDraft cleanup. */
  cleanupExpectedVersion: string | null;
  /** Local revision passed to `markSent`, used to decide whether an in-flight PUT supersedes or feeds cleanup. */
  cleanupSentRevision: number | null;
  /** Distinguishes automated post-send cleanup from deliberate user discard. */
  cleanupMode: "sent" | "discard" | null;
  /** Cleanup epoch for which a single reconciling GET after ambiguous PUT has already been started. */
  ambiguousReconciledEpoch: number;
};

const DEFAULT_DEBOUNCE_MS = 800;

const defaultTimer: SupportDraftTimer = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms) as unknown,
  clearTimeout: handle => {
    globalThis.clearTimeout(handle as Parameters<typeof globalThis.clearTimeout>[0]);
  },
};

function defaultFormatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isDraftVersionConflictError(
  err: unknown,
): err is { status: number; code?: unknown; serverMessage?: unknown; details?: unknown } {
  if (!err || typeof err !== "object") return false;
  const e = err as { status?: unknown; code?: unknown; serverMessage?: unknown };
  return (
    e.status === 409 &&
    (e.code === "DRAFT_VERSION_CONFLICT" || e.serverMessage === "DRAFT_VERSION_CONFLICT")
  );
}

function extractConflictDraft(details: unknown): SupportDraftConflict | null {
  if (!details || typeof details !== "object") return null;
  const raw = (details as { currentDraft?: unknown }).currentDraft;
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as { body?: unknown; draftVersion?: unknown; updatedAt?: unknown };
  if (typeof obj.body !== "string" || typeof obj.draftVersion !== "string") return null;
  return {
    body: obj.body,
    draftVersion: obj.draftVersion,
    updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : "",
  };
}

function conflictDraftEqual(a: SupportDraftConflict | null, b: SupportDraftConflict | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.body === b.body && a.draftVersion === b.draftVersion && a.updatedAt === b.updatedAt;
}

export function createSupportDraftController(opts: {
  api: SupportDraftApiFn;
  formatError?: (err: unknown) => string;
  onError?: (message: string) => void;
  timer?: SupportDraftTimer;
  debounceMs?: number;
}): SupportDraftController {
  const timer = opts.timer ?? defaultTimer;
  const debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const formatError = opts.formatError ?? defaultFormatError;

  const records = new Map<string, ThreadRecord>();
  const listeners = new Set<(snapshot: SupportDraftSnapshot) => void>();
  let activeThreadId: string | null = null;
  let detached = false;
  let invalidated = false;
  let onErrorHandler = opts.onError;
  const reportError = (message: string) => {
    if (!detached && !invalidated) onErrorHandler?.(message);
  };
  let snapshot: SupportDraftSnapshot = {
    threadId: null,
    status: "clean",
    body: "",
    savedBody: "",
    error: null,
    errorScope: null,
    revision: 0,
    serverVersion: null,
    conflictDraft: null,
  };

  const emit = () => {
    if (invalidated) return;
    const record = activeThreadId ? records.get(activeThreadId) : undefined;
    const next: SupportDraftSnapshot = record
      ? {
          threadId: record.threadId,
          status: record.status,
          body: record.body,
          savedBody: record.savedBody,
          error: record.error,
          errorScope: record.errorScope,
          revision: record.revision,
          serverVersion: record.serverVersion,
          conflictDraft: record.conflictDraft,
        }
      : {
          threadId: null,
          status: "clean",
          body: "",
          savedBody: "",
          error: null,
          errorScope: null,
          revision: 0,
          serverVersion: null,
          conflictDraft: null,
        };
    if (
      next.threadId === snapshot.threadId &&
      next.status === snapshot.status &&
      next.body === snapshot.body &&
      next.savedBody === snapshot.savedBody &&
      next.error === snapshot.error &&
      next.errorScope === snapshot.errorScope &&
      next.revision === snapshot.revision &&
      next.serverVersion === snapshot.serverVersion &&
      conflictDraftEqual(next.conflictDraft, snapshot.conflictDraft)
    ) {
      return;
    }
    snapshot = next;
    for (const listener of listeners) listener(snapshot);
  };

  const ensureRecord = (threadId: string): ThreadRecord => {
    const existing = records.get(threadId);
    if (existing) return existing;
    const record: ThreadRecord = {
      threadId,
      body: "",
      savedBody: "",
      serverKnown: false,
      loadSettled: false,
      edited: false,
      status: "loading",
      error: null,
      errorScope: null,
      timer: null,
      saving: false,
      saveQueued: false,
      revision: 0,
      ackedRevision: 0,
      loadEpoch: 0,
      writeCompletedEpoch: 0,
      intentEpoch: 0,
      dropDraftEpoch: 0,
      failedCleanupEpoch: 0,
      ambiguousPut: false,
      ambiguousPutBody: null,
      failedAction: null,
      failedManualDelete: false,
      serverVersion: null,
      ownPutVersion: null,
      ownPutRevision: 0,
      inFlightPutRevision: null,
      conflictDraft: null,
      cleanupExpectedVersion: null,
      cleanupSentRevision: null,
      cleanupMode: null,
      ambiguousReconciledEpoch: 0,
    };
    records.set(threadId, record);
    return record;
  };

  const clearTimer = (record: ThreadRecord) => {
    if (record.timer === null) return;
    timer.clearTimeout(record.timer);
    record.timer = null;
  };

  const clearCleanupIntent = (record: ThreadRecord) => {
    record.dropDraftEpoch = 0;
    record.failedCleanupEpoch = 0;
    record.cleanupExpectedVersion = null;
    record.cleanupSentRevision = null;
    record.cleanupMode = null;
  };

  /**
   * True when the server is confirmed empty with no in-flight write and no unresolved ambiguous PUT.
   */
  const isConfirmedEmptyServer = (record: ThreadRecord): boolean =>
    record.loadSettled &&
    !record.saving &&
    record.serverKnown &&
    record.savedBody === "" &&
    !record.ambiguousPut;

  const acknowledgeUnchangedEdit = (record: ThreadRecord) => {
    if (
      record.loadSettled && record.serverKnown && !record.saving && !record.ambiguousPut &&
      !record.failedManualDelete &&
      record.dropDraftEpoch === 0 && record.body.trim() === record.savedBody
    ) {
      // Editing A -> AB -> A needs no PUT when A is still the confirmed server state.
      // Do not later replay that already-saved revision after an unrelated GET failure.
      record.ackedRevision = record.revision;
      record.edited = false;
      record.failedManualDelete = false;
    }
  };

  /**
   * What the server would have to receive for the current text: a new draft, the removal of the
   * stored one, a single reconciling GET after an ambiguous PUT, or nothing at all.
   */
  const pendingAction = (
    record: ThreadRecord,
    optsAction: { explicitRetry?: boolean } = {},
  ): "put" | "delete" | "reconcile_ambiguous_put" | null => {
    const trimmed = record.body.trim();
    if (trimmed) {
      const hasUnsavedEdit = record.edited && record.revision !== record.ackedRevision;
      const uncertainEdited = hasUnsavedEdit && (
        !record.serverKnown || record.ambiguousPut || record.failedManualDelete
      );
      if (trimmed === record.savedBody && record.dropDraftEpoch === 0 && !uncertainEdited) {
        return null;
      }
      return "put";
    }
    if (record.dropDraftEpoch !== 0 && record.loadSettled) {
      if (record.serverKnown && record.savedBody === "" && !record.ambiguousPut) {
        return null;
      }
      if (record.cleanupMode === "sent") {
        if (record.cleanupExpectedVersion !== null) {
          const alreadyFailedThisCleanup = record.dropDraftEpoch === record.failedCleanupEpoch;
          return !alreadyFailedThisCleanup || optsAction.explicitRetry ? "delete" : null;
        }
        if (
          record.ambiguousPut &&
          record.ambiguousPutBody !== null &&
          record.ambiguousReconciledEpoch !== record.dropDraftEpoch
        ) {
          return "reconcile_ambiguous_put";
        }
        // Automated post-send cleanup NEVER issues an unconditional DELETE when version is unknown.
        return null;
      }
      const alreadyFailedThisCleanup = record.dropDraftEpoch === record.failedCleanupEpoch;
      if (!alreadyFailedThisCleanup || optsAction.explicitRetry) {
        return "delete";
      }
      return null;
    }
    return record.edited && record.serverKnown && record.savedBody !== "" ? "delete" : null;
  };

  const computeStatus = (record: ThreadRecord): SupportDraftStatus => {
    if (!record.loadSettled) return "loading";
    if (record.error) return "error";
    if (record.saving) return "saving";
    const trimmed = record.body.trim();
    if (!trimmed) return record.savedBody === "" ? "clean" : "dirty";
    return trimmed === record.savedBody ? "saved" : "dirty";
  };

  const scheduleSave = (record: ThreadRecord) => {
    clearTimer(record);
    record.timer = timer.setTimeout(() => {
      record.timer = null;
      void performSave(record);
    }, debounceMs);
  };

  const retireUnversionedCleanupIfIdle = (record: ThreadRecord) => {
    if (
      record.dropDraftEpoch !== 0 &&
      record.loadSettled &&
      !record.saving &&
      record.cleanupMode === "sent" &&
      record.cleanupExpectedVersion === null &&
      !(
        record.ambiguousPut &&
        record.ambiguousPutBody !== null &&
        record.ambiguousReconciledEpoch !== record.dropDraftEpoch
      ) &&
      record.body.trim() === ""
    ) {
      clearCleanupIntent(record);
      if (record.savedBody !== "") {
        // An unseen cross-tab draft was observed on GET after post-send cleanup retired: keep local
        // empty composer clean and prevent accidental manual clear from deleting Tab B's draft.
        record.savedBody = "";
        record.serverKnown = false;
      }
    }
  };

  const reconcile = (record: ThreadRecord) => {
    record.saveQueued = false;
    if (record.dropDraftEpoch !== 0 && isConfirmedEmptyServer(record) && record.body.trim() === "") {
      clearCleanupIntent(record);
    }
    retireUnversionedCleanupIfIdle(record);
    const action = pendingAction(record);
    if (!action) {
      clearTimer(record);
      acknowledgeUnchangedEdit(record);
      record.status = record.errorScope === "save" && record.error ? "error" : computeStatus(record);
      emit();
      return;
    }
    if (record.error && action === record.failedAction) {
      record.status = "error";
      emit();
      return;
    }
    clearTimer(record);
    void performSave(record);
  };

  const performSave = async (
    record: ThreadRecord,
    optsSave: { explicitRetry?: boolean } = {},
  ): Promise<void> => {
    if (invalidated) return;
    if (record.saving) {
      record.saveQueued = true;
      return;
    }
    if (!record.loadSettled) {
      return;
    }
    const action = pendingAction(record, optsSave);
    if (!action) {
      retireUnversionedCleanupIfIdle(record);
      record.error = null;
      record.errorScope = null;
      record.failedAction = null;
      record.status = computeStatus(record);
      emit();
      return;
    }

    if (action === "reconcile_ambiguous_put") {
      const targetCleanupEpoch = record.dropDraftEpoch;
      const expectedAmbiguousBody = record.ambiguousPutBody;
      record.ambiguousReconciledEpoch = targetCleanupEpoch;
      record.saving = true;
      record.status = "saving";
      record.error = null;
      record.errorScope = null;
      emit();
      try {
        const fetched = (await opts.api(`/support/threads/${record.threadId}/draft`, {})) as
          | { body?: unknown; draftVersion?: unknown }
          | null;
        if (invalidated) {
          record.saving = false;
          return;
        }
        const fetchedBody = typeof fetched?.body === "string" ? fetched.body.trim() : "";
        const fetchedVersion = typeof fetched?.draftVersion === "string" ? fetched.draftVersion : null;
        record.ambiguousPut = false;
        record.ambiguousPutBody = null;
        if (!fetched || fetchedBody === "") {
          record.savedBody = "";
          record.serverVersion = null;
          record.serverKnown = true;
          if (record.dropDraftEpoch === targetCleanupEpoch) {
            clearCleanupIntent(record);
          }
        } else if (
          expectedAmbiguousBody !== null &&
          fetchedBody === expectedAmbiguousBody &&
          fetchedVersion !== null
        ) {
          // Do NOT blindly adopt a GET version as cleanupExpectedVersion (another tab could have
          // saved the same text); stop automatic cleanup safely without unversioned DELETE.
          record.savedBody = "";
          record.serverVersion = null;
          record.serverKnown = false;
          if (record.dropDraftEpoch === targetCleanupEpoch) {
            clearCleanupIntent(record);
          }
        } else {
          record.serverVersion = null;
          record.savedBody = "";
          record.serverKnown = false;
          if (record.dropDraftEpoch === targetCleanupEpoch) {
            clearCleanupIntent(record);
          }
        }
        record.writeCompletedEpoch += 1;
      } catch {
        if (invalidated) {
          record.saving = false;
          return;
        }
        record.serverKnown = false;
        if (record.dropDraftEpoch === targetCleanupEpoch) {
          clearCleanupIntent(record);
        }
      }
      record.saving = false;
      record.status = computeStatus(record);
      emit();
      reconcile(record);
      return;
    }

    const trimmed = record.body.trim();
    const startedDropEpoch = record.dropDraftEpoch;
    const startedCleanupMode = record.cleanupMode;
    const sentPutRevision = action === "put" ? record.revision : null;
    record.saving = true;
    if (sentPutRevision !== null) {
      record.inFlightPutRevision = sentPutRevision;
    }
    record.status = "saving";
    record.error = null;
    record.errorScope = null;
    emit();
    try {
      if (action === "put") {
        record.failedManualDelete = false;
        const expectedVersion = record.serverVersion;
        const putRes = (await opts.api(`/support/threads/${record.threadId}/draft`, {
          method: "PUT",
          body: { body: trimmed, expectedVersion },
        })) as { draftVersion?: unknown } | null;
        if (invalidated) {
          record.inFlightPutRevision = null;
          record.saving = false;
          return;
        }
        record.inFlightPutRevision = null;
        const nextVer = typeof putRes?.draftVersion === "string" ? putRes.draftVersion : null;
        record.savedBody = trimmed;
        record.serverVersion = nextVer;
        record.ownPutVersion = nextVer;
        record.ownPutRevision = sentPutRevision ?? record.revision;
        record.ambiguousPut = false;
        record.ambiguousPutBody = null;
        record.conflictDraft = null;
        if (record.body.trim() === trimmed) {
          record.ackedRevision = record.revision;
          record.edited = false;
        }
        if (record.dropDraftEpoch !== 0) {
          if (record.cleanupMode === "sent" && record.cleanupSentRevision !== null) {
            if ((sentPutRevision ?? record.revision) <= record.cleanupSentRevision) {
              if (nextVer !== null) {
                record.cleanupExpectedVersion = nextVer;
              }
            } else if (trimmed) {
              clearCleanupIntent(record);
            }
          } else if (record.cleanupMode === "discard" && record.dropDraftEpoch !== startedDropEpoch) {
            if (nextVer !== null) {
              record.cleanupExpectedVersion = nextVer;
            }
          } else if (trimmed && record.dropDraftEpoch === startedDropEpoch) {
            clearCleanupIntent(record);
          }
        }
        record.serverKnown = true;
      } else {
        const expectedVer =
          startedDropEpoch !== 0
            ? (startedCleanupMode === "sent"
                ? record.cleanupExpectedVersion
                : (record.cleanupExpectedVersion ?? record.serverVersion))
            : record.serverVersion;
        if (startedDropEpoch !== 0 && startedCleanupMode === "sent" && !expectedVer) {
          record.saving = false;
          clearCleanupIntent(record);
          record.status = computeStatus(record);
          emit();
          return;
        }
        const isDeliberateDiscardWithoutVersion =
          !expectedVer &&
          ((startedDropEpoch !== 0 && startedCleanupMode === "discard") ||
            (startedDropEpoch === 0 && record.edited && record.serverKnown && record.savedBody !== ""));
        const deletePath = expectedVer
          ? `/support/threads/${record.threadId}/draft?expectedVersion=${encodeURIComponent(expectedVer)}`
          : isDeliberateDiscardWithoutVersion
            ? `/support/threads/${record.threadId}/draft?forceDiscard=true`
            : `/support/threads/${record.threadId}/draft`;
        const delRes = (await opts.api(deletePath, { method: "DELETE" })) as {
          deleted?: unknown;
          conflict?: unknown;
        } | null;
        if (invalidated) {
          record.saving = false;
          return;
        }
        const conditionalMissed =
          Boolean(expectedVer) &&
          delRes !== null &&
          typeof delRes === "object" &&
          (delRes.deleted === false || delRes.conflict === true);
        record.ambiguousPut = false;
        record.ambiguousPutBody = null;
        record.conflictDraft = null;
        clearCleanupIntent(record);
        record.savedBody = "";
        record.serverVersion = null;
        record.ownPutVersion = null;
        record.ownPutRevision = 0;
        record.serverKnown = !conditionalMissed;
        if (record.body.trim() === "") {
          record.ackedRevision = record.revision;
          record.edited = false;
        }
      }
      record.writeCompletedEpoch += 1;
      record.error = null;
      record.errorScope = null;
      record.failedAction = null;
      record.failedManualDelete = false;
    } catch (err) {
      if (invalidated) {
        record.inFlightPutRevision = null;
        record.saving = false;
        return;
      }
      if (action === "put") {
        record.inFlightPutRevision = null;
        if (isDraftVersionConflictError(err)) {
          record.ambiguousPut = false;
          record.ambiguousPutBody = null;
          record.conflictDraft = extractConflictDraft(err.details);
          if (
            record.dropDraftEpoch !== 0 &&
            record.cleanupMode === "sent" &&
            record.cleanupSentRevision !== null &&
            (sentPutRevision ?? record.revision) <= record.cleanupSentRevision &&
            record.body.trim() === ""
          ) {
            const currentDraft = record.conflictDraft;
            clearCleanupIntent(record);
            record.conflictDraft = null;
            record.savedBody = "";
            record.serverVersion = currentDraft?.draftVersion ?? null;
            record.ownPutVersion = null;
            record.ownPutRevision = 0;
            record.serverKnown = false;
            record.ackedRevision = record.revision;
            record.edited = false;
            record.writeCompletedEpoch += 1;
            record.error = null;
            record.errorScope = null;
            record.failedAction = null;
            record.saving = false;
            record.saveQueued = false;
            record.status = computeStatus(record);
            emit();
            reconcile(record);
            return;
          }
          record.error = formatError(err);
          record.errorScope = "save";
          record.status = "error";
          record.saving = false;
          record.saveQueued = false;
          record.failedAction = "put";
          emit();
          reportError(record.error);
          reconcile(record);
          return;
        }
        record.ambiguousPut = true;
        record.ambiguousPutBody = trimmed;
        record.conflictDraft = null;
        if (record.dropDraftEpoch !== 0) {
          record.serverKnown = false;
        }
      } else if (action === "delete" && isDraftVersionConflictError(err)) {
        const currentDraft = extractConflictDraft(err.details);
        record.ambiguousPut = false;
        record.ambiguousPutBody = null;
        if (startedDropEpoch !== 0 && startedCleanupMode === "sent") {
          clearCleanupIntent(record);
          record.conflictDraft = currentDraft;
          record.savedBody = "";
          // Never silently adopt an unseen sibling draft's version into serverVersion; leave null
          // so any subsequent save sends expectedVersion: null and surfaces explicit conflict.
          record.serverVersion = null;
          record.ownPutVersion = null;
          record.ownPutRevision = 0;
          record.serverKnown = false;
          if (record.body.trim() === "") {
            record.ackedRevision = record.revision;
            record.edited = false;
          }
          record.writeCompletedEpoch += 1;
          record.error = null;
          record.errorScope = null;
          record.failedAction = null;
          record.failedManualDelete = false;
          record.saving = false;
          record.saveQueued = false;
          record.status = computeStatus(record);
          emit();
          reconcile(record);
          return;
        }
        record.conflictDraft = currentDraft;
        if (startedDropEpoch !== 0) {
          record.failedCleanupEpoch = startedDropEpoch;
        } else {
          record.failedManualDelete = true;
        }
      } else if (action === "delete" && startedDropEpoch !== 0) {
        record.failedCleanupEpoch = startedDropEpoch;
      } else if (action === "delete") {
        record.failedManualDelete = true;
      }
      record.error = formatError(err);
      record.errorScope = "save";
      record.status = "error";
      record.saving = false;
      record.saveQueued = false;
      record.failedAction = action;
      emit();
      reportError(record.error);
      reconcile(record);
      return;
    }
    record.saving = false;
    record.status = computeStatus(record);
    emit();
    reconcile(record);
  };

  const requestWrite = (record: ThreadRecord) => {
    if (invalidated) return;
    if (record.saving) {
      record.saveQueued = true;
      return;
    }
    void performSave(record);
  };

  const openThread = async (threadId: string): Promise<void> => {
    if (detached || invalidated) return;
    const record = ensureRecord(threadId);
    activeThreadId = threadId;
    clearTimer(record);
    const myLoadEpoch = ++record.loadEpoch;
    const startWriteCompletedEpoch = record.writeCompletedEpoch;
    const startedDuringWrite = record.saving;
    record.loadSettled = false;
    record.serverKnown = false;
    record.serverVersion = null;
    record.ownPutVersion = null;
    record.ownPutRevision = 0;
    if (record.errorScope !== "save") {
      record.error = null;
      record.errorScope = null;
      record.conflictDraft = null;
    }
    record.status = "loading";
    emit();

    let stored = "";
    let fetchedVersion: string | null = null;
    try {
      const draft = (await opts.api(`/support/threads/${threadId}/draft`, {})) as
        | { body?: unknown; draftVersion?: unknown }
        | null;
      if (invalidated) return;
      stored = typeof draft?.body === "string" ? draft.body : "";
      fetchedVersion = typeof draft?.draftVersion === "string" ? draft.draftVersion : null;
    } catch (err) {
      if (invalidated) return;
      if (myLoadEpoch !== record.loadEpoch) return;
      record.loadSettled = true;
      const staleAgainstWrite =
        startedDuringWrite ||
        record.saving ||
        record.writeCompletedEpoch !== startWriteCompletedEpoch;
      if (staleAgainstWrite) {
        if (!record.saving) {
          reconcile(record);
        } else {
          record.status = computeStatus(record);
          emit();
        }
        return;
      }
      if (record.dropDraftEpoch !== 0 && record.dropDraftEpoch !== record.failedCleanupEpoch) {
        if (record.errorScope !== "save") {
          record.error = null;
          record.errorScope = null;
        }
        reconcile(record);
        return;
      }
      if (record.edited && record.revision !== record.ackedRevision && record.body.trim()) {
        if (record.errorScope === "save" && record.failedAction === "put") {
          record.status = computeStatus(record);
          emit();
          return;
        }
        if (record.errorScope !== "save") {
          record.error = null;
          record.errorScope = null;
        }
        scheduleSave(record);
        record.status = computeStatus(record);
        emit();
        return;
      }
      if (record.dropDraftEpoch !== 0 && record.dropDraftEpoch === record.failedCleanupEpoch) {
        clearCleanupIntent(record);
      }
      record.error = formatError(err);
      record.errorScope = "load";
      record.failedAction = null;
      record.status = "error";
      emit();
      reportError(record.error);
      return;
    }
    if (myLoadEpoch !== record.loadEpoch) return;

    record.loadSettled = true;
    const staleAgainstWrite =
      startedDuringWrite ||
      record.saving ||
      record.writeCompletedEpoch !== startWriteCompletedEpoch;
    if (!staleAgainstWrite) {
      record.serverKnown = true;
      record.savedBody = stored.trim();
      record.serverVersion = record.savedBody ? fetchedVersion : null;
      if (record.failedManualDelete && record.dropDraftEpoch === 0 && record.body.trim() === "") {
        record.edited = false;
        record.failedManualDelete = false;
        if (record.errorScope === "save" && record.failedAction === "delete") {
          record.error = null;
          record.errorScope = null;
          record.failedAction = null;
          record.conflictDraft = null;
        }
      }
      if (record.savedBody === "" && !record.ambiguousPut) {
        clearCleanupIntent(record);
        if (record.errorScope === "save" && record.failedAction === "delete" && record.body.trim() === "") {
          record.error = null;
          record.errorScope = null;
          record.failedAction = null;
          record.conflictDraft = null;
        }
      }
      if (record.dropDraftEpoch === 0 && !record.edited) {
        record.body = stored;
      }
    }
    if (record.errorScope !== "save") {
      record.error = null;
      record.errorScope = null;
      record.conflictDraft = null;
    }
    if (record.dropDraftEpoch !== 0) {
      if (!record.saving) {
        reconcile(record);
      } else {
        record.status = computeStatus(record);
        emit();
      }
      return;
    }
    if (record.errorScope === "save") {
      record.status = computeStatus(record);
      emit();
      return;
    }
    if (pendingAction(record)) {
      scheduleSave(record);
    } else {
      clearTimer(record);
      acknowledgeUnchangedEdit(record);
    }
    record.status = computeStatus(record);
    emit();
  };

  const setBody = (body: string) => {
    if (detached || invalidated) return;
    const record = activeThreadId ? records.get(activeThreadId) : undefined;
    if (!record) return;
    record.body = body;
    record.revision += 1;
    record.edited = true;
    record.error = null;
    record.errorScope = null;
    record.failedAction = null;
    record.conflictDraft = null;
    if (!record.loadSettled) {
      record.status = "loading";
      emit();
      return;
    }
    const action = pendingAction(record);
    record.status = computeStatus(record);
    if (action) scheduleSave(record);
    else {
      clearTimer(record);
      acknowledgeUnchangedEdit(record);
    }
    emit();
  };

  const retry = async (): Promise<void> => {
    if (detached || invalidated) return;
    const record = activeThreadId ? records.get(activeThreadId) : undefined;
    if (!record) return;
    if (record.errorScope === "load") {
      await openThread(record.threadId);
      return;
    }
    clearTimer(record);
    if (
      !record.saving &&
      !pendingAction(record, { explicitRetry: true }) &&
      !record.serverKnown &&
      record.failedManualDelete
    ) {
      await openThread(record.threadId);
      return;
    }
    if (record.errorScope === "save" && record.failedAction === "put" && record.conflictDraft === null && record.serverVersion !== null) {
      // Server draft was deleted by another tab (409 with currentDraft: null): explicit retry
      // clears stale serverVersion so the user's preserved text can be saved cleanly.
      await resolveConflictOverwrite(record.threadId);
      return;
    }
    await performSave(record, { explicitRetry: true });
  };

  const resolveConflictOverwrite = async (threadId: string): Promise<void> => {
    if (detached || invalidated) return;
    const record = records.get(threadId);
    if (!record) return;
    if (!record.conflictDraft && !(record.errorScope === "save" && record.failedAction === "put")) {
      return;
    }
    clearTimer(record);
    if (record.conflictDraft) {
      record.serverVersion = record.conflictDraft.draftVersion;
      record.serverKnown = true;
    } else {
      record.serverVersion = null;
      record.savedBody = "";
      record.serverKnown = true;
    }
    record.conflictDraft = null;
    record.error = null;
    record.errorScope = null;
    record.failedAction = null;
    await performSave(record, { explicitRetry: true });
  };

  const resolveConflictAdoptServer = (threadId: string): void => {
    if (detached || invalidated) return;
    const record = records.get(threadId);
    if (!record || !record.conflictDraft) return;
    clearTimer(record);
    const adopted = record.conflictDraft;
    record.body = adopted.body;
    record.savedBody = adopted.body.trim();
    record.serverVersion = adopted.draftVersion;
    record.serverKnown = true;
    record.ownPutVersion = null;
    record.ownPutRevision = 0;
    record.revision += 1;
    record.ackedRevision = record.revision;
    record.edited = false;
    record.ambiguousPut = false;
    record.ambiguousPutBody = null;
    record.conflictDraft = null;
    record.error = null;
    record.errorScope = null;
    record.failedAction = null;
    record.failedManualDelete = false;
    clearCleanupIntent(record);
    record.status = computeStatus(record);
    emit();
  };

  const markSent = (
    threadId: string,
    sentRevision: number,
    capturedServerVersion?: string | null,
  ) => {
    if (invalidated) return;
    const record = records.get(threadId);
    if (!record) return;
    if (!Number.isFinite(sentRevision)) {
      if (pendingAction(record)) scheduleSave(record);
      return;
    }
    const ownPutEligible =
      record.ownPutVersion !== null && record.ownPutRevision <= sentRevision
        ? record.ownPutVersion
        : null;
    // Prefer an eligible own-PUT version that completed between capture and send ACK over an older
    // captured token, while never adopting a late GET version.
    const expected =
      ownPutEligible ??
      (capturedServerVersion !== undefined
        ? capturedServerVersion
        : (record.loadSettled && !record.edited && sentRevision === record.revision
          ? record.serverVersion
          : null));
    const hadAmbiguousPut = record.ambiguousPut || record.failedAction === "put";
    const serverAlreadyEmpty = isConfirmedEmptyServer(record) && !hadAmbiguousPut;

    if (sentRevision !== record.revision) {
      if (hadAmbiguousPut) record.serverKnown = false;
      if (!serverAlreadyEmpty) {
        record.dropDraftEpoch = ++record.intentEpoch;
        record.failedCleanupEpoch = 0;
        record.cleanupExpectedVersion = expected;
        record.cleanupSentRevision = sentRevision;
        record.cleanupMode = "sent";
      }
      if (!record.body.trim()) {
        clearTimer(record);
        record.edited = false;
        record.error = null;
        record.errorScope = null;
        record.failedAction = null;
        record.conflictDraft = null;
        record.status = computeStatus(record);
        emit();
        if (!serverAlreadyEmpty) {
          requestWrite(record);
        }
        return;
      }
      if (pendingAction(record) && record.timer === null) scheduleSave(record);
      return;
    }

    clearTimer(record);
    record.body = "";
    record.edited = false;
    if (hadAmbiguousPut) record.serverKnown = false;
    record.dropDraftEpoch = serverAlreadyEmpty ? 0 : ++record.intentEpoch;
    record.failedCleanupEpoch = 0;
    record.cleanupExpectedVersion = serverAlreadyEmpty ? null : expected;
    record.cleanupSentRevision = serverAlreadyEmpty ? null : sentRevision;
    record.cleanupMode = serverAlreadyEmpty ? null : "sent";
    record.error = null;
    record.errorScope = null;
    record.failedAction = null;
    record.conflictDraft = null;
    record.status = computeStatus(record);
    emit();
    if (!serverAlreadyEmpty) {
      requestWrite(record);
    }
  };

  const discardDraft = (threadId: string) => {
    if (invalidated) return;
    const record = records.get(threadId);
    if (!record) return;
    const hadAmbiguousPut = record.ambiguousPut || record.failedAction === "put";
    const serverAlreadyEmpty = isConfirmedEmptyServer(record) && !hadAmbiguousPut;
    clearTimer(record);
    record.body = "";
    record.edited = false;
    if (hadAmbiguousPut) record.serverKnown = false;
    record.dropDraftEpoch = serverAlreadyEmpty ? 0 : ++record.intentEpoch;
    record.failedCleanupEpoch = 0;
    record.cleanupExpectedVersion = serverAlreadyEmpty ? null : record.serverVersion;
    record.cleanupSentRevision = null;
    record.cleanupMode = serverAlreadyEmpty ? null : "discard";
    record.error = null;
    record.errorScope = null;
    record.failedAction = null;
    record.conflictDraft = null;
    record.status = computeStatus(record);
    emit();
    if (!serverAlreadyEmpty) {
      requestWrite(record);
    }
  };

  const getServerVersion = (threadId: string): string | null =>
    records.get(threadId)?.serverVersion ?? null;

  const reattach = (nextOnError?: (message: string) => void) => {
    if (invalidated) return;
    detached = false;
    if (nextOnError !== undefined) onErrorHandler = nextOnError;
    emit();
  };

  const abortAll = () => {
    invalidated = true;
    detached = true;
    listeners.clear();
    for (const record of records.values()) {
      clearTimer(record);
    }
    records.clear();
  };

  const dispose = () => {
    if (invalidated) return;
    detached = true;
    listeners.clear();
    for (const record of records.values()) {
      const hadTimer = record.timer !== null;
      if (hadTimer) {
        clearTimer(record);
        requestWrite(record);
        continue;
      }
      if (record.loadSettled && !record.saving) {
        const action = pendingAction(record);
        if (action && !(record.error && action === record.failedAction)) {
          requestWrite(record);
        }
      }
    }
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: listener => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    openThread,
    setBody,
    retry,
    markSent,
    discardDraft,
    getServerVersion,
    resolveConflictOverwrite,
    resolveConflictAdoptServer,
    reattach,
    dispose,
    abortAll,
  };
}

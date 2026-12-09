import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import {
  createSupportDraftController,
  type SupportDraftApiFn,
} from "../../apps/web/src/workspaces/support-draft-autosave.js";

type Call = {
  path: string;
  method: string;
  body?: unknown;
};

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const formatError = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Lets the promise chain of the controller settle without touching the timers.
 *
 * The controller awaits the API call before it reports the new state, so the assertions have to
 * run after the microtasks of that call are done.
 */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

describe("LND-R4-01: reply draft autosave of the support workspace", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps a stored draft that arrives after the debounce and never deletes it", async () => {
    const calls: Call[] = [];
    const gate = deferred<{ body: string } | null>();
    const api: SupportDraftApiFn = async (path, options) => {
      const method = (options?.method ?? "GET").toUpperCase();
      calls.push({ path, method, body: options?.body });
      if (method === "GET") return gate.promise;
      return null;
    };
    const controller = createSupportDraftController({ api, formatError });

    const opening = controller.openThread("thread-1");

    // The debounce elapses while the stored draft is still on its way.
    await vi.advanceTimersByTimeAsync(800);
    await settle();
    expect(calls.filter(call => call.method !== "GET")).toEqual([]);

    gate.resolve({ body: "Черновик ответа" });
    await opening;

    expect(controller.getSnapshot().body).toBe("Черновик ответа");
    expect(controller.getSnapshot().status).toBe("saved");
    expect(calls.filter(call => call.method === "DELETE")).toEqual([]);
    expect(calls.filter(call => call.method === "PUT")).toEqual([]);
  });

  it("keeps a failed save unsaved, reports it and sends the same body again on a retry", async () => {
    const calls: Call[] = [];
    const errors: string[] = [];
    let failNextPut = true;
    const api: SupportDraftApiFn = async (path, options) => {
      const method = (options?.method ?? "GET").toUpperCase();
      calls.push({ path, method, body: options?.body });
      if (method === "GET") return null;
      if (method === "PUT" && failNextPut) {
        failNextPut = false;
        throw new Error("Сеть недоступна");
      }
      return null;
    };
    const controller = createSupportDraftController({
      api,
      formatError,
      onError: message => errors.push(message),
    });

    await controller.openThread("thread-2");
    controller.setBody("Привет, клиент");
    await vi.advanceTimersByTimeAsync(800);
    await settle();

    // The server did not confirm the draft: the text stays unsaved and the operator is told.
    expect(controller.getSnapshot().status).toBe("error");
    expect(controller.getSnapshot().body).toBe("Привет, клиент");
    expect(controller.getSnapshot().savedBody).toBe("");
    expect(errors).toEqual(["Сеть недоступна"]);

    const putsBefore = calls.filter(call => call.method === "PUT").length;
    await controller.retry();
    await vi.advanceTimersByTimeAsync(0);
    await settle();

    const puts = calls.filter(call => call.method === "PUT");
    expect(puts).toHaveLength(putsBefore + 1);
    expect(puts[putsBefore].body).toEqual({ body: "Привет, клиент", expectedVersion: null });
    expect(controller.getSnapshot().status).toBe("saved");
    expect(controller.getSnapshot().savedBody).toBe("Привет, клиент");
  });

  it("does not send a confirmed text twice and restores it in a fresh controller", async () => {
    const calls: Call[] = [];
    let stored: { body: string } | null = null;
    const api: SupportDraftApiFn = async (path, options) => {
      const method = (options?.method ?? "GET").toUpperCase();
      calls.push({ path, method, body: options?.body });
      if (method === "GET") return stored;
      if (method === "PUT") {
        stored = { body: String((options?.body as { body: string }).body) };
      }
      return null;
    };
    const controller = createSupportDraftController({ api, formatError });

    await controller.openThread("thread-3");
    controller.setBody("Ответ сохранён");
    await vi.advanceTimersByTimeAsync(800);
    await settle();

    expect(controller.getSnapshot().status).toBe("saved");
    expect(calls.filter(call => call.method === "PUT")).toHaveLength(1);

    // The very same text must not produce a second request.
    controller.setBody("Ответ сохранён");
    await vi.advanceTimersByTimeAsync(800);
    await settle();
    expect(calls.filter(call => call.method === "PUT")).toHaveLength(1);

    // A reload brings the confirmed text back.
    const reloaded = createSupportDraftController({ api, formatError });
    await reloaded.openThread("thread-3");
    expect(reloaded.getSnapshot().body).toBe("Ответ сохранён");
    expect(reloaded.getSnapshot().status).toBe("saved");
    expect(calls.filter(call => call.method === "PUT")).toHaveLength(1);
  });

  it("deletes the stored draft when the operator clears the field after the load", async () => {
    const calls: Call[] = [];
    const api: SupportDraftApiFn = async (path, options) => {
      const method = (options?.method ?? "GET").toUpperCase();
      calls.push({ path, method, body: options?.body });
      if (method === "GET") return { body: "Черновик ответа" };
      return null;
    };
    const controller = createSupportDraftController({ api, formatError });

    await controller.openThread("thread-4");
    expect(controller.getSnapshot().body).toBe("Черновик ответа");

    controller.setBody("");
    await vi.advanceTimersByTimeAsync(800);
    await settle();

    expect(calls.filter(call => call.method === "DELETE")).toHaveLength(1);
    expect(controller.getSnapshot().status).toBe("clean");
  });

  it("deletes nothing when the draft load failed", async () => {
    const calls: Call[] = [];
    const errors: string[] = [];
    const api: SupportDraftApiFn = async (path, options) => {
      const method = (options?.method ?? "GET").toUpperCase();
      calls.push({ path, method, body: options?.body });
      if (method === "GET") throw new Error("Черновик недоступен");
      return null;
    };
    const controller = createSupportDraftController({
      api,
      formatError,
      onError: message => errors.push(message),
    });

    await controller.openThread("thread-5");
    await vi.advanceTimersByTimeAsync(800);
    await settle();

    expect(controller.getSnapshot().status).toBe("error");
    expect(controller.getSnapshot().body).toBe("");
    expect(errors).toEqual(["Черновик недоступен"]);
    expect(calls.filter(call => call.method !== "GET")).toEqual([]);
  });

  it("never overwrites the text of the operator with a late draft response", async () => {
    const calls: Call[] = [];
    const gate = deferred<{ body: string } | null>();
    const api: SupportDraftApiFn = async (path, options) => {
      const method = (options?.method ?? "GET").toUpperCase();
      calls.push({ path, method, body: options?.body });
      if (method === "GET") return gate.promise;
      return null;
    };
    const controller = createSupportDraftController({ api, formatError });

    const opening = controller.openThread("thread-6");
    controller.setBody("Мой ответ");

    gate.resolve({ body: "Черновик прошлого раза" });
    await opening;

    expect(controller.getSnapshot().body).toBe("Мой ответ");
    await vi.advanceTimersByTimeAsync(800);
    await settle();

    const puts = calls.filter(call => call.method === "PUT");
    expect(puts).toHaveLength(1);
    expect(puts[0].body).toEqual({ body: "Мой ответ", expectedVersion: null });
    expect(controller.getSnapshot().status).toBe("saved");
  });
});

/**
 * Lets the promise chain of the controller settle.
 *
 * A write can trigger the next one — the reconciliation compares the box with the confirmed state
 * of the server and writes the difference away — so more turns of the microtask queue are needed
 * than for a single request.
 */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

function makeConflictError(
  code: string,
  details: Record<string, unknown>,
): Error & { status: number; code: string; details: Record<string, unknown> } {
  const err = new Error(code) as Error & {
    status: number;
    code: string;
    details: Record<string, unknown>;
  };
  err.status = 409;
  err.code = code;
  err.details = details;
  return err;
}

/**
 * A fake server for the draft endpoint with CAS `draftVersion`, `PUT expectedVersion`,
 * and `DELETE ?expectedVersion=` / `?forceDiscard=true` enforcement.
 */
function draftServer() {
  const calls: Call[] = [];
  const stored = new Map<
    string,
    { threadId: string; body: string; version: number; draftVersion: string; updatedAt: string }
  >();
  let nextSeq = 0;
  const gate = deferred<null>();
  let gated = true;
  const threadOf = (path: string) => path.split("?")[0].split("/")[3] ?? "";
  const api: SupportDraftApiFn = async (path, options) => {
    const method = (options?.method ?? "GET").toUpperCase();
    calls.push({ path, method, body: options?.body });
    const threadId = threadOf(path);
    if (method === "GET") return stored.get(threadId) ?? null;
    if (method === "PUT") {
      if (gated) await gate.promise;
      const payload = options?.body as { body: string; expectedVersion?: string | null };
      const existing = stored.get(threadId) ?? null;
      const expectedVersion = payload.expectedVersion ?? null;
      if ((existing?.draftVersion ?? null) !== expectedVersion) {
        throw makeConflictError("DRAFT_VERSION_CONFLICT", { currentDraft: existing });
      }
      const version = existing ? existing.version + 1 : 1;
      const draftId = existing
        ? existing.draftVersion.split(":")[0]
        : `00000000-0000-4000-8000-${String(++nextSeq).padStart(12, "0")}`;
      const next = {
        threadId,
        body: String(payload.body),
        version,
        draftVersion: `${draftId}:${version}`,
        updatedAt: `2026-12-09T00:00:${String(version).padStart(2, "0")}Z`,
      };
      stored.set(threadId, next);
      return next;
    }
    if (method === "DELETE") {
      const url = new URL(path, "http://localhost");
      const expectedVersion = url.searchParams.get("expectedVersion");
      const forceDiscard = url.searchParams.get("forceDiscard") === "true";
      const existing = stored.get(threadId) ?? null;
      if (!forceDiscard && expectedVersion && existing && existing.draftVersion !== expectedVersion) {
        throw makeConflictError("DRAFT_VERSION_CONFLICT", {
          currentDraftVersion: existing.draftVersion,
          currentDraft: existing,
        });
      }
      stored.delete(threadId);
      return {
        threadId,
        deleted: Boolean(existing),
        conflict: false,
        currentDraftVersion: null,
      };
    }
    return null;
  };
  const putDirect = (threadId: string, body: string) => {
    const existing = stored.get(threadId);
    const version = existing ? existing.version + 1 : 1;
    const draftId = existing
      ? existing.draftVersion.split(":")[0]
      : `00000000-0000-4000-8000-${String(++nextSeq).padStart(12, "0")}`;
    const next = {
      threadId,
      body,
      version,
      draftVersion: `${draftId}:${version}`,
      updatedAt: `2026-12-09T00:00:${String(version).padStart(2, "0")}Z`,
    };
    stored.set(threadId, next);
    return next;
  };
  return {
    calls,
    api,
    putDirect,
    getStored: (threadId: string) => stored.get(threadId) ?? null,
    /** Lets the pending PUT finish. */
    release: () => {
      gated = false;
      gate.resolve(null);
    },
  };
}

describe("LND-R5-01 and LND-R5-02: the send confirmation and the draft writes", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps the text that was typed while the message was on its way and saves it", async () => {
    const server = draftServer();
    server.release();
    const controller = createSupportDraftController({ api: server.api, formatError });

    await controller.openThread("thread-r5-1");
    controller.setBody("Ответ, который уходит клиенту");
    // The workspace captures the revision of the text it sends.
    const sentRevision = controller.getSnapshot().revision;
    // The operator types on while the message is on its way.
    controller.setBody("Новый текст, который ещё не отправлен");

    controller.markSent("thread-r5-1", sentRevision);
    await vi.advanceTimersByTimeAsync(800);
    await flush();

    expect(controller.getSnapshot().body).toBe("Новый текст, который ещё не отправлен");
    expect(server.getStored("thread-r5-1")?.body).toBe("Новый текст, который ещё не отправлен");
    expect(controller.getSnapshot().status).toBe("saved");
    expect(server.calls.filter(call => call.method === "DELETE")).toEqual([]);

    // A reload brings the newer text back.
    const reloaded = createSupportDraftController({ api: server.api, formatError });
    await reloaded.openThread("thread-r5-1");
    expect(reloaded.getSnapshot().body).toBe("Новый текст, который ещё не отправлен");
  });

  it("does not let a stale acknowledgement erase the new edit or change the selected thread", async () => {
    const server = draftServer();
    server.release();
    const controller = createSupportDraftController({ api: server.api, formatError });

    await controller.openThread("thread-a");
    controller.setBody("Ответ, который уходит клиенту");
    const sentRevision = controller.getSnapshot().revision;
    controller.setBody("Правка, написанная до подтверждения");

    // The operator opens another thread while the message is on its way.
    await controller.openThread("thread-b");
    controller.setBody("Ответ по второму обращению");

    controller.markSent("thread-a", sentRevision);
    await vi.advanceTimersByTimeAsync(800);
    await flush();

    // The acknowledgement of the sent message does not touch the selection.
    expect(controller.getSnapshot().threadId).toBe("thread-b");
    expect(controller.getSnapshot().body).toBe("Ответ по второму обращению");

    // The newer text of the first thread survived it and was saved.
    await controller.openThread("thread-a");
    expect(controller.getSnapshot().body).toBe("Правка, написанная до подтверждения");
    expect(server.getStored("thread-a")?.body).toBe("Правка, написанная до подтверждения");
  });

  it("deletes the stored draft of a cleared box even while the PUT of that box is running", async () => {
    const server = draftServer();
    const controller = createSupportDraftController({ api: server.api, formatError });

    await controller.openThread("thread-r5-2");
    controller.setBody("Черновик ответа");
    await vi.advanceTimersByTimeAsync(800);
    await flush();
    expect(server.calls.filter(call => call.method === "PUT")).toHaveLength(1);

    // The operator clears the box while the PUT is still running.
    controller.setBody("");
    server.release();
    await flush();

    // The server holds the text no more and the box is not stuck in a "dirty" state without a
    // pending save.
    expect(server.getStored("thread-r5-2")).toBeNull();
    expect(server.calls.filter(call => call.method === "DELETE")).toHaveLength(1);
    expect(controller.getSnapshot().body).toBe("");
    expect(controller.getSnapshot().status).toBe("clean");
  });

  it("ends in the same state when the cleared text is typed again while the PUT is running", async () => {
    const server = draftServer();
    const controller = createSupportDraftController({ api: server.api, formatError });

    await controller.openThread("thread-r5-3");
    controller.setBody("Черновик ответа");
    await vi.advanceTimersByTimeAsync(800);
    await flush();

    controller.setBody("");
    controller.setBody("Черновик ответа");
    server.release();
    await flush();

    expect(server.getStored("thread-r5-3")?.body).toBe("Черновик ответа");
    expect(controller.getSnapshot().body).toBe("Черновик ответа");
    expect(controller.getSnapshot().status).toBe("saved");
    expect(server.calls.filter(call => call.method === "PUT")).toHaveLength(1);
    expect(server.calls.filter(call => call.method === "DELETE")).toEqual([]);
  });

  it("waits for the running PUT before it removes the sent answer from the server", async () => {
    const server = draftServer();
    const controller = createSupportDraftController({ api: server.api, formatError });

    await controller.openThread("thread-r5-4");
    controller.setBody("Отправленный ответ");
    await vi.advanceTimersByTimeAsync(800);
    await flush();

    const sentRevision = controller.getSnapshot().revision;
    controller.markSent("thread-r5-4", sentRevision);
    server.release();
    await flush();

    // The removal comes after the write that is still running, not before it.
    expect(server.calls.map(call => call.method)).toEqual(["GET", "PUT", "DELETE"]);
    expect(server.getStored("thread-r5-4")).toBeNull();
    expect(controller.getSnapshot().body).toBe("");
    expect(controller.getSnapshot().status).toBe("clean");

    // A reload does not bring the sent answer back as a draft.
    const reloaded = createSupportDraftController({ api: server.api, formatError });
    await reloaded.openThread("thread-r5-4");
    expect(reloaded.getSnapshot().body).toBe("");
  });

  it("removes the sent answer without waiting for the debounce", async () => {
    const server = draftServer();
    server.release();
    const controller = createSupportDraftController({ api: server.api, formatError });

    await controller.openThread("thread-r5-5");
    controller.setBody("Отправленный ответ");
    await vi.advanceTimersByTimeAsync(800);
    await flush();
    expect(server.getStored("thread-r5-5")?.body).toBe("Отправленный ответ");

    const sentRevision = controller.getSnapshot().revision;
    controller.markSent("thread-r5-5", sentRevision);
    await flush();

    expect(server.calls.filter(call => call.method === "DELETE")).toHaveLength(1);
    expect(server.getStored("thread-r5-5")).toBeNull();
  });

  it("skips unconditional DELETE when the load of the draft failed so an unseen cross-tab draft survives (Gate B #2)", async () => {
    // The load of the draft failed, so the client never received a draftVersion and does not know
    // what the server holds (another tab may have saved a newer draft). Automated send cleanup
    // clears the local composer without sending an unconditional DELETE or forceDiscard.
    const calls: Call[] = [];
    const api: SupportDraftApiFn = async (path, options) => {
      const method = (options?.method ?? "GET").toUpperCase();
      calls.push({ path, method, body: options?.body });
      if (method === "GET") throw new Error("Черновик недоступен");
      return null;
    };
    const controller = createSupportDraftController({ api, formatError });

    await controller.openThread("thread-r5-7");
    expect(controller.getSnapshot().status).toBe("error");

    controller.setBody("Отправленный ответ");
    controller.markSent("thread-r5-7", controller.getSnapshot().revision, null);
    await settle();

    expect(calls.filter(call => call.method === "DELETE")).toHaveLength(0);
    expect(controller.getSnapshot().status).toBe("clean");
    expect(controller.getSnapshot().body).toBe("");
  });

  it("drops the draft of a closed thread and removes it from the server", async () => {
    const server = draftServer();
    server.release();
    const controller = createSupportDraftController({ api: server.api, formatError });

    await controller.openThread("thread-r5-6");
    controller.setBody("Черновик закрытого обращения");
    await vi.advanceTimersByTimeAsync(800);
    await flush();
    expect(server.getStored("thread-r5-6")?.body).toBe("Черновик закрытого обращения");

    controller.discardDraft("thread-r5-6");
    await flush();

    expect(controller.getSnapshot().body).toBe("");
    expect(controller.getSnapshot().status).toBe("clean");
    expect(server.getStored("thread-r5-6")).toBeNull();
    expect(server.calls.filter(call => call.method === "DELETE")).toHaveLength(1);
  });

  it("leaves every draft write of the workspace to the controller and uses apiRaw", async () => {
    const source = await readFile(
      new URL("../../apps/web/src/workspaces/SupportClaimsWorkspace.tsx", import.meta.url),
      "utf8",
    );
    // The workspace must not delete the draft behind the back of the controller: a DELETE that
    // overtakes a running PUT brings the sent answer back.
    expect(source).not.toMatch(/draft`[^\n]*method:\s*"DELETE"/);
    expect(source).not.toMatch(/\bfetch\s*\(/);
    expect(source).toContain("markSent(targetThreadId, capturedRevision, capturedServerVersion)");
    expect(source).toContain("discardDraft(targetThreadId)");
  });

  it("LND-PRE-07: dispose() flushes pending debounced PUT instead of losing the edit", async () => {
    const server = draftServer();
    server.release();
    const onError = vi.fn();
    const controller = createSupportDraftController({ api: server.api, formatError, onError });

    await controller.openThread("thread-pre07-put");
    controller.setBody("Несохранённая правка перед уходом");
    // Unmount before 800ms debounce fires
    controller.dispose();
    await flush();

    expect(server.calls.filter(call => call.method === "PUT")).toHaveLength(1);
    expect(server.getStored("thread-pre07-put")?.body).toBe("Несохранённая правка перед уходом");
    expect(onError).not.toHaveBeenCalled();
  });

  it("LND-PRE-07: dispose() during in-flight send still lets late markSent() delete the server draft", async () => {
    const server = draftServer();
    server.release();
    const controller = createSupportDraftController({ api: server.api, formatError });

    await controller.openThread("thread-pre07-sent");
    controller.setBody("Отправляемый ответ");
    await vi.advanceTimersByTimeAsync(800);
    await flush();
    expect(server.getStored("thread-pre07-sent")?.body).toBe("Отправляемый ответ");

    const capturedRevision = controller.getSnapshot().revision;
    // Operator navigates away while POST /messages is in flight
    controller.dispose();
    // POST /messages succeeds after unmount and calls markSent
    controller.markSent("thread-pre07-sent", capturedRevision);
    await flush();

    expect(server.calls.filter(call => call.method === "DELETE")).toHaveLength(1);
    expect(server.getStored("thread-pre07-sent")).toBeNull();

    // Remounting reattaches cleanly to the same controller
    const snapshots: string[] = [];
    controller.reattach();
    controller.subscribe(snap => snapshots.push(snap.body));
    await controller.openThread("thread-pre07-sent");
    expect(controller.getSnapshot().body).toBe("");
    expect(controller.getSnapshot().status).toBe("clean");
  });
});

describe("RC-B2 / LND-REL-02 / N00-Q03: draft CAS & cross-tab preservation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("1. A read v1 -> B PUT v2 -> A markSent(..., v1) leaves Tab B's v2 untouched", async () => {
    const server = draftServer();
    server.release();
    const v1 = server.putDirect("thread-cas-1", "Tab A draft v1");

    const controllerA = createSupportDraftController({ api: server.api, formatError });
    await controllerA.openThread("thread-cas-1");
    expect(controllerA.getServerVersion("thread-cas-1")).toBe(v1.draftVersion);

    // Tab B saves a newer draft v2 on the server.
    const v2 = server.putDirect("thread-cas-1", "Tab B newer draft v2");

    const sentRevision = controllerA.getSnapshot().revision;
    const capturedServerVersion = controllerA.getServerVersion("thread-cas-1");
    controllerA.markSent("thread-cas-1", sentRevision, capturedServerVersion);
    await flush();

    // Conditional DELETE used v1, hit 409 DRAFT_VERSION_CONFLICT, and preserved v2 cleanly.
    const deleteCalls = server.calls.filter(c => c.method === "DELETE");
    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0].path).toContain(`expectedVersion=${encodeURIComponent(v1.draftVersion)}`);
    expect(deleteCalls[0].path).not.toContain("forceDiscard");
    expect(server.getStored("thread-cas-1")).toEqual(v2);
    expect(controllerA.getSnapshot().body).toBe("");
    expect(controllerA.getSnapshot().status).toBe("clean");
    expect(controllerA.getSnapshot().error).toBeNull();
  });

  it("2. N00-Q03: captured non-null v1 + late GET returning v2 still uses v1 in markSent, NOT v2", async () => {
    const server = draftServer();
    server.release();
    const v1 = server.putDirect("thread-cas-2", "Tab A draft v1");

    const controllerA = createSupportDraftController({ api: server.api, formatError });
    await controllerA.openThread("thread-cas-2");

    // Capture version v1 BEFORE sendMessage, as SupportClaimsWorkspace does.
    const sentRevision = controllerA.getSnapshot().revision;
    const capturedVersion = controllerA.getServerVersion("thread-cas-2");
    expect(capturedVersion).toBe(v1.draftVersion);

    // Tab B saves v2 and a late GET updates Tab A's snapshot before markSent runs.
    const v2 = server.putDirect("thread-cas-2", "Tab B newer draft v2");
    await controllerA.openThread("thread-cas-2");
    expect(controllerA.getServerVersion("thread-cas-2")).toBe(v2.draftVersion);

    controllerA.markSent("thread-cas-2", sentRevision, capturedVersion);
    await flush();

    const deleteCalls = server.calls.filter(c => c.method === "DELETE");
    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0].path).toContain(`expectedVersion=${encodeURIComponent(v1.draftVersion)}`);
    expect(deleteCalls[0].path).not.toContain(encodeURIComponent(v2.draftVersion));
    expect(server.getStored("thread-cas-2")).toEqual(v2);
  });

  it("3. captured null + pending own PUT (rev 1 <= sentRev 2) commits v1 -> conditional DELETE cleans up v1", async () => {
    const server = draftServer();
    const controller = createSupportDraftController({ api: server.api, formatError });

    await controller.openThread("thread-cas-3");
    // rev 1: start PUT while server is empty (capturedServerVersion is null).
    controller.setBody("Draft rev 1");
    await vi.advanceTimersByTimeAsync(800);
    expect(server.calls.filter(c => c.method === "PUT")).toHaveLength(1);

    // rev 2: user types another char before clicking Send (while PUT rev 1 is still in-flight).
    controller.setBody("Draft rev 1!");
    const sentRev = controller.getSnapshot().revision;
    const capturedVer = controller.getServerVersion("thread-cas-3");
    expect(sentRev).toBe(2);
    expect(capturedVer).toBeNull();

    // Send finishes while PUT rev 1 (putRevision=1 <= sentRev=2) is still in-flight.
    controller.markSent("thread-cas-3", sentRev, capturedVer);
    server.release();
    await flush();

    // PUT committed v1, then conditional DELETE with v1 cleaned it up.
    const deleteCalls = server.calls.filter(c => c.method === "DELETE");
    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0].path).toMatch(/expectedVersion=00000000-0000-4000-8000-\d+%3A1/);
    expect(server.getStored("thread-cas-3")).toBeNull();
    expect(controller.getSnapshot().status).toBe("clean");
    expect(controller.getSnapshot().body).toBe("");
  });

  it("3b. pending own PUT for newer post-send edit (rev 2 > sentRev 1) is NOT deleted by markSent(rev 1)", async () => {
    const server = draftServer();
    const controller = createSupportDraftController({ api: server.api, formatError });

    await controller.openThread("thread-cas-3b");
    controller.setBody("Sent rev 1");
    const sentRev = controller.getSnapshot().revision;
    const capturedVer = controller.getServerVersion("thread-cas-3b");

    // User types a new unsent reply (rev 2) and its PUT starts before markSent(rev 1) arrives.
    controller.setBody("New unsent rev 2");
    await vi.advanceTimersByTimeAsync(800);

    controller.markSent("thread-cas-3b", sentRev, capturedVer);
    server.release();
    await flush();

    expect(server.calls.filter(c => c.method === "DELETE")).toEqual([]);
    expect(server.getStored("thread-cas-3b")?.body).toBe("New unsent rev 2");
    expect(controller.getSnapshot().body).toBe("New unsent rev 2");
  });

  it("4a. lost PUT response (ambiguousPutBody) -> reconciling GET never adopts an unowned GET version for automated DELETE (Gate B P1 #3)", async () => {
    const server = draftServer();
    server.release();
    let failNextPut = true;
    const api: SupportDraftApiFn = async (path, options) => {
      const method = (options?.method ?? "GET").toUpperCase();
      if (method === "PUT" && failNextPut) {
        failNextPut = false;
        // Commit on server, then drop response before ACK reaches client.
        await server.api(path, options);
        throw new Error("Network timeout before ACK");
      }
      return server.api(path, options);
    };

    const controller = createSupportDraftController({ api, formatError });
    await controller.openThread("thread-cas-4a");
    controller.setBody("Ambiguous reply");
    await vi.advanceTimersByTimeAsync(800);
    await flush();

    expect(controller.getServerVersion("thread-cas-4a")).toBeNull();
    expect(server.getStored("thread-cas-4a")?.body).toBe("Ambiguous reply");

    const sentRev = controller.getSnapshot().revision;
    controller.markSent("thread-cas-4a", sentRev, null);
    await flush();

    // Must NOT treat matching GET text as proof of ownership (another tab could have saved same text).
    expect(server.calls.map(c => c.method)).toEqual(["GET", "PUT", "GET"]);
    expect(controller.getServerVersion("thread-cas-4a")).toBeNull();
    expect(controller.getSnapshot().status).toBe("clean");
  });

  it("4b. lost PUT response (ambiguousPutBody) -> reconciling GET sees Tab B's different body -> preserves Tab B's draft", async () => {
    const server = draftServer();
    server.release();
    let failNextPut = true;
    const api: SupportDraftApiFn = async (path, options) => {
      const method = (options?.method ?? "GET").toUpperCase();
      if (method === "PUT" && failNextPut) {
        failNextPut = false;
        await server.api(path, options);
        throw new Error("Network timeout before ACK");
      }
      return server.api(path, options);
    };

    const controller = createSupportDraftController({ api, formatError });
    await controller.openThread("thread-cas-4b");
    controller.setBody("Tab A ambiguous reply");
    await vi.advanceTimersByTimeAsync(800);
    await flush();

    // Tab B overwrites the draft before Tab A sends.
    const tabBDraft = server.putDirect("thread-cas-4b", "Tab B newer reply");

    const sentRev = controller.getSnapshot().revision;
    controller.markSent("thread-cas-4b", sentRev, null);
    await flush();

    expect(server.calls.map(c => c.method)).toEqual(["GET", "PUT", "GET"]);
    expect(server.getStored("thread-cas-4b")).toEqual(tabBDraft);
    expect(controller.getSnapshot().body).toBe("");
    expect(controller.getSnapshot().status).toBe("clean");
  });

  it("5. stale PUT receives 409 DRAFT_VERSION_CONFLICT -> preserves local text, pauses autosave, and supports Overwrite / Adopt", async () => {
    const server = draftServer();
    server.release();
    const controller = createSupportDraftController({ api: server.api, formatError });

    await controller.openThread("thread-cas-5");
    // Tab B creates a draft while Tab A thought the thread was empty (expectedVersion: null).
    const tabBDraft = server.putDirect("thread-cas-5", "Tab B draft");

    controller.setBody("Tab A local unsaved text");
    await vi.advanceTimersByTimeAsync(800);
    await flush();

    // Local text preserved, autosave paused, conflictDraft populated.
    expect(controller.getSnapshot().status).toBe("error");
    expect(controller.getSnapshot().errorScope).toBe("save");
    expect(controller.getSnapshot().body).toBe("Tab A local unsaved text");
    expect(controller.getSnapshot().conflictDraft).toEqual({
      body: tabBDraft.body,
      draftVersion: tabBDraft.draftVersion,
      updatedAt: tabBDraft.updatedAt,
    });
    expect(server.getStored("thread-cas-5")).toEqual(tabBDraft);

    // No automatic retry loop on timers.
    const putCountAtConflict = server.calls.filter(c => c.method === "PUT").length;
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(server.calls.filter(c => c.method === "PUT")).toHaveLength(putCountAtConflict);

    // Operator chooses Overwrite -> adopts conflictDraft.draftVersion and saves local text.
    await controller.resolveConflictOverwrite("thread-cas-5");
    await flush();
    expect(controller.getSnapshot().status).toBe("saved");
    expect(controller.getSnapshot().conflictDraft).toBeNull();
    expect(server.getStored("thread-cas-5")?.body).toBe("Tab A local unsaved text");

    // Second conflict: Tab B updates again, operator chooses Adopt Server.
    const tabB2 = server.putDirect("thread-cas-5", "Tab B v3 text");
    controller.setBody("Another Tab A edit");
    await vi.advanceTimersByTimeAsync(800);
    await flush();
    expect(controller.getSnapshot().status).toBe("error");
    expect(controller.getSnapshot().conflictDraft?.draftVersion).toBe(tabB2.draftVersion);

    controller.resolveConflictAdoptServer("thread-cas-5");
    expect(controller.getSnapshot().body).toBe("Tab B v3 text");
    expect(controller.getSnapshot().serverVersion).toBe(tabB2.draftVersion);
    expect(controller.getSnapshot().status).toBe("saved");
    expect(controller.getSnapshot().conflictDraft).toBeNull();
  });

  it("6. deliberate discardDraft uses forceDiscard=true when version unknown, whereas markSent NEVER passes forceDiscard=true", async () => {
    const server = draftServer();
    server.release();
    server.putDirect("thread-cas-6a", "Server draft");
    server.putDirect("thread-cas-6b", "Server draft");

    const apiFailGet: SupportDraftApiFn = async (path, options) => {
      if ((options?.method ?? "GET").toUpperCase() === "GET") {
        throw new Error("GET 502");
      }
      return server.api(path, options);
    };

    // Case A: markSent with unknown version -> NO DELETE, NO forceDiscard=true.
    const ctrlSent = createSupportDraftController({ api: apiFailGet, formatError });
    await ctrlSent.openThread("thread-cas-6a");
    ctrlSent.setBody("Local reply");
    ctrlSent.markSent("thread-cas-6a", ctrlSent.getSnapshot().revision, null);
    await flush();
    expect(server.calls.filter(c => c.method === "DELETE")).toHaveLength(0);
    expect(server.getStored("thread-cas-6a")?.body).toBe("Server draft");

    // Case B: deliberate discardDraft with unknown version -> passes forceDiscard=true.
    const ctrlDiscard = createSupportDraftController({ api: apiFailGet, formatError });
    await ctrlDiscard.openThread("thread-cas-6b");
    ctrlDiscard.discardDraft("thread-cas-6b");
    await flush();
    const deleteCalls = server.calls.filter(c => c.method === "DELETE");
    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0].path).toContain("forceDiscard=true");
    expect(server.getStored("thread-cas-6b")).toBeNull();
  });

  it("7. positive control: own acknowledged sent draft v1 IS deleted cleanly with expectedVersion", async () => {
    const server = draftServer();
    server.release();
    const controller = createSupportDraftController({ api: server.api, formatError });

    await controller.openThread("thread-cas-7");
    controller.setBody("Own acknowledged draft");
    await vi.advanceTimersByTimeAsync(800);
    await flush();

    const v1 = server.getStored("thread-cas-7");
    expect(v1).not.toBeNull();
    const sentRev = controller.getSnapshot().revision;
    const capturedVer = controller.getServerVersion("thread-cas-7");
    expect(capturedVer).toBe(v1?.draftVersion);

    controller.markSent("thread-cas-7", sentRev, capturedVer);
    await flush();

    const deleteCalls = server.calls.filter(c => c.method === "DELETE");
    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0].path).toContain(`expectedVersion=${encodeURIComponent(v1!.draftVersion)}`);
    expect(server.getStored("thread-cas-7")).toBeNull();
    expect(controller.getSnapshot().status).toBe("clean");
    expect(controller.getSnapshot().body).toBe("");
  });
});

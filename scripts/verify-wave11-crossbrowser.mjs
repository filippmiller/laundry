#!/usr/bin/env node
/* global Blob, window, navigator, indexedDB, Event */
/**
 * Cross-browser (Chromium + WebKit desktop + WebKit mobile) E2E verification suite
 * for Wave 11 actor-scoped offline evidence (`L11-A04`).
 *
 * Modes:
 *   1. Against an already-running stand (e.g. CI `smoke` job):
 *      APP_URL=http://127.0.0.1:3000 node scripts/verify-wave11-crossbrowser.mjs
 *   2. Spawned API serving `dist/web` (reuses DATABASE_URL if set, avoids port 3000 rate limits):
 *      VERIFY_SPAWN_APP=1 VERIFY_API_PORT=3128 node scripts/verify-wave11-crossbrowser.mjs
 *   3. Standalone (default when APP_URL is unset):
 *      Spins up a disposable embedded-postgres cluster (unless DATABASE_URL is provided),
 *      runs Drizzle migrations, builds/uses `dist/web`, spawns `src/api/server.ts` on an
 *      ephemeral port, runs all engines, and tears everything down in `finally`.
 *
 * Receipt:
 *   Written to `RECEIPT_OUT` when set, otherwise `temp/ci-artifacts/verify-wave11-crossbrowser.json`
 *   so the git working tree stays clean.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import EmbeddedPostgres from "embedded-postgres";
import { chromium, webkit } from "playwright";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const EVIDENCE_DB_NAME = "laundry_evidence_queue";
const EVIDENCE_STORE = "evidence";
const EVIDENCE_DB_VERSION = 2;
const LEGACY_QUARANTINE_ACTOR_KEY = "__legacy_quarantine__";

const ENGINES = [
  {
    id: "chromium-desktop",
    browserName: "chromium",
    browserType: chromium,
    offlineSimulationMode: "cdp_context_setOffline",
    contextOptions: { viewport: { width: 1280, height: 800 } },
  },
  {
    id: "webkit-desktop",
    browserName: "webkit",
    browserType: webkit,
    offlineSimulationMode: "route_abort_plus_navigator_onLine_override",
    contextOptions: { viewport: { width: 1280, height: 800 } },
  },
  {
    id: "webkit-mobile-390x844",
    browserName: "webkit",
    browserType: webkit,
    offlineSimulationMode: "route_abort_plus_navigator_onLine_override",
    // Do NOT pass `isMobile: true` on Playwright WebKit desktop contexts (WebKit throws on it).
    contextOptions: { viewport: { width: 390, height: 844 }, hasTouch: true },
  },
];

const results = [];

function record(id, name, status, detail, extra = undefined) {
  results.push(extra ? { id, name, status, detail, ...extra } : { id, name, status, detail });
  console.log(`CHECK ${id} ${name}: ${status} — ${detail}`);
}

async function runCheck(id, name, task) {
  const start = Date.now();
  try {
    const out = await task();
    const detail = typeof out === "string" ? out : out.detail;
    const extra = typeof out === "object" && out !== null ? out.extra : undefined;
    record(id, name, "PASS", detail, { durationMs: Date.now() - start, ...(extra ?? {}) });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    record(id, name, "FAIL", message, {
      durationMs: Date.now() - start,
      stack: err instanceof Error ? err.stack : undefined,
    });
    throw err;
  }
}

const sleep = ms => new Promise(done => setTimeout(done, ms));

async function until(predicate, message, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    const remaining = Math.max(1, deadline - Date.now());
    let timer;
    try {
      const value = await Promise.race([
        Promise.resolve().then(predicate),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Predicate exceeded remaining ${remaining}ms`)), remaining);
        }),
      ]);
      if (value) return value;
    } catch (err) {
      lastError = err;
    } finally {
      if (timer) clearTimeout(timer);
    }
    const waitMs = Math.min(60, Math.max(0, deadline - Date.now()));
    if (waitMs > 0) await sleep(waitMs);
  }
  const suffix = lastError ? ` (last error: ${lastError instanceof Error ? lastError.message : String(lastError)})` : "";
  throw new Error(`Timed out after ${timeoutMs}ms: ${message}${suffix}`);
}

// ---------------------------------------------------------------------------
// Real PNG generator (unique per engine/tag so SHA-256 never collides across engines)
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBytes, data, crcBuf]);
}

function makeTestPng(tag) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0); // width = 2
  ihdr.writeUInt32BE(2, 4); // height = 2
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  // 2 rows, each: filter byte (0) + 2 RGBA pixels (8 bytes)
  const rawPixels = Buffer.from([
    0, 32, 120, 210, 255, 48, 160, 220, 255,
    0, 64, 180, 230, 255, 80, 200, 240, 255,
  ]);
  const idat = deflateSync(rawPixels);
  const text = Buffer.from(`Comment\0${tag}`, "utf8");

  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("tEXt", text),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// Standalone PostgreSQL + API stand lifecycle
// ---------------------------------------------------------------------------
function findFreePort(preferred = 0) {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.unref();
    probe.on("error", () => {
      const fallback = createServer();
      fallback.unref();
      fallback.on("error", reject);
      fallback.listen(0, "127.0.0.1", () => {
        const { port } = fallback.address();
        fallback.close(() => resolvePort(port));
      });
    });
    probe.listen(preferred, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolvePort(port));
    });
  });
}

async function waitForReady(baseUrl, getOutput) {
  const deadline = Date.now() + 90_000;
  let lastError = "no attempt";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/v1/health/ready`);
      if (res.status === 200) return;
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await sleep(300);
  }
  throw new Error(`API did not become ready at ${baseUrl}: ${lastError}\n${getOutput().slice(-2000)}`);
}

function stopChildTree(child) {
  if (!child) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    try {
      child.kill("SIGTERM");
    } catch {
      // Already exited.
    }
  }
  child.stdout?.destroy();
  child.stderr?.destroy();
  child.unref();
}

async function startStand() {
  const spawnApp = process.env.VERIFY_SPAWN_APP === "1" || process.env.VERIFY_SPAWN_APP === "true";
  const externalUrl = spawnApp ? "" : process.env.APP_URL?.trim();
  if (externalUrl) {
    const baseUrl = externalUrl.replace(/\/+$/, "");
    await waitForReady(baseUrl, () => "(external stand)");
    return {
      mode: "external-stand",
      baseUrl,
      close: async () => {},
    };
  }

  const builtIndex = resolve(REPO_ROOT, "dist/web/index.html");
  if (!existsSync(builtIndex)) {
    throw new Error("dist/web/index.html is missing — run `npm run web:build` first or pass APP_URL");
  }

  const tempRoot = mkdtempSync(join(os.tmpdir(), "laundry-w11-cb-"));
  let pg = null;
  let apiChild = null;

  const cleanup = async () => {
    stopChildTree(apiChild);
    apiChild = null;
    if (pg) {
      await pg.stop().catch(() => undefined);
      pg = null;
    }
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup.
    }
  };

  try {
    let databaseUrl = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL ?? "";
    if (!databaseUrl) {
      const pgPort = await findFreePort(0);
      const pgDataDir = join(tempRoot, "pgdata");
      pg = new EmbeddedPostgres({
        databaseDir: pgDataDir,
        user: "postgres",
        password: "postgres_test_only",
        port: pgPort,
        persistent: true,
        autoRehydrateSymlinks: true,
        initdbFlags: ["--encoding=UTF8", "--locale=C"],
        onLog: () => undefined,
      });
      await pg.initialise();
      await pg.start();
      await pg.createDatabase("laundry_w11");
      databaseUrl = `postgres://postgres:postgres_test_only@127.0.0.1:${pgPort}/laundry_w11`;
    }

    execFileSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "src/db/migrate.ts"], {
      cwd: REPO_ROOT,
      env: { ...process.env, DATABASE_URL: databaseUrl },
      stdio: "pipe",
    });

    const apiPort = await findFreePort(Number(process.env.VERIFY_API_PORT ?? 3141));
    const evidenceDir = join(tempRoot, "evidence-storage");
    mkdirSync(evidenceDir, { recursive: true });

    let apiOutput = "";
    apiChild = spawn(process.execPath, ["node_modules/tsx/dist/cli.mjs", "src/api/server.ts"], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        PORT: String(apiPort),
        DATABASE_URL: databaseUrl,
        NODE_ENV: process.env.NODE_ENV ?? "development",
        EVIDENCE_STORAGE_DIR: evidenceDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    apiChild.stdout?.on("data", chunk => {
      apiOutput += String(chunk);
    });
    apiChild.stderr?.on("data", chunk => {
      apiOutput += String(chunk);
    });

    const baseUrl = `http://127.0.0.1:${apiPort}`;
    await waitForReady(baseUrl, () => apiOutput);

    return {
      mode: "spawned-standalone",
      baseUrl,
      apiPort,
      close: cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

// ---------------------------------------------------------------------------
// IndexedDB + UI helpers (run inside real page)
// ---------------------------------------------------------------------------
async function readEvidenceQueueFromIdb(page) {
  return page.evaluate(
    ({ dbName, storeName }) =>
      new Promise((resolvePromise, reject) => {
        const req = indexedDB.open(dbName);
        req.onupgradeneeded = () => {
          // If the store didn't exist yet, inspect version and let app upgrade it later.
        };
        req.onsuccess = () => {
          const db = req.result;
          try {
            if (!db.objectStoreNames.contains(storeName)) {
              const ver = db.version;
              db.close();
              resolvePromise({ version: ver, hasStore: false, hasActorIndex: false, records: [] });
              return;
            }
            const tx = db.transaction(storeName, "readonly");
            const store = tx.objectStore(storeName);
            const hasActorIndex = store.indexNames.contains("actorKey");
            const getAllReq = store.getAll();
            getAllReq.onsuccess = () => {
              const rows = (getAllReq.result ?? []).map(row => ({
                id: row.id,
                actorKey: row.actorKey ?? null,
                ownerType: row.ownerType,
                ownerId: row.ownerId,
                purpose: row.purpose,
                fileName: row.fileName,
                mimeType: row.mimeType,
                sizeBytes: row.sizeBytes,
                createdAt: row.createdAt,
                attempts: row.attempts,
                lastError: row.lastError ?? null,
                objectKey: row.objectKey ?? null,
                registerKey: row.registerKey ?? null,
                uploadKey: row.uploadKey ?? null,
              }));
              const ver = db.version;
              db.close();
              resolvePromise({ version: ver, hasStore: true, hasActorIndex, records: rows });
            };
            getAllReq.onerror = () => {
              db.close();
              reject(getAllReq.error);
            };
          } catch (err) {
            db.close();
            reject(err);
          }
        };
        req.onerror = () => reject(req.error);
      }),
    { dbName: EVIDENCE_DB_NAME, storeName: EVIDENCE_STORE },
  );
}

async function seedV1EvidenceDatabase(page, { browserName, records }) {
  await page.evaluate(
    ({ dbName, storeName, useBlob, rows }) =>
      new Promise((resolvePromise, reject) => {
        const delReq = indexedDB.deleteDatabase(dbName);
        delReq.onerror = () => reject(delReq.error);
        delReq.onblocked = () => reject(new Error("deleteDatabase blocked while seeding v1 IDB"));
        delReq.onsuccess = () => {
          const openReq = indexedDB.open(dbName, 1);
          openReq.onupgradeneeded = () => {
            const db = openReq.result;
            if (!db.objectStoreNames.contains(storeName)) {
              db.createObjectStore(storeName, { keyPath: "id" });
            }
          };
          openReq.onsuccess = () => {
            const db = openReq.result;
            const tx = db.transaction(storeName, "readwrite");
            const store = tx.objectStore(storeName);
            for (const row of rows) {
              const rawBytes = new Uint8Array(row.bytes);
              const payload = useBlob
                ? { blob: new Blob([rawBytes], { type: row.mimeType }) }
                : { bytes: rawBytes.buffer };
              store.put({
                ...row.record,
                ...payload,
              });
            }
            tx.oncomplete = () => {
              db.close();
              resolvePromise();
            };
            tx.onerror = () => {
              db.close();
              reject(tx.error);
            };
          };
          openReq.onerror = () => reject(openReq.error);
        };
      }),
    {
      dbName: EVIDENCE_DB_NAME,
      storeName: EVIDENCE_STORE,
      useBlob: browserName === "chromium",
      rows: records.map(item => ({
        record: {
          id: item.id,
          ownerType: item.ownerType,
          ownerId: item.ownerId,
          purpose: item.purpose,
          fileName: item.fileName,
          mimeType: "image/png",
          sizeBytes: item.pngBytes.length,
          createdAt: new Date().toISOString(),
          attempts: 0,
        },
        mimeType: "image/png",
        bytes: Array.from(item.pngBytes),
      })),
    },
  );
}

async function injectLegacyQuarantineRecord(page, { id, ownerType, ownerId, purpose, fileName, pngBytes }) {
  await page.evaluate(
    ({ dbName, dbVersion, storeName, record, bytes }) =>
      new Promise((resolvePromise, reject) => {
        const req = indexedDB.open(dbName, dbVersion);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(storeName)) {
            const store = db.createObjectStore(storeName, { keyPath: "id" });
            store.createIndex("actorKey", "actorKey", { unique: false });
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction(storeName, "readwrite");
          const rawBytes = new Uint8Array(bytes).buffer;
          tx.objectStore(storeName).put({
            ...record,
            bytes: rawBytes,
          });
          tx.oncomplete = () => {
            db.close();
            resolvePromise();
          };
          tx.onerror = () => {
            db.close();
            reject(tx.error);
          };
        };
        req.onerror = () => reject(req.error);
      }),
    {
      dbName: EVIDENCE_DB_NAME,
      dbVersion: EVIDENCE_DB_VERSION,
      storeName: EVIDENCE_STORE,
      record: {
        id,
        actorKey: LEGACY_QUARANTINE_ACTOR_KEY,
        ownerType,
        ownerId,
        purpose,
        fileName,
        mimeType: "image/png",
        sizeBytes: pngBytes.length,
        createdAt: new Date().toISOString(),
        attempts: 0,
        objectKey: `evidence/${ownerType}/${ownerId}/${Date.now()}-${fileName}`,
      },
      bytes: Array.from(pngBytes),
    },
  );
}

async function dismissToastIfVisible(page) {
  const closeToast = page.locator('button[aria-label="Закрыть уведомление"]').first();
  if (await closeToast.isVisible().catch(() => false)) {
    await closeToast.click().catch(() => undefined);
    await page.locator(".toast-region .toast").first().waitFor({ state: "hidden", timeout: 3_000 }).catch(() => undefined);
  }
}

async function loginViaUi(page, phone) {
  const personaBtn = page.getByRole("button", { name: new RegExp(phone.replace("+", "\\+")) }).first();
  await personaBtn.waitFor({ state: "visible", timeout: 30_000 });
  await personaBtn.click();
}

async function logoutViaUi(page) {
  const openMenuBtn = page.locator('button[aria-label="Открыть меню"]');
  if (await openMenuBtn.isVisible().catch(() => false)) {
    await openMenuBtn.click();
  }
  const logoutBtn = page.locator("button.rail__logout").first();
  await logoutBtn.waitFor({ state: "visible", timeout: 15_000 });
  await logoutBtn.click();
  // On mobile (`<= 768px`), Shell keeps the rail drawer open after logout if not closed explicitly.
  const closeMenuBtn = page.locator('button[aria-label="Закрыть меню"]');
  if (await closeMenuBtn.isVisible().catch(() => false)) {
    await page.keyboard.press("Escape");
    if (await closeMenuBtn.isVisible().catch(() => false)) {
      await page.locator(".rail-backdrop").click({ position: { x: 370, y: 400 } });
    }
  }
  await page.getByRole("heading", { name: "Вход в демо" }).waitFor({ state: "visible", timeout: 20_000 });
}

const offlineRouteHandlers = new WeakMap();

async function installWebkitOfflineHooks(page) {
  await page.addInitScript(() => {
    window.__w11ForcedOffline = false;
    const proto = Object.getPrototypeOf(navigator);
    const desc = Object.getOwnPropertyDescriptor(proto, "onLine") ?? Object.getOwnPropertyDescriptor(navigator, "onLine");
    const nativeGet = desc?.get;
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      get() {
        if (window.__w11ForcedOffline) return false;
        return nativeGet ? nativeGet.call(navigator) : true;
      },
    });
  });
}

async function setBrowserOffline(context, page, engine, offline) {
  if (engine.browserName === "webkit") {
    // Playwright WebKit's context.setOffline(true) blocks internal BlobRegistry IPC so File.arrayBuffer()
    // throws NotReadableError even for in-memory Files. Emulate offline via route abort + navigator.onLine
    // + offline/online events so network requests fail and navigator.onLine reflects the real state.
    const existingHandler = offlineRouteHandlers.get(page);
    if (offline) {
      if (!existingHandler) {
        const handler = async route => {
          const reqUrl = route.request().url();
          if (reqUrl.startsWith("http://") || reqUrl.startsWith("https://")) {
            await route.abort("internetdisconnected");
          } else {
            await route.continue();
          }
        };
        offlineRouteHandlers.set(page, handler);
        await page.route("**/*", handler);
      }
      await page.evaluate(() => {
        window.__w11ForcedOffline = true;
        window.dispatchEvent(new Event("offline"));
      });
    } else {
      if (existingHandler) {
        await page.unroute("**/*", existingHandler);
        offlineRouteHandlers.delete(page);
      }
      await page.evaluate(() => {
        window.__w11ForcedOffline = false;
        window.dispatchEvent(new Event("online"));
      });
    }
    return;
  }

  await page.evaluate(flag => {
    window.__w11LastNetworkEvent = null;
    if (!window.__w11NetworkHooked) {
      window.__w11NetworkHooked = true;
      window.addEventListener("offline", () => {
        window.__w11LastNetworkEvent = "offline";
      });
      window.addEventListener("online", () => {
        window.__w11LastNetworkEvent = "online";
      });
    }
    window.__w11TargetEvent = flag ? "offline" : "online";
  }, offline);

  await context.setOffline(offline);

  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    const state = await page.evaluate(() => ({
      onLine: navigator.onLine,
      seen: window.__w11LastNetworkEvent,
      target: window.__w11TargetEvent,
    }));
    if (state.onLine === !offline && state.seen === state.target) return;
    await sleep(40);
  }
  // Fallback if the engine updated navigator.onLine without firing the window event.
  await page.evaluate(flag => {
    const type = flag ? "offline" : "online";
    if (window.__w11LastNetworkEvent !== type) {
      window.dispatchEvent(new Event(type));
    }
  }, offline);
}

// ---------------------------------------------------------------------------
// Per-engine Wave 11 offline evidence suite
// ---------------------------------------------------------------------------
async function runEngineSuite(baseUrl, engine) {
  const browser = await engine.browserType.launch({ headless: true });
  const context = await browser.newContext(engine.contextOptions);
  let page = await context.newPage();
  if (engine.browserName === "webkit") {
    await installWebkitOfflineHooks(page);
  }
  const pageErrors = [];
  page.on("pageerror", err => pageErrors.push(err.message));

  async function reopenPage() {
    const targetUrl = page.url() && page.url().startsWith("http") ? page.url() : `${baseUrl}/`;
    const oldPage = page;
    page = await context.newPage();
    if (engine.browserName === "webkit") {
      await installWebkitOfflineHooks(page);
    }
    page.on("pageerror", err => pageErrors.push(err.message));
    await oldPage.close().catch(() => undefined);
    await page.goto(targetUrl, { waitUntil: "domcontentloaded" });
    return page.locator(".card.card--quiet", { hasText: /Фотофиксация (приёмки|выдачи)/ }).first();
  }

  const tag = engine.id;
  const pngBuffer = makeTestPng(`wave11-${tag}-${Date.now()}`);
  const pngSha256 = createHash("sha256").update(pngBuffer).digest("hex");
  const fileName = `evidence-${tag}.png`;

  try {
    // 1. Seed demo tenant and resolve two demo actors in the same organization.
    let orgId;
    let courierUser;
    let customerUser;
    await runCheck(tag, "seed demo tenant & resolve actors", async () => {
      const seedRes = await context.request.post(`${baseUrl}/api/v1/dev/seed`, { data: {} });
      assert.equal(seedRes.status(), 200, `POST /dev/seed returned ${seedRes.status()}`);
      const seedBody = await seedRes.json();
      orgId = seedBody.organizationId;
      assert.ok(orgId, "seed response missing organizationId");
      courierUser = seedBody.demoUsers?.find(u => u.role === "courier");
      customerUser = seedBody.demoUsers?.find(u => u.role === "customer");
      assert.ok(courierUser?.phone, "courier demo user missing");
      assert.ok(customerUser?.phone, "customer demo user missing");
      assert.notEqual(courierUser.phone, customerUser.phone);
      return `org=${orgId.slice(0, 8)}, actorA=${courierUser.phone}(courier), actorB=${customerUser.phone}(customer)`;
    });

    // 2. Sign in Actor A (Courier) via real UI and verify <EvidenceUploader /> is mounted.
    let actorAKey;
    let actorAOrderId;
    let initialVerifiedCount = 0;
    const courierUploader = page.locator(".card.card--quiet", { hasText: /Фотофиксация (приёмки|выдачи)/ }).first();

    await runCheck(tag, "Actor A UI login & EvidenceUploader mount", async () => {
      await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
      await loginViaUi(page, courierUser.phone);
      await courierUploader.waitFor({ state: "visible", timeout: 30_000 });
      await until(async () => {
        const txt = await courierUploader.innerText();
        return txt.includes("Проверено:") && !txt.includes("Загрузка списка доказательств...");
      }, "courier EvidenceUploader finished initial asset fetch");

      const meA = await page.evaluate(async () => {
        const res = await fetch("/api/v1/me", { credentials: "include" });
        return res.json();
      });
      assert.equal(meA.organizationId, orgId);
      assert.ok(meA.userId, "meA.userId missing");
      actorAKey = `${meA.organizationId}:${meA.userId}`;

      const subtitleText = await courierUploader.locator(".card__subtitle, p, span, div").filter({ hasText: /Проверено:\s*\d+/ }).first().innerText();
      const match = /Проверено:\s*(\d+)/.exec(subtitleText);
      initialVerifiedCount = match ? Number(match[1]) : 0;

      return `actorAKey=${actorAKey}, initialVerified=${initialVerifiedCount}`;
    });

    // 3. Go OFFLINE, attach real PNG, verify IndexedDB actorKey + stable keys + UI queued state.
    let queuedRecordId;
    let expectedObjectKey;
    let expectedRegisterKey;
    let expectedUploadKey;

    await runCheck(tag, "offline queue in IndexedDB v2 with actorKey & visible UI state", async () => {
      await setBrowserOffline(context, page, engine, true);
      const isOnLine = await page.evaluate(() => navigator.onLine);
      assert.equal(isOnLine, false, "expected navigator.onLine === false while offline");

      const fileInput = courierUploader.locator('input[type="file"]:not([capture])');
      await fileInput.setInputFiles({
        name: fileName,
        mimeType: "image/png",
        buffer: pngBuffer,
      });

      const idbSnapshot = await until(async () => {
        const snap = await readEvidenceQueueFromIdb(page);
        const matching = snap.records.filter(r => r.actorKey === actorAKey && r.fileName === fileName);
        return matching.length === 1 ? snap : null;
      }, "offline photo persisted in IndexedDB");

      assert.equal(idbSnapshot.version, EVIDENCE_DB_VERSION, `expected IDB version ${EVIDENCE_DB_VERSION}`);
      assert.equal(idbSnapshot.hasActorIndex, true, "expected actorKey index in IDB store");

      const rec = idbSnapshot.records.find(r => r.actorKey === actorAKey && r.fileName === fileName);
      assert.ok(rec, "queued record missing");
      assert.equal(rec.ownerType, "order");
      assert.equal(rec.purpose, "intake_condition");
      assert.ok(rec.ownerId, "queued record missing ownerId");
      assert.ok(rec.objectKey && rec.objectKey.length > 0, "queued record missing objectKey");
      assert.equal(rec.attempts, 0);
      assert.equal(rec.sizeBytes, pngBuffer.length);

      actorAOrderId = rec.ownerId;
      queuedRecordId = rec.id;
      expectedObjectKey = rec.objectKey;
      expectedRegisterKey = rec.registerKey ?? `ev-reg:${rec.id}`;
      expectedUploadKey = rec.uploadKey ?? `ev-up:${rec.id}`;

      await until(async () => {
        const text = await courierUploader.innerText();
        return text.includes("в очереди без сети: 1")
          && text.includes("Очередь без сети")
          && text.includes("В очереди")
          && text.includes(fileName);
      }, "UI visibly shows 1 queued offline photo");

      return `idbVersion=${idbSnapshot.version}, actorKey=${actorAKey}, ownerId=${actorAOrderId.slice(0, 8)}, objectKey=${expectedObjectKey.slice(0, 40)}...`;
    });

    // 4. Session / Actor Switch: logout Actor A -> login Actor B -> verify isolation + X-Expected-Actor 409.
    let actorBKey;
    const customerUploader = page.locator(".card.card--quiet", { hasText: "Фотографии к претензии" }).first();

    await runCheck(tag, "actor switch isolates IndexedDB queue & enforces X-Expected-Actor 409", async () => {
      await logoutViaUi(page);

      // Confirm Actor A's record remains untouched in IndexedDB while logged out.
      const idbAfterLogout = await readEvidenceQueueFromIdb(page);
      assert.equal(
        idbAfterLogout.records.filter(r => r.actorKey === actorAKey && r.id === queuedRecordId).length,
        1,
        "Actor A record must survive logout in IndexedDB",
      );

      // Bring network back so Actor B can authenticate and open CustomerWorkspace.
      await setBrowserOffline(context, page, engine, false);
      await loginViaUi(page, customerUser.phone);

      const ordersTab = page.getByRole("tab", { name: /Мои заказы/ }).first();
      await ordersTab.waitFor({ state: "visible", timeout: 30_000 });
      await dismissToastIfVisible(page);
      await ordersTab.click();
      await customerUploader.waitFor({ state: "visible", timeout: 30_000 });

      const meB = await page.evaluate(async () => {
        const res = await fetch("/api/v1/me", { credentials: "include" });
        return res.json();
      });
      assert.equal(meB.organizationId, orgId);
      assert.ok(meB.userId, "meB.userId missing");
      actorBKey = `${meB.organizationId}:${meB.userId}`;
      assert.notEqual(actorBKey, actorAKey, "Actor B must be a distinct user in the same org");

      // Dispatch an online event under Actor B and also check offline view:
      // Actor B must NEVER see or upload Actor A's queued record.
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await sleep(300);
      const customerTextOnline = await customerUploader.innerText();
      assert.equal(customerTextOnline.includes("Очередь без сети"), false, "Actor B must see 0 queued items online");
      assert.equal(customerTextOnline.includes("в очереди без сети"), false, "Actor B subtitle must show 0 queued items");
      assert.equal(customerTextOnline.includes(fileName), false, "Actor A filename must not appear for Actor B");

      await setBrowserOffline(context, page, engine, true);
      await sleep(150);
      const customerTextOffline = await customerUploader.innerText();
      assert.equal(customerTextOffline.includes("Очередь без сети"), false, "Actor B must see 0 queued items offline");
      await setBrowserOffline(context, page, engine, false);

      // Verify Actor A's record in IndexedDB was NOT modified or uploaded by Actor B.
      const idbUnderActorB = await readEvidenceQueueFromIdb(page);
      const actorARecord = idbUnderActorB.records.find(r => r.id === queuedRecordId);
      assert.ok(actorARecord, "Actor A record disappeared while Actor B was active");
      assert.equal(actorARecord.actorKey, actorAKey);
      assert.equal(actorARecord.attempts, 0, "Actor B must not attempt to upload Actor A's record");

      // Verify server X-Expected-Actor guard via real browser fetch while logged in as Actor B.
      const guardResult = await page.evaluate(
        async ({ expectedActorKey, sha256 }) => {
          const ordersRes = await fetch("/api/v1/orders", { credentials: "include" });
          const orders = await ordersRes.json();
          const orderId = Array.isArray(orders) ? orders[0]?.id : null;
          if (!orderId) return { status: 0, body: { error: { code: "NO_CUSTOMER_ORDER" } } };
          const res = await fetch("/api/v1/evidence", {
            method: "POST",
            credentials: "include",
            headers: {
              "Content-Type": "application/json",
              "Idempotency-Key": `w11-guard-${Date.now()}`,
              "X-Expected-Actor": expectedActorKey,
            },
            body: JSON.stringify({
              ownerType: "order",
              ownerId: orderId,
              objectKey: `evidence/order/${orderId}/spoof.png`,
              sha256,
              purpose: "claim_evidence",
              mimeType: "image/png",
              sizeBytes: 128,
            }),
          });
          const body = await res.json().catch(() => ({}));
          return { status: res.status, body };
        },
        { expectedActorKey: actorAKey, sha256: pngSha256 },
      );

      assert.equal(guardResult.status, 409, `expected HTTP 409, got ${guardResult.status}: ${JSON.stringify(guardResult.body)}`);
      const mismatchCode = guardResult.body?.error?.message ?? guardResult.body?.error?.code;
      assert.equal(mismatchCode, "ACTOR_SESSION_MISMATCH", `expected ACTOR_SESSION_MISMATCH, got ${JSON.stringify(guardResult.body)}`);

      return `actorBKey=${actorBKey}, queuedShownToB=0, actorARecordIntact=true, X-Expected-Actor=409(${mismatchCode})`;
    });

    // 5. Reconnect & Retry: logout Actor B -> login Actor A -> go online -> flush & verify.
    await runCheck(tag, "Actor A reconnect flushes stable keys, drains IDB, and renders verified asset", async () => {
      await logoutViaUi(page);
      await loginViaUi(page, courierUser.phone);
      await courierUploader.waitFor({ state: "visible", timeout: 30_000 });

      await until(async () => {
        const text = await courierUploader.innerText();
        return text.includes("в очереди без сети: 1") && text.includes(fileName);
      }, "Actor A sees recovered offline queue item after re-login");

      const capturedRequests = [];
      const capturedResponses = [];
      const onRequest = req => {
        const url = req.url();
        if (req.method() === "POST" && /\/api\/v1\/evidence(?:\/[^/]+\/upload)?$/.test(new URL(url).pathname)) {
          capturedRequests.push({
            pathname: new URL(url).pathname,
            headers: req.headers(),
            postData: req.postDataJSON(),
          });
        }
      };
      const onResponse = res => {
        const url = res.url();
        if (res.request().method() === "POST" && /\/api\/v1\/evidence(?:\/[^/]+\/upload)?$/.test(new URL(url).pathname)) {
          capturedResponses.push({
            pathname: new URL(url).pathname,
            status: res.status(),
          });
        }
      };
      page.on("request", onRequest);
      page.on("response", onResponse);

      try {
        // Trigger a real offline -> online transition so the `online` event flushes the queue.
        await setBrowserOffline(context, page, engine, true);
        await sleep(120);
        await setBrowserOffline(context, page, engine, false);

        await until(
          () =>
            capturedResponses.some(r => r.pathname === "/api/v1/evidence" && r.status === 200)
            && capturedResponses.some(r => /^\/api\/v1\/evidence\/[^/]+\/upload$/.test(r.pathname) && r.status === 200),
          "evidence register and upload completed with HTTP 200",
          25_000,
        );
      } finally {
        page.off("request", onRequest);
        page.off("response", onResponse);
      }

      const regReq = capturedRequests.find(r => r.pathname === "/api/v1/evidence");
      const upReq = capturedRequests.find(r => /^\/api\/v1\/evidence\/[^/]+\/upload$/.test(r.pathname));
      assert.ok(regReq, "POST /api/v1/evidence request not captured");
      assert.ok(upReq, "POST /api/v1/evidence/:id/upload request not captured");

      assert.equal(regReq.headers["x-expected-actor"], actorAKey, "register missing matching X-Expected-Actor");
      assert.equal(regReq.headers["idempotency-key"], expectedRegisterKey, "register idempotency-key mismatch");
      assert.equal(regReq.postData?.objectKey, expectedObjectKey, "register objectKey mismatch");
      assert.equal(regReq.postData?.sha256, pngSha256, "register sha256 mismatch");

      assert.equal(upReq.headers["x-expected-actor"], actorAKey, "upload missing matching X-Expected-Actor");
      assert.equal(upReq.headers["idempotency-key"], expectedUploadKey, "upload idempotency-key mismatch");

      await until(async () => {
        const snap = await readEvidenceQueueFromIdb(page);
        return snap.records.filter(r => r.actorKey === actorAKey).length === 0;
      }, "Actor A IndexedDB queue drained to 0");

      const expectedVerifiedCount = initialVerifiedCount + 1;
      await until(async () => {
        const text = await courierUploader.innerText();
        return text.includes(`Проверено: ${expectedVerifiedCount}`)
          && !text.includes("в очереди без сети")
          && text.includes("Проверено")
          && text.includes("Открыть")
          && text.includes(pngSha256.slice(0, 12));
      }, "UI renders newly verified evidence asset");

      return `registerKey=${expectedRegisterKey}, uploadKey=${expectedUploadKey}, verified=${expectedVerifiedCount}, sha256=${pngSha256.slice(0, 12)}...`;
    });

    // 6. Real IndexedDB v1 -> v2 Upgrade & Purpose-Scoped Legacy Quarantine Check.
    await runCheck(tag, "real IDB v1->v2 upgrade quarantines legacy rows with purpose isolation + claim & discard", async () => {
      const v1IntakeId = `legacy-v1-intake-${tag}-${Date.now()}`;
      const v1ClaimPurposeId = `legacy-v1-claim-purpose-${tag}-${Date.now()}`;
      const v1IntakePng = makeTestPng(`wave11-v1-intake-${tag}-${Date.now()}`);
      const v1OtherPurposePng = makeTestPng(`wave11-v1-other-${tag}-${Date.now()}`);
      const v1IntakeFileName = `legacy-v1-intake-${tag}.png`;
      const v1OtherFileName = `legacy-v1-claim-purpose-${tag}.png`;

      await seedV1EvidenceDatabase(page, {
        browserName: engine.browserName,
        records: [
          {
            id: v1IntakeId,
            ownerType: "order",
            ownerId: actorAOrderId,
            purpose: "intake_condition",
            fileName: v1IntakeFileName,
            pngBytes: v1IntakePng,
          },
          {
            id: v1ClaimPurposeId,
            ownerType: "order",
            ownerId: actorAOrderId,
            purpose: "claim_evidence",
            fileName: v1OtherFileName,
            pngBytes: v1OtherPurposePng,
          },
        ],
      });

      // Open a fresh tab in the same BrowserContext (preserves cookies + IndexedDB while avoiding
      // Linux WebKitGTK WebProcess crashes on repeated in-tab reloads after IDB deletes/uploads)
      // so `evidence-offline-queue.ts`'s real `onupgradeneeded` (v1 -> v2) runs on boot.
      let upgradedUploader = await reopenPage();
      await upgradedUploader.waitFor({ state: "visible", timeout: 30_000 });

      const upgradedSnap = await until(async () => {
        const snap = await readEvidenceQueueFromIdb(page);
        const intakeRow = snap.records.find(r => r.id === v1IntakeId);
        const otherRow = snap.records.find(r => r.id === v1ClaimPurposeId);
        return snap.version === EVIDENCE_DB_VERSION
          && snap.hasActorIndex
          && intakeRow?.actorKey === LEGACY_QUARANTINE_ACTOR_KEY
          && otherRow?.actorKey === LEGACY_QUARANTINE_ACTOR_KEY
          ? snap
          : null;
      }, "real IDB v1->v2 upgrade quarantined both unattributed v1 records");
      assert.equal(upgradedSnap.version, EVIDENCE_DB_VERSION);

      // CourierUploader (`purpose="intake_condition"`) must see ONLY the 1 matching intake_condition item.
      const claimBtn = upgradedUploader.getByRole("button", { name: /Восстановить фото до обновления \(1\)/ });
      let discardBtn = upgradedUploader.getByRole("button", { name: /Удалить старую очередь/ });
      await claimBtn.waitFor({ state: "visible", timeout: 20_000 });
      await discardBtn.waitFor({ state: "visible", timeout: 20_000 });
      const twoItemBtnCount = await upgradedUploader.getByRole("button", { name: /Восстановить фото до обновления \(2\)/ }).count();
      assert.equal(twoItemBtnCount, 0, "cross-purpose claim_evidence record must not appear in intake_condition uploader");

      // Quarantined record must NOT appear in active queue rows before user explicitly claims it.
      const textBeforeClaim = await upgradedUploader.innerText();
      assert.equal(textBeforeClaim.includes(v1IntakeFileName), false, "quarantined photo must not appear in active queue");
      assert.equal(textBeforeClaim.includes(v1OtherFileName), false, "other-purpose quarantined photo must not appear");

      // Claim the intake_condition v1 record and verify claim_evidence v1 record stays quarantined.
      await claimBtn.click();
      await claimBtn.waitFor({ state: "hidden", timeout: 15_000 });

      await until(async () => {
        const snap = await readEvidenceQueueFromIdb(page);
        const intakeRow = snap.records.find(r => r.id === v1IntakeId);
        const otherRow = snap.records.find(r => r.id === v1ClaimPurposeId);
        return intakeRow?.actorKey === actorAKey && otherRow?.actorKey === LEGACY_QUARANTINE_ACTOR_KEY;
      }, "claimed intake_condition v1 record reassigned to actorAKey while claim_evidence remained quarantined");

      const flushBtn = upgradedUploader.getByRole("button", { name: /Отправить очередь \(1\)/ });
      await flushBtn.waitFor({ state: "visible", timeout: 15_000 });
      await flushBtn.click();

      await until(async () => {
        const snap = await readEvidenceQueueFromIdb(page);
        return snap.records.filter(r => r.actorKey === actorAKey).length === 0
          && snap.records.some(r => r.id === v1ClaimPurposeId && r.actorKey === LEGACY_QUARANTINE_ACTOR_KEY);
      }, "claimed v1 record uploaded and drained while other-purpose quarantine stayed untouched", 25_000);

      // Also verify purpose-scoped discard leaves the `claim_evidence` quarantined item untouched.
      const discardId = `legacy-discard-${tag}-${Date.now()}`;
      await injectLegacyQuarantineRecord(page, {
        id: discardId,
        ownerType: "order",
        ownerId: actorAOrderId,
        purpose: "intake_condition",
        fileName: `legacy-discard-${tag}.png`,
        pngBytes: pngBuffer,
      });

      upgradedUploader = await reopenPage();
      await upgradedUploader.waitFor({ state: "visible", timeout: 30_000 });
      discardBtn = upgradedUploader.getByRole("button", { name: /Удалить старую очередь/ });
      await discardBtn.waitFor({ state: "visible", timeout: 20_000 });
      await discardBtn.click();
      await discardBtn.waitFor({ state: "hidden", timeout: 15_000 });

      await until(async () => {
        const snap = await readEvidenceQueueFromIdb(page);
        return !snap.records.some(r => r.id === discardId)
          && snap.records.some(r => r.id === v1ClaimPurposeId && r.actorKey === LEGACY_QUARANTINE_ACTOR_KEY);
      }, "discarded intake_condition quarantine record while claim_evidence quarantine stayed isolated");

      assert.deepEqual(pageErrors, [], `uncaught page errors: ${pageErrors.join("; ")}`);
      return "real v1->v2 upgrade quarantined 2 records, purpose-scoped UI isolated & claimed+uploaded 1, discarded 1, pageErrors=0";
    });
  } finally {
    await context.close().catch(() => undefined);
    await browser.close().catch(() => undefined);
  }
}

async function main() {
  const startedAt = new Date();
  let stand = null;
  let failed = false;
  let fatalError = null;
  const engineRuns = ENGINES.map(e => ({
    id: e.id,
    browserName: e.browserName,
    offlineSimulationMode: e.offlineSimulationMode,
    status: "NOT_RUN",
    error: null,
  }));

  try {
    stand = await startStand();
    console.log(`Wave 11 cross-browser stand ready (${stand.mode}) at ${stand.baseUrl}`);
    for (let i = 0; i < ENGINES.length; i += 1) {
      const engine = ENGINES[i];
      try {
        await runEngineSuite(stand.baseUrl, engine);
        engineRuns[i].status = "PASS";
      } catch (err) {
        engineRuns[i].status = "FAIL";
        engineRuns[i].error = err instanceof Error ? err.message : String(err);
        throw err;
      }
    }
  } catch (err) {
    failed = true;
    fatalError = err instanceof Error ? err.message : String(err);
    console.error("Wave 11 cross-browser verification failed:", err instanceof Error ? err.stack ?? err.message : err);
  } finally {
    if (stand) {
      await stand.close().catch(() => undefined);
    }

    const receiptPath = process.env.RECEIPT_OUT
      ? resolve(REPO_ROOT, process.env.RECEIPT_OUT)
      : resolve(REPO_ROOT, "temp/ci-artifacts/verify-wave11-crossbrowser.json");
    mkdirSync(dirname(receiptPath), { recursive: true });

    const passed = !failed
      && engineRuns.every(e => e.status === "PASS")
      && results.every(r => r.status === "PASS");

    const receipt = {
      suite: "verify-wave11-crossbrowser",
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      standMode: stand?.mode ?? "NOT_STARTED",
      appUrl: stand?.baseUrl ?? null,
      engines: engineRuns,
      passed,
      fatalError,
      totalChecks: results.length,
      passedChecks: results.filter(r => r.status === "PASS").length,
      failedChecks: results.filter(r => r.status === "FAIL").length,
      results,
    };
    writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + "\n", "utf8");
    console.log(`Receipt written to ${receiptPath}`);

    if (!receipt.passed) {
      console.error("WAVE11_CROSSBROWSER_FAIL");
      process.exitCode = 1;
    } else {
      console.log("WAVE11_CROSSBROWSER_PASS");
    }
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});

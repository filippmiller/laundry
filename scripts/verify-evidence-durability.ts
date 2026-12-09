/**
 * Reproducible Evidence Durability, Ephemeral Negative Control, Tenant Isolation,
 * and DB+Bytes Restore Drill.
 *
 * Proves on isolated infrastructure (no production writes):
 *   1. Real evidence bytes uploaded via live API survive API process replacement against the
 *      same persistent `EVIDENCE_STORAGE_DIR` with exact SHA-256.
 *   2. Negative control (ephemeral storage): a fresh API against an empty storage dir fails
 *      to read the asset (404 / integrity error), proving persistence relies on the volume.
 *   3. Tenant isolation: a principal in Tenant B attempting to read Tenant A's evidence
 *      receives 403/404 and never leaks bytes.
 *   4. Clean restoration of BOTH PostgreSQL database AND evidence storage bytes into an
 *      isolated DB + fresh storage dir recovers the asset with identical SHA-256, measuring
 *      `restoreDurationMs`.
 *   5. Writes structured JSON receipt to `process.env.RECEIPT_OUT` when set and prints
 *      `EVIDENCE_DURABILITY_PASS`.
 */
import { createHash, randomUUID } from "node:crypto";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, resolve } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import { Client } from "pg";
import { eq } from "drizzle-orm";
import { createDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { evidenceAssets, organizations } from "../src/db/schema.js";
import { seedDemo } from "../src/services/seed.js";

const WORK_DIR = resolve("temp", `evidence-durability-${Date.now()}`);
const PG_DIR = resolve(WORK_DIR, "pgdata");
const STORAGE_DIR = resolve(WORK_DIR, "evidence-storage");
const EPHEMERAL_STORAGE_DIR = resolve(WORK_DIR, "evidence-storage-empty");
const RESTORED_STORAGE_DIR = resolve(WORK_DIR, "evidence-storage-restored");
const HEARTBEAT_FILE = resolve(WORK_DIR, "worker-heartbeat.json");
const DUMP_FILE = resolve(WORK_DIR, "laundry.dump");
const RECEIPT_OUT = process.env.RECEIPT_OUT?.trim() || "";
const require = createRequire(import.meta.url);
const TSX_CLI = require.resolve("tsx/cli");

type TrackedChild = {
  proc: ChildProcess;
  output: () => string;
};

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

async function getFreePort(): Promise<number> {
  return await new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("Could not allocate free TCP port")));
        return;
      }
      const { port } = addr;
      server.close(err => (err ? reject(err) : resolvePort(port)));
    });
  });
}

function findPgBinary(name: "pg_dump" | "pg_restore"): string | null {
  try {
    execFileSync(name, ["--version"], { stdio: "ignore" });
    return name;
  } catch {
    return null;
  }
}

async function killProc(tracked: TrackedChild | null): Promise<void> {
  const child = tracked?.proc;
  if (!child || child.exitCode !== null || child.killed) return;
  const exited = new Promise<void>(resolveExit => {
    child.once("exit", () => resolveExit());
    setTimeout(resolveExit, 4000).unref();
  });
  if (process.platform === "win32" && child.pid) {
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    child.kill("SIGTERM");
  }
  await exited;
}

async function removeDirWithRetry(dir: string, attempts = 8): Promise<void> {
  for (let i = 0; i < attempts; i += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      await new Promise(r => setTimeout(r, 250));
    }
  }
}

async function waitForUrl(url: string, tracked?: TrackedChild | null, timeoutMs = 60_000): Promise<Response> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    if (tracked && tracked.proc.exitCode !== null) {
      throw new Error(`Child process exited early (code=${tracked.proc.exitCode}) while waiting for ${url}:\n${tracked.output()}`);
    }
    try {
      const r = await fetch(url);
      if (r.ok) return r;
      lastErr = new Error(`HTTP ${r.status}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise(r => setTimeout(r, 250));
  }
  const tail = tracked ? `\nChild output:\n${tracked.output()}` : "";
  throw new Error(`Timed out waiting for ${url}: ${String(lastErr)}${tail}`);
}

async function waitForWorkerCycle(previousAt: string | null, afterMs: number, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(HEARTBEAT_FILE)) {
      try {
        const hb = JSON.parse(readFileSync(HEARTBEAT_FILE, "utf8")) as {
          lastSuccessAt?: string | null;
          lastSuccessSummary?: Record<string, number>;
        };
        const ts = hb.lastSuccessAt ? Date.parse(hb.lastSuccessAt) : 0;
        if (hb.lastSuccessAt && hb.lastSuccessAt !== previousAt && Number.isFinite(ts) && ts >= afterMs) {
          return hb;
        }
      } catch {
        // retry
      }
    }
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error("Timed out waiting for worker to complete a fresh cycle");
}

function trackChild(proc: ChildProcess): TrackedChild {
  const chunks: string[] = [];
  const append = (chunk: Buffer) => {
    chunks.push(chunk.toString("utf8"));
    if (chunks.length > 40) chunks.shift();
  };
  proc.stdout?.on("data", append);
  proc.stderr?.on("data", append);
  return { proc, output: () => chunks.join("") };
}

function spawnApi(port: number, databaseUrl: string, storageDir: string): TrackedChild {
  const proc = spawn(process.execPath, [TSX_CLI, "src/api/server.ts"], {
    env: {
      ...process.env,
      PORT: String(port),
      DATABASE_URL: databaseUrl,
      EVIDENCE_STORAGE_DIR: storageDir,
      SESSION_SECRET: "drill-session-secret-not-for-production-use-only",
      PAYMENT_WEBHOOK_SECRET: "drill-webhook-secret-not-for-production-use",
      NODE_ENV: "development",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return trackChild(proc);
}

function spawnWorker(databaseUrl: string, storageDir: string): TrackedChild {
  const proc = spawn(process.execPath, [TSX_CLI, "src/workers/index.ts"], {
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      EVIDENCE_STORAGE_DIR: storageDir,
      WORKER_HEARTBEAT_FILE: HEARTBEAT_FILE,
      WORKER_INTERVAL_MS: "1000",
      NODE_ENV: "development",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return trackChild(proc);
}

async function demoLoginCookie(baseUrl: string, organizationId: string, phone: string, role: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/v1/auth/demo-login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ organizationId, phone, roles: [role] }),
  });
  if (!res.ok) throw new Error(`demo-login failed (${role}): HTTP ${res.status} ${await res.text()}`);
  const setCookie = res.headers.get("set-cookie");
  if (!setCookie) throw new Error(`demo-login missing set-cookie for ${role}`);
  return setCookie.split(";")[0];
}

async function uploadSyntheticEvidence(
  baseUrl: string,
  cookie: string,
  orderId: string,
  bytes: Buffer,
): Promise<{ assetId: string; sha256: string }> {
  const digest = sha256(bytes);
  const regRes = await fetch(`${baseUrl}/api/v1/evidence`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie,
      "idempotency-key": `drill-reg-${randomUUID()}`,
    },
    body: JSON.stringify({
      ownerType: "order",
      ownerId: orderId,
      objectKey: `drill/${orderId}/${randomUUID()}.png`,
      purpose: "claim_evidence",
      mimeType: "image/png",
      sizeBytes: bytes.length,
      sha256: digest,
    }),
  });
  if (!regRes.ok) throw new Error(`registerEvidence failed: HTTP ${regRes.status} ${await regRes.text()}`);
  const reg = (await regRes.json()) as { evidenceId?: string; assetId?: string; id?: string };
  const assetId = reg.evidenceId ?? reg.assetId ?? reg.id;
  if (!assetId) throw new Error(`registerEvidence missing id/assetId: ${JSON.stringify(reg)}`);

  const upRes = await fetch(`${baseUrl}/api/v1/evidence/${assetId}/upload`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie,
      "idempotency-key": `drill-up-${randomUUID()}`,
    },
    body: JSON.stringify({
      contentBase64: bytes.toString("base64"),
      mimeType: "image/png",
    }),
  });
  if (!upRes.ok) throw new Error(`uploadEvidence failed: HTTP ${upRes.status} ${await upRes.text()}`);
  return { assetId, sha256: digest };
}

async function fetchEvidenceBytes(baseUrl: string, cookie: string, assetId: string) {
  const res = await fetch(`${baseUrl}/api/v1/evidence/${assetId}/content`, {
    headers: { cookie },
  });
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, sha256: res.ok ? sha256(buf) : null, size: buf.length, bodyText: res.ok ? null : buf.toString("utf8") };
}

async function readBuildIdentityOptional(baseUrl: string, cookie: string): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(`${baseUrl}/api/v1/ops/build-identity`, { headers: { cookie } });
    if (!res.ok) return null;
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function main() {
  mkdirSync(STORAGE_DIR, { recursive: true });
  mkdirSync(EPHEMERAL_STORAGE_DIR, { recursive: true });

  const webIdentityPath = resolve("dist", "build-identity.json");
  const webIdentity = existsSync(webIdentityPath)
    ? (JSON.parse(readFileSync(webIdentityPath, "utf8")) as Record<string, unknown>)
    : null;

  const pgPort = Number(process.env.DRILL_PG_PORT ?? await getFreePort());

  const pg = new EmbeddedPostgres({
    databaseDir: PG_DIR,
    user: "postgres",
    password: "drill_password",
    port: pgPort,
    persistent: false,
    initdbFlags: ["--encoding=UTF8", "--locale=C"],
  });

  let api1: TrackedChild | null = null;
  let api2: TrackedChild | null = null;
  let apiEphemeral: TrackedChild | null = null;
  let apiRestored: TrackedChild | null = null;
  let worker1: TrackedChild | null = null;
  let activePool: { end: () => Promise<void> } | null = null;

  try {
    await pg.initialise();
    await pg.start();

    const adminUrl = `postgres://postgres:drill_password@127.0.0.1:${pgPort}/postgres`;
    const sourceDbName = "laundry_ev_src";
    const restoreDbName = "laundry_ev_restored";
    const sourceUrl = `postgres://postgres:drill_password@127.0.0.1:${pgPort}/${sourceDbName}`;
    const restoreUrl = `postgres://postgres:drill_password@127.0.0.1:${pgPort}/${restoreDbName}`;

    const pgAdmin = new Client({ connectionString: adminUrl });
    await pgAdmin.connect();
    await pgAdmin.query(`CREATE DATABASE ${sourceDbName} TEMPLATE template0 ENCODING 'UTF8'`);
    await pgAdmin.end();

    await runMigrations(sourceUrl, "./drizzle");
    const { db, pool } = createDb(sourceUrl, { max: 4 });
    activePool = pool;
    pool.on("error", () => {});
    const seeded = await seedDemo(db);
    const organizationId = seeded.organizationId;

    // Create isolated Tenant B for cross-tenant evidence read rejection test
    const [tenantB] = await db.insert(organizations).values({ name: "Tenant B Isolation Drill" }).returning({ id: organizations.id });

    // 1. Boot API #1 and upload two real synthetic PNG evidence assets (held Asset A, unheld Asset B)
    console.error("[durability] step 1: booting api1 & uploading evidence...");
    const apiPort1 = await getFreePort();
    api1 = spawnApi(apiPort1, sourceUrl, STORAGE_DIR);
    const base1 = `http://127.0.0.1:${apiPort1}`;
    await waitForUrl(`${base1}/api/v1/health/ready`, api1);

    const adminCookie1 = await demoLoginCookie(base1, organizationId, "+79990000008", "platform_admin");
    const customerCookie1 = await demoLoginCookie(base1, organizationId, "+79990000001", "customer");
    const apiBuild1 = await readBuildIdentityOptional(base1, adminCookie1);

    const ordersRes = await fetch(`${base1}/api/v1/orders`, { headers: { cookie: customerCookie1 } });
    if (!ordersRes.ok) throw new Error(`GET /orders failed: HTTP ${ordersRes.status}`);
    const orderList = (await ordersRes.json()) as Array<{ id: string }>;
    if (orderList.length < 2) throw new Error(`Expected >= 2 seeded customer orders, got ${orderList.length}`);
    const orderIdA = orderList[0].id;
    const orderIdB = orderList[1].id;

    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const bytesA = Buffer.concat([pngHeader, Buffer.from(`HELD-EVIDENCE-A-${randomUUID()}`)]);
    const bytesB = Buffer.concat([pngHeader, Buffer.from(`UNHELD-EVIDENCE-B-${randomUUID()}`)]);

    const assetA = await uploadSyntheticEvidence(base1, customerCookie1, orderIdA, bytesA);
    const assetB = await uploadSyntheticEvidence(base1, customerCookie1, orderIdB, bytesB);

    const claimRes = await fetch(`${base1}/api/v1/orders/${orderIdA}/claims`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: customerCookie1,
        "idempotency-key": `drill-claim-${randomUUID()}`,
      },
      body: JSON.stringify({
        claimType: "damage",
        description: "Synthetic durability drill claim holding Asset A",
        evidenceIds: [assetA.assetId],
      }),
    });
    if (!claimRes.ok) throw new Error(`openClaim failed: HTTP ${claimRes.status} ${await claimRes.text()}`);

    const past = new Date(Date.now() - 24 * 60 * 60 * 1000);
    await db.update(evidenceAssets).set({ retentionUntil: past }).where(eq(evidenceAssets.id, assetA.assetId));
    await db.update(evidenceAssets).set({ retentionUntil: past }).where(eq(evidenceAssets.id, assetB.assetId));

    const preReadA = await fetchEvidenceBytes(base1, adminCookie1, assetA.assetId);
    const preReadB = await fetchEvidenceBytes(base1, adminCookie1, assetB.assetId);
    if (preReadA.status !== 200 || preReadA.sha256 !== assetA.sha256) {
      throw new Error(`Pre-restart read A mismatch: status=${preReadA.status}`);
    }
    if (preReadB.status !== 200 || preReadB.sha256 !== assetB.sha256) {
      throw new Error(`Pre-restart read B mismatch: status=${preReadB.status}`);
    }

    // 2. Stop API #1 and spawn BRAND-NEW API #2 against SAME EVIDENCE_STORAGE_DIR
    console.error("[durability] step 2: replacing api1 -> api2 on same STORAGE_DIR...");
    await killProc(api1);
    api1 = null;

    const apiPort2 = await getFreePort();
    api2 = spawnApi(apiPort2, sourceUrl, STORAGE_DIR);
    const base2 = `http://127.0.0.1:${apiPort2}`;
    await waitForUrl(`${base2}/api/v1/health/ready`, api2);
    const adminCookie2 = await demoLoginCookie(base2, organizationId, "+79990000008", "platform_admin");

    const postReplaceA = await fetchEvidenceBytes(base2, adminCookie2, assetA.assetId);
    if (postReplaceA.status !== 200 || postReplaceA.sha256 !== assetA.sha256) {
      throw new Error(`API replacement read A mismatch: status=${postReplaceA.status}`);
    }

    // Worker retention sweep check against same persistent STORAGE_DIR
    const tWorker1 = Date.now();
    worker1 = spawnWorker(sourceUrl, STORAGE_DIR);
    const hb1 = await waitForWorkerCycle(null, tWorker1);
    await killProc(worker1);
    worker1 = null;

    const postSweepA = await fetchEvidenceBytes(base2, adminCookie2, assetA.assetId);
    const postSweepB = await fetchEvidenceBytes(base2, adminCookie2, assetB.assetId);
    const [dbRowA] = await db.select().from(evidenceAssets).where(eq(evidenceAssets.id, assetA.assetId)).limit(1);
    const [dbRowB] = await db.select().from(evidenceAssets).where(eq(evidenceAssets.id, assetB.assetId)).limit(1);
    if (postSweepA.status !== 200 || postSweepA.sha256 !== assetA.sha256 || dbRowA?.status !== "legal_hold" || dbRowA?.deletedAt !== null) {
      throw new Error(`Held Asset A failed after retention sweep: http=${postSweepA.status}, dbStatus=${dbRowA?.status}`);
    }
    if (postSweepB.status !== 404 || dbRowB?.status !== "expired" || dbRowB?.deletedAt === null) {
      throw new Error(`Overdue unheld Asset B not tombstoned/404: http=${postSweepB.status}, dbStatus=${dbRowB?.status}`);
    }

    // 3. Tenant isolation: Tenant B attempting to read Tenant A's evidence -> 403/404, zero bytes leaked
    console.error("[durability] step 3: verifying Tenant B isolation...");
    const tenantBAdminCookie = await demoLoginCookie(base2, tenantB.id, "+79990000099", "platform_admin");
    const tenantBCustomerCookie = await demoLoginCookie(base2, tenantB.id, "+79990000098", "customer");
    const tenantBMetaRes = await fetch(`${base2}/api/v1/evidence/${assetA.assetId}`, {
      headers: { cookie: tenantBAdminCookie },
    });
    const tenantBContentAdmin = await fetchEvidenceBytes(base2, tenantBAdminCookie, assetA.assetId);
    const tenantBContentCust = await fetchEvidenceBytes(base2, tenantBCustomerCookie, assetA.assetId);
    if (
      ![403, 404].includes(tenantBMetaRes.status)
      || ![403, 404].includes(tenantBContentAdmin.status)
      || ![403, 404].includes(tenantBContentCust.status)
    ) {
      throw new Error(
        `Tenant isolation failed: meta=${tenantBMetaRes.status}, contentAdmin=${tenantBContentAdmin.status}, contentCust=${tenantBContentCust.status}`,
      );
    }
    await killProc(api2);
    api2 = null;

    // 4. Negative control (ephemeral storage): API with empty storage dir must fail read (404 / error)
    console.error("[durability] step 4: negative control with empty EPHEMERAL_STORAGE_DIR...");
    const apiPortEphemeral = await getFreePort();
    apiEphemeral = spawnApi(apiPortEphemeral, sourceUrl, EPHEMERAL_STORAGE_DIR);
    const baseEph = `http://127.0.0.1:${apiPortEphemeral}`;
    await waitForUrl(`${baseEph}/api/v1/health/ready`, apiEphemeral);
    const adminCookieEph = await demoLoginCookie(baseEph, organizationId, "+79990000008", "platform_admin");
    const ephemeralReadA = await fetchEvidenceBytes(baseEph, adminCookieEph, assetA.assetId);
    if (ephemeralReadA.status === 200 || ephemeralReadA.sha256 !== null) {
      throw new Error(`Negative control failed: empty EVIDENCE_STORAGE_DIR unexpectedly served Asset A (status=${ephemeralReadA.status})`);
    }
    await killProc(apiEphemeral);
    apiEphemeral = null;

    // 5. DB + bytes backup & restore drill into fresh isolated DB + fresh storage dir
    console.error("[durability] step 5: DB + bytes restore into fresh DB & RESTORED_STORAGE_DIR...");
    await pool.end();
    activePool = null;

    const restoreStartMs = Date.now();
    const pgDumpBin = findPgBinary("pg_dump");
    const pgRestoreBin = findPgBinary("pg_restore");
    let restoreMethod: "pg_dump_restore" | "pg_template_clone" = "pg_template_clone";

    const pgControl = new Client({ connectionString: adminUrl });
    await pgControl.connect();
    await pgControl.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [sourceDbName],
    );
    if (pgDumpBin && pgRestoreBin) {
      restoreMethod = "pg_dump_restore";
      execFileSync(
        pgDumpBin,
        ["-h", "127.0.0.1", "-p", String(pgPort), "-U", "postgres", "-d", sourceDbName, "-Fc", "--no-owner", "--no-privileges", "-f", DUMP_FILE],
        { env: { ...process.env, PGPASSWORD: "drill_password" }, stdio: "pipe" },
      );
      await pgControl.query(`CREATE DATABASE ${restoreDbName} TEMPLATE template0 ENCODING 'UTF8'`);
      execFileSync(
        pgRestoreBin,
        ["-h", "127.0.0.1", "-p", String(pgPort), "-U", "postgres", "-d", restoreDbName, "--no-owner", "--no-privileges", "--single-transaction", "--exit-on-error", DUMP_FILE],
        { env: { ...process.env, PGPASSWORD: "drill_password" }, stdio: "pipe" },
      );
    } else {
      await pgControl.query(`CREATE DATABASE ${restoreDbName} TEMPLATE ${sourceDbName}`);
    }
    await pgControl.end();

    cpSync(STORAGE_DIR, RESTORED_STORAGE_DIR, { recursive: true });
    const restoreDurationMs = Date.now() - restoreStartMs;

    const apiPortRestored = await getFreePort();
    apiRestored = spawnApi(apiPortRestored, restoreUrl, RESTORED_STORAGE_DIR);
    const baseRestored = `http://127.0.0.1:${apiPortRestored}`;
    await waitForUrl(`${baseRestored}/api/v1/health/ready`, apiRestored);
    const adminCookieRestored = await demoLoginCookie(baseRestored, organizationId, "+79990000008", "platform_admin");
    const apiBuildRestored = await readBuildIdentityOptional(baseRestored, adminCookieRestored);

    const restoredA = await fetchEvidenceBytes(baseRestored, adminCookieRestored, assetA.assetId);
    const restoredB = await fetchEvidenceBytes(baseRestored, adminCookieRestored, assetB.assetId);
    if (restoredA.status !== 200 || restoredA.sha256 !== assetA.sha256) {
      throw new Error(`Restored DB+bytes read failed for Asset A: status=${restoredA.status}`);
    }
    if (restoredB.status !== 404) {
      throw new Error(`Restored DB+bytes did not return 404 for expired Asset B (got ${restoredB.status})`);
    }

    const receipt = {
      status: "PASS",
      verifiedAtUtc: new Date().toISOString(),
      environment: "isolated-local-embedded-postgres",
      restoreMethod,
      restoreDurationMs,
      buildIdentity: {
        web: webIdentity,
        apiBeforeRestart: apiBuild1,
        apiAfterRestore: apiBuildRestored,
        workerLastSuccessAt: hb1.lastSuccessAt ?? null,
      },
      checks: {
        uploadAndPersistentRestart: {
          assetId: assetA.assetId,
          expectedSha256: assetA.sha256,
          preRestartStatus: preReadA.status,
          postApiReplaceStatus: postReplaceA.status,
          postSweepStatus: postSweepA.status,
          sha256Match: postReplaceA.sha256 === assetA.sha256 && postSweepA.sha256 === assetA.sha256,
        },
        negativeControlEphemeralStorage: {
          status: ephemeralReadA.status,
          rejectedAsExpected: ephemeralReadA.status === 404 || ephemeralReadA.status >= 400,
        },
        tenantIsolation: {
          tenantBId: tenantB.id,
          metadataStatus: tenantBMetaRes.status,
          contentAdminStatus: tenantBContentAdmin.status,
          contentCustomerStatus: tenantBContentCust.status,
          isolated: true,
        },
        backupAndRestoreDrill: {
          assetAStatus: restoredA.status,
          assetASha256Match: restoredA.sha256 === assetA.sha256,
          expiredAssetBStatus: restoredB.status,
          restoreDurationMs,
        },
      },
    };

    if (RECEIPT_OUT) {
      mkdirSync(dirname(resolve(RECEIPT_OUT)), { recursive: true });
      writeFileSync(resolve(RECEIPT_OUT), `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
    }
    console.log(JSON.stringify(receipt, null, 2));
    console.log("EVIDENCE_DURABILITY_PASS");
  } finally {
    await killProc(api1);
    await killProc(api2);
    await killProc(apiEphemeral);
    await killProc(apiRestored);
    await killProc(worker1);
    if (activePool) {
      await activePool.end().catch(() => {});
    }
    try {
      await pg.stop();
    } catch {
      // ignore
    }
    await removeDirWithRetry(WORK_DIR);
  }
}

main().then(() => process.exit(0)).catch(err => {
  console.error("EVIDENCE DURABILITY DRILL FAILED:", err);
  process.exit(1);
});

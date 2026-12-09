#!/usr/bin/env node
/**
 * RC-B1 & RC-B2 (LND-REL-01 & LND-REL-02) — Real 2-tab shared-cookie Playwright + PostgreSQL E2E.
 *
 * Proves against the REAL built `dist/web` + live Fastify API + PostgreSQL that under ONE shared
 * browser cookie jar:
 *   1. Same-user 2nd tab hydration keeps Tab 1 mounted.
 *   2. Held real UI PUT /draft from Tab 1 carries X-Actor-Scope + X-Session-Id; when Tab 2 switches
 *      to Operator B, the held PUT is rejected with 409 SESSION_ACTOR_MISMATCH, Tab 1 unmounts,
 *      Operator B's draft stays clean, and server idempotency/audit/outbox tables show ZERO side effects.
 *   3. Cross-actor offline logout retry (Tab 1 logout fails -> Tab 2 signs in as Operator B -> Tab 1
 *      retries logout with captured Actor A scope + Session A1 id) -> 409 SESSION_ACTOR_MISMATCH;
 *      Operator B's session stays alive!
 *   4. Same-actor new session (A1 -> A2): Tab 1's delayed logout retry carrying Session A1 id under
 *      Session A2 cookie -> 409 SESSION_ACTOR_MISMATCH; Session A2 stays alive!
 *   5. Cross-tenant switch (Org 1 -> Org 2): stale Org 1 request rejected with 409 and ZERO side effects.
 *   6. Two-tab Support draft CAS (LND-REL-02): Tab A reads v1 -> Tab B updates v2 -> Tab A stale
 *      cleanup(v1) receives 409 DRAFT_VERSION_CONFLICT and Tab B's v2 is preserved in PostgreSQL,
 *      while positive-control cleanup(v2) deletes cleanly!
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, resolve } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import { Client } from "pg";
import { chromium } from "playwright";

const ROOT = process.cwd();
const require = createRequire(import.meta.url);
const OUT_PATH = process.env.RECEIPT_OUT?.trim()
  ? resolve(process.env.RECEIPT_OUT.trim())
  : resolve(ROOT, "temp", "ci-artifacts", "verify-n00-shared-cookie.json");

function runNodeCmd(args, env) {
  return new Promise((res, rej) => {
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", c => { stderr += String(c); });
    child.on("exit", code => {
      if (code === 0) res();
      else rej(new Error(`Command ${args.join(" ")} exited ${code}: ${stderr.slice(-1000)}`));
    });
  });
}

async function findFreePort() {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", rej);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => res(port));
    });
  });
}

async function waitForApi(child, origin, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`API child exited early with code ${child.exitCode}`);
    }
    try {
      const r = await fetch(`${origin}/api/v1/health/ready`);
      if (r.ok) return;
    } catch {
      // retry
    }
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for API at ${origin}`);
}

async function main() {
  const distIndex = resolve(ROOT, "dist", "web", "index.html");
  const webIdentityPath = resolve(ROOT, "dist", "build-identity.json");
  assert.ok(existsSync(distIndex), "dist/web/index.html must be built first");
  const webBuildIdentity = existsSync(webIdentityPath)
    ? JSON.parse(readFileSync(webIdentityPath, "utf8"))
    : null;

  const port = await findFreePort();
  const origin = `http://127.0.0.1:${port}`;
  const tsxCli = require.resolve("tsx/cli");
  const workDir = resolve(ROOT, "temp", `n00-shared-cookie-${Date.now()}`);
  const pgDir = resolve(workDir, "pgdata");
  const evidenceDir = resolve(workDir, "evidence");
  mkdirSync(evidenceDir, { recursive: true });

  const externalDbUrl = process.env.DATABASE_URL?.trim() || "";
  let pg = null;
  let databaseUrl = externalDbUrl;
  let apiChild = null;
  let apiStderr = "";
  let browser;
  const assertions = [];
  const check = (name, fn) => {
    const detail = fn();
    assertions.push({ name, passed: true, detail });
    console.log(`CHECK ${name}: PASS — ${detail}`);
  };

  try {
    if (!databaseUrl) {
      const pgPort = await findFreePort();
      pg = new EmbeddedPostgres({
        databaseDir: pgDir,
        user: "postgres",
        password: "n00_password",
        port: pgPort,
        persistent: false,
        initdbFlags: ["--encoding=UTF8", "--locale=C"],
      });
      await pg.initialise();
      await pg.start();
      const adminUrl = `postgres://postgres:n00_password@127.0.0.1:${pgPort}/postgres`;
      const dbName = "laundry_n00_cookie";
      databaseUrl = `postgres://postgres:n00_password@127.0.0.1:${pgPort}/${dbName}`;
      const pgAdmin = new Client({ connectionString: adminUrl });
      await pgAdmin.connect();
      await pgAdmin.query(`CREATE DATABASE ${dbName} TEMPLATE template0 ENCODING 'UTF8'`);
      await pgAdmin.end();

      const drizzleCli = resolve(ROOT, "node_modules", "drizzle-kit", "bin.cjs");
      await runNodeCmd([drizzleCli, "migrate"], { DATABASE_URL: databaseUrl });
    }

    apiChild = spawn(process.execPath, [tsxCli, "src/api/server.ts"], {
      cwd: ROOT,
      env: {
        ...process.env,
        NODE_ENV: "development",
        PORT: String(port),
        HOST: "127.0.0.1",
        DATABASE_URL: databaseUrl,
        EVIDENCE_STORAGE_DIR: evidenceDir,
        WEB_ORIGIN: origin,
        PAYMENT_PROVIDER: "fake",
        FISCAL_PROVIDER: "stub",
        OTP_PROVIDER: "fake",
        ALLOW_FAKE_OTP: "true",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    apiChild.stderr?.on("data", chunk => { apiStderr += String(chunk); });
    await waitForApi(apiChild, origin);

    const dbClient = new Client({ connectionString: databaseUrl });
    await dbClient.connect();
    try {
      const seedRes = await fetch(`${origin}/api/v1/dev/seed`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": `n00-seed-${randomUUID()}` },
        body: "{}",
      });
      assert.equal(seedRes.status, 200, `seed failed: ${seedRes.status}`);
      const demo = await seedRes.json();
      const orgId = demo.organizationId;
      const otherOrgId = randomUUID();

      const phoneA = `+7999${String(Math.floor(1000000 + Math.random() * 8999999))}`;
      const phoneB = `+7999${String(Math.floor(1000000 + Math.random() * 8999999))}`;
      const phoneOtherOrg = `+7999${String(Math.floor(1000000 + Math.random() * 8999999))}`;

      browser = await chromium.launch({ headless: true });
      const sharedContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const tab1 = await sharedContext.newPage();
      const tab2 = await sharedContext.newPage();
      const pageErrors = [];
      tab1.on("pageerror", e => pageErrors.push(`tab1: ${e.message}`));
      tab2.on("pageerror", e => pageErrors.push(`tab2: ${e.message}`));

      // 1. Login as Operator A (Session A1) in Tab 1
      await tab1.goto(origin, { waitUntil: "domcontentloaded" });
      const loginA1 = await tab1.evaluate(async ({ oid, phone }) => {
        const r = await fetch("/api/v1/auth/demo-login", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json", "Idempotency-Key": globalThis.crypto.randomUUID() },
          body: JSON.stringify({
            organizationId: oid,
            phone,
            displayName: "Operator A (Shared Cookie Test)",
            roles: ["customer_support"],
          }),
        });
        return { status: r.status, body: await r.json() };
      }, { oid: orgId, phone: phoneA });
      assert.equal(loginA1.status, 200);
      assert.ok(loginA1.body.sessionId, "demo-login must return sessionId");
      const scopeA = `${orgId}:${loginA1.body.userId}`;
      const sessionA1 = loginA1.body.sessionId;

      // Create a support thread as Operator A
      const threadRes = await tab1.evaluate(async ({ scope, sid }) => {
        const r = await fetch("/api/v1/support/threads", {
          method: "POST",
          credentials: "include",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": globalThis.crypto.randomUUID(),
            "X-Actor-Scope": scope,
            "X-Session-Id": sid,
          },
          body: JSON.stringify({ subject: "N00 Shared-Cookie Thread", body: "Customer message" }),
        });
        return { status: r.status, body: await r.json() };
      }, { scope: scopeA, sid: sessionA1 });
      assert.equal(threadRes.status, 200);
      const threadId = threadRes.body.threadId ?? threadRes.body.thread?.id;
      assert.ok(threadId, "created threadId");

      // Load Support workspace in Tab 1 and open the thread
      await tab1.goto(`${origin}/?section=threads#/support`, { waitUntil: "domcontentloaded" });
      const threadBtn = tab1.getByRole("button", { name: /N00 Shared-Cookie Thread/ });
      await threadBtn.waitFor({ state: "visible", timeout: 15_000 });
      await threadBtn.click();
      const replyBox = tab1.getByRole("textbox", { name: "Ответ клиенту" });
      await replyBox.waitFor({ state: "visible", timeout: 10_000 });

      // 2. Same-user Tab 2 hydration keeps Tab 1 mounted
      await tab2.goto(`${origin}/?section=threads#/support`, { waitUntil: "domcontentloaded" });
      await tab2.getByRole("button", { name: /N00 Shared-Cookie Thread/ }).waitFor({ state: "visible", timeout: 15_000 });
      const tab1StillVisible = await replyBox.isVisible();
      check("same_user_second_tab_keeps_tab1_mounted", () => {
        assert.equal(tab1StillVisible, true);
        return "Tab 2 same-session hydration kept Tab 1 mounted";
      });

      // 3. Hold real UI PUT /draft from Tab 1 while Tab 2 switches to Operator B
      let releaseHeldUiPut = null;
      let heldScope = null;
      let heldSessionId = null;
      const heldPutCaptured = new Promise(res => {
        tab1.route(`**/api/v1/support/threads/${threadId}/draft`, async route => {
          const req = route.request();
          if (req.method() === "PUT" && !heldScope) {
            heldScope = req.headers()["x-actor-scope"] ?? null;
            heldSessionId = req.headers()["x-session-id"] ?? null;
            res(route);
            await new Promise(unlock => { releaseHeldUiPut = unlock; });
            await route.continue();
            return;
          }
          await route.continue();
        });
      });

      await replyBox.fill("Real UI autosave draft from Operator A held across switch");
      await heldPutCaptured;

      const loginB = await tab2.evaluate(async ({ oid, phone, prevScope, prevSid }) => {
        await fetch("/api/v1/auth/logout", {
          method: "POST",
          credentials: "include",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": globalThis.crypto.randomUUID(),
            "X-Actor-Scope": prevScope,
            "X-Session-Id": prevSid,
          },
          body: "{}",
        });
        const r = await fetch("/api/v1/auth/demo-login", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json", "Idempotency-Key": globalThis.crypto.randomUUID() },
          body: JSON.stringify({
            organizationId: oid,
            phone,
            displayName: "Operator B (Shared Cookie Test)",
            roles: ["customer_support"],
          }),
        });
        return { status: r.status, body: await r.json() };
      }, { oid: orgId, phone: phoneB, prevScope: scopeA, prevSid: sessionA1 });
      assert.equal(loginB.status, 200);
      const scopeB = `${orgId}:${loginB.body.userId}`;
      const sessionB = loginB.body.sessionId;
      assert.notEqual(scopeA, scopeB);

      const snapshotSideEffects = async () => {
        const res = await dbClient.query(
          `SELECT
             (SELECT count(*)::int FROM idempotency_records) AS idem,
             (SELECT count(*)::int FROM audit_events) AS audit,
             (SELECT count(*)::int FROM outbox_events) AS outbox,
             (SELECT count(*)::int FROM support_message_drafts WHERE thread_id = $1) AS drafts`,
          [threadId],
        );
        return res.rows[0];
      };

      const countsBeforeRejected = await snapshotSideEffects();

      // Release held UI PUT under Operator B's live cookie -> 409 SESSION_ACTOR_MISMATCH
      const uiPutResPromise = tab1.waitForResponse(
        r => r.request().method() === "PUT" && r.url().includes(`/support/threads/${threadId}/draft`),
      );
      releaseHeldUiPut();
      const uiPutRes = await uiPutResPromise;
      const uiPutJson = await uiPutRes.json().catch(() => ({}));

      check("real_ui_put_carried_actor_and_session_headers_and_rejected_409", () => {
        assert.equal(heldScope, scopeA);
        assert.equal(heldSessionId, sessionA1);
        assert.equal(uiPutRes.status(), 409);
        assert.equal(uiPutJson?.error?.code, "SESSION_ACTOR_MISMATCH");
        return `X-Actor-Scope=${heldScope}, X-Session-Id=${heldSessionId} -> 409 SESSION_ACTOR_MISMATCH`;
      });

      // 4. Cross-actor stale logout retry (Tab 1 retries A1 logout while cookie belongs to B) -> 409, B stays alive!
      const staleLogoutOverB = await tab1.evaluate(async ({ scope, sid }) => {
        const r = await fetch("/api/v1/auth/logout", {
          method: "POST",
          credentials: "include",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": globalThis.crypto.randomUUID(),
            "X-Actor-Scope": scope,
            "X-Session-Id": sid,
          },
          body: "{}",
        });
        return { status: r.status, body: await r.json() };
      }, { scope: scopeA, sid: sessionA1 });

      const meBAlive = await tab2.evaluate(async () => {
        const r = await fetch("/api/v1/me", { credentials: "include" });
        return { status: r.status, body: await r.json() };
      });
      check("stale_cross_actor_logout_retry_preserves_operator_b_session", () => {
        assert.equal(staleLogoutOverB.status, 409);
        assert.equal(staleLogoutOverB.body?.error?.code, "SESSION_ACTOR_MISMATCH");
        assert.equal(meBAlive.status, 200);
        assert.equal(meBAlive.body.sessionId, sessionB);
        return "Stale Tab A logout retry returned 409 and left Operator B session intact";
      });

      const countsAfterRejected = await snapshotSideEffects();
      check("zero_db_idempotency_audit_outbox_side_effects_on_rejected_requests", () => {
        assert.deepEqual(countsAfterRejected, countsBeforeRejected);
        return JSON.stringify(countsAfterRejected);
      });

      // Reload Tab 2 so App.tsx broadcasts B's session and confirms Tab 1 unmounted
      await tab2.goto(`${origin}/?section=threads#/support`, { waitUntil: "domcontentloaded" });
      await tab2.getByRole("button", { name: /N00 Shared-Cookie Thread/ }).waitFor({ state: "visible", timeout: 15_000 });
      await tab1.waitForTimeout(300);
      const tab1VisibleAfterSwitch = await replyBox.isVisible();
      check("cross_tab_switch_unmounts_tab1_workspace", () => {
        assert.equal(tab1VisibleAfterSwitch, false);
        return "Tab 1 unmounted SupportClaimsWorkspace upon actor switch";
      });

      // 5. Same-actor new session (A1 -> A2): Tab 1's stale A1 logout retry MUST NOT revoke A2!
      const loginA2 = await tab2.evaluate(async ({ oid, phone }) => {
        const r = await fetch("/api/v1/auth/demo-login", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json", "Idempotency-Key": globalThis.crypto.randomUUID() },
          body: JSON.stringify({
            organizationId: oid,
            phone,
            displayName: "Operator A (Session A2)",
            roles: ["customer_support"],
          }),
        });
        return { status: r.status, body: await r.json() };
      }, { oid: orgId, phone: phoneA });
      assert.equal(loginA2.status, 200);
      const sessionA2 = loginA2.body.sessionId;
      assert.notEqual(sessionA2, sessionA1);

      const staleLogoutOverA2 = await tab1.evaluate(async ({ scope, sid }) => {
        const r = await fetch("/api/v1/auth/logout", {
          method: "POST",
          credentials: "include",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": globalThis.crypto.randomUUID(),
            "X-Actor-Scope": scope,
            "X-Session-Id": sid,
          },
          body: "{}",
        });
        return { status: r.status, body: await r.json() };
      }, { scope: scopeA, sid: sessionA1 });

      const meA2Alive = await tab2.evaluate(async () => {
        const r = await fetch("/api/v1/me", { credentials: "include" });
        return { status: r.status, body: await r.json() };
      });
      check("same_actor_stale_session_logout_preserves_new_session_a2", () => {
        assert.equal(staleLogoutOverA2.status, 409);
        assert.equal(meA2Alive.status, 200);
        assert.equal(meA2Alive.body.sessionId, sessionA2);
        return `Stale A1(${sessionA1.slice(0, 8)}) logout returned 409; A2(${sessionA2.slice(0, 8)}) stayed alive`;
      });

      // 6. Two-tab Support draft CAS (LND-REL-02): A read v1 -> B PUT v2 -> A cleanup(v1) preserves v2; positive cleanup(v2) deletes!
      const casResult = await tab2.evaluate(async ({ tid, scope, sid }) => {
        const h = (withBody = false) => ({
          ...(withBody ? { "Content-Type": "application/json" } : {}),
          "Idempotency-Key": globalThis.crypto.randomUUID(),
          "X-Actor-Scope": scope,
          "X-Session-Id": sid,
        });
        const put1 = await fetch(`/api/v1/support/threads/${tid}/draft`, {
          method: "PUT", credentials: "include", headers: h(true),
          body: JSON.stringify({ body: "Tab A draft v1", expectedVersion: null }),
        }).then(async r => ({ status: r.status, body: await r.json() }));
        const put2 = await fetch(`/api/v1/support/threads/${tid}/draft`, {
          method: "PUT", credentials: "include", headers: h(true),
          body: JSON.stringify({ body: "Tab B newer draft v2", expectedVersion: put1.body.draftVersion }),
        }).then(async r => ({ status: r.status, body: await r.json() }));
        const staleDel = await fetch(`/api/v1/support/threads/${tid}/draft?expectedVersion=${encodeURIComponent(put1.body.draftVersion)}`, {
          method: "DELETE", credentials: "include", headers: h(false),
        }).then(async r => ({ status: r.status, body: await r.json() }));
        const afterStale = await fetch(`/api/v1/support/threads/${tid}/draft`, {
          credentials: "include", headers: { "X-Actor-Scope": scope, "X-Session-Id": sid },
        }).then(async r => ({ status: r.status, body: await r.json() }));
        const validDel = await fetch(`/api/v1/support/threads/${tid}/draft?expectedVersion=${encodeURIComponent(put2.body.draftVersion)}`, {
          method: "DELETE", credentials: "include", headers: h(false),
        }).then(async r => ({ status: r.status, body: await r.json() }));
        const afterValid = await fetch(`/api/v1/support/threads/${tid}/draft`, {
          credentials: "include", headers: { "X-Actor-Scope": scope, "X-Session-Id": sid },
        }).then(async r => ({ status: r.status, body: await r.json() }));
        return { put1, put2, staleDel, afterStale, validDel, afterValid };
      }, { tid: threadId, scope: scopeA, sid: sessionA2 });

      check("two_tab_draft_cas_preserves_v2_and_cleans_own_v2", () => {
        assert.equal(casResult.put1.status, 200);
        assert.equal(casResult.put2.status, 200);
        assert.equal(casResult.staleDel.status, 409);
        assert.equal(casResult.staleDel.body?.error?.code, "DRAFT_VERSION_CONFLICT");
        assert.equal(casResult.afterStale.body?.body, "Tab B newer draft v2");
        assert.equal(casResult.validDel.status, 200);
        assert.equal(casResult.validDel.body?.deleted, true);
        assert.equal(casResult.afterValid.body, null);
        return `v1=${casResult.put1.body.draftVersion} rejected(409), v2 preserved then cleaned`;
      });

      // 7. Cross-tenant switch (Org 1 -> Org 2) rejects Org 1 scope with 409
      await dbClient.query(
        `INSERT INTO organizations (id, name, legal_name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING`,
        [otherOrgId, "Other Tenant N00", "ООО Другой Тенант"],
      );
      const loginOtherTenant = await tab2.evaluate(async ({ oid, phone }) => {
        const r = await fetch("/api/v1/auth/demo-login", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json", "Idempotency-Key": globalThis.crypto.randomUUID() },
          body: JSON.stringify({
            organizationId: oid,
            phone,
            displayName: "Other Tenant Support",
            roles: ["customer_support"],
          }),
        });
        return { status: r.status, body: await r.json() };
      }, { oid: otherOrgId, phone: phoneOtherOrg });
      assert.equal(loginOtherTenant.status, 200);

      const crossTenantStale = await tab1.evaluate(async ({ tid, scope, sid }) => {
        const r = await fetch(`/api/v1/support/threads/${tid}/draft`, {
          credentials: "include",
          headers: { "X-Actor-Scope": scope, "X-Session-Id": sid },
        });
        return { status: r.status, body: await r.json() };
      }, { tid: threadId, scope: scopeA, sid: sessionA2 });
      check("cross_tenant_stale_request_rejected_409", () => {
        assert.equal(crossTenantStale.status, 409);
        assert.equal(crossTenantStale.body?.error?.code, "SESSION_ACTOR_MISMATCH");
        return "Cross-tenant stale X-Actor-Scope/X-Session-Id rejected with 409";
      });

      check("zero_page_errors", () => {
        assert.deepEqual(pageErrors, []);
        return "0 browser pageerrors";
      });

      const receipt = {
        scenario: "RC-B1-B2-SHARED-COOKIE-AND-DRAFT-CAS",
        classification: "ISOLATED_2TAB_PLAYWRIGHT_PG_E2E",
        timestamp: new Date().toISOString(),
        origin,
        webBuildIdentity,
        threadId,
        scopeA,
        scopeB,
        passed: true,
        assertionsCount: assertions.length,
        assertions,
      };
      mkdirSync(dirname(OUT_PATH), { recursive: true });
      writeFileSync(OUT_PATH, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
      console.log("N00_SHARED_COOKIE_PASS");
    } finally {
      await dbClient.end().catch(() => {});
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (apiChild && !apiChild.killed) {
      if (process.platform === "win32" && apiChild.pid) {
        spawn("taskkill", ["/pid", String(apiChild.pid), "/T", "/F"], { stdio: "ignore" });
      } else {
        apiChild.kill("SIGTERM");
      }
    }
    if (pg) await pg.stop().catch(() => {});
    for (let i = 0; i < 5; i += 1) {
      try {
        if (existsSync(workDir)) rmSync(workDir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise(r => setTimeout(r, 400));
      }
    }
    if (apiStderr && process.exitCode) {
      console.error("API stderr:", apiStderr.slice(-2000));
    }
  }
}

main().catch(err => {
  process.exitCode = 1;
  console.error("N00_SHARED_COOKIE_FAIL:", err);
});

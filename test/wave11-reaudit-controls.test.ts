import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { api } from "../apps/web/src/api.js";
import { resetSessionLifecycleForTests, setAuthSession } from "../apps/web/src/lib/session-lifecycle.js";
import * as offlineQueue from "../apps/web/src/components/evidence-offline-queue.js";
import {
  EvidenceProtocolError,
  validateEvidenceRegisterAck,
  validateEvidenceUploadAck,
} from "../apps/web/src/components/evidence-ack.js";
import {
  isQueuedEvidenceConfirmed,
  markQueuedEvidenceConfirmed,
  releaseQueuedEvidenceUpload,
  resetEvidenceUploadStore,
  tryClaimQueuedEvidenceUpload,
} from "../apps/web/src/components/evidence-upload-store.js";
import { buildAndVerifyProvenance, resolveAndVerifyPrHead } from "../scripts/ci-tree-gate.mjs";
import {
  assertUnbalancedJournalRejected,
  buildPgToolConnectionArgsAndEnv,
  collectSourceIdentity as collectDrillSourceIdentity,
  normalizePgUriForNodeClient,
  pickEphemeralPort,
  redactDatabaseCredentials,
  startEmbeddedPostgresWithRetry,
  verifyJournalLines,
} from "../scripts/verify-upgrade-0030-to-0031.js";
import { collectSourceIdentity as collectCrossbrowserSourceIdentity } from "../scripts/verify-wave11-crossbrowser.mjs";

describe("Wave 11.1 independent re-audit negative controls (L11R2-F01..F05)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("L11R2-F01: ordinary-user legacy v1 claim API is removed, listLegacyQuarantinedEvidence omits bytes/blobs, and listQueuedEvidence excludes quarantined & unattributed records", async () => {
    // 1. Verify claimLegacyQuarantinedEvidence is completely absent from module exports (Variant A).
    expect("claimLegacyQuarantinedEvidence" in offlineQueue).toBe(false);

    const rows = [
      {
        id: "v1-a-photo",
        actorKey: offlineQueue.LEGACY_QUARANTINE_ACTOR_KEY,
        ownerType: "order",
        ownerId: "order-reassigned-to-B",
        purpose: "intake_condition",
        fileName: "courier-A-photo.png",
        mimeType: "image/png",
        sizeBytes: 12,
        bytes: new Uint8Array([1, 2, 3, 4]).buffer,
        blob: new Blob(["secret-bytes"], { type: "image/png" }),
        createdAt: "2026-12-08T10:00:00.000Z",
        attempts: 0,
      },
      {
        id: "v1-unattributed",
        ownerType: "order",
        ownerId: "order-reassigned-to-B",
        purpose: "intake_condition",
        fileName: "unattributed.png",
        mimeType: "image/png",
        sizeBytes: 12,
        bytes: new Uint8Array([9, 9, 9, 9]).buffer,
        createdAt: "2026-12-08T10:00:30.000Z",
        attempts: 0,
      },
      {
        id: "v1-other-purpose",
        actorKey: offlineQueue.LEGACY_QUARANTINE_ACTOR_KEY,
        ownerType: "order",
        ownerId: "order-reassigned-to-B",
        purpose: "claim_evidence",
        fileName: "other-purpose.png",
        mimeType: "image/png",
        sizeBytes: 12,
        bytes: new Uint8Array([5, 6, 7, 8]).buffer,
        createdAt: "2026-12-08T10:01:00.000Z",
        attempts: 0,
      },
      {
        id: "v2-owned-by-B",
        actorKey: "org-1:courier-B",
        ownerType: "order",
        ownerId: "order-reassigned-to-B",
        purpose: "intake_condition",
        fileName: "courier-B-own.png",
        mimeType: "image/png",
        sizeBytes: 4,
        bytes: new Uint8Array([42, 43, 44, 45]).buffer,
        createdAt: "2026-12-08T10:02:00.000Z",
        attempts: 0,
      },
    ];

    const origIdb = globalThis.indexedDB;
    const origKeyRange = globalThis.IDBKeyRange;
    try {
      (globalThis as unknown as { IDBKeyRange: { only: (v: unknown) => unknown } }).IDBKeyRange = {
        only: (v: unknown) => v,
      };
      (globalThis as unknown as { indexedDB: unknown }).indexedDB = {
        open() {
          const req: Record<string, unknown> = {};
          req.result = {
            close() {},
            transaction() {
              const tx: Record<string, unknown> = {};
              tx.objectStore = () => ({
                getAll() {
                  const getAllReq: Record<string, unknown> = {};
                  queueMicrotask(() => {
                    getAllReq.result = rows;
                    (getAllReq.onsuccess as (() => void) | undefined)?.();
                  });
                  return getAllReq;
                },
                index: () => ({
                  getAll(key: unknown) {
                    const getAllReq: Record<string, unknown> = {};
                    queueMicrotask(() => {
                      getAllReq.result = rows.filter(r => r.actorKey === key);
                      (getAllReq.onsuccess as (() => void) | undefined)?.();
                    });
                    return getAllReq;
                  },
                }),
              });
              return tx;
            },
          };
          queueMicrotask(() => (req.onsuccess as (() => void) | undefined)?.());
          return req;
        },
      };

      // 2. listLegacyQuarantinedEvidence returns metadata-only summaries (no blob, no bytes).
      const summaries = await offlineQueue.listLegacyQuarantinedEvidence(
        "order",
        "order-reassigned-to-B",
        "intake_condition",
      );
      expect(summaries).toHaveLength(1);
      expect(summaries[0]).toEqual({
        id: "v1-a-photo",
        actorKey: offlineQueue.LEGACY_QUARANTINE_ACTOR_KEY,
        ownerType: "order",
        ownerId: "order-reassigned-to-B",
        purpose: "intake_condition",
        fileName: "courier-A-photo.png",
        mimeType: "image/png",
        sizeBytes: 12,
        createdAt: "2026-12-08T10:00:00.000Z",
      });
      expect("blob" in summaries[0]).toBe(false);
      expect("bytes" in summaries[0]).toBe(false);

      // 3. Payload-bearing listQueuedEvidence MUST reject direct quarantine queries AND exclude
      // quarantined & unattributed records even under includeAll: true.
      const directQuarantineRead = await offlineQueue.listQueuedEvidence(
        undefined,
        undefined,
        offlineQueue.LEGACY_QUARANTINE_ACTOR_KEY,
      );
      expect(directQuarantineRead).toEqual([]);

      const includeAllRead = await offlineQueue.listQueuedEvidence(undefined, undefined, undefined, {
        includeAll: true,
      });
      expect(includeAllRead.map(r => r.id)).toEqual(["v2-owned-by-B"]);
    } finally {
      (globalThis as unknown as { indexedDB: unknown }).indexedDB = origIdb;
      (globalThis as unknown as { IDBKeyRange: unknown }).IDBKeyRange = origKeyRange;
    }
  });

  it("L11R2-F02: api() throws a network TypeError (not {}) when HTTP 200 response body drops or is truncated", async () => {
    const origFetch = globalThis.fetch;
    setAuthSession({ actorScope: "org-test:user-test", sessionId: "sess-test-f02" });
    try {
      // Case A: TCP stream drops while reading HTTP 200 response body.
      globalThis.fetch = (async () => ({
        ok: true,
        status: 200,
        text: async () => {
          throw new TypeError("network stream interrupted after headers");
        },
      })) as unknown as typeof fetch;

      await expect(api("/evidence", { method: "POST", body: { test: 1 }, key: "ev-reg:test-1" })).rejects.toThrow(
        TypeError,
      );

      // Case B: HTTP 200 body truncated mid-JSON.
      globalThis.fetch = (async () => ({
        ok: true,
        status: 200,
        text: async () => '{"evidenceId":"abc',
      })) as unknown as typeof fetch;

      await expect(api("/evidence", { method: "POST", body: { test: 1 }, key: "ev-reg:test-2" })).rejects.toThrow(
        TypeError,
      );

      // Case C (L11R3-C01): HTTP 200 with zero-length body must reject as retryable TypeError (never {}).
      globalThis.fetch = (async () => ({
        ok: true,
        status: 200,
        text: async () => "",
      })) as unknown as typeof fetch;

      await expect(api("/evidence", { method: "POST", body: { test: 1 }, key: "ev-reg:test-3" })).rejects.toThrow(
        TypeError,
      );

      // Case D (L11R3-C01): HTTP 200 with whitespace-only body must reject as retryable TypeError.
      globalThis.fetch = (async () => ({
        ok: true,
        status: 200,
        text: async () => "   \n\t  ",
      })) as unknown as typeof fetch;

      await expect(api("/evidence", { method: "POST", body: { test: 1 }, key: "ev-reg:test-4" })).rejects.toThrow(
        TypeError,
      );

      // Positive control: HTTP 204 and 205 empty bodies remain valid.
      for (const status of [204, 205]) {
        globalThis.fetch = (async () => ({
          ok: true,
          status,
          text: async () => "",
        })) as unknown as typeof fetch;
        await expect(api("/noop", { method: "DELETE" })).resolves.toEqual({});
      }
    } finally {
      globalThis.fetch = origFetch;
      resetSessionLifecycleForTests();
    }
  });

  it("L11R3-C01: EvidenceUploader register & upload ACK validators reject {}, null, non-UUID, missing/non-string sha256, and bad status with retryable EvidenceProtocolError (TypeError)", () => {
    const validUuid = "11111111-2222-4333-8444-555555555555";
    const otherUuid = "99999999-2222-4333-8444-555555555555";
    expect(() => validateEvidenceRegisterAck(null)).toThrow(EvidenceProtocolError);
    expect(() => validateEvidenceRegisterAck({})).toThrow(TypeError);
    expect(() => validateEvidenceRegisterAck({ evidenceId: "   " })).toThrow(EvidenceProtocolError);
    expect(() => validateEvidenceRegisterAck({ evidenceId: "not-a-uuid" })).toThrow(EvidenceProtocolError);
    // Rejects UUID-shaped strings that fail Zod v4 RFC 4122/9562 version/variant checks (e.g. version 0 / variant 0)
    expect(() => validateEvidenceRegisterAck({ evidenceId: "11111111-2222-0333-0444-555555555555" })).toThrow(
      EvidenceProtocolError,
    );
    expect(validateEvidenceRegisterAck({ evidenceId: validUuid })).toBe(validUuid);

    expect(() => validateEvidenceUploadAck(null, validUuid, "abc")).toThrow(EvidenceProtocolError);
    expect(() => validateEvidenceUploadAck({}, validUuid, "abc")).toThrow(TypeError);
    expect(() => validateEvidenceUploadAck({ evidenceId: validUuid, status: "verified" }, validUuid, "abc")).toThrow(
      EvidenceProtocolError,
    );
    expect(() =>
      validateEvidenceUploadAck({ evidenceId: validUuid, status: "verified", sha256: 12345 }, validUuid, "abc"),
    ).toThrow(EvidenceProtocolError);
    expect(() =>
      validateEvidenceUploadAck({ evidenceId: validUuid, status: "pending_upload", sha256: "abc" }, validUuid, "abc"),
    ).toThrow(EvidenceProtocolError);
    expect(() =>
      validateEvidenceUploadAck({ evidenceId: otherUuid, status: "verified", sha256: "abc" }, validUuid, "abc"),
    ).toThrow(EvidenceProtocolError);
    expect(() =>
      validateEvidenceUploadAck({ evidenceId: validUuid, status: "verified", sha256: "wrong" }, validUuid, "abc"),
    ).toThrow(EvidenceProtocolError);
    expect(
      validateEvidenceUploadAck({ evidenceId: validUuid, status: "verified", sha256: "abc" }, validUuid, "abc"),
    ).toEqual({ evidenceId: validUuid, status: "verified", sha256: "abc" });
    expect(
      validateEvidenceUploadAck({ evidenceId: validUuid, status: "legal_hold", sha256: "abc" }, validUuid, "abc"),
    ).toEqual({ evidenceId: validUuid, status: "legal_hold", sha256: "abc" });

    // Module-level claim & confirmed guard prevent duplicate concurrent uploads or post-confirm re-queue
    resetEvidenceUploadStore();
    expect(tryClaimQueuedEvidenceUpload("org:u1", "row-1")).toBe(true);
    expect(tryClaimQueuedEvidenceUpload("org:u1", "row-1")).toBe(false);
    releaseQueuedEvidenceUpload("org:u1", "row-1");
    expect(tryClaimQueuedEvidenceUpload("org:u1", "row-1")).toBe(true);
    markQueuedEvidenceConfirmed("org:u1", "row-1");
    expect(isQueuedEvidenceConfirmed("org:u1", "row-1")).toBe(true);
    expect(tryClaimQueuedEvidenceUpload("org:u1", "row-1")).toBe(false);
    resetEvidenceUploadStore();
  });

  it("L11R2-F03: assertUnbalancedJournalRejected NEVER issues COMMIT and always rolls back when trigger fails open", async () => {
    const commands: string[] = [];
    let committed = false;

    const brokenTriggerClient = {
      query: async (sql: string) => {
        const normalized = sql.trim().replace(/\s+/g, " ");
        commands.push(normalized);
        if (normalized.toUpperCase() === "COMMIT") {
          committed = true;
        }
        return { rows: [{ id: "journal-probe-1" }] };
      },
    };

    await expect(
      assertUnbalancedJournalRejected(brokenTriggerClient as never, "org-a", "clearing-a"),
    ).rejects.toThrow("Unbalanced journal insertion was NOT rejected with UNBALANCED_JOURNAL");

    expect(committed).toBe(false);
    expect(commands.some(c => c.toUpperCase().includes("COMMIT"))).toBe(false);
    expect(commands[0]).toBe("BEGIN");
    expect(commands).toContain("SET CONSTRAINTS ALL IMMEDIATE");
    expect(commands[commands.length - 1]).toBe("ROLLBACK");
  });

  it("L11R2-F03: assertUnbalancedJournalRejected succeeds and rolls back when SET CONSTRAINTS ALL IMMEDIATE raises UNBALANCED_JOURNAL", async () => {
    const commands: string[] = [];
    const workingTriggerClient = {
      query: async (sql: string) => {
        const normalized = sql.trim().replace(/\s+/g, " ");
        commands.push(normalized);
        if (normalized === "SET CONSTRAINTS ALL IMMEDIATE") {
          throw new Error("UNBALANCED_JOURNAL: journal journal-probe-1 is out of balance");
        }
        return { rows: [{ id: "journal-probe-1" }] };
      },
    };

    await assertUnbalancedJournalRejected(workingTriggerClient as never, "org-a", "clearing-a");
    expect(commands.some(c => c.toUpperCase().includes("COMMIT"))).toBe(false);
    expect(commands[commands.length - 1]).toBe("ROLLBACK");
  });

  it("L11R2-F04: startEmbeddedPostgresWithRetry retries undefined early-exit rejections (real embedded-postgres bind race) and cleans up failed dirs", async () => {
    const root = mkdtempSync(join(tmpdir(), "laundry-f04-retry-"));
    tempDirs.push(root);
    const baseDataDir = join(root, "pgdata");

    const seenDirs: string[] = [];
    const stoppedDirs: string[] = [];
    const ports = [55901, 55902];

    const started = await startEmbeddedPostgresWithRetry({
      baseDataDir,
      maxAttempts: 3,
      cleanupDelayMs: 10,
      pickPort: async attempt => ports[attempt] ?? (await pickEphemeralPort()),
      createInstance: (port, databaseDir, onDiagnostic) => {
        seenDirs.push(databaseDir);
        return {
          async initialise() {
            mkdirSync(databaseDir, { recursive: true });
          },
          async start() {
            if (port === 55901) {
              onDiagnostic("FATAL: could not create listen socket for 127.0.0.1:55901");
              // Real embedded-postgres rejects with `undefined` when child exits early.
              throw undefined;
            }
          },
          async stop() {
            stoppedDirs.push(databaseDir);
          },
        };
      },
    });

    expect(started.port).toBe(55902);
    expect(started.attempts).toBe(2);
    expect(seenDirs).toHaveLength(2);
    expect(stoppedDirs).toEqual([seenDirs[0]]);
    expect(existsSync(seenDirs[0])).toBe(false);
    expect(existsSync(seenDirs[1])).toBe(true);
  });

  it("L11R2-F04: forced startup failure surfaces stop() cleanup warnings and leaves no leaked temp directory", async () => {
    const root = mkdtempSync(join(tmpdir(), "laundry-f04-fail-"));
    tempDirs.push(root);
    const baseDataDir = join(root, "pgdata");

    let stopCalled = 0;
    const warnings: string[] = [];
    await expect(
      startEmbeddedPostgresWithRetry({
        baseDataDir,
        maxAttempts: 2,
        cleanupDelayMs: 10,
        onCleanupWarning: w => warnings.push(w),
        pickPort: async () => pickEphemeralPort(),
        createInstance: (_port, databaseDir) => ({
          async initialise() {
            mkdirSync(databaseDir, { recursive: true });
          },
          async start() {
            throw new Error("FATAL: simulated fatal startup failure");
          },
          async stop() {
            stopCalled += 1;
            throw new Error("simulated stop failure");
          },
        }),
      }),
    ).rejects.toThrow("simulated stop failure");

    expect(stopCalled).toBe(1);
    expect(warnings.some(w => w.includes("simulated stop failure"))).toBe(true);
    expect(readdirSync(root)).toEqual([]);
  });

  it("L11R2-F04/L11R3-C02: redactDatabaseCredentials strips userinfo, query password, percent-encoded sentinel, conninfo quotes, and startup/cleanup warnings", async () => {
    const sentinelPlain = "Sent1nel_P@ss+Word#99";
    const sentinelEncoded = "Sent1nel_P%40ss%2BWord%2399";
    const sample = [
      `postgres://laundry:${sentinelEncoded}@127.0.0.1:5432/laundry_test?sslmode=verify-full&password=${sentinelEncoded}`,
      `postgresql://:emptyUserPass@db.internal/app?%70assword=EncodedKeySecret&PASSWORD='QuotedQuerySecret'&sslrootcert=/etc/ssl/ca.crt`,
      `conninfo failed: host=db password = 'esc\\'quote_secret' sslpassword=cert_pass_99 password=punct;semi,secret\\ tail PGPASSWORD=env;secret_77 pgpassword='lower_env_secret'`,
    ].join(" | ");
    const redacted = redactDatabaseCredentials(sample);
    expect(redacted).not.toContain(sentinelEncoded);
    expect(redacted).not.toContain(sentinelPlain);
    expect(redacted).not.toContain("emptyUserPass");
    expect(redacted).not.toContain("EncodedKeySecret");
    expect(redacted).not.toContain("QuotedQuerySecret");
    expect(redacted).not.toContain("esc\\'quote_secret");
    expect(redacted).not.toContain("cert_pass_99");
    expect(redacted).not.toContain("punct;semi");
    expect(redacted).not.toContain("tail");
    expect(redacted).not.toContain("env;secret_77");
    expect(redacted).not.toContain("secret_77");
    expect(redacted).not.toContain("lower_env_secret");
    expect(redacted).toContain("postgres://laundry:***@127.0.0.1:5432/laundry_test?sslmode=verify-full&password=***");
    expect(redacted).toContain("sslrootcert=/etc/ssl/ca.crt");

    // Verify startup warning / error paths sanitize credentials too
    const root = mkdtempSync(join(tmpdir(), "laundry-c02-redact-"));
    tempDirs.push(root);
    const warnings: string[] = [];
    await expect(
      startEmbeddedPostgresWithRetry({
        baseDataDir: join(root, "pgdata"),
        maxAttempts: 1,
        cleanupDelayMs: 5,
        onCleanupWarning: w => warnings.push(w),
        pickPort: async () => pickEphemeralPort(),
        createInstance: (_port, databaseDir, onDiagnostic) => ({
          async initialise() {
            mkdirSync(databaseDir, { recursive: true });
          },
          async start() {
            onDiagnostic("FATAL: postgres://u:diag_secret_1@127.0.0.1/db?password=diag_secret_2");
            throw new Error("boom postgres://u:err_secret_1@127.0.0.1/db?password=err_secret_2");
          },
          async stop() {
            throw new Error("stop fail password=stop_secret_3");
          },
        }),
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      return !msg.includes("err_secret_1") && !msg.includes("err_secret_2") && !msg.includes("stop_secret_3");
    });
    expect(warnings.join(" ")).not.toContain("stop_secret_3");
  });

  it("L11R3-C03: buildPgToolConnectionArgsAndEnv preserves query password (incl. literal '+'), sslrootcert, IPv6, scrubs ambient PG*, and rejects unknown options", () => {
    const ambientEnv = {
      PATH: "/usr/bin",
      PGPASSWORD: "leaked_ambient_password",
      pgpassword: "leaked_lowercase_password",
      PGREQUIREAUTH: "scram-sha-256",
      PGSSLNEGOTIATION: "direct",
      PGSSLMODE: "disable",
      PGSSLROOTCERT: "/wrong/ca.pem",
      PGHOST: "wrong-host",
    };

    const { args, env } = buildPgToolConnectionArgsAndEnv(
      "postgresql://laundry_u@[::1]:5433/laundry_db?sslmode=verify-full&sslrootcert=%2Fetc%2Fssl%2Fca.pem&password=s3cr%2B%40et+lit",
      ambientEnv,
    );
    expect(args).toEqual(["-h", "::1", "-p", "5433", "-U", "laundry_u", "-d", "laundry_db"]);
    expect(args.join(" ")).not.toContain("s3cr");
    expect(env.PGPASSWORD).toBe("s3cr+@et+lit");
    expect(env.PGSSLMODE).toBe("verify-full");
    expect(env.PGSSLROOTCERT).toBe("/etc/ssl/ca.pem");
    expect(env.PGHOST).toBeUndefined();
    expect(env.PGREQUIREAUTH).toBeUndefined();
    expect(env.PGSSLNEGOTIATION).toBeUndefined();
    expect(env.pgpassword).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin");

    // Node pg normalization preserves literal '+' as %2B so pg-connection-string does not decode it to space
    const normalizedForNode = normalizePgUriForNodeClient(
      "postgresql://laundry_u@127.0.0.1:5433/laundry_db?password=a+b",
    );
    expect(normalizedForNode).toContain("password=a%2Bb");

    // Ambient PGPASSWORD must NOT survive when URI has no password
    const noPw = buildPgToolConnectionArgsAndEnv("postgres://laundry_u@127.0.0.1:5432/laundry_db", ambientEnv);
    expect(noPw.env.PGPASSWORD).toBeUndefined();
    expect(noPw.env.PGSSLMODE).toBeUndefined();

    // Unknown/unsupported query parameters (including Object.prototype keys!) must fail closed
    for (const badParam of ["unsupported_flag", "constructor", "__proto__", "toString"]) {
      expect(() =>
        buildPgToolConnectionArgsAndEnv(`postgres://laundry_u:pw@127.0.0.1:5432/laundry_db?${badParam}=1`),
      ).toThrow(/Unsupported PostgreSQL connection URI parameter/);
    }

    // Credential-bearing URI inside dbname must NEVER reach argv (-d)
    expect(() =>
      buildPgToolConnectionArgsAndEnv(
        "postgres://laundry_u@127.0.0.1:5432/?dbname=postgresql%3A%2F%2Fattacker%3Asecret_pw%40evil%2Fdb",
      ),
    ).toThrow(/URI or conninfo syntax is disallowed in database name/);

    // Conflicting userinfo vs query password must fail closed without leaking either secret
    expect(() =>
      buildPgToolConnectionArgsAndEnv("postgres://laundry_u:pwOne@127.0.0.1:5432/laundry_db?password=pwTwo"),
    ).toThrow(/Conflicting PostgreSQL password/);
  });

  it("L11R3-C04: CI tree gate fails closed on PR tree mismatch or missing identity, succeeds on same tree and push/main, and script receipts emit checkoutSha/checkoutTree", () => {
    const writtenEnv: string[] = [];
    const mockGit = (trees: Record<string, string>) => (args: string[]) => {
      if (args[0] === "fetch") return "";
      if (args[0] === "rev-parse" && args[1] === "HEAD") return trees.HEAD ?? "aaa111";
      if (args[0] === "rev-parse" && args[1] === "HEAD^{tree}") return trees.HEAD_TREE ?? "tree-aaa";
      if (args[0] === "rev-parse" && args[1]?.endsWith("^{tree}")) {
        const sha = args[1].slice(0, -7);
        return trees[sha] ?? "";
      }
      throw new Error(`Unexpected git args: ${args.join(" ")}`);
    };

    // 1. Same tree on pull_request -> PASS
    const sameRes = resolveAndVerifyPrHead({
      env: { GITHUB_EVENT_NAME: "pull_request", PR_HEAD_SHA: "head111", PR_BASE_SHA: "base000" },
      git: mockGit({ HEAD: "merge222", HEAD_TREE: "tree-match", head111: "tree-match" }),
      appendGithubEnv: line => writtenEnv.push(line),
    });
    expect(sameRes.ok).toBe(true);
    expect(sameRes.checkoutTreeEqualsPrHeadTree).toBe(true);
    expect(writtenEnv).toContain("PR_HEAD_TREE=tree-match");

    // 2. Different tree on pull_request -> FAIL (and still writes PR_HEAD_TREE to GITHUB_ENV for provenance!)
    const mismatchEnv: string[] = [];
    expect(() =>
      resolveAndVerifyPrHead({
        env: { GITHUB_EVENT_NAME: "pull_request", PR_HEAD_SHA: "head111", PR_BASE_SHA: "base000" },
        git: mockGit({ HEAD: "merge222", HEAD_TREE: "tree-checkout", head111: "tree-pr-head" }),
        appendGithubEnv: line => mismatchEnv.push(line),
      }),
    ).toThrow(/CI_PR_HEAD_IDENTITY_MISMATCH/);
    expect(mismatchEnv).toContain("PR_HEAD_TREE=tree-pr-head");

    // 3. Missing PR head/base on pull_request -> FAIL
    expect(() =>
      resolveAndVerifyPrHead({
        env: { GITHUB_EVENT_NAME: "pull_request", PR_HEAD_SHA: "", PR_BASE_SHA: "base000" },
        git: mockGit({}),
        appendGithubEnv: () => undefined,
      }),
    ).toThrow(/CI_PR_HEAD_IDENTITY_MISSING/);

    // 4. push/main without PR identity -> PASS
    const pushRes = resolveAndVerifyPrHead({
      env: { GITHUB_EVENT_NAME: "push" },
      git: mockGit({ HEAD: "main111", HEAD_TREE: "tree-main" }),
      appendGithubEnv: () => undefined,
    });
    expect(pushRes.ok).toBe(true);
    expect(pushRes.checkoutTreeEqualsPrHeadTree).toBeNull();

    // 5. Provenance writer fails closed on PR mismatch after writing artifact, passes on match & push
    const provDir = mkdtempSync(join(tmpdir(), "laundry-c04-prov-"));
    tempDirs.push(provDir);
    const mismatchPath = join(provDir, "mismatch.json");
    expect(() =>
      buildAndVerifyProvenance({
        job: "quality",
        outputPath: mismatchPath,
        env: {
          GITHUB_EVENT_NAME: "pull_request",
          PR_HEAD_SHA: "head111",
          PR_BASE_SHA: "base000",
          PR_HEAD_TREE: "tree-pr-head",
        },
        git: mockGit({ HEAD: "merge222", HEAD_TREE: "tree-checkout" }),
      }),
    ).toThrow(/CI_PR_HEAD_IDENTITY_MISMATCH/);
    expect(existsSync(mismatchPath)).toBe(true);

    const matchProv = buildAndVerifyProvenance({
      job: "smoke",
      outputPath: join(provDir, "match.json"),
      env: {
        GITHUB_EVENT_NAME: "pull_request",
        PR_HEAD_SHA: "head111",
        PR_BASE_SHA: "base000",
        PR_HEAD_TREE: "tree-match",
      },
      git: mockGit({ HEAD: "merge222", HEAD_TREE: "tree-match" }),
    });
    expect(matchProv.checkoutTreeEqualsPrHeadTree).toBe(true);
    expect(matchProv.checkoutSha).toBe("merge222");
    expect(matchProv.checkoutTree).toBe("tree-match");

    const pushProv = buildAndVerifyProvenance({
      job: "quality",
      outputPath: join(provDir, "push.json"),
      env: { GITHUB_EVENT_NAME: "push" },
      git: mockGit({ HEAD: "main111", HEAD_TREE: "tree-main" }),
    });
    expect(pushProv.checkoutTreeEqualsPrHeadTree).toBeNull();

    // 6. Both script receipts emit checkoutSha/checkoutTree alongside gitHeadSha/gitTreeSha
    const drillId = collectDrillSourceIdentity();
    expect(drillId.checkoutSha).toBeTruthy();
    expect(drillId.checkoutTree).toBeTruthy();
    expect(drillId.checkoutSha).toBe(drillId.gitHeadSha);
    expect(drillId.checkoutTree).toBe(drillId.gitTreeSha);

    const browserId = collectCrossbrowserSourceIdentity();
    expect(browserId.checkoutSha).toBe(drillId.checkoutSha);
    expect(browserId.checkoutTree).toBe(drillId.checkoutTree);
    expect(browserId.gitHeadSha).toBe(browserId.checkoutSha);
    expect(browserId.gitTreeSha).toBe(browserId.checkoutTree);
  });

  it("L11R2-F05: verifyJournalLines rejects reciprocal equal-value cross-tenant account swaps", async () => {
    const orgA = "org-a";
    const orgB = "org-b";

    const makeSwappedClient = (journalOrg: string, foreignAccountOrg: string) => ({
      query: async () => ({
        rows: [
          {
            journal_id: `j-${journalOrg}`,
            organization_id: journalOrg,
            account_organization_id: foreignAccountOrg,
            source_type: "revenue_recognition",
            source_id: `order-${journalOrg}`,
            account_code: "advances",
            debit_kopeks: "10000",
            credit_kopeks: "0",
          },
          {
            journal_id: `j-${journalOrg}`,
            organization_id: journalOrg,
            account_organization_id: foreignAccountOrg,
            source_type: "revenue_recognition",
            source_id: `order-${journalOrg}`,
            account_code: "revenue",
            debit_kopeks: "0",
            credit_kopeks: "10000",
          },
        ],
      }),
    });

    await expect(
      verifyJournalLines(makeSwappedClient(orgA, orgB) as never, orgA, "revenue_recognition", `order-${orgA}`, 10000),
    ).rejects.toThrow("Journal line mismatch");

    await expect(
      verifyJournalLines(makeSwappedClient(orgB, orgA) as never, orgB, "revenue_recognition", `order-${orgB}`, 10000),
    ).rejects.toThrow("Journal line mismatch");

    const validClient = makeSwappedClient(orgA, orgA);
    await expect(
      verifyJournalLines(validClient as never, orgA, "revenue_recognition", `order-${orgA}`, 10000),
    ).resolves.toBe(10000);
  });
});

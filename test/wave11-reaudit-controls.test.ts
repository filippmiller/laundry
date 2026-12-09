import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as offlineQueue from "../apps/web/src/components/evidence-offline-queue.js";
import {
  assertUnbalancedJournalRejected,
  pickEphemeralPort,
  startEmbeddedPostgresWithRetry,
  verifyJournalLines,
} from "../scripts/verify-upgrade-0030-to-0031.js";

describe("Wave 11.1 independent re-audit negative controls (L11R2-F01..F05)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("L11R2-F01: ordinary-user legacy v1 claim API is removed and listLegacyQuarantinedEvidence never exposes bytes/blobs", async () => {
    // 1. Verify claimLegacyQuarantinedEvidence is completely absent from module exports (Variant A).
    expect("claimLegacyQuarantinedEvidence" in offlineQueue).toBe(false);

    // 2. Verify listLegacyQuarantinedEvidence returns metadata-only summaries (no blob, no bytes).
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
    } finally {
      (globalThis as unknown as { indexedDB: unknown }).indexedDB = origIdb;
      (globalThis as unknown as { IDBKeyRange: unknown }).IDBKeyRange = origKeyRange;
    }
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

  it("L11R2-F04: startEmbeddedPostgresWithRetry retries bind conflicts and cleans up failed attempt directories", async () => {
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
      createInstance: (port, databaseDir) => {
        seenDirs.push(databaseDir);
        return {
          async initialise() {
            mkdirSync(databaseDir, { recursive: true });
          },
          async start() {
            if (port === 55901) {
              throw new Error("pg_ctl: could not bind IPv4 address 127.0.0.1: EADDRINUSE");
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

  it("L11R2-F04: forced startup failure cleans up temp directory and invokes stop without leaking", async () => {
    const root = mkdtempSync(join(tmpdir(), "laundry-f04-fail-"));
    tempDirs.push(root);
    const baseDataDir = join(root, "pgdata");

    let stopCalled = 0;
    await expect(
      startEmbeddedPostgresWithRetry({
        baseDataDir,
        maxAttempts: 2,
        cleanupDelayMs: 10,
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
          },
        }),
      }),
    ).rejects.toThrow("simulated fatal startup failure");

    expect(stopCalled).toBe(1);
    expect(readdirSync(root)).toEqual([]);
  });

  it("L11R2-F05: verifyJournalLines rejects reciprocal equal-value cross-tenant account swaps", async () => {
    const orgA = "org-a";
    const orgB = "org-b";

    // Reciprocal equal-value swap: Org A journal posts to Org B's accounts, Org B posts to Org A's accounts.
    // Global totals and per-org account-code totals would look balanced without account_organization_id verification.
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

    // Matching same-organization account_organization_id passes cleanly.
    const validClient = makeSwappedClient(orgA, orgA);
    await expect(
      verifyJournalLines(validClient as never, orgA, "revenue_recognition", `order-${orgA}`, 10000),
    ).resolves.toBe(10000);
  });
});

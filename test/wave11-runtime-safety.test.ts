import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertSafeTestDatabaseName } from "./global-setup.js";
import { createPool } from "../src/db/client.js";
import {
  buildHeartbeat,
  readHeartbeat,
  recordCycleOutcome,
  recordCycleSuccess,
} from "../src/workers/index.js";

const temporaryDirectories: string[] = [];

function tempHeartbeatFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "wave11-heartbeat-"));
  temporaryDirectories.push(dir);
  return join(dir, ".worker-heartbeat");
}

afterEach(() => {
  vi.restoreAllMocks();
  while (temporaryDirectories.length > 0) {
    const dir = temporaryDirectories.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Wave 11 runtime safety", () => {
  describe("assertSafeTestDatabaseName", () => {
    it.each([
      "test",
      "audit",
      "spec",
      "TEST",
      "laundry_test",
      "laundry-test",
      "laundry_audit",
      "laundry-audit",
      "laundry_spec",
      "laundry-spec",
      "LAUNDRY_TEST",
    ])("allows safe database name %s", (dbName) => {
      expect(() => assertSafeTestDatabaseName(dbName)).not.toThrow();
    });

    it.each([
      "",
      "laundry",
      "laundry_prod",
      "production",
      "laundry_staging",
      "test_prod",
      "laundry_test_live",
      "postgres",
    ])("rejects unsafe database name %s without override", (dbName) => {
      expect(() => assertSafeTestDatabaseName(dbName)).toThrow(/Refusing destructive test setup\/reset/);
    });

    it("allows unsafe database names only when allowOverride is true", () => {
      expect(() => assertSafeTestDatabaseName("laundry_prod", false)).toThrow();
      expect(() => assertSafeTestDatabaseName("laundry_prod", true)).not.toThrow();
    });
  });

  describe("createPool", () => {
    it("registers an error listener and logs idle client errors instead of crashing", async () => {
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const pool = createPool("postgres://postgres:postgres_test_only@127.0.0.1:55433/laundry_test", { max: 2 });
      try {
        expect(pool.listenerCount("error")).toBeGreaterThanOrEqual(1);
        const err = new Error("idle connection terminated");
        expect(() => pool.emit("error", err)).not.toThrow();
        expect(consoleErrorSpy).toHaveBeenCalledWith("[db-pool] unexpected idle client error", err);
      } finally {
        await pool.end();
      }
    });
  });

  describe("worker cycle outcome heartbeat", () => {
    it("records success when orgErrors and globalStageErrors are both zero", () => {
      const filePath = tempHeartbeatFile();
      const now = new Date("2026-12-06T12:00:00.000Z");

      const outcome = recordCycleOutcome({ expired: 1, orgErrors: 0, globalStageErrors: 0 }, now, filePath);

      expect(outcome.ok).toBe(true);
      expect(outcome.heartbeat.lastSuccessAt).toBe(now.toISOString());
      expect(outcome.heartbeat.lastOrgErrors).toBe(0);
      expect(outcome.heartbeat.lastFailureAt).toBeNull();
    });

    it("renews lastSuccessAt and records lastOrgErrors when orgErrors > 0 and globalStageErrors === 0", () => {
      const filePath = tempHeartbeatFile();
      const prevAt = new Date("2026-12-06T11:55:00.000Z");
      recordCycleSuccess(buildHeartbeat({ expired: 2 }, prevAt).lastSuccessSummary!, prevAt, filePath);
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

      const now = new Date("2026-12-06T12:00:00.000Z");
      const outcome = recordCycleOutcome({ expired: 1, orgErrors: 2, globalStageErrors: 0 }, now, filePath);

      expect(outcome.ok).toBe(true);
      const stored = readHeartbeat(filePath);
      expect(stored?.lastSuccessAt).toBe(now.toISOString());
      expect(stored?.lastOrgErrors).toBe(2);
      expect(stored?.lastFailureAt).toBeNull();
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining("2 org error(s)"),
      );
    });

    it("records failure without renewing lastSuccessAt when globalStageErrors > 0", () => {
      const filePath = tempHeartbeatFile();
      const prevAt = new Date("2026-12-06T11:55:00.000Z");
      recordCycleSuccess(buildHeartbeat({ expired: 2 }, prevAt).lastSuccessSummary!, prevAt, filePath);

      const failAt = new Date("2026-12-06T12:00:00.000Z");
      const outcome = recordCycleOutcome({ expired: 0, orgErrors: 1, globalStageErrors: 2 }, failAt, filePath);

      expect(outcome.ok).toBe(false);
      const stored = readHeartbeat(filePath);
      expect(stored?.lastSuccessAt).toBe(prevAt.toISOString());
      expect(stored?.lastFailureAt).toBe(failAt.toISOString());
      expect(stored?.lastFailureMessage).toContain("1 org error(s) and 2 global stage error(s)");
    });
  });
});

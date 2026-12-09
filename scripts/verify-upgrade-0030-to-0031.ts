/**
 * Verifiable populated-DB migration upgrade & restore drill for 0030 -> 0031 (`L11-A02`).
 *
 * Proves:
 *  1. Bounded migrations 0000..0030 apply cleanly (stopping at 0030_outbox_order_activity_idx);
 *  2. Two independent organizations (Org A & Org B) seeded with realistic historical pre-0031
 *     ledger/order/payment/refund/dispute data form a balanced pre-0031 ledger;
 *  3. Pre-0031 snapshot (`pg_dump -Fc` -> `pg_restore`, or `TEMPLATE` clone when binaries
 *     are absent and `DRILL_REQUIRE_PG_DUMP !== "true"` and `RESTORE_DATABASE_URL` is unset)
 *     captures exact pre-upgrade state and schema (`pg_proc` + `pg_trigger`);
 *  4. Applying bounded 0000..0031 (`0031_ledger_balance_trigger_scoped.sql` untouched) scopes
 *     `laundry_assert_balanced_journal()` to `COALESCE(NEW.journal_id, OLD.journal_id)` and
 *     backfills `revenue_recognition`, `chargebacks` account, and `chargeback` journals;
 *  5. Every per-org (all 10 accounts), per-order, per-intent, and per-journal-line accounting
 *     invariant reconciles exactly;
 *  6. Re-running `runMigrations` on bounded 0000..0031 and re-executing 0031 SQL statements is
 *     strictly idempotent;
 *  7. Restoring the pre-0031 snapshot recovers the exact pre-0031 schema (normalized `pg_proc`
 *     and `pg_trigger`, no `chargebacks` account, active `UNBALANCED_JOURNAL` trigger) and 100%
 *     matching full-row counts and SHA-256 checksums across all 9 audited tables.
 *
 * Set `DRILL_DATABASE_URL` to run against an external PostgreSQL server; otherwise boots a
 * throwaway EmbeddedPostgres cluster on port 55437.
 * Set `DRILL_REQUIRE_PG_DUMP=true` to forbid falling back to `CREATE DATABASE ... TEMPLATE`.
 * Set `RECEIPT_OUT=/path/to/receipt.json` to optionally write the structured JSON summary.
 */
import EmbeddedPostgres from "embedded-postgres";
import { Client } from "pg";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runMigrations } from "../src/db/migrate.js";

const TARGET_0030_TAG = "0030_outbox_order_activity_idx";
const TARGET_0031_TAG = "0031_ledger_balance_trigger_scoped";

const PRE_0031_ACCOUNTS: ReadonlyArray<readonly [string, string]> = [
  ["clearing", "Платежный клиринг"],
  ["advances", "Авансы покупателей"],
  ["revenue", "Выручка"],
  ["refunds", "Возвраты"],
  ["bank", "Банк"],
  ["claims_expense", "Расходы по претензиям"],
  ["partner_payable", "Кредиторская задолженность прачечной"],
  ["payment_fees", "Комиссия эквайринга"],
  ["processing_expense", "Затраты на обработку"],
];

const ALL_10_ACCOUNTS = [
  "advances",
  "bank",
  "chargebacks",
  "claims_expense",
  "clearing",
  "partner_payable",
  "payment_fees",
  "processing_expense",
  "refunds",
  "revenue",
] as const;

const SNAPSHOT_TABLES = [
  "organizations",
  "orders",
  "quotes",
  "payment_intents",
  "refunds",
  "ledger_accounts",
  "ledger_journals",
  "ledger_entries",
  "drizzle.__drizzle_migrations",
] as const;

type SnapshotTable = (typeof SNAPSHOT_TABLES)[number];

interface TableSnapshot {
  counts: Record<SnapshotTable, number>;
  checksums: Record<SnapshotTable, string>;
}

interface TriggerSchemaSnapshot {
  procName: string;
  functionDefNormalized: string;
  proSrcNormalized: string;
  proVolatile: string;
  proSecDef: boolean;
  triggerName: string;
  tableName: string;
  tgType: number;
  tgEnabled: string;
  tgDeferrable: boolean;
  tgInitDeferred: boolean;
  triggerDefNormalized: string;
}

interface OrgScaffold {
  organizationId: string;
  userId: string;
  addressId: string;
  tariffVersionId: string;
  accounts: Record<string, string>;
}

interface OrderExpectation {
  orgLabel: "Org A" | "Org B";
  organizationId: string;
  publicNumber: string;
  orderId: string;
  expectedRevenueRecognition: number | null;
}

interface IntentExpectation {
  orgLabel: "Org A" | "Org B";
  organizationId: string;
  label: string;
  intentId: string;
  expectedChargeback: number | null;
}

interface AccountBalances {
  advances: number;
  bank: number;
  chargebacks: number;
  claims_expense: number;
  clearing: number;
  partner_payable: number;
  payment_fees: number;
  processing_expense: number;
  refunds: number;
  revenue: number;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`drill-0031 assertion failed: ${message}`);
  }
}

function safeDecodeRfc3986(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function normalizePgUriForNodeClient(connectionString: string): string {
  const parsed = new URL(connectionString);
  if (!parsed.search) return parsed.toString();
  const rawParts = parsed.search.slice(1).split("&").filter(Boolean);
  const normalizedParts = rawParts.map(part => {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) return part;
    const rawKey = part.slice(0, eqIdx);
    const rawVal = part.slice(eqIdx + 1);
    // Preserve literal '+' per RFC 3986 so Node pg (pg-connection-string) does not turn '+' into space.
    return `${rawKey}=${rawVal.replace(/\+/g, "%2B")}`;
  });
  parsed.search = normalizedParts.length ? `?${normalizedParts.join("&")}` : "";
  return parsed.toString();
}

function replaceDbInUrl(connectionString: string, dbName: string): string {
  const parsed = new URL(connectionString);
  parsed.pathname = `/${dbName}`;
  if (parsed.search) {
    const kept = parsed.search
      .slice(1)
      .split("&")
      .filter(Boolean)
      .filter(part => {
        const eqIdx = part.indexOf("=");
        const rawKey = eqIdx === -1 ? part : part.slice(0, eqIdx);
        return safeDecodeRfc3986(rawKey).trim().toLowerCase() !== "dbname";
      });
    parsed.search = kept.length ? `?${kept.join("&")}` : "";
  }
  return normalizePgUriForNodeClient(parsed.toString());
}

function findPgBinary(name: "pg_dump" | "pg_restore"): string | null {
  try {
    execFileSync(name, ["--version"], { stdio: "ignore" });
    return name;
  } catch {
    return null;
  }
}

async function isTcpPortBusy(port: number): Promise<boolean> {
  const canConnect = await new Promise<boolean>(resolvePromise => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.setTimeout(500);
    socket.once("connect", () => {
      socket.destroy();
      resolvePromise(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolvePromise(false);
    });
    socket.once("error", () => {
      socket.destroy();
      resolvePromise(false);
    });
  });
  if (canConnect) return true;

  return new Promise<boolean>(resolvePromise => {
    const probe = createServer();
    probe.once("error", () => {
      resolvePromise(true);
    });
    probe.listen(port, "127.0.0.1", () => {
      probe.close(() => resolvePromise(false));
    });
  });
}

export async function pickEphemeralPort(): Promise<number> {
  return new Promise<number>((resolvePromise, rejectPromise) => {
    const probe = createServer();
    probe.once("error", rejectPromise);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      if (!address || typeof address === "string") {
        probe.close(() => rejectPromise(new Error("drill-0031: failed to resolve ephemeral port")));
        return;
      }
      const freePort = address.port;
      probe.close(err => (err ? rejectPromise(err) : resolvePromise(freePort)));
    });
  });
}

async function resolveAvailablePort(preferredPort?: number): Promise<number> {
  if (preferredPort !== undefined && !(await isTcpPortBusy(preferredPort))) {
    return preferredPort;
  }
  if (preferredPort !== undefined) {
    console.warn(`drill-0031: port ${preferredPort} is already in use; selecting a free ephemeral port`);
  }
  return pickEphemeralPort();
}

export type EmbeddedPostgresHandle = {
  initialise(): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
};

const LIBPQ_URI_PARAM_TO_ENV = new Map<string, string>([
  ["sslmode", "PGSSLMODE"],
  ["sslrootcert", "PGSSLROOTCERT"],
  ["sslcert", "PGSSLCERT"],
  ["sslkey", "PGSSLKEY"],
  ["sslcrl", "PGSSLCRL"],
  ["sslcompression", "PGSSLCOMPRESSION"],
  ["channel_binding", "PGCHANNELBINDING"],
  ["connect_timeout", "PGCONNECT_TIMEOUT"],
  ["application_name", "PGAPPNAME"],
  ["options", "PGOPTIONS"],
  ["target_session_attrs", "PGTARGETSESSIONATTRS"],
  ["gssencmode", "PGGSSENCMODE"],
  ["krbsrvname", "PGKRBSRVNAME"],
  ["service", "PGSERVICE"],
  ["passfile", "PGPASSFILE"],
  ["requirepeer", "PGREQUIREPEER"],
  ["client_encoding", "PGCLIENTENCODING"],
  ["hostaddr", "PGHOSTADDR"],
]);

function decodeRfc3986Component(raw: string): string {
  // RFC 3986 percent-decoding preserves literal `+` (unlike URLSearchParams which turns `+` into space).
  return decodeURIComponent(raw);
}

function parseRawQueryParams(rawSearch: string): Map<string, string> {
  const result = new Map<string, string>();
  const trimmed = rawSearch.startsWith("?") ? rawSearch.slice(1) : rawSearch;
  if (!trimmed) return result;
  for (const part of trimmed.split("&")) {
    if (!part) continue;
    const eqIdx = part.indexOf("=");
    const rawKey = eqIdx === -1 ? part : part.slice(0, eqIdx);
    const rawVal = eqIdx === -1 ? "" : part.slice(eqIdx + 1);
    const key = decodeRfc3986Component(rawKey).trim();
    if (!key) {
      throw new Error("Invalid PostgreSQL connection URI: empty query parameter key");
    }
    const lowerKey = key.toLowerCase();
    if (result.has(lowerKey)) {
      throw new Error(`Invalid PostgreSQL connection URI: duplicate query parameter '${lowerKey}'`);
    }
    result.set(lowerKey, decodeRfc3986Component(rawVal));
  }
  return result;
}

function assertSafeCliArgValue(label: string, value: string): void {
  if (value.startsWith("-") || /[\r\n\0]/.test(value)) {
    throw new Error(`Invalid PostgreSQL connection ${label}: unsafe CLI value`);
  }
}

function assertSafeDbNameValue(value: string): void {
  assertSafeCliArgValue("dbname", value);
  if (value.includes("://") || /[=\s]/.test(value)) {
    throw new Error("Invalid PostgreSQL connection dbname: URI or conninfo syntax is disallowed in database name");
  }
}

export function redactDatabaseCredentials(text: string): string {
  return text
    // 1. postgres://[user]:password@host (supports empty user and percent-encoded passwords)
    .replace(/(postgres(?:ql)?:\/\/[^:/@\s]*:)[^@\s]+@/gi, "$1***@")
    // 2. URI query password=... or sslpassword=... including percent-encoded parameter names (e.g. %70assword=...) and quoted values
    .replace(/([?&])([^=&#\s'"]+)=(?:'[^&#\s']*'|"[^&#\s"]*"|[^&#\s'"]*)/g, (full, sep: string, rawKey: string) => {
      const decodedKey = safeDecodeRfc3986(rawKey).trim().toLowerCase();
      if (decodedKey === "password" || decodedKey === "sslpassword") {
        return `${sep}${rawKey}=***`;
      }
      return full;
    })
    // 3. libpq conninfo password='...' (handles escaped quotes \' and \\) or unquoted password=... (semicolons are valid password chars in libpq)
    .replace(/(^|[\s,])((?:password|sslpassword)\s*=\s*)(?:'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|(?:\\.|[^\s])+)/gi, "$1$2***")
    // 4. Environment assignment PGPASSWORD=... / PGSSLPASSWORD=... (case-insensitive, quoted or unquoted, incl. semicolons)
    .replace(/(\b(?:PGPASSWORD|PGSSLPASSWORD)=)(?:'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|[^\s]+)/gi, "$1***");
}

function sanitizeErrorText(err: unknown): string {
  if (err instanceof Error) {
    const parts = [err.message];
    const cause = (err as { cause?: unknown }).cause;
    if (cause !== undefined) {
      parts.push(`cause=${cause instanceof Error ? cause.message : String(cause)}`);
    }
    return redactDatabaseCredentials(parts.join(" | "));
  }
  return redactDatabaseCredentials(String(err));
}

export function buildPgToolConnectionArgsAndEnv(
  connectionUrl: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): { args: string[]; env: NodeJS.ProcessEnv } {
  let parsed: URL;
  try {
    parsed = new URL(connectionUrl);
  } catch (err) {
    throw new Error(`Invalid PostgreSQL connection URI: ${sanitizeErrorText(err)}`);
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(`Unsupported PostgreSQL URI protocol: ${parsed.protocol}`);
  }

  const rawAuthority = connectionUrl.slice(`${parsed.protocol}//`.length).split(/[/?#]/, 1)[0] ?? "";
  const hostPortPart = rawAuthority.includes("@") ? rawAuthority.slice(rawAuthority.lastIndexOf("@") + 1) : rawAuthority;
  if (hostPortPart.includes(",")) {
    throw new Error("Unsupported PostgreSQL URI: multi-host comma-separated URIs are not supported by drill wrapper");
  }

  let queryParams: Map<string, string>;
  try {
    queryParams = parseRawQueryParams(parsed.search);
  } catch (err) {
    throw new Error(sanitizeErrorText(err));
  }

  // Scrub ALL ambient PG* variables case-insensitively (e.g. PGPASSWORD, pgpassword, PGREQUIREAUTH, PGSSLNEGOTIATION).
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith("PG")) {
      delete env[key];
    }
  }

  const rawHost = parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]")
    ? parsed.hostname.slice(1, -1)
    : parsed.hostname;
  const queryHost = queryParams.get("host");
  if (rawHost && queryHost && rawHost !== queryHost) {
    throw new Error("Conflicting PostgreSQL host in URI authority and query parameter 'host'");
  }
  const effectiveHost = rawHost || queryHost || "";

  const rawPort = parsed.port;
  const queryPort = queryParams.get("port");
  if (rawPort && queryPort && rawPort !== queryPort) {
    throw new Error("Conflicting PostgreSQL port in URI authority and query parameter 'port'");
  }
  const effectivePort = rawPort || queryPort || "";

  const rawUser = parsed.username ? decodeRfc3986Component(parsed.username) : "";
  const queryUser = queryParams.get("user");
  if (rawUser && queryUser && rawUser !== queryUser) {
    throw new Error("Conflicting PostgreSQL user in URI authority and query parameter 'user'");
  }
  const effectiveUser = rawUser || queryUser || "";

  const rawDbName = parsed.pathname.replace(/^\/+/, "");
  const decodedDbName = rawDbName ? decodeRfc3986Component(rawDbName) : "";
  const queryDbName = queryParams.get("dbname");
  if (decodedDbName && queryDbName && decodedDbName !== queryDbName) {
    throw new Error("Conflicting PostgreSQL database in URI path and query parameter 'dbname'");
  }
  const effectiveDbName = decodedDbName || queryDbName || "";

  const userinfoPassword = parsed.password ? decodeRfc3986Component(parsed.password) : "";
  const queryPassword = queryParams.get("password") ?? "";
  if (userinfoPassword && queryPassword && userinfoPassword !== queryPassword) {
    throw new Error("Conflicting PostgreSQL password in URI userinfo and query parameter 'password'");
  }
  const effectivePassword = userinfoPassword || queryPassword;
  if (effectivePassword) {
    env.PGPASSWORD = effectivePassword;
  }

  for (const [paramKey, paramValue] of queryParams.entries()) {
    if (paramKey === "password" || paramKey === "host" || paramKey === "port" || paramKey === "user" || paramKey === "dbname") {
      continue;
    }
    const envVar = LIBPQ_URI_PARAM_TO_ENV.get(paramKey);
    if (!envVar) {
      throw new Error(`Unsupported PostgreSQL connection URI parameter '${paramKey}' in drill wrapper`);
    }
    env[envVar] = paramValue;
  }

  const args: string[] = [];
  if (effectiveHost) {
    assertSafeCliArgValue("host", effectiveHost);
    args.push("-h", effectiveHost);
  }
  if (effectivePort) {
    if (!/^\d+$/.test(effectivePort)) {
      throw new Error("Invalid PostgreSQL connection port");
    }
    args.push("-p", effectivePort);
  }
  if (effectiveUser) {
    assertSafeCliArgValue("user", effectiveUser);
    args.push("-U", effectiveUser);
  }
  if (effectiveDbName) {
    assertSafeDbNameValue(effectiveDbName);
    args.push("-d", effectiveDbName);
  }

  return { args, env };
}

function runPgToolSafely(bin: string, toolArgs: string[], connectionUrl: string): void {
  const { args: connArgs, env } = buildPgToolConnectionArgsAndEnv(connectionUrl);
  try {
    execFileSync(bin, [...toolArgs, ...connArgs], { stdio: "pipe", env });
  } catch (err) {
    const e = err as { status?: number | null; stderr?: Buffer | string; message?: string };
    const stderr =
      typeof e.stderr === "string"
        ? e.stderr
        : Buffer.isBuffer(e.stderr)
          ? e.stderr.toString("utf8")
          : "";
    const safeMsg = redactDatabaseCredentials(stderr.trim() || sanitizeErrorText(err) || `${bin} failed`);
    throw new Error(`${bin} exited with status ${e.status ?? "unknown"}: ${safeMsg}`);
  }
}

async function removeDirWithRetry(dir: string, attempts = 5, delayMs = 250): Promise<Error | null> {
  let lastError: unknown = null;
  for (let i = 0; i < attempts; i += 1) {
    try {
      if (existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true });
      }
      return null;
    } catch (err) {
      lastError = err;
      if (i === attempts - 1) break;
      await new Promise(resolveTimer => setTimeout(resolveTimer, delayMs));
    }
  }
  if (!existsSync(dir)) return null;
  return lastError instanceof Error
    ? lastError
    : new Error(`Failed to remove directory ${dir}: ${String(lastError)}`);
}

function isRetryableEmbeddedStartError(err: unknown, capturedDiagnostics: string[] = []): boolean {
  // `embedded-postgres` can reject with `undefined`/`null` when the child exits before readiness
  // (e.g. concurrent TCP port bind race). Treat early-exit undefined/null rejections as retryable.
  if (err === undefined || err === null) return true;
  const errMsg = err instanceof Error ? `${err.message} ${String((err as { cause?: unknown }).cause ?? "")}` : String(err);
  const lower = `${errMsg} ${capturedDiagnostics.join(" ")}`.toLowerCase();
  return (
    lower.includes("eaddrinuse") ||
    lower.includes("address already in use") ||
    lower.includes("port") ||
    lower.includes("could not bind") ||
    lower.includes("failed to bind") ||
    lower.includes("already running") ||
    lower.includes("pg_ctl")
  );
}

/**
 * Starts an isolated EmbeddedPostgres instance with full cleanup on every failure path and
 * automatic retry on concurrent port bind conflicts (`L11R2-F04`).
 */
export async function startEmbeddedPostgresWithRetry(options: {
  baseDataDir: string;
  preferredPort?: number;
  maxAttempts?: number;
  pickPort?: (attempt: number, preferredPort?: number) => Promise<number>;
  createInstance?: (port: number, databaseDir: string, onDiagnostic: (msg: string) => void) => EmbeddedPostgresHandle;
  cleanupDelayMs?: number;
  onCleanupWarning?: (warning: string) => void;
}): Promise<{ server: EmbeddedPostgresHandle; port: number; dataDir: string; attempts: number }> {
  const maxAttempts = options.maxAttempts ?? 5;
  const pickPortFn = options.pickPort ?? ((attempt, pref) => resolveAvailablePort(attempt === 0 ? pref : undefined));
  const rawWarnFn = options.onCleanupWarning ?? (msg => console.warn(msg));
  const warnFn = (msg: string) => rawWarnFn(redactDatabaseCredentials(msg));
  const createInstanceFn =
    options.createInstance ??
    ((port, databaseDir, onDiagnostic) =>
      new EmbeddedPostgres({
        databaseDir,
        user: "postgres",
        password: "postgres_drill_only",
        port,
        persistent: false,
        initdbFlags: ["--encoding=UTF8", "--locale=C"],
        onLog: () => undefined,
        onError: message => {
          const text = redactDatabaseCredentials(String(message));
          onDiagnostic(text);
          console.error(text);
        },
      }));

  let lastError: unknown;
  let lastDiagnostics: string[] = [];
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const port = await pickPortFn(attempt, options.preferredPort);
    const attemptDir = `${options.baseDataDir}-a${attempt}-${randomBytes(2).toString("hex")}`;
    const capturedDiagnostics: string[] = [];
    let instance: EmbeddedPostgresHandle | undefined;
    try {
      if (existsSync(attemptDir)) {
        rmSync(attemptDir, { recursive: true, force: true });
      }
      instance = createInstanceFn(port, attemptDir, msg => capturedDiagnostics.push(redactDatabaseCredentials(msg)));
      await instance.initialise();
      await instance.start();
      return { server: instance, port, dataDir: attemptDir, attempts: attempt + 1 };
    } catch (err) {
      lastError = err;
      lastDiagnostics = capturedDiagnostics;
      const cleanupErrors: string[] = [];
      if (instance) {
        try {
          await instance.stop();
        } catch (stopErr) {
          cleanupErrors.push(`stop() failed: ${sanitizeErrorText(stopErr)}`);
        }
      }
      const rmErr = await removeDirWithRetry(attemptDir, 5, options.cleanupDelayMs ?? 250);
      if (rmErr) {
        cleanupErrors.push(`rmSync(${attemptDir}) failed: ${sanitizeErrorText(rmErr)}`);
      }
      if (cleanupErrors.length > 0) {
        warnFn(`drill-0031: embedded startup cleanup warning (attempt ${attempt + 1}): ${cleanupErrors.join("; ")}`);
      }
      if (attempt === maxAttempts - 1 || !isRetryableEmbeddedStartError(err, capturedDiagnostics)) {
        const baseMsg =
          err === undefined || err === null
            ? `EmbeddedPostgres startup rejected with ${String(err)}${capturedDiagnostics.length ? ` (${capturedDiagnostics.join(" | ")})` : ""}`
            : sanitizeErrorText(err);
        const suffix = cleanupErrors.length > 0 ? ` [cleanup errors: ${cleanupErrors.join("; ")}]` : "";
        throw new Error(redactDatabaseCredentials(`${baseMsg}${suffix}`));
      }
    }
  }
  const finalMsg =
    lastError !== undefined && lastError !== null
      ? sanitizeErrorText(lastError)
      : `Failed to start EmbeddedPostgres${lastDiagnostics.length ? `: ${lastDiagnostics.join(" | ")}` : ""}`;
  throw new Error(redactDatabaseCredentials(finalMsg));
}

export function collectSourceIdentity() {
  const tryGit = (args: string[]) => {
    try {
      return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
    } catch {
      return null;
    }
  };
  const checkoutSha = tryGit(["rev-parse", "HEAD"]);
  const checkoutTree = tryGit(["rev-parse", "HEAD^{tree}"]);
  const prHeadSha = process.env.PR_HEAD_SHA?.trim() || null;
  const prHeadTree = process.env.PR_HEAD_TREE?.trim() || null;
  return {
    checkoutSha,
    checkoutTree,
    gitHeadSha: checkoutSha,
    gitTreeSha: checkoutTree,
    prHeadSha,
    prHeadTree,
    checkoutTreeEqualsPrHeadTree: prHeadTree && checkoutTree ? prHeadTree === checkoutTree : null,
    githubRunId: process.env.GITHUB_RUN_ID ?? null,
    githubRunAttempt: process.env.GITHUB_RUN_ATTEMPT ?? null,
    githubRef: process.env.GITHUB_REF ?? null,
    githubSha: process.env.GITHUB_SHA ?? null,
    githubJob: process.env.GITHUB_JOB ?? null,
  };
}

function buildBoundedMigrationsDirs(drizzleDir: string, runId: string) {
  const journalPath = join(drizzleDir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
    entries: Array<{ idx: number; version: string; when: number; tag: string; breakpoints: boolean }>;
  };

  const entry0030 = journal.entries.find(e => e.tag === TARGET_0030_TAG);
  assert(entry0030, `Expected migration '${TARGET_0030_TAG}' in ${journalPath}`);
  const entry0031 = journal.entries.find(e => e.tag === TARGET_0031_TAG);
  assert(entry0031, `Expected migration '${TARGET_0031_TAG}' in ${journalPath}`);
  assert(
    entry0031.idx > entry0030.idx,
    `Expected '${TARGET_0031_TAG}' idx (${entry0031.idx}) > '${TARGET_0030_TAG}' idx (${entry0030.idx})`,
  );

  const entries0030 = journal.entries.filter(e => e.idx <= entry0030.idx);
  const entries0031 = journal.entries.filter(e => e.idx <= entry0031.idx);
  assert(
    entries0030.length > 0 && entries0030[entries0030.length - 1]?.tag === TARGET_0030_TAG,
    `Expected bounded 0030 entries to end at ${TARGET_0030_TAG}`,
  );
  assert(
    entries0031.length === entries0030.length + 1 &&
      entries0031[entries0031.length - 1]?.tag === TARGET_0031_TAG,
    `Expected exactly 1 migration after ${TARGET_0030_TAG} up to ${TARGET_0031_TAG}, got ${entries0031.length - entries0030.length}`,
  );

  const writeBoundedDir = (
    dirName: string,
    entries: Array<{ idx: number; version: string; when: number; tag: string; breakpoints: boolean }>,
  ) => {
    const targetDir = join(tmpdir(), dirName);
    mkdirSync(join(targetDir, "meta"), { recursive: true });
    writeFileSync(
      join(targetDir, "meta", "_journal.json"),
      JSON.stringify({ ...journal, entries }, null, 2),
    );
    for (const entry of entries) {
      const src = join(drizzleDir, `${entry.tag}.sql`);
      writeFileSync(join(targetDir, `${entry.tag}.sql`), readFileSync(src, "utf8"));
    }
    return targetDir;
  };

  const dir0030 = writeBoundedDir(`laundry-mig-0030-${runId}`, entries0030);
  const dir0031 = writeBoundedDir(`laundry-mig-0031-${runId}`, entries0031);

  return {
    dir0030,
    dir0031,
    targetTag: TARGET_0031_TAG,
    count0030: entries0030.length,
    count0031: entries0031.length,
  };
}

function normalizeSqlWhitespace(sql: string): string {
  return sql.replace(/\s+/g, " ").trim();
}

async function captureTriggerSchemaSnapshot(connectionString: string): Promise<TriggerSchemaSnapshot> {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    const procRes = await client.query<{
      proname: string;
      function_def: string;
      prosrc: string;
      provolatile: string;
      prosecdef: boolean;
    }>(
      `SELECT p.proname,
              pg_get_functiondef(p.oid) AS function_def,
              p.prosrc,
              p.provolatile::text AS provolatile,
              p.prosecdef
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname = 'laundry_assert_balanced_journal'`,
    );
    assert(
      procRes.rows.length === 1,
      `Expected exactly 1 pg_proc entry for laundry_assert_balanced_journal, got ${procRes.rows.length}`,
    );

    const triggerRes = await client.query<{
      tgname: string;
      table_name: string;
      tgtype: number;
      tgenabled: string;
      tgdeferrable: boolean;
      tginitdeferred: boolean;
      trigger_def: string;
    }>(
      `SELECT t.tgname,
              c.relname AS table_name,
              t.tgtype::int AS tgtype,
              t.tgenabled::text AS tgenabled,
              t.tgdeferrable,
              t.tginitdeferred,
              pg_get_triggerdef(t.oid) AS trigger_def
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE NOT t.tgisinternal
         AND n.nspname = 'public'
         AND t.tgname = 'ledger_journal_balanced'`,
    );
    assert(
      triggerRes.rows.length === 1,
      `Expected exactly 1 pg_trigger entry for ledger_journal_balanced, got ${triggerRes.rows.length}`,
    );

    const proc = procRes.rows[0];
    const trigger = triggerRes.rows[0];
    return {
      procName: proc.proname,
      functionDefNormalized: normalizeSqlWhitespace(proc.function_def),
      proSrcNormalized: normalizeSqlWhitespace(proc.prosrc),
      proVolatile: proc.provolatile,
      proSecDef: proc.prosecdef,
      triggerName: trigger.tgname,
      tableName: trigger.table_name,
      tgType: trigger.tgtype,
      tgEnabled: trigger.tgenabled,
      tgDeferrable: trigger.tgdeferrable,
      tgInitDeferred: trigger.tginitdeferred,
      triggerDefNormalized: normalizeSqlWhitespace(trigger.trigger_def),
    };
  } finally {
    await client.end();
  }
}

/**
 * Verifies that the deferred `ledger_journal_balanced` constraint trigger rejects an unbalanced
 * journal without EVER committing the probe transaction (`L11R2-F03`).
 *
 * Uses `SET CONSTRAINTS ALL IMMEDIATE` inside an always-rolled-back transaction so even if the
 * trigger is disabled or broken, zero invalid rows can ever be committed into the target database.
 */
export async function assertUnbalancedJournalRejected(
  client: Pick<Client, "query">,
  organizationId: string,
  clearingAccountId: string,
): Promise<void> {
  let unbalancedRejected = false;
  await client.query("BEGIN");
  try {
    const testJournal = await client.query<{ id: string }>(
      `INSERT INTO ledger_journals (organization_id, source_type, source_id, description)
       VALUES ($1, 'drill_unbalanced_check', 'unbalanced-1', 'Unbalanced trigger check') RETURNING id`,
      [organizationId],
    );
    await client.query(
      `INSERT INTO ledger_entries (journal_id, account_id, debit_kopeks, credit_kopeks)
       VALUES ($1, $2, 100, 0)`,
      [testJournal.rows[0].id, clearingAccountId],
    );
    // Force PostgreSQL to evaluate all DEFERRABLE INITIALLY DEFERRED constraint triggers
    // (including `ledger_journal_balanced`) BEFORE any transaction completion — never COMMIT.
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("UNBALANCED_JOURNAL")) {
      unbalancedRejected = true;
    } else {
      throw err;
    }
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
  }
  assert(unbalancedRejected, "Unbalanced journal insertion was NOT rejected with UNBALANCED_JOURNAL");
}

async function snapshotCountsAndChecksums(connectionString: string): Promise<TableSnapshot> {
  const client = new Client({ connectionString });
  await client.connect();
  const counts = {} as Record<SnapshotTable, number>;
  const checksums = {} as Record<SnapshotTable, string>;
  try {
    for (const table of SNAPSHOT_TABLES) {
      const countRes = await client.query<{ count: number }>(`SELECT count(*)::int AS count FROM ${table}`);
      counts[table] = countRes.rows[0].count;
      const rowsRes = await client.query<{ row_json: unknown }>(
        `SELECT row_to_json(t) AS row_json FROM ${table} t ORDER BY id`,
      );
      checksums[table] = createHash("sha256")
        .update(JSON.stringify(rowsRes.rows.map(r => r.row_json)))
        .digest("hex");
    }
  } finally {
    await client.end();
  }
  return { counts, checksums };
}

async function createOrgScaffold(
  client: Client,
  input: {
    name: string;
    phone: string;
    displayName: string;
    cityName: string;
    address: string;
    planCode: string;
    planName: string;
  },
): Promise<OrgScaffold> {
  const orgRes = await client.query<{ id: string }>(
    `INSERT INTO organizations (name) VALUES ($1) RETURNING id`,
    [input.name],
  );
  const organizationId = orgRes.rows[0].id;

  const userRes = await client.query<{ id: string }>(
    `INSERT INTO users (phone, display_name) VALUES ($1, $2) RETURNING id`,
    [input.phone, input.displayName],
  );
  const userId = userRes.rows[0].id;

  const cityRes = await client.query<{ id: string }>(
    `INSERT INTO cities (organization_id, name) VALUES ($1, $2) RETURNING id`,
    [organizationId, input.cityName],
  );
  const buildingRes = await client.query<{ id: string }>(
    `INSERT INTO buildings (organization_id, city_id, address) VALUES ($1, $2, $3) RETURNING id`,
    [organizationId, cityRes.rows[0].id, input.address],
  );
  const addrRes = await client.query<{ id: string }>(
    `INSERT INTO customer_addresses (organization_id, customer_id, building_id, apartment) VALUES ($1, $2, $3, '1') RETURNING id`,
    [organizationId, userId, buildingRes.rows[0].id],
  );

  const planRes = await client.query<{ id: string }>(
    `INSERT INTO tariff_plans (organization_id, code, name) VALUES ($1, $2, $3) RETURNING id`,
    [organizationId, input.planCode, input.planName],
  );
  const tvRes = await client.query<{ id: string }>(
    `INSERT INTO tariff_versions (plan_id, version, effective_from, terms_version, snapshot_json, published)
     VALUES ($1, 'v1', NOW() - INTERVAL '30 days', 'terms-v1', '{}'::jsonb, TRUE) RETURNING id`,
    [planRes.rows[0].id],
  );

  const accounts: Record<string, string> = {};
  for (const [code, name] of PRE_0031_ACCOUNTS) {
    const accRes = await client.query<{ id: string }>(
      `INSERT INTO ledger_accounts (organization_id, code, name) VALUES ($1, $2, $3) RETURNING id`,
      [organizationId, code, name],
    );
    accounts[code] = accRes.rows[0].id;
  }

  return {
    organizationId,
    userId,
    addressId: addrRes.rows[0].id,
    tariffVersionId: tvRes.rows[0].id,
    accounts,
  };
}

async function createOrder(
  client: Client,
  scaffold: OrgScaffold,
  input: { publicNumber: string; lifecycleState: string; totalKopeks: number },
): Promise<string> {
  const quoteHash = `qh-${input.publicNumber}`;
  const quoteRes = await client.query<{ id: string }>(
    `INSERT INTO quotes (organization_id, customer_id, tariff_version_id, state, snapshot_json, quote_hash, total_kopeks, expires_at)
     VALUES ($1, $2, $3, 'accepted', '{}'::jsonb, $4, $5, NOW() + INTERVAL '30 days') RETURNING id`,
    [scaffold.organizationId, scaffold.userId, scaffold.tariffVersionId, quoteHash, input.totalKopeks],
  );
  const orderRes = await client.query<{ id: string }>(
    `INSERT INTO orders (organization_id, customer_id, address_id, quote_id, public_number, lifecycle_state, terms_version, accepted_quote_hash)
     VALUES ($1, $2, $3, $4, $5, $6, 'terms-v1', $7) RETURNING id`,
    [
      scaffold.organizationId,
      scaffold.userId,
      scaffold.addressId,
      quoteRes.rows[0].id,
      input.publicNumber,
      input.lifecycleState,
      quoteHash,
    ],
  );
  return orderRes.rows[0].id;
}

async function createIntent(
  client: Client,
  scaffold: OrgScaffold,
  orderId: string,
  input: { state: string; amountKopeks: number; key: string },
): Promise<string> {
  const res = await client.query<{ id: string }>(
    `INSERT INTO payment_intents (organization_id, order_id, provider, amount_kopeks, state, idempotency_key)
     VALUES ($1, $2, 'fake', $3, $4, $5) RETURNING id`,
    [scaffold.organizationId, orderId, input.amountKopeks, input.state, input.key],
  );
  return res.rows[0].id;
}

async function createRefund(
  client: Client,
  scaffold: OrgScaffold,
  paymentIntentId: string,
  input: { amountKopeks: number; state: string; reason: string; key: string },
): Promise<string> {
  const res = await client.query<{ id: string }>(
    `INSERT INTO refunds (organization_id, payment_intent_id, amount_kopeks, state, reason, idempotency_key)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [scaffold.organizationId, paymentIntentId, input.amountKopeks, input.state, input.reason, input.key],
  );
  return res.rows[0].id;
}

async function insertBalancedJournal(
  client: Client,
  scaffold: OrgScaffold,
  input: {
    sourceType: "payment_capture" | "refund";
    sourceId: string;
    description: string;
    lines: ReadonlyArray<{ code: string; debit?: number; credit?: number }>;
  },
): Promise<string> {
  const journalRes = await client.query<{ id: string }>(
    `INSERT INTO ledger_journals (organization_id, source_type, source_id, description)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [scaffold.organizationId, input.sourceType, input.sourceId, input.description],
  );
  const journalId = journalRes.rows[0].id;

  const valuesSql: string[] = [];
  const params: Array<string | number> = [];
  input.lines.forEach((line, idx) => {
    const base = idx * 4;
    valuesSql.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4})`);
    params.push(journalId, scaffold.accounts[line.code], line.debit ?? 0, line.credit ?? 0);
  });

  await client.query(
    `INSERT INTO ledger_entries (journal_id, account_id, debit_kopeks, credit_kopeks)
     VALUES ${valuesSql.join(", ")}`,
    params,
  );
  return journalId;
}

async function postCapture(
  client: Client,
  scaffold: OrgScaffold,
  intentId: string,
  amountKopeks: number,
) {
  return insertBalancedJournal(client, scaffold, {
    sourceType: "payment_capture",
    sourceId: intentId,
    description: `Захват платежа ${intentId}`,
    lines: [
      { code: "clearing", debit: amountKopeks },
      { code: "advances", credit: amountKopeks },
    ],
  });
}

async function postRefund(
  client: Client,
  scaffold: OrgScaffold,
  refundId: string,
  amountKopeks: number,
) {
  return insertBalancedJournal(client, scaffold, {
    sourceType: "refund",
    sourceId: refundId,
    description: `Возврат платежа ${refundId}`,
    lines: [
      { code: "refunds", debit: amountKopeks },
      { code: "clearing", credit: amountKopeks },
    ],
  });
}

async function seedPre0031Data(client: Client) {
  const orderExpectations: OrderExpectation[] = [];
  const intentExpectations: IntentExpectation[] = [];

  const orgA = await createOrgScaffold(client, {
    name: "Drill Org A",
    phone: "+79990003101",
    displayName: "Customer Org A",
    cityName: "Moscow A",
    address: "Tverskaya 1",
    planCode: "plan-a",
    planName: "Plan A",
  });

  // Org A #1: closed order, 1 captured intent (10,000) + payment_capture
  const a1 = await createOrder(client, orgA, { publicNumber: "LA-A-01", lifecycleState: "closed", totalKopeks: 10000 });
  const a1i1 = await createIntent(client, orgA, a1, { state: "captured", amountKopeks: 10000, key: "a1-i1" });
  await postCapture(client, orgA, a1i1, 10000);
  orderExpectations.push({ orgLabel: "Org A", organizationId: orgA.organizationId, publicNumber: "LA-A-01", orderId: a1, expectedRevenueRecognition: 10000 });
  intentExpectations.push({ orgLabel: "Org A", organizationId: orgA.organizationId, label: "LA-A-01/i1", intentId: a1i1, expectedChargeback: null });

  // Org A #2: closed order, 1 partially_refunded intent (15,000) + payment_capture + completed refund (4,000) + refund journal
  const a2 = await createOrder(client, orgA, { publicNumber: "LA-A-02", lifecycleState: "closed", totalKopeks: 15000 });
  const a2i1 = await createIntent(client, orgA, a2, { state: "partially_refunded", amountKopeks: 15000, key: "a2-i1" });
  await postCapture(client, orgA, a2i1, 15000);
  const a2r1 = await createRefund(client, orgA, a2i1, { amountKopeks: 4000, state: "completed", reason: "partial", key: "a2-r1" });
  await postRefund(client, orgA, a2r1, 4000);
  orderExpectations.push({ orgLabel: "Org A", organizationId: orgA.organizationId, publicNumber: "LA-A-02", orderId: a2, expectedRevenueRecognition: 15000 });
  intentExpectations.push({ orgLabel: "Org A", organizationId: orgA.organizationId, label: "LA-A-02/i1", intentId: a2i1, expectedChargeback: null });

  // Org A #3: closed order, 2 captured intents (8,000 + 3,000 = 11,000 gross) + completed refund (2,000) on intent 1
  const a3 = await createOrder(client, orgA, { publicNumber: "LA-A-03", lifecycleState: "closed", totalKopeks: 11000 });
  const a3i1 = await createIntent(client, orgA, a3, { state: "partially_refunded", amountKopeks: 8000, key: "a3-i1" });
  await postCapture(client, orgA, a3i1, 8000);
  const a3r1 = await createRefund(client, orgA, a3i1, { amountKopeks: 2000, state: "completed", reason: "partial", key: "a3-r1" });
  await postRefund(client, orgA, a3r1, 2000);
  const a3i2 = await createIntent(client, orgA, a3, { state: "captured", amountKopeks: 3000, key: "a3-i2" });
  await postCapture(client, orgA, a3i2, 3000);
  orderExpectations.push({ orgLabel: "Org A", organizationId: orgA.organizationId, publicNumber: "LA-A-03", orderId: a3, expectedRevenueRecognition: 11000 });
  intentExpectations.push({ orgLabel: "Org A", organizationId: orgA.organizationId, label: "LA-A-03/i1", intentId: a3i1, expectedChargeback: null });
  intentExpectations.push({ orgLabel: "Org A", organizationId: orgA.organizationId, label: "LA-A-03/i2", intentId: a3i2, expectedChargeback: null });

  // Org A #4: cancelled order (retained cancellation fee): 12,000 captured + 9,000 completed refund
  const a4 = await createOrder(client, orgA, { publicNumber: "LA-A-04", lifecycleState: "cancelled", totalKopeks: 12000 });
  const a4i1 = await createIntent(client, orgA, a4, { state: "partially_refunded", amountKopeks: 12000, key: "a4-i1" });
  await postCapture(client, orgA, a4i1, 12000);
  const a4r1 = await createRefund(client, orgA, a4i1, { amountKopeks: 9000, state: "completed", reason: "cancellation_partial", key: "a4-r1" });
  await postRefund(client, orgA, a4r1, 9000);
  orderExpectations.push({ orgLabel: "Org A", organizationId: orgA.organizationId, publicNumber: "LA-A-04", orderId: a4, expectedRevenueRecognition: 12000 });
  intentExpectations.push({ orgLabel: "Org A", organizationId: orgA.organizationId, label: "LA-A-04/i1", intentId: a4i1, expectedChargeback: null });

  // Org A #5: cancelled order (100% refunded): 5,000 captured + 5,000 completed refund
  const a5 = await createOrder(client, orgA, { publicNumber: "LA-A-05", lifecycleState: "cancelled", totalKopeks: 5000 });
  const a5i1 = await createIntent(client, orgA, a5, { state: "refunded", amountKopeks: 5000, key: "a5-i1" });
  await postCapture(client, orgA, a5i1, 5000);
  const a5r1 = await createRefund(client, orgA, a5i1, { amountKopeks: 5000, state: "completed", reason: "full_refund", key: "a5-r1" });
  await postRefund(client, orgA, a5r1, 5000);
  orderExpectations.push({ orgLabel: "Org A", organizationId: orgA.organizationId, publicNumber: "LA-A-05", orderId: a5, expectedRevenueRecognition: 5000 });
  intentExpectations.push({ orgLabel: "Org A", organizationId: orgA.organizationId, label: "LA-A-05/i1", intentId: a5i1, expectedChargeback: null });

  // Org A #6: closed order with disputed intent: 20,000 captured + 5,000 completed refund + 3,000 pending refund -> disputed_kopeks = 15,000
  const a6 = await createOrder(client, orgA, { publicNumber: "LA-A-06", lifecycleState: "closed", totalKopeks: 20000 });
  const a6i1 = await createIntent(client, orgA, a6, { state: "disputed", amountKopeks: 20000, key: "a6-i1" });
  await postCapture(client, orgA, a6i1, 20000);
  const a6r1 = await createRefund(client, orgA, a6i1, { amountKopeks: 5000, state: "completed", reason: "partial_before_dispute", key: "a6-r1" });
  await postRefund(client, orgA, a6r1, 5000);
  await createRefund(client, orgA, a6i1, { amountKopeks: 3000, state: "pending", reason: "pending_uncompleted", key: "a6-r2" });
  orderExpectations.push({ orgLabel: "Org A", organizationId: orgA.organizationId, publicNumber: "LA-A-06", orderId: a6, expectedRevenueRecognition: 20000 });
  intentExpectations.push({ orgLabel: "Org A", organizationId: orgA.organizationId, label: "LA-A-06/i1", intentId: a6i1, expectedChargeback: 15000 });

  // Org A #7: closed order with chargeback_lost intent: 7,000 captured, 0 refunds -> disputed_kopeks = 7,000
  const a7 = await createOrder(client, orgA, { publicNumber: "LA-A-07", lifecycleState: "closed", totalKopeks: 7000 });
  const a7i1 = await createIntent(client, orgA, a7, { state: "chargeback_lost", amountKopeks: 7000, key: "a7-i1" });
  await postCapture(client, orgA, a7i1, 7000);
  orderExpectations.push({ orgLabel: "Org A", organizationId: orgA.organizationId, publicNumber: "LA-A-07", orderId: a7, expectedRevenueRecognition: 7000 });
  intentExpectations.push({ orgLabel: "Org A", organizationId: orgA.organizationId, label: "LA-A-07/i1", intentId: a7i1, expectedChargeback: 7000 });

  // Org A #8: closed order with legacy UNCAPTURED disputed intent: 9,000, state = 'disputed', NO payment_capture journal
  const a8 = await createOrder(client, orgA, { publicNumber: "LA-A-08", lifecycleState: "closed", totalKopeks: 9000 });
  const a8i1 = await createIntent(client, orgA, a8, { state: "disputed", amountKopeks: 9000, key: "a8-i1" });
  orderExpectations.push({ orgLabel: "Org A", organizationId: orgA.organizationId, publicNumber: "LA-A-08", orderId: a8, expectedRevenueRecognition: null });
  intentExpectations.push({ orgLabel: "Org A", organizationId: orgA.organizationId, label: "LA-A-08/i1", intentId: a8i1, expectedChargeback: null });

  // Org A #9: active ('ready') order with captured intent (6,000) + payment_capture -> stays in advances
  const a9 = await createOrder(client, orgA, { publicNumber: "LA-A-09", lifecycleState: "ready", totalKopeks: 6000 });
  const a9i1 = await createIntent(client, orgA, a9, { state: "captured", amountKopeks: 6000, key: "a9-i1" });
  await postCapture(client, orgA, a9i1, 6000);
  orderExpectations.push({ orgLabel: "Org A", organizationId: orgA.organizationId, publicNumber: "LA-A-09", orderId: a9, expectedRevenueRecognition: null });
  intentExpectations.push({ orgLabel: "Org A", organizationId: orgA.organizationId, label: "LA-A-09/i1", intentId: a9i1, expectedChargeback: null });

  // Org A #10: active ('ready') order with disputed intent (10,000 captured, 0 refunds) -> chargeback (10,000), NO revenue_recognition (stays in advances)
  const a10 = await createOrder(client, orgA, { publicNumber: "LA-A-10", lifecycleState: "ready", totalKopeks: 10000 });
  const a10i1 = await createIntent(client, orgA, a10, { state: "disputed", amountKopeks: 10000, key: "a10-i1" });
  await postCapture(client, orgA, a10i1, 10000);
  orderExpectations.push({ orgLabel: "Org A", organizationId: orgA.organizationId, publicNumber: "LA-A-10", orderId: a10, expectedRevenueRecognition: null });
  intentExpectations.push({ orgLabel: "Org A", organizationId: orgA.organizationId, label: "LA-A-10/i1", intentId: a10i1, expectedChargeback: 10000 });

  // Org A #11: closed order with disputed intent 100% offset by completed refund (6,000 captured, 6,000 completed refund) -> revenue_recognition (6,000), ZERO chargeback (disputed_kopeks = 0)
  const a11 = await createOrder(client, orgA, { publicNumber: "LA-A-11", lifecycleState: "closed", totalKopeks: 6000 });
  const a11i1 = await createIntent(client, orgA, a11, { state: "disputed", amountKopeks: 6000, key: "a11-i1" });
  await postCapture(client, orgA, a11i1, 6000);
  const a11r1 = await createRefund(client, orgA, a11i1, { amountKopeks: 6000, state: "completed", reason: "full_refund_before_dispute", key: "a11-r1" });
  await postRefund(client, orgA, a11r1, 6000);
  orderExpectations.push({ orgLabel: "Org A", organizationId: orgA.organizationId, publicNumber: "LA-A-11", orderId: a11, expectedRevenueRecognition: 6000 });
  intentExpectations.push({ orgLabel: "Org A", organizationId: orgA.organizationId, label: "LA-A-11/i1", intentId: a11i1, expectedChargeback: null });

  const orgB = await createOrgScaffold(client, {
    name: "Drill Org B",
    phone: "+79990003102",
    displayName: "Customer Org B",
    cityName: "Moscow B",
    address: "Arbat 2",
    planCode: "plan-b",
    planName: "Plan B",
  });

  // Org B #1: closed order: 25,000 captured + 5,000 completed refund
  const b1 = await createOrder(client, orgB, { publicNumber: "LA-B-01", lifecycleState: "closed", totalKopeks: 25000 });
  const b1i1 = await createIntent(client, orgB, b1, { state: "partially_refunded", amountKopeks: 25000, key: "b1-i1" });
  await postCapture(client, orgB, b1i1, 25000);
  const b1r1 = await createRefund(client, orgB, b1i1, { amountKopeks: 5000, state: "completed", reason: "partial", key: "b1-r1" });
  await postRefund(client, orgB, b1r1, 5000);
  orderExpectations.push({ orgLabel: "Org B", organizationId: orgB.organizationId, publicNumber: "LA-B-01", orderId: b1, expectedRevenueRecognition: 25000 });
  intentExpectations.push({ orgLabel: "Org B", organizationId: orgB.organizationId, label: "LA-B-01/i1", intentId: b1i1, expectedChargeback: null });

  // Org B #2: cancelled order: 10,000 captured + 10,000 completed refund
  const b2 = await createOrder(client, orgB, { publicNumber: "LA-B-02", lifecycleState: "cancelled", totalKopeks: 10000 });
  const b2i1 = await createIntent(client, orgB, b2, { state: "refunded", amountKopeks: 10000, key: "b2-i1" });
  await postCapture(client, orgB, b2i1, 10000);
  const b2r1 = await createRefund(client, orgB, b2i1, { amountKopeks: 10000, state: "completed", reason: "cancelled_full", key: "b2-r1" });
  await postRefund(client, orgB, b2r1, 10000);
  orderExpectations.push({ orgLabel: "Org B", organizationId: orgB.organizationId, publicNumber: "LA-B-02", orderId: b2, expectedRevenueRecognition: 10000 });
  intentExpectations.push({ orgLabel: "Org B", organizationId: orgB.organizationId, label: "LA-B-02/i1", intentId: b2i1, expectedChargeback: null });

  // Org B #3: closed order with disputed intent: 14,000 captured + 4,000 completed refund -> disputed_kopeks = 10,000
  const b3 = await createOrder(client, orgB, { publicNumber: "LA-B-03", lifecycleState: "closed", totalKopeks: 14000 });
  const b3i1 = await createIntent(client, orgB, b3, { state: "disputed", amountKopeks: 14000, key: "b3-i1" });
  await postCapture(client, orgB, b3i1, 14000);
  const b3r1 = await createRefund(client, orgB, b3i1, { amountKopeks: 4000, state: "completed", reason: "partial_before_dispute", key: "b3-r1" });
  await postRefund(client, orgB, b3r1, 4000);
  orderExpectations.push({ orgLabel: "Org B", organizationId: orgB.organizationId, publicNumber: "LA-B-03", orderId: b3, expectedRevenueRecognition: 14000 });
  intentExpectations.push({ orgLabel: "Org B", organizationId: orgB.organizationId, label: "LA-B-03/i1", intentId: b3i1, expectedChargeback: 10000 });

  // Org B #4: active ('scheduled') order: 4,000 captured -> stays in advances
  const b4 = await createOrder(client, orgB, { publicNumber: "LA-B-04", lifecycleState: "scheduled", totalKopeks: 4000 });
  const b4i1 = await createIntent(client, orgB, b4, { state: "captured", amountKopeks: 4000, key: "b4-i1" });
  await postCapture(client, orgB, b4i1, 4000);
  orderExpectations.push({ orgLabel: "Org B", organizationId: orgB.organizationId, publicNumber: "LA-B-04", orderId: b4, expectedRevenueRecognition: null });
  intentExpectations.push({ orgLabel: "Org B", organizationId: orgB.organizationId, label: "LA-B-04/i1", intentId: b4i1, expectedChargeback: null });

  return { orgA, orgB, orderExpectations, intentExpectations };
}

async function queryOrgBalances(client: Client, organizationId: string): Promise<AccountBalances> {
  const res = await client.query<{ code: string; dr: string; cr: string }>(
    `SELECT la.code,
            COALESCE(SUM(le.debit_kopeks), 0)::bigint::text AS dr,
            COALESCE(SUM(le.credit_kopeks), 0)::bigint::text AS cr
     FROM ledger_accounts la
     LEFT JOIN ledger_entries le ON le.account_id = la.id
     WHERE la.organization_id = $1
     GROUP BY la.code`,
    [organizationId],
  );
  assert(
    res.rows.length === ALL_10_ACCOUNTS.length,
    `Expected ${ALL_10_ACCOUNTS.length} ledger accounts for org ${organizationId}, got ${res.rows.length}`,
  );
  const byCode = new Map<string, { dr: number; cr: number }>();
  for (const row of res.rows) {
    byCode.set(row.code, { dr: Number(row.dr), cr: Number(row.cr) });
  }
  const netCredit = (code: string) => {
    const entry = byCode.get(code);
    assert(entry, `Missing ledger account '${code}' for org ${organizationId}`);
    return entry.cr - entry.dr;
  };
  const netDebit = (code: string) => {
    const entry = byCode.get(code);
    assert(entry, `Missing ledger account '${code}' for org ${organizationId}`);
    return entry.dr - entry.cr;
  };

  return {
    advances: netCredit("advances"),
    bank: netDebit("bank"),
    chargebacks: netDebit("chargebacks"),
    claims_expense: netDebit("claims_expense"),
    clearing: netDebit("clearing"),
    partner_payable: netCredit("partner_payable"),
    payment_fees: netDebit("payment_fees"),
    processing_expense: netDebit("processing_expense"),
    refunds: netDebit("refunds"),
    revenue: netCredit("revenue"),
  };
}

export async function verifyJournalLines(
  client: Pick<Client, "query">,
  organizationId: string,
  sourceType: "revenue_recognition" | "chargeback",
  sourceId: string,
  expectedAmount: number | null,
): Promise<number | null> {
  const res = await client.query<{
    journal_id: string;
    organization_id: string;
    account_organization_id: string | null;
    source_type: string;
    source_id: string;
    account_code: string | null;
    debit_kopeks: string | null;
    credit_kopeks: string | null;
  }>(
    `SELECT lj.id AS journal_id,
            lj.organization_id,
            la.organization_id AS account_organization_id,
            lj.source_type,
            lj.source_id,
            la.code AS account_code,
            le.debit_kopeks::bigint::text AS debit_kopeks,
            le.credit_kopeks::bigint::text AS credit_kopeks
     FROM ledger_journals lj
     LEFT JOIN ledger_entries le ON le.journal_id = lj.id
     LEFT JOIN ledger_accounts la ON la.id = le.account_id
     WHERE lj.organization_id = $1
       AND lj.source_type = $2
       AND lj.source_id = $3
     ORDER BY la.code ASC, le.debit_kopeks DESC`,
    [organizationId, sourceType, sourceId],
  );

  if (expectedAmount === null) {
    assert(
      res.rows.length === 0,
      `Expected 0 journal rows for ${sourceType}:${sourceId} in org ${organizationId}, got ${res.rows.length}`,
    );
    return null;
  }

  assert(
    res.rows.length === 2,
    `Expected exactly 2 ledger_entries lines for ${sourceType}:${sourceId} in org ${organizationId}, got ${res.rows.length}`,
  );

  const [line0, line1] = res.rows;
  assert(
    line0.journal_id === line1.journal_id,
    `Expected single journal_id for ${sourceType}:${sourceId}, got ${line0.journal_id} and ${line1.journal_id}`,
  );

  const expectedLines =
    sourceType === "revenue_recognition"
      ? [
          { account_code: "advances", debit_kopeks: expectedAmount, credit_kopeks: 0 },
          { account_code: "revenue", debit_kopeks: 0, credit_kopeks: expectedAmount },
        ]
      : [
          { account_code: "chargebacks", debit_kopeks: expectedAmount, credit_kopeks: 0 },
          { account_code: "clearing", debit_kopeks: 0, credit_kopeks: expectedAmount },
        ];

  const actualLines = [line0, line1].map(row => ({
    organization_id: row.organization_id,
    account_organization_id: row.account_organization_id,
    source_type: row.source_type,
    source_id: row.source_id,
    account_code: row.account_code,
    debit_kopeks: Number(row.debit_kopeks),
    credit_kopeks: Number(row.credit_kopeks),
  }));

  for (let i = 0; i < 2; i += 1) {
    const actual = actualLines[i];
    const expected = expectedLines[i];
    assert(
      actual.organization_id === organizationId &&
        actual.account_organization_id === organizationId &&
        actual.source_type === sourceType &&
        actual.source_id === sourceId &&
        actual.account_code === expected.account_code &&
        actual.debit_kopeks === expected.debit_kopeks &&
        actual.credit_kopeks === expected.credit_kopeks,
      `Journal line mismatch for ${sourceType}:${sourceId} line ${i}: expected ${JSON.stringify({
        organization_id: organizationId,
        account_organization_id: organizationId,
        source_type: sourceType,
        source_id: sourceId,
        ...expected,
      })}, got ${JSON.stringify(actual)}`,
    );
  }

  return expectedAmount;
}

async function main() {
  const drizzleDir = resolve("drizzle");
  const runId = `${process.pid}_${Date.now()}_${randomBytes(3).toString("hex")}`;
  const SRC_DB = `laundry_d0031_src_${runId}`;
  const RESTORED_DB = `laundry_d0031_rst_${runId}`;
  assert(
    SRC_DB.length <= 63 && RESTORED_DB.length <= 63,
    `Generated DB names exceed PostgreSQL 63-char limit: ${SRC_DB} (${SRC_DB.length}), ${RESTORED_DB} (${RESTORED_DB.length})`,
  );
  const DATA_DIR = join(tmpdir(), `laundry-drill-0031-${runId}`);
  const dumpFile = join(tmpdir(), `laundry-drill-0031-${runId}.dump`);
  const bounded = buildBoundedMigrationsDirs(drizzleDir, runId);

  const externalBaseUrl = process.env.DRILL_DATABASE_URL?.trim();
  const explicitRestoreUrl = process.env.RESTORE_DATABASE_URL?.trim();
  const requirePgDump = process.env.DRILL_REQUIRE_PG_DUMP === "true";

  const pgDumpBin = findPgBinary("pg_dump");
  const pgRestoreBin = findPgBinary("pg_restore");
  const hasPgDumpRestore = Boolean(pgDumpBin && pgRestoreBin);

  let server: EmbeddedPostgresHandle | undefined;
  let activeDataDir: string | undefined;
  let adminUrl = "";
  let sourceUrl = "";
  let restoredUrl = "";
  let activePort: number | null = null;
  let createdSrcDb = false;
  let createdRestoredDb = false;
  let failed = false;

  try {
    if (requirePgDump && !hasPgDumpRestore) {
      throw new Error("drill-0031: DRILL_REQUIRE_PG_DUMP=true but pg_dump/pg_restore binaries are not available on PATH");
    }
    if (explicitRestoreUrl && !hasPgDumpRestore) {
      throw new Error(
        "drill-0031: RESTORE_DATABASE_URL is set, but pg_dump/pg_restore binaries are unavailable; refusing fallback to local TEMPLATE clone",
      );
    }

    if (externalBaseUrl) {
      adminUrl = replaceDbInUrl(externalBaseUrl, "postgres");
      sourceUrl = replaceDbInUrl(externalBaseUrl, SRC_DB);
      restoredUrl = explicitRestoreUrl ? normalizePgUriForNodeClient(explicitRestoreUrl) : replaceDbInUrl(externalBaseUrl, RESTORED_DB);
    } else {
      const explicitPort = process.env.DRILL_PORT ? Number(process.env.DRILL_PORT) : undefined;
      const started = await startEmbeddedPostgresWithRetry({
        baseDataDir: DATA_DIR,
        preferredPort: Number.isFinite(explicitPort) ? explicitPort : undefined,
      });
      server = started.server;
      activePort = started.port;
      activeDataDir = started.dataDir;
      adminUrl = `postgres://postgres:postgres_drill_only@127.0.0.1:${activePort}/postgres`;
      sourceUrl = `postgres://postgres:postgres_drill_only@127.0.0.1:${activePort}/${SRC_DB}`;
      restoredUrl = explicitRestoreUrl ?? `postgres://postgres:postgres_drill_only@127.0.0.1:${activePort}/${RESTORED_DB}`;
    }

    // Prepare fresh SRC_DB
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE ${SRC_DB}`);
      createdSrcDb = true;
    } finally {
      await admin.end();
    }

    // 3. Apply bounded 0000..0030 ONLY
    await runMigrations(sourceUrl, bounded.dir0030);

    // 4. Seed Org A & Org B directly on 0030 schema
    let seededData: Awaited<ReturnType<typeof seedPre0031Data>>;
    let compositeRevenueRecognitionBefore0031: number;
    const seedClient = new Client({ connectionString: sourceUrl });
    await seedClient.connect();
    try {
      seededData = await seedPre0031Data(seedClient);

      const globalBalance = await seedClient.query<{ dr: string; cr: string }>(
        `SELECT COALESCE(SUM(debit_kopeks), 0)::bigint::text AS dr,
                COALESCE(SUM(credit_kopeks), 0)::bigint::text AS cr
         FROM ledger_entries`,
      );
      const preDr = Number(globalBalance.rows[0].dr);
      const preCr = Number(globalBalance.rows[0].cr);
      assert(preDr > 0 && preDr === preCr, `Pre-0031 global ledger unbalanced: dr=${preDr}, cr=${preCr}`);

      const preRevRec = await seedClient.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM ledger_journals WHERE source_type = 'revenue_recognition'`,
      );
      compositeRevenueRecognitionBefore0031 = preRevRec.rows[0].cnt;
      assert(
        compositeRevenueRecognitionBefore0031 === 0,
        `Expected 0 revenue_recognition journals pre-0031, got ${compositeRevenueRecognitionBefore0031}`,
      );

      const preRevOrCb = await seedClient.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM ledger_journals WHERE source_type IN ('revenue_recognition', 'chargeback')`,
      );
      assert(preRevOrCb.rows[0].cnt === 0, "Expected 0 revenue_recognition/chargeback journals pre-0031");

      const preCbAccount = await seedClient.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM ledger_accounts WHERE code = 'chargebacks'`,
      );
      assert(preCbAccount.rows[0].cnt === 0, "Expected 0 chargebacks accounts pre-0031");
    } finally {
      await seedClient.end();
    }

    // 5. Capture pre-0031 snapshot + trigger/proc schema
    const pre0031Snapshot = await snapshotCountsAndChecksums(sourceUrl);
    assert(
      pre0031Snapshot.counts["drizzle.__drizzle_migrations"] === bounded.count0030,
      `Expected ${bounded.count0030} pre-0031 migrations applied, got ${pre0031Snapshot.counts["drizzle.__drizzle_migrations"]}`,
    );
    const pre0031TriggerSchema = await captureTriggerSchemaSnapshot(sourceUrl);

    if (hasPgDumpRestore) {
      runPgToolSafely(pgDumpBin!, ["-Fc", "--no-owner", "--no-privileges", "-f", dumpFile], sourceUrl);
    } else {
      console.warn("drill-0031: pg_dump/pg_restore not on PATH; falling back to local TEMPLATE clone (disallowed in CI)");
      const cloneAdmin = new Client({ connectionString: adminUrl });
      await cloneAdmin.connect();
      try {
        await cloneAdmin.query(`CREATE DATABASE ${RESTORED_DB} TEMPLATE ${SRC_DB}`);
        createdRestoredDb = true;
      } finally {
        await cloneAdmin.end();
      }
    }

    // 6. Apply bounded 0000..0031 (runs 0031_ledger_balance_trigger_scoped.sql untouched)
    await runMigrations(sourceUrl, bounded.dir0031);

    // 7. Reconcile & assert every accounting invariant
    const verifyClient = new Client({ connectionString: sourceUrl });
    await verifyClient.connect();
    let orgABalances: AccountBalances;
    let orgBBalances: AccountBalances;
    const perOrderResults: Array<{ org: string; publicNumber: string; expected: number | null; actual: number | null }> = [];
    const perIntentResults: Array<{ org: string; label: string; expected: number | null; actual: number | null }> = [];
    try {
      const fnDefRes = await verifyClient.query<{ def: string }>(
        `SELECT pg_get_functiondef('laundry_assert_balanced_journal()'::regprocedure) AS def`,
      );
      const fnDef = fnDefRes.rows[0]?.def ?? "";
      assert(
        fnDef.includes("COALESCE(NEW.journal_id, OLD.journal_id)"),
        `laundry_assert_balanced_journal() missing scoped journal_id predicate: ${fnDef}`,
      );

      // Unbalanced journal must fail with UNBALANCED_JOURNAL at commit
      await assertUnbalancedJournalRejected(
        verifyClient,
        seededData.orgA.organizationId,
        seededData.orgA.accounts.clearing,
      );

      // Every journal individually balanced with >= 1 entry
      const unbalancedJournals = await verifyClient.query<{ id: string; source_type: string; dr: string; cr: string }>(
        `SELECT lj.id, lj.source_type,
                COALESCE(SUM(le.debit_kopeks), 0)::bigint::text AS dr,
                COALESCE(SUM(le.credit_kopeks), 0)::bigint::text AS cr
         FROM ledger_journals lj
         LEFT JOIN ledger_entries le ON le.journal_id = lj.id
         GROUP BY lj.id, lj.source_type
         HAVING COALESCE(SUM(le.debit_kopeks), 0) <> COALESCE(SUM(le.credit_kopeks), 0)
             OR COUNT(le.id) = 0`,
      );
      assert(
        unbalancedJournals.rows.length === 0,
        `Found unbalanced or empty journals: ${JSON.stringify(unbalancedJournals.rows)}`,
      );

      // Every ledger entry must reference an account belonging to the same organization as its journal (L11R2-F05)
      const crossTenantEntries = await verifyClient.query<{
        entry_id: string;
        journal_id: string;
        journal_org: string;
        account_org: string;
      }>(
        `SELECT le.id AS entry_id,
                lj.id AS journal_id,
                lj.organization_id AS journal_org,
                la.organization_id AS account_org
         FROM ledger_entries le
         JOIN ledger_journals lj ON lj.id = le.journal_id
         JOIN ledger_accounts la ON la.id = le.account_id
         WHERE lj.organization_id <> la.organization_id`,
      );
      assert(
        crossTenantEntries.rows.length === 0,
        `Found cross-tenant ledger entries referencing foreign organization accounts: ${JSON.stringify(crossTenantEntries.rows)}`,
      );

      // Org A & Org B exact balances across all 10 accounts
      orgABalances = await queryOrgBalances(verifyClient, seededData.orgA.organizationId);
      assert(orgABalances.advances === 16000, `Org A advances expected 16000, got ${orgABalances.advances}`);
      assert(orgABalances.revenue === 86000, `Org A revenue expected 86000, got ${orgABalances.revenue}`);
      assert(orgABalances.refunds === 31000, `Org A refunds expected 31000, got ${orgABalances.refunds}`);
      assert(orgABalances.chargebacks === 32000, `Org A chargebacks expected 32000, got ${orgABalances.chargebacks}`);
      assert(orgABalances.clearing === 39000, `Org A clearing expected 39000, got ${orgABalances.clearing}`);
      assert(orgABalances.bank === 0, `Org A bank expected 0, got ${orgABalances.bank}`);
      assert(orgABalances.claims_expense === 0, `Org A claims_expense expected 0, got ${orgABalances.claims_expense}`);
      assert(orgABalances.partner_payable === 0, `Org A partner_payable expected 0, got ${orgABalances.partner_payable}`);
      assert(orgABalances.payment_fees === 0, `Org A payment_fees expected 0, got ${orgABalances.payment_fees}`);
      assert(orgABalances.processing_expense === 0, `Org A processing_expense expected 0, got ${orgABalances.processing_expense}`);
      assert(
        orgABalances.revenue - orgABalances.refunds === 55000,
        `Org A net revenue before chargebacks expected 55000, got ${orgABalances.revenue - orgABalances.refunds}`,
      );

      orgBBalances = await queryOrgBalances(verifyClient, seededData.orgB.organizationId);
      assert(orgBBalances.advances === 4000, `Org B advances expected 4000, got ${orgBBalances.advances}`);
      assert(orgBBalances.revenue === 49000, `Org B revenue expected 49000, got ${orgBBalances.revenue}`);
      assert(orgBBalances.refunds === 19000, `Org B refunds expected 19000, got ${orgBBalances.refunds}`);
      assert(orgBBalances.chargebacks === 10000, `Org B chargebacks expected 10000, got ${orgBBalances.chargebacks}`);
      assert(orgBBalances.clearing === 24000, `Org B clearing expected 24000, got ${orgBBalances.clearing}`);
      assert(orgBBalances.bank === 0, `Org B bank expected 0, got ${orgBBalances.bank}`);
      assert(orgBBalances.claims_expense === 0, `Org B claims_expense expected 0, got ${orgBBalances.claims_expense}`);
      assert(orgBBalances.partner_payable === 0, `Org B partner_payable expected 0, got ${orgBBalances.partner_payable}`);
      assert(orgBBalances.payment_fees === 0, `Org B payment_fees expected 0, got ${orgBBalances.payment_fees}`);
      assert(orgBBalances.processing_expense === 0, `Org B processing_expense expected 0, got ${orgBBalances.processing_expense}`);

      // Per-order revenue_recognition exact line assertions
      for (const exp of seededData.orderExpectations) {
        const actual = await verifyJournalLines(
          verifyClient,
          exp.organizationId,
          "revenue_recognition",
          exp.orderId,
          exp.expectedRevenueRecognition,
        );
        perOrderResults.push({
          org: exp.orgLabel,
          publicNumber: exp.publicNumber,
          expected: exp.expectedRevenueRecognition,
          actual,
        });
      }

      // Per-intent chargeback exact line assertions
      for (const exp of seededData.intentExpectations) {
        const actual = await verifyJournalLines(
          verifyClient,
          exp.organizationId,
          "chargeback",
          exp.intentId,
          exp.expectedChargeback,
        );
        perIntentResults.push({
          org: exp.orgLabel,
          label: exp.label,
          expected: exp.expectedChargeback,
          actual,
        });
      }
    } finally {
      await verifyClient.end();
    }

    // 8. Idempotency verification (re-run bounded dir0031, never raw ./drizzle)
    const post0031Snapshot = await snapshotCountsAndChecksums(sourceUrl);
    assert(
      post0031Snapshot.counts["drizzle.__drizzle_migrations"] === bounded.count0031,
      `Expected ${bounded.count0031} post-0031 migrations, got ${post0031Snapshot.counts["drizzle.__drizzle_migrations"]}`,
    );

    await runMigrations(sourceUrl, bounded.dir0031);

    const migration0031Sql = readFileSync(join(bounded.dir0031, `${bounded.targetTag}.sql`), "utf8");
    const statements = migration0031Sql
      .split("--> statement-breakpoint")
      .map(s => s.trim())
      .filter(Boolean);
    assert(statements.length >= 3, `Expected >= 3 SQL statements in 0031, got ${statements.length}`);

    const idempClient = new Client({ connectionString: sourceUrl });
    await idempClient.connect();
    try {
      for (const stmt of statements) {
        await idempClient.query(stmt);
      }
    } finally {
      await idempClient.end();
    }

    const postIdempotencySnapshot = await snapshotCountsAndChecksums(sourceUrl);
    for (const table of SNAPSHOT_TABLES) {
      assert(
        postIdempotencySnapshot.counts[table] === post0031Snapshot.counts[table],
        `Idempotency re-run altered row count for ${table}: ${post0031Snapshot.counts[table]} -> ${postIdempotencySnapshot.counts[table]}`,
      );
      assert(
        postIdempotencySnapshot.checksums[table] === post0031Snapshot.checksums[table],
        `Idempotency re-run altered SHA-256 checksum for ${table}: ${post0031Snapshot.checksums[table]} -> ${postIdempotencySnapshot.checksums[table]}`,
      );
    }

    // 9. Pre-migration snapshot restore verification
    if (hasPgDumpRestore) {
      if (!explicitRestoreUrl) {
        const restoreAdmin = new Client({ connectionString: adminUrl });
        await restoreAdmin.connect();
        try {
          await restoreAdmin.query(`CREATE DATABASE ${RESTORED_DB}`);
          createdRestoredDb = true;
        } finally {
          await restoreAdmin.end();
        }
      }
      runPgToolSafely(
        pgRestoreBin!,
        ["--single-transaction", "--exit-on-error", "--no-owner", "--no-privileges", dumpFile],
        restoredUrl,
      );
    }

    const restoreVerifyClient = new Client({ connectionString: restoredUrl });
    await restoreVerifyClient.connect();
    let restoredMigrationsCount: number;
    let restoredChargebacksAccountsCount: number;
    try {
      restoredMigrationsCount = (
        await restoreVerifyClient.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM drizzle.__drizzle_migrations`)
      ).rows[0].cnt;
      restoredChargebacksAccountsCount = (
        await restoreVerifyClient.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM ledger_accounts WHERE code = 'chargebacks'`)
      ).rows[0].cnt;

      // Rolled-back unbalanced journal insert test on RESTORED_DB asserting UNBALANCED_JOURNAL is raised
      await assertUnbalancedJournalRejected(
        restoreVerifyClient,
        seededData.orgA.organizationId,
        seededData.orgA.accounts.clearing,
      );

      // Real-PG negative control for L11R2-F03: temporarily disable the balance trigger on the
      // isolated RESTORED_DB, verify assertUnbalancedJournalRejected FAILS AND leaves rows unchanged.
      const beforeDisabledCounts = await restoreVerifyClient.query<{ j_cnt: number; e_cnt: number }>(
        `SELECT (SELECT count(*)::int FROM ledger_journals) AS j_cnt,
                (SELECT count(*)::int FROM ledger_entries) AS e_cnt`,
      );
      let disabledTriggerProbeFailed = false;
      await restoreVerifyClient.query("ALTER TABLE ledger_entries DISABLE TRIGGER ledger_journal_balanced");
      try {
        try {
          await assertUnbalancedJournalRejected(
            restoreVerifyClient,
            seededData.orgA.organizationId,
            seededData.orgA.accounts.clearing,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes("NOT rejected with UNBALANCED_JOURNAL")) {
            disabledTriggerProbeFailed = true;
          } else {
            throw err;
          }
        }
      } finally {
        await restoreVerifyClient.query("ALTER TABLE ledger_entries ENABLE TRIGGER ledger_journal_balanced");
      }
      assert(
        disabledTriggerProbeFailed,
        "Expected assertUnbalancedJournalRejected to FAIL when ledger_journal_balanced trigger is disabled",
      );
      const afterDisabledCounts = await restoreVerifyClient.query<{ j_cnt: number; e_cnt: number }>(
        `SELECT (SELECT count(*)::int FROM ledger_journals) AS j_cnt,
                (SELECT count(*)::int FROM ledger_entries) AS e_cnt`,
      );
      assert(
        afterDisabledCounts.rows[0].j_cnt === beforeDisabledCounts.rows[0].j_cnt &&
          afterDisabledCounts.rows[0].e_cnt === beforeDisabledCounts.rows[0].e_cnt,
        `Disabled-trigger probe mutated rows: before=${JSON.stringify(beforeDisabledCounts.rows[0])}, after=${JSON.stringify(afterDisabledCounts.rows[0])}`,
      );
    } finally {
      await restoreVerifyClient.end();
    }

    assert(
      restoredMigrationsCount === bounded.count0030,
      `Restored DB expected ${bounded.count0030} migrations (not ${bounded.count0031}), got ${restoredMigrationsCount}`,
    );
    assert(
      restoredChargebacksAccountsCount === 0,
      `Restored DB should not have chargebacks account, got ${restoredChargebacksAccountsCount}`,
    );

    const restoredTriggerSchema = await captureTriggerSchemaSnapshot(restoredUrl);
    assert(
      restoredTriggerSchema.procName === pre0031TriggerSchema.procName &&
        restoredTriggerSchema.functionDefNormalized === pre0031TriggerSchema.functionDefNormalized &&
        restoredTriggerSchema.proSrcNormalized === pre0031TriggerSchema.proSrcNormalized &&
        restoredTriggerSchema.proVolatile === pre0031TriggerSchema.proVolatile &&
        restoredTriggerSchema.proSecDef === pre0031TriggerSchema.proSecDef,
      `Restored DB pg_proc mismatch: pre=${JSON.stringify(pre0031TriggerSchema)}, restored=${JSON.stringify(restoredTriggerSchema)}`,
    );
    assert(
      !restoredTriggerSchema.functionDefNormalized.includes("COALESCE(NEW.journal_id, OLD.journal_id)"),
      "Restored DB laundry_assert_balanced_journal() unexpectedly contains post-0031 scoped predicate",
    );
    assert(
      restoredTriggerSchema.triggerName === pre0031TriggerSchema.triggerName &&
        restoredTriggerSchema.tableName === pre0031TriggerSchema.tableName &&
        restoredTriggerSchema.tgType === pre0031TriggerSchema.tgType &&
        restoredTriggerSchema.tgEnabled === pre0031TriggerSchema.tgEnabled &&
        restoredTriggerSchema.tgDeferrable === pre0031TriggerSchema.tgDeferrable &&
        restoredTriggerSchema.tgInitDeferred === pre0031TriggerSchema.tgInitDeferred &&
        restoredTriggerSchema.triggerDefNormalized === pre0031TriggerSchema.triggerDefNormalized,
      `Restored DB pg_trigger mismatch: pre=${JSON.stringify(pre0031TriggerSchema)}, restored=${JSON.stringify(restoredTriggerSchema)}`,
    );

    const restoredSnapshot = await snapshotCountsAndChecksums(restoredUrl);
    for (const table of SNAPSHOT_TABLES) {
      assert(
        restoredSnapshot.counts[table] === pre0031Snapshot.counts[table],
        `Restored DB row count mismatch for ${table}: ${pre0031Snapshot.counts[table]} -> ${restoredSnapshot.counts[table]}`,
      );
      assert(
        restoredSnapshot.checksums[table] === pre0031Snapshot.checksums[table],
        `Restored DB checksum mismatch for ${table}: ${pre0031Snapshot.checksums[table]} -> ${restoredSnapshot.checksums[table]}`,
      );
    }

    // 10. Structured JSON summary + optional RECEIPT_OUT
    const receipt = {
      status: "PASS",
      runId,
      sourceIdentity: collectSourceIdentity(),
      databaseMode: externalBaseUrl ? "external" : "embedded",
      embeddedPort: activePort,
      restoreMethod: hasPgDumpRestore ? "pg_dump_pg_restore" : "template_clone",
      targetMigration: bounded.targetTag,
      compositeRevenueRecognitionBefore0031,
      migrations: {
        pre0031Count: bounded.count0030,
        post0031Count: bounded.count0031,
        restoredCount: restoredMigrationsCount,
      },
      pre0031Snapshot,
      post0031Snapshot,
      reconciliation: {
        orgA: orgABalances,
        orgB: orgBBalances,
      },
      perOrderRevenueRecognition: perOrderResults,
      perIntentChargeback: perIntentResults,
      triggerVerification: {
        scopedPredicatePresent: true,
        unbalancedJournalRejectedWith: "UNBALANCED_JOURNAL",
        probeNeverCommits: true,
        allJournalsIndividuallyBalanced: true,
        allJournalEntriesMatchAccountOrganization: true,
      },
      idempotency: {
        reRanMigrations: true,
        reExecutedSqlStatements: statements.length,
        exactSnapshotMatch: true,
      },
      restoreVerification: {
        migrationsCount: restoredMigrationsCount,
        chargebacksAccountCount: restoredChargebacksAccountsCount,
        pgProcExactPre0031Match: true,
        pgTriggerExactPre0031Match: true,
        restoredUnbalancedJournalRejectedWith: "UNBALANCED_JOURNAL",
        disabledTriggerNegativeControlFailedCleanly: true,
        disabledTriggerLeftRowsUnchanged: true,
        exactPre0031SnapshotMatch: true,
      },
    };

    const receiptOut = process.env.RECEIPT_OUT?.trim();
    if (receiptOut) {
      mkdirSync(dirname(receiptOut), { recursive: true });
      writeFileSync(receiptOut, `${JSON.stringify(receipt, null, 2)}\n`);
    }

    console.log(JSON.stringify(receipt, null, 2));
    console.log("UPGRADE_0030_TO_0031_DRILL_PASS");
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    rmSync(bounded.dir0030, { recursive: true, force: true });
    rmSync(bounded.dir0031, { recursive: true, force: true });
    if (existsSync(dumpFile)) {
      rmSync(dumpFile, { force: true });
    }
    if (externalBaseUrl && (createdSrcDb || createdRestoredDb)) {
      const cleanup = new Client({ connectionString: adminUrl });
      await cleanup.connect().catch(() => undefined);
      if (createdSrcDb) {
        await cleanup.query(`DROP DATABASE IF EXISTS ${SRC_DB} WITH (FORCE)`).catch(() => undefined);
      }
      if (createdRestoredDb && !explicitRestoreUrl) {
        await cleanup.query(`DROP DATABASE IF EXISTS ${RESTORED_DB} WITH (FORCE)`).catch(() => undefined);
      }
      await cleanup.end().catch(() => undefined);
    }
    if (server) {
      try {
        await server.stop();
      } catch (stopErr) {
        console.warn("drill-0031: embedded server stop warning:", redactDatabaseCredentials(String(stopErr)));
      }
    }
    if (activeDataDir) {
      const rmErr = await removeDirWithRetry(activeDataDir, 5, 1_000);
      if (rmErr) {
        console.warn("drill-0031: embedded dataDir cleanup warning:", sanitizeErrorText(rmErr));
      }
    }
    if (failed) process.exitCode = 1;
  }
}

const isDirectExecution =
  Boolean(process.argv[1]) && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  main()
    .then(() => {
      process.exit(0);
    })
    .catch(error => {
      const safeMessage = redactDatabaseCredentials(error instanceof Error ? error.stack ?? error.message : String(error));
      console.error("UPGRADE_0030_TO_0031_DRILL_FAIL:", safeMessage);
      process.exit(1);
    });
}

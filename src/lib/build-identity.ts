import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";

export type BuildIdentity = {
  service: "api" | "worker";
  gitSha: string;
  gitTree: string;
  buildId: string;
  imageDigest: string | null;
  environment: string;
  pid: number;
  startedAt: string;
  migrationJournal: {
    count: number;
    latestTag: string | null;
  };
};

const STARTED_AT = new Date().toISOString();
const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));

function readJsonSafe(filePath: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function tryGit(args: string[]): string | null {
  try {
    const out = execFileSync("git", args, {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
    }).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

function readMigrationJournal(): { count: number; latestTag: string | null } {
  const journalPath = resolve(REPO_ROOT, "drizzle", "meta", "_journal.json");
  const parsed = readJsonSafe(journalPath);
  const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
  const last = entries.length > 0 ? (entries[entries.length - 1] as { tag?: unknown }) : null;
  return {
    count: entries.length,
    latestTag: typeof last?.tag === "string" ? last.tag : null,
  };
}

let cachedStaticMeta: {
  gitSha: string;
  gitTree: string;
  buildId: string;
  imageDigest: string | null;
  environment: string;
  migrationJournal: { count: number; latestTag: string | null };
} | null = null;

function resolveStaticMeta() {
  if (cachedStaticMeta) return cachedStaticMeta;
  const distMeta = readJsonSafe(resolve(REPO_ROOT, "dist", "build-identity.json"));
  const isProd = process.env.NODE_ENV === "production";
  const pickStr = (envVal: string | undefined, distKey: string, gitArgs?: string[], fallback = "unknown"): string => {
    const trimmed = envVal?.trim();
    if (trimmed && trimmed !== "unknown") return trimmed;
    const fromDist = typeof distMeta?.[distKey] === "string" ? (distMeta[distKey] as string).trim() : "";
    if (fromDist && fromDist !== "unknown") return fromDist;
    if (gitArgs) {
      const fromGit = tryGit(gitArgs);
      if (fromGit) return fromGit;
    }
    return trimmed || fromDist || fallback;
  };

  cachedStaticMeta = {
    gitSha: pickStr(process.env.APP_GIT_SHA, "gitSha", ["rev-parse", "HEAD"]),
    gitTree: pickStr(process.env.APP_GIT_TREE, "gitTree", ["rev-parse", "HEAD^{tree}"]),
    buildId: pickStr(process.env.APP_BUILD_ID, "buildId", undefined, isProd ? "unknown" : "local-dev"),
    imageDigest: process.env.APP_IMAGE_DIGEST?.trim() || null,
    environment: process.env.APP_ENV?.trim() || process.env.NODE_ENV?.trim() || "development",
    migrationJournal: readMigrationJournal(),
  };
  return cachedStaticMeta;
}

export function getBuildIdentity(service: "api" | "worker"): BuildIdentity {
  const meta = resolveStaticMeta();
  return {
    service,
    gitSha: meta.gitSha,
    gitTree: meta.gitTree,
    buildId: meta.buildId,
    imageDigest: meta.imageDigest,
    environment: meta.environment,
    pid: process.pid,
    startedAt: STARTED_AT,
    migrationJournal: meta.migrationJournal,
  };
}

export async function queryAppliedMigrationsCount(db: Db): Promise<number | null> {
  try {
    const res = await db.execute<{ count: number }>(
      sql`SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations`,
    );
    const n = Number(res.rows[0]?.count);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

#!/usr/bin/env node
/**
 * Fail-closed CI PR head/base/tree provenance gate (L11R3-C04 / F08).
 *
 * Used by both `quality` and `smoke` jobs in `.github/workflows/ci.yml` and directly unit-tested
 * by `test/wave11-reaudit-controls.test.ts`.
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const defaultGit = (args) =>
  execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

export function resolveAndVerifyPrHead({
  env = process.env,
  git = defaultGit,
  appendGithubEnv = (line) => {
    if (env.GITHUB_ENV) {
      appendFileSync(env.GITHUB_ENV, `${line}\n`, "utf8");
    }
  },
} = {}) {
  const eventName = (env.GITHUB_EVENT_NAME ?? "").trim();
  const prHeadSha = (env.PR_HEAD_SHA ?? "").trim();
  const prBaseSha = (env.PR_BASE_SHA ?? "").trim();
  const checkoutSha = git(["rev-parse", "HEAD"]);
  const checkoutTree = git(["rev-parse", "HEAD^{tree}"]);

  if (eventName !== "pull_request") {
    return {
      ok: true,
      eventName: eventName || "local",
      checkoutSha,
      checkoutTree,
      prHeadSha: prHeadSha || null,
      prBaseSha: prBaseSha || null,
      prHeadTree: null,
      checkoutTreeEqualsPrHeadTree: null,
    };
  }

  if (prHeadSha) appendGithubEnv(`PR_HEAD_SHA=${prHeadSha}`);
  if (prBaseSha) appendGithubEnv(`PR_BASE_SHA=${prBaseSha}`);

  if (!prHeadSha || !prBaseSha) {
    throw new Error("CI_PR_HEAD_IDENTITY_MISSING: Missing reviewed PR head or base identity");
  }

  git(["fetch", "--no-tags", "--depth=1", "origin", prHeadSha]);
  const prHeadTree = git(["rev-parse", `${prHeadSha}^{tree}`]);
  if (prHeadTree) {
    appendGithubEnv(`PR_HEAD_TREE=${prHeadTree}`);
  }

  if (!prHeadTree || !checkoutTree || checkoutTree !== prHeadTree) {
    throw new Error(
      `CI_PR_HEAD_IDENTITY_MISMATCH: Checkout tree (${checkoutTree || "empty"}) does not match reviewed PR head tree (${prHeadTree || "empty"})`,
    );
  }

  return {
    ok: true,
    eventName,
    checkoutSha,
    checkoutTree,
    prHeadSha,
    prBaseSha,
    prHeadTree,
    checkoutTreeEqualsPrHeadTree: true,
  };
}

export function buildAndVerifyProvenance({
  job,
  outputPath,
  env = process.env,
  git = defaultGit,
  writeFile = true,
} = {}) {
  const checkoutSha = git(["rev-parse", "HEAD"]);
  const checkoutTree = git(["rev-parse", "HEAD^{tree}"]);
  const prHeadSha = (env.PR_HEAD_SHA ?? "").trim() || null;
  const prHeadTree = (env.PR_HEAD_TREE ?? "").trim() || null;
  const prBaseSha = (env.PR_BASE_SHA ?? "").trim() || null;
  const eventName = (env.GITHUB_EVENT_NAME ?? "").trim() || null;

  const provenance = {
    generatedAt: new Date().toISOString(),
    job: job ?? "unknown",
    eventName,
    runId: env.GITHUB_RUN_ID ?? null,
    runAttempt: env.GITHUB_RUN_ATTEMPT ?? null,
    githubSha: env.GITHUB_SHA ?? null,
    prHeadSha,
    prHeadTree,
    prBaseSha,
    githubRef: env.GITHUB_REF ?? null,
    headRef: env.GITHUB_HEAD_REF ?? null,
    checkoutSha,
    checkoutTree,
    gitHeadSha: checkoutSha,
    gitTreeSha: checkoutTree,
    checkoutTreeEqualsPrHeadTree: prHeadTree ? checkoutTree === prHeadTree : null,
  };

  if (writeFile && outputPath) {
    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, `${JSON.stringify(provenance, null, 2)}\n`, "utf8");
  }

  if (
    eventName === "pull_request" &&
    (!prHeadSha || !prHeadTree || !prBaseSha || provenance.checkoutTreeEqualsPrHeadTree !== true)
  ) {
    throw new Error("CI_PR_HEAD_IDENTITY_MISMATCH");
  }

  return provenance;
}

const isDirectExecution =
  Boolean(process.argv[1]) && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  const [command, jobArg, outputPathArg] = process.argv.slice(2);
  try {
    if (command === "verify-pr-head") {
      const result = resolveAndVerifyPrHead();
      console.log(JSON.stringify(result, null, 2));
    } else if (command === "write-provenance") {
      const provenance = buildAndVerifyProvenance({
        job: jobArg || "unknown",
        outputPath: outputPathArg || "temp/ci-artifacts/ci-provenance.json",
      });
      console.log(JSON.stringify(provenance, null, 2));
    } else {
      console.error("Usage: node scripts/ci-tree-gate.mjs <verify-pr-head|write-provenance <job> <outputPath>>");
      process.exit(2);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`::error::${message}`);
    process.exit(1);
  }
}

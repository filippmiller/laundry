import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

function tryGit(args: string[]): string | null {
  if (!existsSync(resolve(repoRoot, ".git"))) {
    return null;
  }
  try {
    const out = execFileSync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
    }).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function resolveWebBuildIdentity() {
  const isProd = process.env.NODE_ENV === "production";
  const envSha = process.env.APP_GIT_SHA?.trim();
  const envTree = process.env.APP_GIT_TREE?.trim();
  const envBuildId = process.env.APP_BUILD_ID?.trim();
  return {
    service: "web" as const,
    gitSha: envSha && envSha !== "unknown" ? envSha : tryGit(["rev-parse", "HEAD"]) ?? "unknown",
    gitTree: envTree && envTree !== "unknown" ? envTree : tryGit(["rev-parse", "HEAD^{tree}"]) ?? "unknown",
    buildId: envBuildId && envBuildId !== "unknown" ? envBuildId : isProd ? "unknown" : "local-dev",
    builtAt: new Date().toISOString(),
  };
}

function buildIdentityPlugin(identity: ReturnType<typeof resolveWebBuildIdentity>): Plugin {
  return {
    name: "laundry-build-identity",
    closeBundle() {
      // Write outside dist/web so Fastify static serving never exposes gitSha/gitTree publicly.
      const distDir = resolve(repoRoot, "dist");
      mkdirSync(distDir, { recursive: true });
      writeFileSync(
        resolve(distDir, "build-identity.json"),
        `${JSON.stringify(identity, null, 2)}\n`,
        "utf8",
      );
    },
    transformIndexHtml(html) {
      return html.replace(
        "</head>",
        `  <meta name="laundry-build-id" content="${escapeHtmlAttr(identity.buildId)}" />\n  </head>`,
      );
    },
  };
}

const webBuildIdentity = resolveWebBuildIdentity();

export default defineConfig({
  root,
  plugins: [react(), buildIdentityPlugin(webBuildIdentity)],
  define: {
    __LAUNDRY_BUILD_ID__: JSON.stringify(webBuildIdentity.buildId),
  },
  resolve: {
    alias: { "@shared": fileURLToPath(new URL("../../shared", import.meta.url)) },
  },
  server: {
    port: 5173,
    // `shared/` lives at the repository root, outside the Vite root.
    fs: { allow: [root, repoRoot] },
    proxy: { "/api": { target: "http://localhost:3000", changeOrigin: true } },
  },
  build: { outDir: "../../dist/web", emptyOutDir: true },
});

#!/usr/bin/env node
/**
 * Install the native DeepSeek Harness (DSH) Cordis plugin (`dsh-workbuddy-dispatcher`)
 * into a local DSH profile (default: ~/.dsh/profiles/desktop).
 *
 * Usage:
 *   node scripts/install-dsh-plugin.mjs
 *   node scripts/install-dsh-plugin.mjs --profile desktop
 *   node scripts/install-dsh-plugin.mjs --uninstall
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const SRC_PLUGIN_DIR = path.join(REPO_ROOT, "dsh-plugin");
const PKG_NAME = "dsh-workbuddy-dispatcher";

function parseArgs(argv) {
  let profile = "desktop";
  let uninstall = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--uninstall") {
      uninstall = true;
      continue;
    }
    if (a === "--profile") {
      if (i + 1 >= argv.length || !String(argv[i + 1]).trim() || argv[i + 1].startsWith("-")) {
        console.error("Missing value for --profile");
        process.exit(1);
      }
      profile = String(argv[++i]).trim();
      continue;
    }
    if (a.startsWith("--profile=")) {
      profile = a.slice("--profile=".length).trim();
      if (!profile) {
        console.error("Empty value for --profile=");
        process.exit(1);
      }
      continue;
    }
    console.error(`Unknown argument "${a}". Usage: node scripts/install-dsh-plugin.mjs [--profile desktop] [--uninstall]`);
    process.exit(1);
  }
  return { profile, uninstall };
}

function readJsonStrict(filePath) {
  const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Root JSON value must be an object");
  }
  return parsed;
}

function syncPnpmLockfile(profileDir, dshHome) {
  const lockfilePath = path.join(profileDir, "pnpm-lock.yaml");
  if (!fs.existsSync(lockfilePath)) return;
  const embeddedPnpm = path.join(
    dshHome,
    "dsh-runtimes",
    "dsh-primary-runtime",
    "dependencies",
    "pnpm",
    "bin",
    "pnpm.mjs"
  );
  const args = ["install", "--lockfile-only", "--ignore-scripts"];
  try {
    const res = fs.existsSync(embeddedPnpm)
      ? spawnSync(process.execPath, [embeddedPnpm, ...args], {
          cwd: profileDir,
          encoding: "utf8",
          windowsHide: true,
          timeout: 30_000
        })
      : spawnSync(process.platform === "win32" ? "pnpm.cmd" : "pnpm", args, {
          cwd: profileDir,
          encoding: "utf8",
          windowsHide: true,
          timeout: 30_000
        });
    if (res.status === 0) {
      console.log(`     - Lockfile: synced ${lockfilePath}`);
    } else {
      const detail = String(res.stderr || res.error?.message || `exit ${res.status}`).trim().split(/\r?\n/)[0];
      console.warn(`[warn] Non-fatal: failed to sync pnpm-lock.yaml (${detail})`);
    }
  } catch (err) {
    console.warn(`[warn] Non-fatal: failed to sync pnpm-lock.yaml (${err?.message || err})`);
  }
}

const { profile, uninstall } = parseArgs(process.argv.slice(2));
const dshHome = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
const profileDir = path.join(dshHome, "profiles", profile);
const pkgJsonPath = path.join(profileDir, "package.json");
const stagingDir = path.join(profileDir, ".local-plugins", PKG_NAME);
const linkPath = path.join(profileDir, "node_modules", PKG_NAME);

if (!fs.existsSync(profileDir) || !fs.existsSync(pkgJsonPath)) {
  console.error(`[error] DSH profile not found: ${profileDir}`);
  console.error("Make sure DeepSeek Harness is installed and has been launched at least once.");
  process.exit(1);
}

let pkg;
try {
  pkg = readJsonStrict(pkgJsonPath);
} catch (err) {
  console.error(`[error] Failed to parse ${pkgJsonPath}: ${err.message}`);
  process.exit(1);
}

if (uninstall) {
  for (const target of [linkPath, stagingDir]) {
    try {
      if (fs.existsSync(target) || fs.lstatSync(target)) {
        fs.rmSync(target, { recursive: true, force: true });
      }
    } catch {}
  }
  if (Array.isArray(pkg?.dsh?.profile?.bundles)) {
    pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter((b) => b !== PKG_NAME);
  }
  if (pkg?.dependencies && typeof pkg.dependencies === "object") {
    delete pkg.dependencies[PKG_NAME];
  }
  fs.writeFileSync(pkgJsonPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");
  syncPnpmLockfile(profileDir, dshHome);
  console.log(`[ok] Uninstalled ${PKG_NAME} from DSH profile "${profile}". Restart DSH to take effect.`);
  process.exit(0);
}

if (!fs.existsSync(path.join(SRC_PLUGIN_DIR, "package.json"))) {
  console.error(`[error] Missing DSH plugin source directory: ${SRC_PLUGIN_DIR}`);
  process.exit(1);
}

// 1. Stage the physical wrapper outside node_modules (`profile/.local-plugins/dsh-workbuddy-dispatcher`)
//    so `pnpm` operations in DSH Plugin Market never self-delete the source directory, then mirror it into
//    `profile/node_modules/dsh-workbuddy-dispatcher` for immediate activation without requiring `pnpm install`.
const repoEntryUrl = pathToFileURL(path.join(SRC_PLUGIN_DIR, "index.mjs")).href;
const wrapperIndex = `// Auto-generated by scripts/install-dsh-plugin.mjs
// Staged in .local-plugins and mirrored to profile/node_modules so @deepseek-ai/dsh-tools resolves inside DSH's runtime.
// Zero top-level await & zero static repo import so moving/deleting the repo never crashes DSH startup.
import { createRequire } from "node:module";

export const name = "dsh-workbuddy-dispatcher";
export const inject = [];

function tryLoadDefineToolSync() {
  try {
    const req = createRequire(import.meta.url);
    const mod = req("@deepseek-ai/dsh-tools");
    if (typeof mod?.defineTool === "function") {
      return { defineTool: mod.defineTool, importError: null };
    }
    return { defineTool: null, importError: "@deepseek-ai/dsh-tools loaded but defineTool export missing" };
  } catch (err) {
    return { defineTool: null, importError: String(err?.message || err) };
  }
}

export async function apply(ctx) {
  let disposed = false;
  const isInactive = () =>
    disposed ||
    ctx.fiber?.uid === null ||
    ctx.fiber?.state === 4 ||
    ctx.fiber?.state === 5;

  ctx.effect(() => () => {
    disposed = true;
  }, "dsh-workbuddy-dispatcher: wrapper lifecycle");

  let createDshPlugin = null;
  try {
    const repoMod = await import(${JSON.stringify(repoEntryUrl)});
    if (typeof repoMod?.createDshPlugin === "function") {
      createDshPlugin = repoMod.createDshPlugin;
    }
  } catch (err) {
    ctx.logger?.warn?.(\`dsh-workbuddy-dispatcher: repo entry unavailable (\${err?.message || err}); plugin disabled safely.\`);
    return;
  }
  if (isInactive() || !createDshPlugin) return;

  let { defineTool, importError } = tryLoadDefineToolSync();
  if (!defineTool) {
    try {
      const mod = await import("@deepseek-ai/dsh-tools");
      if (typeof mod?.defineTool === "function") {
        defineTool = mod.defineTool;
        importError = null;
      }
    } catch (err) {
      importError = String(err?.message || err);
    }
  }
  if (isInactive()) return;

  try {
    const plugin = createDshPlugin({ defineTool, importError });
    plugin.apply(ctx);
  } catch (err) {
    if (!isInactive()) {
      ctx.logger?.warn?.(\`dsh-workbuddy-dispatcher: plugin apply failed (\${err?.message || err})\`);
    }
  }
}
`;

function writePackageDir(destDir) {
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  try {
    const st = fs.lstatSync(destDir);
    if (st) fs.rmSync(destDir, { recursive: true, force: true });
  } catch {}
  fs.mkdirSync(destDir, { recursive: true });
  for (const file of ["package.json", "cordis.patch.yml", "client.js"]) {
    fs.copyFileSync(path.join(SRC_PLUGIN_DIR, file), path.join(destDir, file));
  }
  fs.writeFileSync(path.join(destDir, "index.mjs"), wrapperIndex, "utf8");
}

writePackageDir(stagingDir);
writePackageDir(linkPath);

// 2. Register bundle in profile package.json (relative file: path outside node_modules)
pkg.dsh = pkg.dsh && typeof pkg.dsh === "object" ? pkg.dsh : {};
pkg.dsh.profile = pkg.dsh.profile && typeof pkg.dsh.profile === "object" ? pkg.dsh.profile : {};
pkg.dsh.profile.bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : [];
if (!pkg.dsh.profile.bundles.includes(PKG_NAME)) {
  pkg.dsh.profile.bundles.push(PKG_NAME);
}
pkg.dependencies = pkg.dependencies && typeof pkg.dependencies === "object" ? pkg.dependencies : {};
pkg.dependencies[PKG_NAME] = `file:.local-plugins/${PKG_NAME}`;

fs.writeFileSync(pkgJsonPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");
syncPnpmLockfile(profileDir, dshHome);

console.log(`[ok] Installed native DSH plugin "${PKG_NAME}" into profile "${profile}"`);
console.log(`     - Staging: ${stagingDir}`);
console.log(`     - Runtime: ${linkPath}`);
console.log(`     - Target:  ${SRC_PLUGIN_DIR}`);
console.log(`     - Profile: ${pkgJsonPath}`);
console.log("     - Restart DeepSeek Harness to load the right-sidebar 'WorkBuddy 控制台' tab and native tools!");

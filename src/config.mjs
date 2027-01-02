import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { loadConsoleConfig } from "./console-config.mjs";

const execFileP = promisify(execFile);
const IS_WIN = process.platform === "win32";
const IS_MAC = process.platform === "darwin";

const DESKTOP_EXE_CACHE_MISS_MS = 60_000;
const STANDALONE_CLI_CACHE_MS = 60_000;
const desktopExeCache = new Map();
const desktopRegistryInFlight = new Map();
let standaloneCliCache = { value: undefined, at: 0 };

export const DEFAULT_TIERS = {
  cn: {
    free: "hy4.1-flash",
    flagship: "kimi-k3-1"
  },
  ai: {
    free: "deepseek-v4.1-flash",
    flagship: "gpt-6-astra"
  }
};

function clampInt(raw, fallback, min, max) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function firstExisting(candidates) {
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

/**
 * Async Windows Uninstall registry lookup (never blocks the MCP event loop).
 */
async function findWindowsDesktopExeFromRegistryAsync(edition = "cn") {
  if (!IS_WIN) return null;
  const psScript = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$roots = @(
  'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
  'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
  'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
)
$items = Get-ItemProperty $roots -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match 'WorkBuddy' }
foreach ($it in $items) {
  $name = [string]$it.DisplayName
  $isAi = $name -match 'WorkBuddy\\s*AI'
  if (('${edition}' -eq 'ai' -and -not $isAi) -or ('${edition}' -ne 'ai' -and $isAi)) { continue }
  if ($it.DisplayIcon) {
    $p = ([string]$it.DisplayIcon).Split(',')[0].Trim('"').Trim()
    if ($p -and (Test-Path -LiteralPath $p)) { Write-Output $p; exit 0 }
  }
  if ($it.InstallLocation) {
    $exeName = if ($isAi) { 'WorkBuddyAI.exe' } else { 'WorkBuddy.exe' }
    $p = Join-Path ([string]$it.InstallLocation).Trim('"') $exeName
    if (Test-Path -LiteralPath $p) { Write-Output $p; exit 0 }
  }
}
`;
  try {
    const encoded = Buffer.from(psScript, "utf16le").toString("base64");
    const { stdout } = await execFileP(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      { encoding: "utf8", windowsHide: true, timeout: 15000 }
    );
    const out = String(stdout || "").trim();
    if (out && fs.existsSync(out)) return out;
  } catch {}
  return null;
}

function scheduleRegistryExeRefresh(cacheKey) {
  if (!IS_WIN) return Promise.resolve(null);
  if (desktopRegistryInFlight.has(cacheKey)) {
    return desktopRegistryInFlight.get(cacheKey);
  }
  const p = findWindowsDesktopExeFromRegistryAsync(cacheKey)
    .then((found) => {
      desktopExeCache.set(cacheKey, { path: found || null, at: Date.now() });
      return found || null;
    })
    .catch(() => {
      desktopExeCache.set(cacheKey, { path: null, at: Date.now() });
      return null;
    })
    .finally(() => {
      if (desktopRegistryInFlight.get(cacheKey) === p) {
        desktopRegistryInFlight.delete(cacheKey);
      }
    });
  desktopRegistryInFlight.set(cacheKey, p);
  return p;
}

/**
 * Non-blocking startup warmup for custom-path Windows installations.
 */
export function warmupDesktopExeCache(env = process.env) {
  if (!IS_WIN) return Promise.resolve();
  let edition = "cn";
  try {
    const cfg = loadConsoleConfig(env);
    if (cfg?.workerEdition === "ai") edition = "ai";
  } catch {}
  resolveDesktopWorkBuddyExe(edition, env);
  return desktopRegistryInFlight.get(edition) || Promise.resolve();
}

export async function resolveDesktopWorkBuddyExeAsync(edition = "cn", env = process.env) {
  const syncFound = resolveDesktopWorkBuddyExe(edition, env);
  if (syncFound) return syncFound;
  if (!IS_WIN) return null;
  const cacheKey = edition === "ai" ? "ai" : "cn";
  return await scheduleRegistryExeRefresh(cacheKey);
}

/**
 * Auto-detect Desktop WorkBuddy executable (zero hardcoded personal paths, zero hot-path sync PS).
 * Priority:
 * 1. Explicit `WORKBUDDY_EXE_PATH` env var
 * 2. Cached valid hit (no TTL expiry — validated via instant fs.existsSync)
 * 3. Standard OS default install locations
 * 4. Background async Windows Uninstall registry scan for custom install directories
 */
export function resolveDesktopWorkBuddyExe(edition = "cn", env = process.env) {
  if (env.WORKBUDDY_EXE_PATH) {
    const explicit = path.resolve(env.WORKBUDDY_EXE_PATH);
    if (fs.existsSync(explicit)) return explicit;
  }

  const cacheKey = edition === "ai" ? "ai" : "cn";
  const now = Date.now();
  const cached = desktopExeCache.get(cacheKey);
  if (cached) {
    if (cached.path && fs.existsSync(cached.path)) {
      return cached.path;
    }
    if (!cached.path && now - cached.at < DESKTOP_EXE_CACHE_MISS_MS) {
      return null;
    }
  }

  let found = null;
  if (IS_WIN) {
    const home = os.homedir();
    const localAppData = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const programFiles = env.ProgramFiles || "C:\\Program Files";
    const programFilesX86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";

    const cnCandidates = [
      path.join(localAppData, "Programs", "WorkBuddy", "WorkBuddy.exe"),
      path.join(programFiles, "WorkBuddy", "WorkBuddy.exe"),
      path.join(programFilesX86, "WorkBuddy", "WorkBuddy.exe"),
      path.join(home, "WorkBuddy", "WorkBuddy.exe")
    ];
    const aiCandidates = [
      path.join(localAppData, "Programs", "WorkBuddyAI", "WorkBuddyAI.exe"),
      path.join(localAppData, "Programs", "WorkBuddy AI", "WorkBuddyAI.exe"),
      path.join(programFiles, "WorkBuddyAI", "WorkBuddyAI.exe"),
      path.join(programFiles, "WorkBuddy AI", "WorkBuddyAI.exe")
    ];
    const ordered = cacheKey === "ai" ? aiCandidates : cnCandidates;
    found = firstExisting(ordered);
    if (!found) {
      // Cache negative result briefly and trigger deduplicated async registry scan in background
      desktopExeCache.set(cacheKey, { path: null, at: now });
      scheduleRegistryExeRefresh(cacheKey);
      return null;
    }
  } else if (IS_MAC) {
    const home = os.homedir();
    const cnCandidates = [
      "/Applications/WorkBuddy.app/Contents/MacOS/WorkBuddy",
      path.join(home, "Applications", "WorkBuddy.app", "Contents", "MacOS", "WorkBuddy")
    ];
    const aiCandidates = [
      "/Applications/WorkBuddy AI.app/Contents/MacOS/WorkBuddy AI",
      path.join(home, "Applications", "WorkBuddy AI.app", "Contents", "MacOS", "WorkBuddy AI")
    ];
    const ordered = cacheKey === "ai" ? aiCandidates : cnCandidates;
    found = firstExisting(ordered);
  }

  desktopExeCache.set(cacheKey, { path: found || null, at: now });
  return found || null;
}

/**
 * Resolve global standalone `@tencent-ai/codebuddy-code` (`codebuddy`) CLI.
 * On Windows, unwraps the npm `.cmd` shim to spawn `node.exe <entry>` directly
 * (shell: false), avoiding cmd.exe quote-splitting and 8191-char command limits.
 */
function resolveStandaloneCodeBuddy(env = process.env) {
  const now = Date.now();
  if (standaloneCliCache.value !== undefined && now - standaloneCliCache.at < STANDALONE_CLI_CACHE_MS) {
    return standaloneCliCache.value;
  }
  const cacheAndReturn = (val) => {
    standaloneCliCache = { value: val, at: Date.now() };
    return val;
  };
  if (IS_WIN) {
    const appData = env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    const npmEntry = path.join(appData, "npm", "node_modules", "@tencent-ai", "codebuddy-code", "bin", "codebuddy");
    if (fs.existsSync(npmEntry)) {
      return cacheAndReturn({
        backend: "standalone-codebuddy",
        cliPath: npmEntry,
        invocation: { exe: process.execPath, prefixArgs: [npmEntry], shell: false }
      });
    }
    try {
      const whereOut = execFileSync("where.exe", ["codebuddy"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 5000
      });
      const candidates = whereOut
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const cmdFile = candidates.find((p) => /\.cmd$/i.test(p)) || candidates[0];
      if (cmdFile && fs.existsSync(cmdFile)) {
        if (/\.cmd$/i.test(cmdFile)) {
          const cmdDir = path.dirname(cmdFile);
          const content = fs.readFileSync(cmdFile, "utf8");
          const m = content.match(/"%dp0%\\(node_modules\\[^"]+)"/i);
          if (m) {
            const entry = path.resolve(cmdDir, m[1]);
            if (fs.existsSync(entry)) {
              return cacheAndReturn({
                backend: "standalone-codebuddy",
                cliPath: entry,
                invocation: { exe: process.execPath, prefixArgs: [entry], shell: false }
              });
            }
          }
          return cacheAndReturn({
            backend: "standalone-codebuddy",
            cliPath: cmdFile,
            invocation: { exe: cmdFile, prefixArgs: [], shell: true }
          });
        }
        return cacheAndReturn({
          backend: "standalone-codebuddy",
          cliPath: cmdFile,
          invocation: { exe: cmdFile, prefixArgs: [], shell: false }
        });
      }
    } catch {}
    return cacheAndReturn(null);
  }

  try {
    const found = execFileSync("which", ["codebuddy"], {
      encoding: "utf8",
      timeout: 5000
    }).trim();
    if (found && fs.existsSync(found)) {
      return cacheAndReturn({
        backend: "standalone-codebuddy",
        cliPath: found,
        invocation: { exe: found, prefixArgs: [], shell: false }
      });
    }
  } catch {}
  return cacheAndReturn(null);
}

/**
 * Fallback: auto-detect WorkBuddy's bundled headless CLI (`codebuddy-lite-wb.mjs`).
 */
function resolveBundledWorkBuddy(edition, desktopExePath, env = process.env) {
  const home = os.homedir();
  const localAppData = env.LOCALAPPDATA || (IS_WIN ? path.join(home, "AppData", "Local") : "");
  const programFiles = env.ProgramFiles || (IS_WIN ? "C:\\Program Files" : "");
  const programFilesX86 = env["ProgramFiles(x86)"] || (IS_WIN ? "C:\\Program Files (x86)" : "");

  const subPathCli = path.join("resources", "app.asar.unpacked", "cli", "dist", "codebuddy-lite-wb.mjs");
  const subPathProd = path.join("resources", "app.asar.unpacked", "cli", "product.json");

  const roots = [];
  if (desktopExePath) {
    roots.push(IS_MAC ? path.resolve(path.dirname(desktopExePath), "..") : path.dirname(desktopExePath));
  }
  if (IS_WIN) {
    roots.push(
      path.join(localAppData, "Programs", "WorkBuddy"),
      path.join(programFiles, "WorkBuddy"),
      path.join(programFilesX86, "WorkBuddy"),
      path.join(home, "WorkBuddy"),
      path.join(localAppData, "Programs", "WorkBuddyAI"),
      path.join(programFiles, "WorkBuddyAI")
    );
  } else if (IS_MAC) {
    roots.push(
      "/Applications/WorkBuddy.app/Contents",
      path.join(home, "Applications", "WorkBuddy.app", "Contents")
    );
  } else {
    roots.push(path.join(home, ".local", "share", "WorkBuddy"), "/opt/WorkBuddy");
  }

  const cliPath = firstExisting(roots.map((r) => path.join(r, subPathCli)));
  if (!cliPath) return null;

  const explicitProd = env.WORKBUDDY_PRODUCT_CONFIG ? path.resolve(env.WORKBUDDY_PRODUCT_CONFIG) : null;
  let productConfigPath = explicitProd && fs.existsSync(explicitProd) ? explicitProd : null;
  if (!productConfigPath) {
    const siblingProd = path.resolve(path.dirname(cliPath), "..", "product.json");
    if (fs.existsSync(siblingProd)) productConfigPath = siblingProd;
  }
  if (!productConfigPath) {
    productConfigPath = firstExisting(roots.map((r) => path.join(r, subPathProd)));
  }

  return {
    backend: "workbuddy-bundled",
    cliPath,
    productConfigPath,
    invocation: { exe: process.execPath, prefixArgs: [cliPath], shell: false }
  };
}

/**
 * Resolve WorkBuddy dispatch backend (zero hardcoded user paths):
 * - Default (`WORKBUDDY_BACKEND=cdp`, or unset): Desktop WorkBuddy silent CDP channel
 *   (no CLI mutual-kick, no focus stealing, auto-launches WorkBuddy on CDP port if closed).
 * - Optional (`WORKBUDDY_BACKEND=cli`): Headless CLI (`WORKBUDDY_CLI_PATH` -> global `codebuddy` -> bundled sidecar).
 */
export function resolveWorkBuddyInstall(env = process.env) {
  const consoleCfg = loadConsoleConfig(env);
  const edition = consoleCfg.workerEdition === "ai" ? "ai" : "cn";
  const backendPref = String(consoleCfg.backend || "child").trim().toLowerCase();
  const cdpPort = clampInt(consoleCfg.cdpPort, 9222, 1024, 65535);
  const desktopExePath = resolveDesktopWorkBuddyExe(edition, env);

  const tierDefaults = DEFAULT_TIERS[edition] || DEFAULT_TIERS.cn;
  const common = {
    edition,
    brain: consoleCfg.brain,
    cdpPort,
    desktopExePath,
    defaultTier: consoleCfg.defaultTier,
    maxConcurrent: clampInt(env.WORKBUDDY_MAX_CONCURRENT ?? consoleCfg.maxConcurrent, consoleCfg.maxConcurrent, 1, 6),
    antiRecursion: Boolean(consoleCfg.antiRecursion || consoleCfg.brain === "workbuddy"),
    antiRecursionLocked: Boolean(consoleCfg.antiRecursionLocked),
    autoConfirmCredits: Boolean(consoleCfg.autoConfirmCredits),
    models: {
      free: String(env.WORKBUDDY_MODEL_FREE || tierDefaults.free).trim(),
      flagship: String(env.WORKBUDDY_MODEL_FLAGSHIP || tierDefaults.flagship).trim()
    },
    timeoutMs: clampInt(env.WORKBUDDY_TIMEOUT_MS, 180_000, 15_000, 600_000),
    maxRework: clampInt(env.WORKBUDDY_MAX_REWORK, 2, 0, 5),
    maxTurns: clampInt(env.WORKBUDDY_MAX_TURNS, 20, 1, 60)
  };

  if (backendPref === "child") {
    return {
      ...common,
      backend: "desktop-childsession",
      cliPath: null,
      productConfigPath: null,
      invocation: null
    };
  }

  if (backendPref === "fast") {
    return {
      ...common,
      backend: "desktop-fast",
      cliPath: null,
      productConfigPath: null,
      invocation: null
    };
  }

  if (backendPref !== "cli") {
    return {
      ...common,
      backend: "desktop-cdp",
      cliPath: null,
      productConfigPath: null,
      invocation: null
    };
  }

  let resolved = null;
  if (env.WORKBUDDY_CLI_PATH) {
    const explicit = path.resolve(env.WORKBUDDY_CLI_PATH);
    if (fs.existsSync(explicit)) {
      const isJs = /\.(?:m?js|cjs)$/i.test(explicit);
      const isCmd = IS_WIN && /\.cmd$/i.test(explicit);
      resolved = {
        backend: "custom-env",
        cliPath: explicit,
        productConfigPath: env.WORKBUDDY_PRODUCT_CONFIG ? path.resolve(env.WORKBUDDY_PRODUCT_CONFIG) : null,
        invocation: isJs
          ? { exe: process.execPath, prefixArgs: [explicit], shell: false }
          : { exe: explicit, prefixArgs: [], shell: isCmd }
      };
    }
  }
  if (!resolved) resolved = resolveStandaloneCodeBuddy(env);
  if (!resolved) resolved = resolveBundledWorkBuddy(edition, desktopExePath, env);

  const detectedEdition =
    resolved?.backend === "workbuddy-bundled" && /WorkBuddyAI|WorkBuddy AI/i.test(resolved.cliPath || "")
      ? "ai"
      : edition;

  return {
    ...common,
    edition: detectedEdition,
    backend: resolved?.backend || "not-found",
    cliPath: resolved?.cliPath || null,
    productConfigPath: resolved?.productConfigPath || null,
    invocation: resolved?.invocation || null
  };
}

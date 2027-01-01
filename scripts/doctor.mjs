#!/usr/bin/env node
/**
 * workbuddy-dispatcher — Read-only environment & readiness diagnostic (`npm run doctor`)
 * Checks Node.js / WebSocket, Windows edition, UI bundle, WorkBuddy client,
 * BgDesk & Windows Child Sessions status, and detected host integrations.
 * Strictly read-only: never modifies files, settings, or running processes.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { resolveDesktopWorkBuddyExeAsync, resolveWorkBuddyInstall } from "../src/config.mjs";
import { probeChildSessionStatus } from "../src/child-session-sender.mjs";

const execFileP = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const IS_WIN = process.platform === "win32";
const useColor = Boolean(process.stdout.isTTY);
const C = {
  reset: useColor ? "\x1b[0m" : "",
  bold: useColor ? "\x1b[1m" : "",
  dim: useColor ? "\x1b[2m" : "",
  green: useColor ? "\x1b[32m" : "",
  yellow: useColor ? "\x1b[33m" : "",
  red: useColor ? "\x1b[31m" : "",
  cyan: useColor ? "\x1b[36m" : ""
};

const ICON = {
  ok: `${C.green}[OK]${C.reset}`,
  warn: `${C.yellow}[WARN]${C.reset}`,
  fail: `${C.red}[FAIL]${C.reset}`,
  info: `${C.cyan}[INFO]${C.reset}`
};

let failCount = 0;
let warnCount = 0;

function logItem(level, title, detail, fix = "") {
  if (level === "fail") failCount++;
  if (level === "warn") warnCount++;
  console.log(`  ${ICON[level]} ${C.bold}${title}${C.reset}: ${detail}`);
  if (fix) {
    console.log(`         ${C.dim}-> Fix: ${fix}${C.reset}`);
  }
}

async function detectWindowsEdition() {
  if (!IS_WIN) {
    return { isWin: false, editionId: "", isHome: false, editionUnknown: false, label: `${process.platform} (${os.release()})`, supportsChildSession: false };
  }
  try {
    const { stdout } = await execFileP(
      "reg.exe",
      ["query", "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion", "/v", "EditionID"],
      { encoding: "utf8", windowsHide: true, timeout: 3000 }
    );
    const match = String(stdout || "").match(/EditionID\s+REG_SZ\s+(.+)/i);
    const editionId = match ? match[1].trim() : "";
    if (!editionId) {
      return { isWin: true, editionId: "", isHome: false, editionUnknown: true, label: `Windows (${os.release()})`, supportsChildSession: null };
    }
    const isHome = /^Core/i.test(editionId);
    const label = `Windows (${editionId}, ${os.release()})`;
    return { isWin: true, editionId, isHome, editionUnknown: false, label, supportsChildSession: !isHome };
  } catch {
    return { isWin: true, editionId: "", isHome: false, editionUnknown: true, label: `Windows (${os.release()})`, supportsChildSession: null };
  }
}

function checkHostIntegrations() {
  const home = os.homedir();
  const detected = [];
  if (fs.existsSync(path.join(home, ".gemini", "config", "plugins", "workbuddy-dispatcher", "plugin.json"))) {
    detected.push("Antigravity (plugin)");
  }
  const dshHome = process.env.DSH_HOME || path.join(home, ".dsh");
  const dshProfile = process.env.DSH_PROFILE || "desktop";
  if (
    fs.existsSync(path.join(dshHome, "profiles", dshProfile, ".local-plugins", "dsh-workbuddy-dispatcher")) ||
    fs.existsSync(path.join(dshHome, "profiles", dshProfile, "node_modules", "dsh-workbuddy-dispatcher"))
  ) {
    detected.push(`DeepSeek Harness (${dshProfile})`);
  }
  if (fs.existsSync(path.join(home, ".cursor", "skills", "delegate-workbuddy", "SKILL.md"))) {
    detected.push("Cursor (skill)");
  }
  if (fs.existsSync(path.join(home, ".codex", "skills", "delegate-workbuddy", "SKILL.md"))) {
    detected.push("Codex CLI (skill)");
  }
  if (fs.existsSync(path.join(home, ".claude", "skills", "delegate-workbuddy", "SKILL.md"))) {
    detected.push("Claude Code (skill)");
  }
  try {
    const wbMcp = path.join(home, ".workbuddy", "mcp.json");
    if (fs.existsSync(wbMcp) && fs.readFileSync(wbMcp, "utf8").includes("workbuddy-dispatcher")) {
      detected.push("WorkBuddy Self-Drive");
    }
  } catch {}
  return detected;
}

async function main() {
  const pkgPath = path.join(REPO_ROOT, "package.json");
  let version = "2.1.0";
  try {
    version = JSON.parse(fs.readFileSync(pkgPath, "utf8")).version || version;
  } catch {}

  console.log(`\n${C.bold}workbuddy-dispatcher v${version} — Environment Doctor${C.reset}\n`);

  // 1. Node.js & Native WebSocket
  const nodeVer = process.versions.node;
  const major = Number(nodeVer.split(".")[0]);
  const hasWs = typeof globalThis.WebSocket === "function";
  if (major < 20) {
    logItem("fail", "Node.js", `v${nodeVer} (requires >= 20.0.0)`, "Upgrade to Node.js 22.4+ or 24+");
  } else if (!hasWs) {
    logItem("warn", "Node.js", `v${nodeVer} (no native WebSocket; monitor falls back to polling)`, "Upgrade to Node.js 22.4+ for ~330ms WS dirty-frame streaming");
  } else {
    logItem("ok", "Node.js", `v${nodeVer} (native WebSocket enabled)`);
  }

  // 2. OS & Windows Edition
  const osInfo = await detectWindowsEdition();
  if (!osInfo.isWin) {
    logItem("warn", "Operating System", `${osInfo.label} (Windows Child Sessions unavailable; use cli/cdp backend)`);
  } else if (osInfo.editionUnknown) {
    logItem("info", "Operating System", `${osInfo.label} (EditionID unavailable; Child Sessions requires Windows Pro/Enterprise, Home auto-falls back to desktop-fast)`);
  } else if (osInfo.isHome) {
    logItem("warn", "Operating System", `${osInfo.label} (Windows Home does not support Child Sessions; auto-fallback to desktop-fast)`);
  } else {
    logItem("ok", "Operating System", `${osInfo.label} (Child Sessions supported)`);
  }

  // 3. Console UI Bundle
  const distHtml = path.join(REPO_ROOT, "dist", "console-app.html");
  if (fs.existsSync(distHtml)) {
    const kb = Math.round(fs.statSync(distHtml).size / 1024);
    logItem("ok", "Console UI Bundle", `dist/console-app.html ready (${kb} KB)`);
  } else {
    logItem("fail", "Console UI Bundle", "dist/console-app.html missing", "Run `npm run build:ui`");
  }

  // 4. WorkBuddy Desktop Client
  const [cnExe, aiExe] = await Promise.all([
    resolveDesktopWorkBuddyExeAsync("cn").catch(() => null),
    resolveDesktopWorkBuddyExeAsync("ai").catch(() => null)
  ]);
  if (cnExe || aiExe) {
    const found = [cnExe ? `CN (${path.basename(cnExe)})` : null, aiExe ? `AI (${path.basename(aiExe)})` : null].filter(Boolean);
    logItem("ok", "WorkBuddy Client", `Detected ${found.join(" + ")}`);
  } else {
    logItem("fail", "WorkBuddy Client", "Not found in default paths or Windows registry", "Install WorkBuddy desktop or set WORKBUDDY_EXE_PATH");
  }

  // 5. BgDesk & Child Session Readiness
  if (osInfo.isWin && !osInfo.isHome) {
    const cs = await probeChildSessionStatus(true);
    if (!cs.installed) {
      logItem(
        osInfo.editionUnknown ? "info" : "warn",
        "BgDesk Child Session",
        osInfo.editionUnknown
          ? "bgdesk.exe not installed (Pro/Enterprise can install BgDesk for zero-focus mode; Home auto-falls back to desktop-fast)"
          : "bgdesk.exe not installed (will fall back to desktop-fast)",
        "irm https://raw.githubusercontent.com/enwong93-sketch/background-computer-use/main/install.ps1 | iex"
      );
    } else if (!cs.childSessionsEnabled) {
      logItem(
        "warn",
        "BgDesk Child Session",
        "BgDesk installed, but Windows Child Sessions not enabled yet",
        "Run `bgdesk enable` once in an Administrator PowerShell"
      );
    } else if (!cs.ready) {
      logItem(
        "warn",
        "BgDesk Child Session",
        `Enabled, but host is currently offline (hostAlive=${cs.hostAlive}, agentReachable=${cs.agentReachable})`,
        "Run `bgdesk up` in a normal PowerShell (if Microsoft account hits 0x80004005, disable 'Only allow Windows Hello' in Windows Sign-in options and unlock once with password)"
      );
    } else {
      logItem("ok", "BgDesk Child Session", `Ready (state=${cs.state || "running"}, zero-focus mode active)`);
    }
  } else if (osInfo.isWin && osInfo.isHome) {
    logItem("info", "BgDesk Child Session", "Skipped on Windows Home (desktop-fast fallback active)");
  }

  // 6. Active Config & Host Integrations
  const cfg = resolveWorkBuddyInstall();
  logItem(
    "info",
    "Active Dispatcher Config",
    `backend=${cfg.backend}, edition=${cfg.edition}, tier=${cfg.defaultTier}, maxConcurrent=${cfg.maxConcurrent}`
  );

  const hosts = checkHostIntegrations();
  if (hosts.length > 0) {
    logItem("ok", "Host Integrations", hosts.join(", "));
  } else {
    logItem(
      "info",
      "Host Integrations",
      "No installed host plugin/skill detected yet",
      "Run `npm run install:plugin` (Antigravity), `npm run install:dsh` (DSH), or `npm run install:skill` (Cursor/Codex/Claude)"
    );
  }

  console.log("");
  if (failCount > 0) {
    console.log(`${C.red}${C.bold}Doctor finished with ${failCount} failure(s) and ${warnCount} warning(s).${C.reset}\n`);
    process.exitCode = 1;
  } else if (warnCount > 0) {
    console.log(`${C.yellow}${C.bold}Doctor finished with ${warnCount} warning(s) — usable, see suggestions above.${C.reset}\n`);
  } else {
    console.log(`${C.green}${C.bold}All checks passed! Ready to dispatch.${C.reset}\n`);
  }
}

main().catch((err) => {
  console.error(`${ICON.fail} Doctor crashed: ${err?.message || err}`);
  process.exitCode = 1;
});

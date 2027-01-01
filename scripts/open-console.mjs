#!/usr/bin/env node
/**
 * Standalone chromeless desktop console launcher (`npm run console`).
 * Lets pure WorkBuddy / Claude Code / Codex CLI users open the full
 * glassmorphic Control Console + LIVE offscreen viewport without needing
 * an IDE sidebar host or exposing `#k=` keys to any LLM.
 */

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { warmupDesktopExeCache } from "../src/config.mjs";
import { startDashboard } from "../src/dashboard.mjs";
import { closeChildSessionStream } from "../src/child-session-sender.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const psLauncher = path.join(__dirname, "open-console-window.ps1");

warmupDesktopExeCache();

const dashboard = await startDashboard();
if (!dashboard?.enabled || !dashboard?.url) {
  console.error("[error] Console dashboard is disabled (check WB_DASHBOARD_PORT).");
  process.exit(1);
}

console.log(`[ok] WorkBuddy Control Console running on ${dashboard.baseUrl}`);
console.log("     Press Ctrl+C in this terminal to stop the standalone console server.");

function spawnDetachedSilently(cmd, args) {
  try {
    const child = spawn(cmd, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true
    });
    child.on("error", (err) => {
      console.error(`[warn] Failed to launch browser window (${cmd}): ${err?.message || err}`);
    });
    child.unref();
  } catch (err) {
    console.error(`[warn] Failed to spawn launcher (${cmd}): ${err?.message || err}`);
  }
}

if (process.platform === "win32") {
  spawnDetachedSilently("powershell.exe", [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    psLauncher,
    "-Url",
    dashboard.url
  ]);
} else if (process.platform === "darwin") {
  spawnDetachedSilently("open", [dashboard.url]);
} else {
  spawnDetachedSilently("xdg-open", [dashboard.url]);
}

let shuttingDown = false;
function cleanup() {
  if (shuttingDown) return;
  shuttingDown = true;
  try { closeChildSessionStream(); } catch {}
  try { dashboard.close(); } catch {}
}
function shutdown() {
  cleanup();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("SIGBREAK", shutdown);
process.on("SIGHUP", shutdown);
process.on("exit", cleanup);
process.on("unhandledRejection", (err) => {
  console.error("[console] unhandledRejection:", err?.message || err);
});

#!/usr/bin/env node
/**
 * cdp-sender.mjs — Zero-dependency silent background controller for WorkBuddy Desktop via Electron CDP.
 * - Connects to http://127.0.0.1:<port>/json (default 9222, env: WORKBUDDY_CDP_PORT)
 * - Auto-launches Desktop WorkBuddy with --remote-debugging-port=<port> if not running
 * - Silently dismisses any Win32 blocking update modal without moving the mouse
 * - Uses CDP Input.insertText + DOM .click() so WorkBuddy works in background/minimized with zero focus stealing
 *
 * CLI usage:
 *   node src/cdp-sender.mjs --new-chat "你好"
 *   node src/cdp-sender.mjs "继续分析这个模块"
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolveDesktopWorkBuddyExe } from "./config.mjs";

const IS_WIN = process.platform === "win32";
const DEFAULT_CDP_PORT = Number(process.env.WORKBUDDY_CDP_PORT) || 9222;
const IGNITION_LOCK_DIR = path.join(os.homedir(), ".workbuddy-dispatcher");
const IGNITION_LOCK_FILE = path.join(IGNITION_LOCK_DIR, "ignition.lock");

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Cross-process atomic file lock for the short CDP "ignition window"
 * (click New Task -> insertText -> click Send -> confirm running / auto-click credit banner).
 * Enables staggered parallel fan-out from one or multiple Antigravity conversations
 * without ever colliding on WorkBuddy's single input box.
 */
async function acquireIgnitionLock({ waitMs = 60_000, staleMs = 45_000 } = {}) {
  fs.mkdirSync(IGNITION_LOCK_DIR, { recursive: true });
  const t0 = Date.now();
  const deadline = t0 + waitMs;

  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(IGNITION_LOCK_FILE, "wx");
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }), "utf8");
      } finally {
        fs.closeSync(fd);
      }
      let released = false;
      return {
        waitedMs: Date.now() - t0,
        release() {
          if (released) return;
          released = true;
          try { fs.unlinkSync(IGNITION_LOCK_FILE); } catch {}
        }
      };
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      // Reclaim stale lock left behind by a crashed process
      try {
        const st = fs.statSync(IGNITION_LOCK_FILE);
        if (Date.now() - st.mtimeMs > staleMs) {
          fs.unlinkSync(IGNITION_LOCK_FILE);
          continue;
        }
      } catch {}
      await sleep(350);
    }
  }

  throw new Error(`Timed out waiting ${Math.round(waitMs / 1000)}s for WorkBuddy CDP ignition lock`);
}

/**
 * Quick non-throwing probe of the local CDP endpoint.
 */
export async function probeCdpPort(port = DEFAULT_CDP_PORT, timeoutMs = 1500) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json`, {
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) return { ok: false, targets: [] };
    const targets = await res.json();
    const page =
      targets.find((t) => t.type === "page" && /WorkBuddy/i.test(t.title || "") && t.webSocketDebuggerUrl) ||
      targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
    return { ok: Boolean(page), page: page || null, targets };
  } catch {
    return { ok: false, targets: [] };
  }
}

/**
 * On Windows, silently close any blocking Win32 update dialog ("无法安装必要的更新")
 * using PostMessage(WM_CLOSE) without touching the mouse or stealing focus.
 */
export function dismissBlockingUpdateDialogWin32() {
  if (!IS_WIN) return false;
  const psScript = `
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class WbModalGuard {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
  public static int CloseUpdateModals() {
    int closed = 0;
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var sb = new StringBuilder(256);
      GetWindowText(h, sb, 256);
      string title = sb.ToString();
      if (title.Contains("无法安装必要的更新") || title.Contains("Unable to install required update")) {
        PostMessage(h, 0x0010, IntPtr.Zero, IntPtr.Zero);
        closed++;
      }
      return true;
    }, IntPtr.Zero);
    return closed;
  }
}
"@
[WbModalGuard]::CloseUpdateModals()
`;
  try {
    const out = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", psScript],
      { encoding: "utf8", windowsHide: true, timeout: 5000 }
    ).trim();
    return Number(out) > 0;
  } catch {
    return false;
  }
}

function isWorkBuddyRunningWin32(exePath) {
  if (!IS_WIN) return false;
  const base = exePath ? path.basename(exePath, path.extname(exePath)) : "WorkBuddy";
  // Match both legacy `WorkBuddy` and updated multi-process `WorkBuddy-app`
  const pattern = /WorkBuddyAI/i.test(base) ? "WorkBuddyAI*" : "WorkBuddy*";
  try {
    const out = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `(Get-Process -Name '${pattern}' -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -notmatch 'WorkBuddyAI' -or '${pattern}' -eq 'WorkBuddyAI*' } | Measure-Object).Count`
      ],
      { encoding: "utf8", windowsHide: true, timeout: 4000 }
    ).trim();
    return Number(out) > 0;
  } catch {
    return false;
  }
}

function stopWorkBuddyWin32(exePath) {
  if (!IS_WIN) return;
  const base = exePath ? path.basename(exePath, path.extname(exePath)) : "WorkBuddy";
  const isAi = /WorkBuddyAI/i.test(base);
  const pattern = isAi ? "WorkBuddyAI*" : "WorkBuddy*";
  const psStop = `
$procs = Get-Process -Name '${pattern}' -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -notmatch 'WorkBuddyAI' -or '${pattern}' -eq 'WorkBuddyAI*' }
foreach ($p in $procs) { try { $p.CloseMainWindow() | Out-Null } catch {} }
Start-Sleep -Milliseconds 1800
$left = Get-Process -Name '${pattern}' -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -notmatch 'WorkBuddyAI' -or '${pattern}' -eq 'WorkBuddyAI*' }
foreach ($p in $left) { try { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } catch {} }
`;
  try {
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psStop], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 10_000
    });
  } catch {}
}

/**
 * User-triggered one-click CDP recovery (e.g. after WorkBuddy auto-updates and restarts without 9222).
 * - If CDP is already reachable, returns immediately.
 * - If WorkBuddy is running without CDP, gracefully restarts it with --remote-debugging-port=<port>.
 * - If WorkBuddy is not running, launches it directly with --remote-debugging-port=<port>.
 */
export async function reconnectWorkBuddyCdp({ port = DEFAULT_CDP_PORT, exePath = null, edition = "cn", waitMs = 18_000 } = {}) {
  const pre = await probeCdpPort(port, 1200);
  if (pre.ok) {
    return { ok: true, alreadyOnline: true, port };
  }

  const resolvedExe = exePath || resolveDesktopWorkBuddyExe(edition);
  if (!resolvedExe || !fs.existsSync(resolvedExe)) {
    throw new Error("未找到 WorkBuddy 可执行文件，无法重启连接 CDP");
  }

  let restarted = false;
  if (IS_WIN && isWorkBuddyRunningWin32(resolvedExe)) {
    stopWorkBuddyWin32(resolvedExe);
    restarted = true;
    await sleep(600);
  }

  launchWorkBuddyDetached(resolvedExe, port);

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await sleep(600);
    const probe = await probeCdpPort(port, 1200);
    if (probe.ok) {
      return { ok: true, restarted, port, exePath: resolvedExe };
    }
  }

  throw new Error(`WorkBuddy 已重启，但等待 CDP ${port} 就绪超时 (${Math.round(waitMs / 1000)}s)`);
}

function launchWorkBuddyDetached(exePath, port) {
  if (IS_WIN) {
    // Use WMI Win32_Process.Create so the child survives parent shell exit cleanly
    const escaped = exePath.replace(/'/g, "''");
    const psCmd = `$cmd = '"' + '${escaped}' + '" --remote-debugging-port=${port}'; $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd }; Write-Output $r.ReturnValue`;
    const out = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", psCmd],
      { encoding: "utf8", windowsHide: true, timeout: 6000 }
    ).trim();
    if (out !== "0") {
      throw new Error(`Win32_Process.Create returned code ${out}`);
    }
    return;
  }

  const child = spawn(exePath, [`--remote-debugging-port=${port}`], {
    detached: true,
    stdio: "ignore"
  });
  child.unref();
}

/**
 * Ensure WorkBuddy Desktop is reachable over CDP on 127.0.0.1:<port>.
 * - If already reachable, returns immediately.
 * - If blocked by a startup update modal, silently closes it and re-probes.
 * - If not running, auto-launches Desktop WorkBuddy detached with --remote-debugging-port=<port>.
 */
export async function ensureWorkBuddyCdpReady({
  port = DEFAULT_CDP_PORT,
  exePath = null,
  launchTimeoutMs = 20_000
} = {}) {
  const first = await probeCdpPort(port, 1500);
  if (first.ok) {
    return { ok: true, launched: false, modalDismissed: false, page: first.page };
  }

  // Maybe a startup modal is currently blocking the Electron main thread
  let modalDismissed = false;
  if (IS_WIN && dismissBlockingUpdateDialogWin32()) {
    modalDismissed = true;
    await sleep(800);
    const afterModal = await probeCdpPort(port, 2000);
    if (afterModal.ok) {
      return { ok: true, launched: false, modalDismissed, page: afterModal.page };
    }
  }

  const resolvedExe = exePath || resolveDesktopWorkBuddyExe();
  if (!resolvedExe || !fs.existsSync(resolvedExe)) {
    throw new Error(
      `WorkBuddy CDP port ${port} is not reachable and Desktop executable could not be auto-detected. Set WORKBUDDY_EXE_PATH or launch WorkBuddy with --remote-debugging-port=${port}.`
    );
  }

  if (IS_WIN && isWorkBuddyRunningWin32(resolvedExe)) {
    if (process.env.WORKBUDDY_CDP_AUTO_RESTART === "1") {
      const procName = path.basename(resolvedExe, path.extname(resolvedExe));
      try {
        execFileSync(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-Command", `Get-Process -Name '${procName}' -ErrorAction SilentlyContinue | Stop-Process -Force`],
          { windowsHide: true, timeout: 5000 }
        );
      } catch {}
      await sleep(1500);
    } else {
      throw new Error(
        `WorkBuddy Desktop is running without --remote-debugging-port=${port}. Please relaunch it using the CDP shortcut (or set WORKBUDDY_CDP_AUTO_RESTART=1).`
      );
    }
  }

  launchWorkBuddyDetached(resolvedExe, port);

  const deadline = Date.now() + launchTimeoutMs;
  while (Date.now() < deadline) {
    await sleep(900);
    const probe = await probeCdpPort(port, 1800);
    if (probe.ok) {
      // Give renderer a short moment to hydrate interactive controls
      await sleep(1200);
      return { ok: true, launched: true, modalDismissed, page: probe.page };
    }
    if (IS_WIN && dismissBlockingUpdateDialogWin32()) {
      modalDismissed = true;
    }
  }

  throw new Error(`Launched WorkBuddy (${resolvedExe}), but CDP port ${port} did not become ready within ${launchTimeoutMs}ms.`);
}

async function connectWorkBuddyCdp({ port = DEFAULT_CDP_PORT, exePath = null } = {}) {
  const ready = await ensureWorkBuddyCdpReady({ port, exePath });
  const page = ready.page;

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("CDP WebSocket connect timeout")), 5000);
    ws.onopen = () => { clearTimeout(timer); resolve(); };
    ws.onerror = (e) => { clearTimeout(timer); reject(new Error(`CDP WebSocket error: ${e?.message || "unknown"}`)); };
  });

  let reqId = 1;
  function send(method, params = {}, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const id = reqId++;
      const timer = setTimeout(() => {
        ws.removeEventListener("message", handler);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      const handler = (ev) => {
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.id === id) {
          clearTimeout(timer);
          ws.removeEventListener("message", handler);
          if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else resolve(msg.result);
        }
      };
      ws.addEventListener("message", handler);
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  return { ws, send, pageTitle: page.title, launched: ready.launched, modalDismissed: ready.modalDismissed };
}

/**
 * Wait for the WorkBuddy composer input box to exist in the DOM (useful right after auto-launch).
 */
async function waitForComposerReady(send, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await send("Runtime.evaluate", {
      expression: `Boolean(document.querySelector('div[role="textbox"][contenteditable="true"], [contenteditable="true"][role="textbox"], textarea'))`,
      returnByValue: true
    });
    if (res?.result?.value === true) return true;
    await sleep(400);
  }
  return false;
}

/**
 * Best-effort read of the currently selected model label in Desktop WorkBuddy's bottom bar.
 */
async function readActiveDesktopModel(send) {
  try {
    const res = await send("Runtime.evaluate", {
      expression: `(() => {
        const candidates = [...document.querySelectorAll('button, [role="button"], span')]
          .map(el => (el.textContent || '').trim())
          .filter(t => t.length > 2 && t.length < 40 && /(hy4|kimi|glm|qwen|deepseek|gpt|claude|gemini|deep-model)/i.test(t));
        return candidates[candidates.length - 1] || '';
      })()`,
      returnByValue: true
    });
    return String(res?.result?.value || "").trim();
  } catch {
    return "";
  }
}

/**
 * Silently send a prompt to WorkBuddy Desktop via CDP without stealing focus or touching the mouse.
 */
export async function sendPromptViaCdp({
  prompt,
  newChat = false,
  port = DEFAULT_CDP_PORT,
  exePath = null,
  autoConfirmCredits = undefined
}) {
  const text = String(prompt || "").trim();
  if (!text) throw new Error("prompt is required");

  const t0 = Date.now();
  const lock = await acquireIgnitionLock();
  let ws = null;

  try {
    const conn = await connectWorkBuddyCdp({ port, exePath });
    ws = conn.ws;
    const { send, launched, modalDismissed } = conn;
    // If a settings overlay modal is covering the composer, silently dismiss it first
    const readyFirst = await waitForComposerReady(send, 1200);
    if (!readyFirst) {
      await send("Runtime.evaluate", {
        expression: `(() => {
          const btn = document.querySelector('button.settings-window-close, button[class*="settings-window-close"]');
          if (btn) { btn.click(); return true; }
          return false;
        })()`,
        returnByValue: true
      }).catch(() => {});
      await sleep(500);
    }

    const ready = readyFirst || (await waitForComposerReady(send, launched ? 15_000 : 5_000));
    if (!ready) {
      throw new Error("WorkBuddy composer input box did not become ready in time");
    }

    // 1. Optional: click "新建任务" tab
    if (newChat) {
      const ncRes = await send("Runtime.evaluate", {
        expression: `(() => {
          const btn = [...document.querySelectorAll('button[role="tab"], button, [role="tab"]')]
            .find(el => /^新建任务$|^新对话$|^New Task$/i.test((el.textContent || '').trim()));
          if (!btn) return { ok: false, reason: 'new_chat_button_not_found' };
          btn.click();
          return { ok: true };
        })()`,
        returnByValue: true
      });
      if (!ncRes?.result?.value?.ok) {
        throw new Error(`Failed to click New Task: ${ncRes?.result?.value?.reason || "unknown"}`);
      }
      await sleep(400);
    }

    const activeModel = await readActiveDesktopModel(send);

    // 2. Focus the rich-text editor box & clear existing draft if any
    const focusRes = await send("Runtime.evaluate", {
      expression: `(() => {
        const box = document.querySelector('div[role="textbox"][contenteditable="true"], [contenteditable="true"][role="textbox"], textarea');
        if (!box) return { ok: false, reason: 'input_box_not_found' };
        box.focus();
        if (box.tagName === 'TEXTAREA') {
          box.value = '';
        } else {
          const sel = window.getSelection();
          const range = document.createRange();
          range.selectNodeContents(box);
          sel.removeAllRanges();
          sel.addRange(range);
        }
        return { ok: true, tag: box.tagName };
      })()`,
      returnByValue: true
    });
    if (!focusRes?.result?.value?.ok) {
      throw new Error(`Failed to focus input box: ${focusRes?.result?.value?.reason || "unknown"}`);
    }

    // 3. Inject text natively via CDP Input.insertText (works in background/minimized windows)
    await send("Input.insertText", { text });

    // 4. Wait briefly for React state to enable the Send button, then click it
    let sent = false;
    for (let i = 0; i < 15; i++) {
      await sleep(120);
      const clickRes = await send("Runtime.evaluate", {
        expression: `(() => {
          const btn = document.querySelector('button[aria-label="发送"], button[aria-label="Send"]');
          if (!btn) return { status: 'no_btn' };
          const disabled = btn.disabled || btn.getAttribute('aria-disabled') === 'true' || btn.className.includes('disabled');
          if (disabled) return { status: 'disabled' };
          btn.click();
          return { status: 'clicked' };
        })()`,
        returnByValue: true
      });
      const st = clickRes?.result?.value?.status;
      if (st === "clicked") {
        sent = true;
        break;
      }
    }

    if (!sent) {
      await send("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13
      });
      await send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13
      });
      sent = true;
    }

    // 5. Post-send ignition confirmation & auto-confirm "消耗积分使用该模型" banner (zero focus stealing).
    // Holds the cross-process ignition lock ONLY until the task is confirmed running (isBusy === true)
    // and any immediate free-tier rate-limit banner has been resolved, then releases immediately so
    // staggered parallel tasks can ignite cleanly without ever colliding on the input box.
    let creditConfirmed = false;
    let creditConfirmMs = null;
    let ignitionConfirmed = false;
    const autoConfirm =
      autoConfirmCredits !== undefined
        ? Boolean(autoConfirmCredits)
        : process.env.WORKBUDDY_AUTO_CONFIRM_CREDITS !== "0";
    const watchStart = Date.now();

    for (let i = 0; i < 12; i++) {
      await sleep(1200);
      const stRes = await send("Runtime.evaluate", {
        expression: `(() => {
          const isVisible = (el) => {
            if (!el) return false;
            const s = window.getComputedStyle(el);
            if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const buttons = [...document.querySelectorAll('button, [role="button"]')].filter(isVisible);
          let clickedCredit = false;
          if (${autoConfirm ? "true" : "false"}) {
            const creditBtn = buttons.find(el => /消耗积分使用该模型/.test((el.textContent || '').trim()));
            if (creditBtn) {
              creditBtn.click();
              clickedCredit = true;
            }
          }
          const stopBtn = buttons.find((b) => {
            const aria = (b.getAttribute('aria-label') || '').trim();
            const title = (b.getAttribute('title') || '').trim();
            const txt = (b.textContent || '').trim();
            return /^(停止|停止生成|中止|中断|Stop|Cancel)/i.test(aria) ||
                   /^(停止|停止生成|中止|中断|Stop|Cancel)/i.test(title) ||
                   /^(停止|停止生成|Stop)$/i.test(txt);
          });
          const bodyTxt = (document.body?.innerText || '').slice(-1200);
          const hasProgress = /深度思考|已处理|预计消耗|正在调用|查看文件|已读取/.test(bodyTxt);
          return { clickedCredit, isBusy: Boolean(stopBtn), hasProgress };
        })()`,
        returnByValue: true
      }).catch(() => null);

      const val = stRes?.result?.value || {};
      if (val.clickedCredit) {
        creditConfirmed = true;
        creditConfirmMs = Date.now() - watchStart;
        // Wait one more cycle to confirm WorkBuddy resumed into busy state after clicking
        continue;
      }
      if (val.isBusy) {
        ignitionConfirmed = true;
        // Only release early once real model progress started, credit banner was confirmed,
        // or >= 9s passed without a delayed 429 rate-limit banner popping up
        if (creditConfirmed || val.hasProgress || Date.now() - watchStart >= 9000) {
          break;
        }
      }
    }

    return {
      ok: true,
      port,
      newChat,
      sent,
      launched,
      modalDismissed,
      ignitionWaitedMs: lock.waitedMs,
      ignitionConfirmed,
      creditConfirmed,
      creditConfirmMs,
      activeModel: activeModel || null,
      elapsedMs: Date.now() - t0
    };
  } finally {
    try { if (ws) ws.close(); } catch {}
    lock.release();
  }
}

/**
 * 100% silent, read-only live inspection of Desktop WorkBuddy via CDP.
 * Never steals focus, never launches or restarts WorkBuddy, never clicks anything.
 */
export async function inspectWorkBuddyViaCdp({
  port = DEFAULT_CDP_PORT,
  maxChars = 1600,
  timeoutMs = 2500
} = {}) {
  const probe = await probeCdpPort(port, Math.min(timeoutMs, 1500));
  if (!probe.ok || !probe.page?.webSocketDebuggerUrl) {
    return {
      ok: false,
      reachable: false,
      port,
      reason: "cdp_not_reachable"
    };
  }

  const ws = new WebSocket(probe.page.webSocketDebuggerUrl);
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP WebSocket connect timeout")), timeoutMs);
      ws.onopen = () => { clearTimeout(timer); resolve(); };
      ws.onerror = (e) => { clearTimeout(timer); reject(new Error(`CDP WebSocket error: ${e?.message || "unknown"}`)); };
    });

    let reqId = 1;
    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = reqId++;
        const timer = setTimeout(() => {
          ws.removeEventListener("message", handler);
          reject(new Error(`CDP ${method} timed out`));
        }, timeoutMs);
        const handler = (ev) => {
          let msg;
          try { msg = JSON.parse(ev.data); } catch { return; }
          if (msg.id === id) {
            clearTimeout(timer);
            ws.removeEventListener("message", handler);
            if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
            else resolve(msg.result);
          }
        };
        ws.addEventListener("message", handler);
        ws.send(JSON.stringify({ id, method, params }));
      });

    const activeModel = await readActiveDesktopModel(send);
    const evalRes = await send("Runtime.evaluate", {
      expression: `(() => {
        const isVisible = (el) => {
          if (!el) return false;
          const s = window.getComputedStyle(el);
          if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };

        const buttons = [...document.querySelectorAll('button, [role="button"]')].filter(isVisible);
        const stopBtn = buttons.find((b) => {
          const aria = (b.getAttribute('aria-label') || '').trim();
          const title = (b.getAttribute('title') || '').trim();
          const txt = (b.textContent || '').trim();
          return /^(停止|停止生成|中止|中断|Stop|Cancel)/i.test(aria) ||
                 /^(停止|停止生成|中止|中断|Stop|Cancel)/i.test(title) ||
                 /^(停止|停止生成|Stop)$/i.test(txt);
        });

        const sendBtn = buttons.find((b) => {
          const aria = (b.getAttribute('aria-label') || '').trim();
          return /^(发送|Send)$/i.test(aria);
        });

        const hasComposer = Boolean(
          document.querySelector('div[role="textbox"][contenteditable="true"], [contenteditable="true"][role="textbox"], textarea')
        );

        // Locate main chat transcript container (largest visible scrollable region or <main>)
        const candidates = [
          ...document.querySelectorAll('main, [class*="message"], [class*="chat"], [class*="conversation"], [class*="scroll"]')
        ].filter(isVisible);

        let bestText = '';
        for (const el of candidates) {
          const r = el.getBoundingClientRect();
          if (r.width < 320 || r.height < 200) continue;
          const t = (el.innerText || '').trim();
          if (t.length > bestText.length) bestText = t;
        }
        if (!bestText) {
          bestText = (document.body?.innerText || '').trim();
        }

        const tail = bestText.length > ${Number(maxChars) || 1600}
          ? bestText.slice(-${Number(maxChars) || 1600})
          : bestText;

        return {
          title: document.title || '',
          isBusy: Boolean(stopBtn),
          stopLabel: stopBtn ? ((stopBtn.getAttribute('aria-label') || stopBtn.getAttribute('title') || stopBtn.textContent || '').trim()) : null,
          hasSendButton: Boolean(sendBtn),
          hasComposer,
          textLength: bestText.length,
          latestText: tail
        };
      })()`,
      returnByValue: true
    });

    const val = evalRes?.result?.value || {};
    return {
      ok: true,
      reachable: true,
      port,
      pageTitle: val.title || probe.page.title || "",
      activeModel: activeModel || null,
      isBusy: Boolean(val.isBusy),
      stopLabel: val.stopLabel || null,
      hasComposer: Boolean(val.hasComposer),
      textLength: Number(val.textLength) || 0,
      latestText: String(val.latestText || "")
    };
  } catch (err) {
    return {
      ok: false,
      reachable: true,
      port,
      error: err.message
    };
  } finally {
    try { ws.close(); } catch {}
  }
}

// CLI entrypoint
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const args = process.argv.slice(2);
  let newChat = false;
  let inspectOnly = false;
  let port = DEFAULT_CDP_PORT;
  const promptParts = [];

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--new-chat" || args[i] === "-n") {
      newChat = true;
    } else if (args[i] === "--inspect" || args[i] === "-i") {
      inspectOnly = true;
    } else if (args[i] === "--port" && args[i + 1]) {
      port = Number(args[++i]) || DEFAULT_CDP_PORT;
    } else {
      promptParts.push(args[i]);
    }
  }

  if (inspectOnly) {
    const info = await inspectWorkBuddyViaCdp({ port });
    console.log(JSON.stringify(info, null, 2));
    process.exit(info.ok ? 0 : 1);
  }

  const prompt = promptParts.join(" ").trim();
  if (!prompt) {
    console.error("Usage: node cdp-sender.mjs [--inspect] | [--new-chat] [--port 9222] <prompt>");
    process.exit(1);
  }

  try {
    const res = await sendPromptViaCdp({ prompt, newChat, port });
    console.log(JSON.stringify(res, null, 2));
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: err.message }, null, 2));
    process.exit(1);
  }
}

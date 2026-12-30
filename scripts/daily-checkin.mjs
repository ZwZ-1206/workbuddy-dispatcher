#!/usr/bin/env node
/**
 * WorkBuddy Daily 100-Credit Auto Check-in (Zero AI quota, zero hardcoded paths)
 * - Runs completely independently via Windows Task Scheduler (or manually via CLI).
 * - Attaches to existing WorkBuddy CDP port if running; otherwise launches minimized
 *   in background, claims the daily check-in slide inside Shadow DOM, and exits cleanly.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { resolveDesktopWorkBuddyExe } from "../src/config.mjs";
import { loadConsoleConfig } from "../src/console-config.mjs";

const DATA_DIR = path.join(os.homedir(), ".workbuddy-dispatcher");
const LOG_FILE = path.join(DATA_DIR, "checkin.log");
const STATE_FILE = path.join(DATA_DIR, "checkin-state.json");

const consoleCfg = loadConsoleConfig();
const CDP_PORT = Number(process.env.WORKBUDDY_CDP_PORT || consoleCfg.cdpPort || 9222);
const CDP_URL = `http://127.0.0.1:${CDP_PORT}/json`;
const FORCE = process.argv.includes("--force");
const DRY_RUN = process.argv.includes("--dry-run");

function localNowStr() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function todayStr() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function log(msg) {
  const line = `[${localNowStr()}] ${msg}`;
  console.log(line);
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, line + "\n", "utf8");
  } catch {}
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return {};
  }
}

function writeState(patch) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const prev = readState();
    fs.writeFileSync(STATE_FILE, JSON.stringify({ ...prev, ...patch }, null, 2), "utf8");
  } catch {}
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findLatestWorkBuddyExe() {
  const baseExe = resolveDesktopWorkBuddyExe("cn");
  if (baseExe) {
    const installDir = path.dirname(baseExe);
    const versionsDir = path.join(installDir, "versions");
    if (fs.existsSync(versionsDir)) {
      const dirs = fs
        .readdirSync(versionsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && /^\d+(?:\.\d+)*$/.test(d.name))
        .map((d) => d.name)
        .sort((a, b) => {
          const pa = a.split(".").map(Number);
          const pb = b.split(".").map(Number);
          for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
            const diff = (pb[i] || 0) - (pa[i] || 0);
            if (diff !== 0) return diff;
          }
          return 0;
        });
      for (const ver of dirs) {
        const candidate = path.join(versionsDir, ver, "WorkBuddy-app.exe");
        if (fs.existsSync(candidate)) return candidate;
      }
    }
    if (fs.existsSync(baseExe)) return baseExe;
  }
  throw new Error("未找到 WorkBuddy 可执行文件（可设置 WORKBUDDY_EXE_PATH 环境变量）");
}

function isWorkBuddyRunning() {
  if (process.platform !== "win32") return false;
  try {
    const out = execFileSync("tasklist", ["/FI", "IMAGENAME eq WorkBuddy*", "/NH"], {
      encoding: "utf8",
      windowsHide: true
    });
    return /workbuddy(?:-app)?\.exe/i.test(out);
  } catch {
    return false;
  }
}

async function fetchCdpPages() {
  try {
    const res = await fetch(CDP_URL, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function waitForMainPage(timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pages = await fetchCdpPages();
    if (Array.isArray(pages)) {
      const page = pages.find(
        (p) => p.type === "page" && (p.title === "WorkBuddy" || (p.url || "").includes("renderer/index.html"))
      );
      if (page?.webSocketDebuggerUrl) return page;
    }
    await sleep(1000);
  }
  return null;
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = reject;
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJs(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true
    });
    if (res?.exceptionDetails) {
      throw new Error(res.exceptionDetails.text || "Runtime.evaluate exception");
    }
    return res?.result?.value;
  }

  close() {
    try {
      this.ws?.close();
    } catch {}
  }
}

async function minimizeWorkBuddyViaCdp(cdp, targetId) {
  try {
    const win = await cdp.send("Browser.getWindowForTarget", targetId ? { targetId } : {});
    if (win?.windowId != null) {
      await cdp.send("Browser.setWindowBounds", {
        windowId: win.windowId,
        bounds: { windowState: "minimized" }
      });
      return true;
    }
  } catch {}
  return false;
}

function startEarlyMinimizeWatcher() {
  if (process.platform !== "win32") return;
  const psScript = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class WinApi {
  [DllImport("user32.dll")]
  public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
}
"@
$deadline = (Get-Date).AddSeconds(15)
while ((Get-Date) -lt $deadline) {
  $procs = Get-Process -Name "WorkBuddy*" -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }
  if ($procs) {
    foreach ($p in $procs) {
      [WinApi]::ShowWindow($p.MainWindowHandle, 6) | Out-Null
    }
    break
  }
  Start-Sleep -Milliseconds 150
}
`;
  try {
    const watcher = spawn(
      "powershell.exe",
      ["-NoProfile", "-WindowStyle", "Hidden", "-Command", psScript],
      { detached: true, stdio: "ignore", windowsHide: true }
    );
    watcher.unref();
  } catch {}
}

async function closeWorkBuddyGracefully(cdp) {
  try {
    if (cdp) {
      await cdp.evalJs("window.close()").catch(() => {});
    }
  } catch {}
  await sleep(2500);
  if (isWorkBuddyRunning()) {
    try {
      execFileSync("taskkill", ["/IM", "WorkBuddy-app.exe", "/T"], { windowsHide: true, stdio: "ignore" });
    } catch {}
    await sleep(2000);
  }
  if (isWorkBuddyRunning()) {
    try {
      execFileSync("taskkill", ["/F", "/IM", "WorkBuddy-app.exe", "/T"], { windowsHide: true, stdio: "ignore" });
    } catch {}
  }
}

function runOfflineOcrCheckinFallback() {
  if (process.platform !== "win32") return { status: "UNSUPPORTED_OS" };
  const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Runtime.WindowsRuntime

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
function Await-WinRT($op, $resultType) {
  $task = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($op))
  $task.Wait() | Out-Null
  return $task.Result
}

Add-Type @"
using System;
using System.Runtime.InteropServices;
public class CheckinOcrWin {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
  [DllImport("user32.dll")] public static extern bool SetLayeredWindowAttributes(IntPtr hwnd, uint crKey, byte bAlpha, uint dwFlags);
}
"@

$proc = Get-Process -Name 'WorkBuddy*' -ErrorAction SilentlyContinue |
  Where-Object { $_.ProcessName -notmatch 'WorkBuddyAI' -and $_.MainWindowHandle -ne 0 } |
  Select-Object -First 1
if (-not $proc) { '{"status":"NO_WINDOW"}'; exit 0 }
$hWb = $proc.MainWindowHandle
$wasIconic = [CheckinOcrWin]::IsIconic($hWb)
$origExRestore = [CheckinOcrWin]::GetWindowLong($hWb, -20)
$hadLayeredRestore = (($origExRestore -band 0x80000) -ne 0)
if ($wasIconic) {
  if (-not $hadLayeredRestore) { [CheckinOcrWin]::SetWindowLong($hWb, -20, ($origExRestore -bor 0x80000)) | Out-Null }
  [CheckinOcrWin]::SetLayeredWindowAttributes($hWb, 0, 0, 2) | Out-Null
  [CheckinOcrWin]::ShowWindow($hWb, 4) | Out-Null
  Start-Sleep -Milliseconds 450
}

try {
$rect = New-Object CheckinOcrWin+RECT
[CheckinOcrWin]::GetWindowRect($hWb, [ref]$rect) | Out-Null
$w = $rect.Right - $rect.Left
$h = $rect.Bottom - $rect.Top
if ($w -lt 400 -or $h -lt 400) { '{"status":"WINDOW_TOO_SMALL"}'; exit 0 }

[Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType=WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType=WindowsRuntime] | Out-Null
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()

function Scan-Card {
  $bmp = New-Object System.Drawing.Bitmap($w, $h)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $hdc = $g.GetHdc()
  [CheckinOcrWin]::PrintWindow($hWb, $hdc, 2) | Out-Null
  $g.ReleaseHdc($hdc); $g.Dispose()

  $cropW = [Math]::Min(290, [int]($w * 0.30))
  $cropH = [Math]::Min(180, [int]($h * 0.24))
  $cropY = [Math]::Max(0, $h - $cropH - 36)
  $crop = $bmp.Clone((New-Object System.Drawing.Rectangle(0, $cropY, $cropW, $cropH)), $bmp.PixelFormat)
  $bmp.Dispose()

  $tmp = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), "wb_chk_" + [Guid]::NewGuid().ToString("N") + ".png")
  $crop.Save($tmp, [System.Drawing.Imaging.ImageFormat]::Png); $crop.Dispose()
  try {
    $file = Await-WinRT ([Windows.Storage.StorageFile]::GetFileFromPathAsync($tmp)) ([Windows.Storage.StorageFile])
    $stream = Await-WinRT ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
    $dec = Await-WinRT ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $sb = Await-WinRT ($dec.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    $res = Await-WinRT ($engine.RecognizeAsync($sb)) ([Windows.Media.Ocr.OcrResult])
    $stream.Dispose()
    return @{ ocr = $res; cropY = $cropY }
  } finally {
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
  }
}

$scan = Scan-Card
$fullTxt = ($scan.ocr.Text -replace '\\s+', '')
$safeTxt = ($fullTxt.Substring(0, [Math]::Min(60, $fullTxt.Length))) -replace '["\\\\]', ''
if ($fullTxt -match '邀好友|去邀约|年末信|年度回顾|成长计划') {
  '{"status":"PROMO_CARD_VISIBLE","text":"' + $safeTxt + '"}'
  exit 0
}
if (($fullTxt -match '加油站|签到|100积分|每日') -and ($fullTxt -match '立即领取|立即取|去领取|领取')) {
  $btnLine = $scan.ocr.Lines | Where-Object { ($_.Text -replace '\\s+','') -match '立即领取|立即取|去领取|领取' } | Select-Object -Last 1
  if ($btnLine) {
    $minX = 999999; $minY = 999999; $maxX = 0; $maxY = 0
    foreach ($wd in $btnLine.Words) {
      $b = $wd.BoundingRect
      if ($b.X -lt $minX) { $minX = $b.X }
      if ($b.Y -lt $minY) { $minY = $b.Y }
      if (($b.X + $b.Width) -gt $maxX) { $maxX = $b.X + $b.Width }
      if (($b.Y + $b.Height) -gt $maxY) { $maxY = $b.Y + $b.Height }
    }
    $cx = [int]($rect.Left + ($minX + $maxX) / 2)
    $cy = [int]($rect.Top + $scan.cropY + ($minY + $maxY) / 2)
    if (${DRY_RUN ? "$true" : "$false"}) {
      '{"status":"DRY_RUN_OCR_FOUND","text":"' + $safeTxt + '"}'
      exit 0
    }
    $hPrev = [CheckinOcrWin]::GetForegroundWindow()
    $pt = New-Object CheckinOcrWin+POINT
    [CheckinOcrWin]::GetCursorPos([ref]$pt) | Out-Null
    $origEx = [CheckinOcrWin]::GetWindowLong($hWb, -20)
    $hadLayered = (($origEx -band 0x80000) -ne 0)
    if ($hPrev -ne $hWb) {
      if (-not $hadLayered) { [CheckinOcrWin]::SetWindowLong($hWb, -20, ($origEx -bor 0x80000)) | Out-Null }
      [CheckinOcrWin]::SetLayeredWindowAttributes($hWb, 0, 0, 2) | Out-Null
      [CheckinOcrWin]::SetForegroundWindow($hWb) | Out-Null
      Start-Sleep -Milliseconds 60
    }
    [CheckinOcrWin]::SetCursorPos($cx, $cy) | Out-Null
    [CheckinOcrWin]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
    [CheckinOcrWin]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 80
    [CheckinOcrWin]::SetCursorPos($pt.X, $pt.Y) | Out-Null
    if ($hPrev -ne $hWb) {
      if ($hPrev -ne [IntPtr]::Zero) { [CheckinOcrWin]::SetForegroundWindow($hPrev) | Out-Null }
      [CheckinOcrWin]::SetLayeredWindowAttributes($hWb, 0, 255, 2) | Out-Null
      if (-not $hadLayered) { [CheckinOcrWin]::SetWindowLong($hWb, -20, $origEx) | Out-Null }
    }
    '{"status":"CLAIMED_VIA_OCR","text":"' + $safeTxt + '"}'
    exit 0
  }
}
'{"status":"ALREADY_CLAIMED_OR_ABSENT","text":"' + $safeTxt + '"}'
} finally {
  if ($wasIconic) {
    [CheckinOcrWin]::ShowWindow($hWb, 6) | Out-Null
    [CheckinOcrWin]::SetLayeredWindowAttributes($hWb, 0, 255, 2) | Out-Null
    if (-not $hadLayeredRestore) { [CheckinOcrWin]::SetWindowLong($hWb, -20, $origExRestore) | Out-Null }
  }
}
`;
  try {
    const encoded = Buffer.from(psScript, "utf16le").toString("base64");
    const out = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      { encoding: "utf8", windowsHide: true, timeout: 15_000 }
    ).trim();
    const last = out.split(/\r?\n/).filter(Boolean).pop() || "{}";
    return JSON.parse(last);
  } catch (err) {
    return { status: "OCR_ERROR", message: err?.message || "failed" };
  }
}

async function main() {
  const today = todayStr();
  const state = readState();

  if (!FORCE && !DRY_RUN && state.lastSuccessDate === today) {
    log(`SKIP: 今日 (${today}) 已成功处理过每日签到（状态: ${state.lastStatus || "OK"}），跳过重复执行。`);
    return;
  }

  let launchedByScript = false;
  let cdp = null;

  try {
    let pages = await fetchCdpPages();
    let mainPage = Array.isArray(pages)
      ? pages.find((p) => p.type === "page" && (p.title === "WorkBuddy" || (p.url || "").includes("renderer/index.html")))
      : null;

    if (!mainPage) {
      if (isWorkBuddyRunning()) {
        log(`FALLBACK: WorkBuddy 已运行但未开 CDP ${CDP_PORT}（5.14.2+ 封禁），自动切换至后台 PrintWindow + Windows 离线 OCR 引擎...`);
        const ocrRes = runOfflineOcrCheckinFallback();
        log(`OCR_RESULT: ${JSON.stringify(ocrRes)}`);
        if (!DRY_RUN && ocrRes?.status === "CLAIMED_VIA_OCR") {
          writeState({
            lastSuccessDate: today,
            lastStatus: ocrRes.status,
            lastRunAt: localNowStr(),
            updatedAt: localNowStr()
          });
        } else if (!DRY_RUN) {
          writeState({ lastStatus: ocrRes?.status || "OCR_SKIP", lastRunAt: localNowStr() });
        }
        return;
      }
      const exePath = findLatestWorkBuddyExe();
      log(`LAUNCH: 正在后台启动 WorkBuddy (${exePath}) ...`);
      const child = spawn(exePath, [`--remote-debugging-port=${CDP_PORT}`], {
        detached: true,
        stdio: "ignore",
        windowsHide: false
      });
      child.unref();
      launchedByScript = true;
      startEarlyMinimizeWatcher();

      mainPage = await waitForMainPage(8000);
      if (!mainPage) {
        log(`FALLBACK: 启动后 8s 未检测到 CDP ${CDP_PORT}（5.14.2+ 封禁），等待界面渲染后切换后台离线 OCR 引擎...`);
        await sleep(3000);
        const ocrRes = runOfflineOcrCheckinFallback();
        log(`OCR_RESULT: ${JSON.stringify(ocrRes)}`);
        if (!DRY_RUN && ocrRes?.status === "CLAIMED_VIA_OCR") {
          writeState({
            lastSuccessDate: today,
            lastStatus: ocrRes.status,
            lastRunAt: localNowStr(),
            updatedAt: localNowStr()
          });
        } else if (!DRY_RUN) {
          writeState({ lastStatus: ocrRes?.status || "OCR_SKIP", lastRunAt: localNowStr() });
        }
        return;
      }
      log("LAUNCH: WorkBuddy 主页面已就绪，等待界面和轮播卡片渲染...");
    } else {
      log(`ATTACH: 复用已运行的 WorkBuddy (CDP ${CDP_PORT})，执行完毕后不会关闭窗口。`);
    }

    cdp = new CdpClient(mainPage.webSocketDebuggerUrl);
    await cdp.connect();

    if (launchedByScript) {
      const minimized = await minimizeWorkBuddyViaCdp(cdp, mainPage.id);
      if (minimized) {
        log("LAUNCH: 已通过 CDP 将自动启动的 WorkBuddy 窗口最小化到后台。");
      }
    }

    let readyInfo = null;
    const waitDeadline = Date.now() + 30000;
    while (Date.now() < waitDeadline) {
      readyInfo = await cdp.evalJs(`(() => {
        const userName = document.querySelector(".user-menu-trigger-name")?.textContent?.trim() || "";
        const slot = document.querySelector(".wb-slot--avatar-top-combo");
        const sr = slot?.shadowRoot;
        const h = sr?.querySelector("#h, .h")?.textContent?.trim() || "";
        const dotCount = sr ? sr.querySelectorAll(".dot").length : 0;
        return { userName, hasShadow: !!sr, h, dotCount };
      })()`);
      if (readyInfo?.hasShadow && (readyInfo.h || readyInfo.dotCount > 0)) {
        break;
      }
      await sleep(1000);
    }

    if (!readyInfo?.userName) {
      log("WARN: 未检测到已登录用户名 (.user-menu-trigger-name)，可能未登录或仍在加载。");
    }

    if (!readyInfo?.hasShadow) {
      throw new Error("未找到 .wb-slot--avatar-top-combo 的 Shadow DOM");
    }

    if (launchedByScript) {
      await sleep(3000);
    }

    const result = await cdp.evalJs(`(async () => {
      const DRY_RUN = ${JSON.stringify(DRY_RUN)};
      const slot = document.querySelector(".wb-slot--avatar-top-combo");
      const sr = slot?.shadowRoot;
      if (!sr) return { status: "ERROR", message: "no shadowRoot" };

      const readCurrent = (index, dotLabel) => {
        const h = sr.querySelector("#h, .h")?.textContent?.trim() || "";
        const d = sr.querySelector("#d, .d")?.textContent?.trim() || "";
        const go = sr.querySelector("#go, .go");
        const btnText = go?.textContent?.trim() || "";
        const trackId = go?.getAttribute("data-track-id") || "";
        const trackProps = go?.getAttribute("data-track-props") || "";
        const disabled = !!(go && (go.disabled || go.getAttribute("aria-disabled") === "true"));
        const tt = sr.querySelector("#tt, .tt")?.textContent?.trim() || "";
        return { index, dotLabel, h, d, btnText, trackId, trackProps, disabled, tt };
      };

      const isCheckinSlide = (s) => {
        const combined = (s.dotLabel + " " + s.h + " " + s.d + " " + s.trackId + " " + s.trackProps).toLowerCase();
        const isPromoExcluded = /邀好友|去邀约|写封年末信|年度回顾|成长计划|去写信|立即查看|立即前往/.test(s.h + " " + s.btnText);
        if (isPromoExcluded) return false;
        if (/checkin|check_in|daily_credit|sign_in|signin/.test(combined)) return true;
        if (/签到/.test(s.dotLabel + " " + s.h + " " + s.d + " " + s.btnText)) return true;
        if ((/每日|每天|今日/.test(s.h + " " + s.d) || /100/.test(s.h + " " + s.d)) && /积分/.test(s.h + " " + s.d) && /领/.test(s.btnText)) return true;
        return false;
      };

      const dots = [...sr.querySelectorAll(".dot")];
      const scanned = [];
      let matched = null;

      if (dots.length === 0) {
        const cur = readCurrent(0, "");
        scanned.push(cur);
        if (isCheckinSlide(cur)) matched = cur;
      } else {
        for (let i = 0; i < dots.length; i++) {
          dots[i].click();
          await new Promise(r => setTimeout(r, 380));
          const cur = readCurrent(i, dots[i].getAttribute("aria-label") || "");
          scanned.push(cur);
          if (isCheckinSlide(cur)) {
            matched = cur;
            break;
          }
        }
      }

      if (!matched) {
        return { status: "ALREADY_CLAIMED_OR_ABSENT", scanned };
      }

      if (matched.disabled || /已领|已签/.test(matched.btnText)) {
        return { status: "ALREADY_CLAIMED", matched, scanned };
      }

      if (DRY_RUN) {
        return { status: "DRY_RUN_FOUND", matched, scanned };
      }

      const goBtn = sr.querySelector("#go, .go");
      if (!goBtn) return { status: "ERROR", message: "matched slide has no #go button", matched };
      goBtn.click();

      let after = null;
      for (let t = 0; t < 16; t++) {
        await new Promise(r => setTimeout(r, 500));
        after = readCurrent(matched.index, matched.dotLabel);
        const toastEl = sr.querySelector("#tt, .tt");
        const toastVisible = toastEl ? getComputedStyle(toastEl).opacity !== "0" && getComputedStyle(toastEl).display !== "none" : false;
        if (toastVisible && /成功|已领/.test(after.tt)) {
          return { status: "CLAIMED", matched, after, toastVisible };
        }
        if (after.h !== matched.h || after.disabled || /已领|已签/.test(after.btnText)) {
          return { status: "CLAIMED", matched, after, toastVisible };
        }
      }

      return { status: "CLICKED_UNCONFIRMED", matched, after };
    })()`);

    log(`RESULT: ${JSON.stringify(result)}`);

    if (!DRY_RUN && (result?.status === "CLAIMED" || result?.status === "ALREADY_CLAIMED" || result?.status === "ALREADY_CLAIMED_OR_ABSENT")) {
      writeState({
        lastSuccessDate: today,
        lastStatus: result.status,
        lastRunAt: localNowStr(),
        updatedAt: localNowStr()
      });
    } else if (!DRY_RUN) {
      writeState({
        lastStatus: result?.status || "UNKNOWN",
        lastRunAt: localNowStr()
      });
    }
  } catch (err) {
    log(`ERROR: ${err?.stack || err}`);
    writeState({
      lastStatus: "ERROR",
      lastRunAt: localNowStr(),
      lastError: err?.message || String(err)
    });
    process.exitCode = 1;
  } finally {
    if (launchedByScript) {
      log("CLEANUP: 正在关闭本次自动启动的 WorkBuddy...");
      await closeWorkBuddyGracefully(cdp);
      log("CLEANUP: WorkBuddy 已关闭。");
    }
    cdp?.close();
  }
}

main();

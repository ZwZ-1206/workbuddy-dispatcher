#!/usr/bin/env node
/**
 * fast-sender.mjs — Phoenix Engine (v1.6.0)
 * Anti-update-proof, invisible Win32 fast-paste dispatcher for WorkBuddy Desktop (5.14.2+).
 *
 * Why this exists:
 * WorkBuddy Desktop 5.14.2 introduced `stripBlockedDebugLaunchArgs()` + Electron Fuses
 * that block `--remote-debugging-port`. This module uses 100% standard Windows APIs
 * without touching any WorkBuddy binaries or credentials:
 *   1. Cross-process atomic `ignition.lock` (staggered parallel fan-out)
 *   2. `GetLastInputInfo()` idle yield (never interrupts active typing)
 *   3. Lossless clipboard backup & restore (never clobbers user's clipboard)
 *   4. Transient `WS_EX_LAYERED` (alpha=0) invisible focus swap (~300ms) + instant focus restore
 *   5. Background `PrintWindow` + offline `Windows.Media.Ocr` banner check for `消耗积分使用该模型`
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { resolveDesktopWorkBuddyExe } from "./config.mjs";
import { acquireIgnitionLock } from "./child-session-sender.mjs";

const execFileP = promisify(execFile);
const IS_WIN = process.platform === "win32";
const FAST_PROBE_CACHE_MS = 10_000;
const fastProbeCache = new Map();
const fastProbeInFlight = new Map();

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Non-blocking, short-cached Windows process check for Desktop WorkBuddy (uses fast native tasklist.exe, ~40ms).
 */
export async function probeFastDesktopStatusAsync(edition = "cn", exePath = null) {
  const key = edition === "ai" ? "ai" : "cn";
  const resolved = exePath || resolveDesktopWorkBuddyExe(key);
  const now = Date.now();
  const cached = fastProbeCache.get(key);
  if (cached && now - cached.at < FAST_PROBE_CACHE_MS) {
    return { ...cached.val, exePath: resolved || cached.val.exePath || null };
  }
  if (fastProbeInFlight.has(key)) {
    return fastProbeInFlight.get(key);
  }
  const p = (async () => {
    let running = false;
    if (IS_WIN) {
      try {
        const { stdout } = await execFileP("tasklist.exe", ["/NH", "/FO", "CSV"], {
          encoding: "utf8",
          windowsHide: true,
          timeout: 4000,
          maxBuffer: 4 * 1024 * 1024
        });
        const lines = String(stdout || "").split(/\r?\n/);
        running = lines.some((line) => {
          const m = line.match(/^"([^"]+)"/);
          if (!m) return false;
          const proc = m[1];
          const isAi = /^WorkBuddy\s*AI/i.test(proc);
          if (key === "ai") return isAi;
          return /^WorkBuddy/i.test(proc) && !isAi;
        });
      } catch {}
    }
    const val = {
      ok: IS_WIN && Boolean(resolved || running),
      running,
      exePath: resolved || null
    };
    fastProbeCache.set(key, { val, at: Date.now() });
    return val;
  })().finally(() => {
    fastProbeInFlight.delete(key);
  });
  fastProbeInFlight.set(key, p);
  return p;
}

/**
 * Quick non-intrusive check whether Desktop WorkBuddy is installed / running for fast-sender.
 */
export function probeFastDesktopStatus(edition = "cn", exePath = null) {
  const key = edition === "ai" ? "ai" : "cn";
  const resolved = exePath || resolveDesktopWorkBuddyExe(key);
  const now = Date.now();
  const cached = fastProbeCache.get(key);
  if (cached && now - cached.at < FAST_PROBE_CACHE_MS) {
    return { ...cached.val, exePath: resolved || cached.val.exePath || null };
  }
  let running = false;
  if (IS_WIN) {
    try {
      const out = execFileSync("tasklist.exe", ["/NH", "/FO", "CSV"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 4000,
        maxBuffer: 4 * 1024 * 1024
      });
      const lines = String(out || "").split(/\r?\n/);
      running = lines.some((line) => {
        const m = line.match(/^"([^"]+)"/);
        if (!m) return false;
        const proc = m[1];
        const isAi = /^WorkBuddy\s*AI/i.test(proc);
        if (key === "ai") return isAi;
        return /^WorkBuddy/i.test(proc) && !isAi;
      });
    } catch {}
  }
  const val = {
    ok: IS_WIN && Boolean(resolved || running),
    running,
    exePath: resolved || null
  };
  fastProbeCache.set(key, { val, at: Date.now() });
  return val;
}

/**
 * Execute invisible fast-paste send on Windows using async STA PowerShell + Win32 APIs.
 */
async function runWin32InvisibleSend({ promptFile, exePath, edition = "cn", newChat = true }) {
  const isAi = edition === "ai";
  const procPattern = isAi ? "WorkBuddy*AI*" : "WorkBuddy*";
  const escapedPrompt = promptFile.replaceAll("'", "''");
  const escapedExe = (exePath || "").replaceAll("'", "''");

  const psScript = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms

Add-Type @"
using System;
using System.Runtime.InteropServices;

public class FastWin32 {
  [StructLayout(LayoutKind.Sequential)]
  public struct LASTINPUTINFO {
    public uint cbSize;
    public uint dwTime;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int X, Y; }

  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
  [DllImport("user32.dll")] public static extern bool SetLayeredWindowAttributes(IntPtr hwnd, uint crKey, byte bAlpha, uint dwFlags);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);

  public const int GWL_EXSTYLE = -20;
  public const int WS_EX_LAYERED = 0x80000;
  public const uint LWA_ALPHA = 0x2;
  public const int SW_RESTORE = 9;
  public const int SW_SHOWMINNOACTIVE = 7;

  public static uint GetIdleMs() {
    LASTINPUTINFO lii = new LASTINPUTINFO();
    lii.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
    if (!GetLastInputInfo(ref lii)) return 9999;
    return unchecked((uint)Environment.TickCount - lii.dwTime);
  }

  public static void ForceForeground(IntPtr target) {
    IntPtr fg = GetForegroundWindow();
    if (fg == target) return;
    uint curTid = GetCurrentThreadId();
    uint pid;
    uint fgTid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out pid) : 0;
    uint tgTid = GetWindowThreadProcessId(target, out pid);
    if (fgTid != 0 && fgTid != curTid) AttachThreadInput(curTid, fgTid, true);
    if (tgTid != 0 && tgTid != curTid) AttachThreadInput(curTid, tgTid, true);
    BringWindowToTop(target);
    SetForegroundWindow(target);
    if (fgTid != 0 && fgTid != curTid) AttachThreadInput(curTid, fgTid, false);
    if (tgTid != 0 && tgTid != curTid) AttachThreadInput(curTid, tgTid, false);
  }
}
"@

function Find-WorkBuddyHwnd {
  $procs = Get-Process -Name '${procPattern}' -ErrorAction SilentlyContinue |
    Where-Object { ($_.ProcessName -notmatch 'WorkBuddy\\s*AI' -or ${isAi ? "$true" : "$false"}) -and $_.MainWindowHandle -ne 0 }
  $first = $procs | Select-Object -First 1
  if ($first) { return $first.MainWindowHandle }
  return [IntPtr]::Zero
}

# 1. Wait briefly if user is actively typing/clicking (max 3s) so we never eat keystrokes
$idleDeadline = (Get-Date).AddSeconds(3)
while ((Get-Date) -lt $idleDeadline) {
  if ([FastWin32]::GetIdleMs() -ge 550) { break }
  Start-Sleep -Milliseconds 180
}

# 2. Ensure WorkBuddy window exists (auto-launch if closed)
$hWb = Find-WorkBuddyHwnd
$launched = $false
if ($hWb -eq [IntPtr]::Zero) {
  if (-not '${escapedExe}' -or -not (Test-Path -LiteralPath '${escapedExe}')) {
    throw 'WorkBuddy executable not found'
  }
  Start-Process -FilePath '${escapedExe}' | Out-Null
  $launched = $true
  $launchDeadline = (Get-Date).AddSeconds(20)
  while ((Get-Date) -lt $launchDeadline) {
    Start-Sleep -Milliseconds 400
    $hWb = Find-WorkBuddyHwnd
    if ($hWb -ne [IntPtr]::Zero) { break }
  }
  if ($hWb -eq [IntPtr]::Zero) { throw 'Timed out waiting for WorkBuddy main window' }
  Start-Sleep -Milliseconds 4800
}

# 3. Backup user clipboard losslessly
$hadClipText = [System.Windows.Forms.Clipboard]::ContainsText()
$savedClipText = if ($hadClipText) { [System.Windows.Forms.Clipboard]::GetText() } else { $null }
$promptText = [System.IO.File]::ReadAllText('${escapedPrompt}', [System.Text.Encoding]::UTF8)

$hPrev = [FastWin32]::GetForegroundWindow()
$savedPt = New-Object FastWin32+POINT
[FastWin32]::GetCursorPos([ref]$savedPt) | Out-Null
$sameWindow = ($hPrev -eq $hWb)
$wasMin = [FastWin32]::IsIconic($hWb)
$origEx = [FastWin32]::GetWindowLong($hWb, [FastWin32]::GWL_EXSTYLE)
$hadLayered = (($origEx -band [FastWin32]::WS_EX_LAYERED) -ne 0)

try {
  [System.Windows.Forms.Clipboard]::SetText($promptText)

  if (-not $sameWindow) {
    # Make transient switch invisible (alpha=0) so user sees no jarring white flash
    if (-not $hadLayered) {
      [FastWin32]::SetWindowLong($hWb, [FastWin32]::GWL_EXSTYLE, ($origEx -bor [FastWin32]::WS_EX_LAYERED)) | Out-Null
    }
    [FastWin32]::SetLayeredWindowAttributes($hWb, 0, 0, [FastWin32]::LWA_ALPHA) | Out-Null
    if ($wasMin) {
      [FastWin32]::ShowWindow($hWb, [FastWin32]::SW_RESTORE) | Out-Null
      Start-Sleep -Milliseconds 100
    }
    [FastWin32]::ForceForeground($hWb)
    Start-Sleep -Milliseconds 100
  }

  $wbRect = New-Object FastWin32+RECT
  [FastWin32]::GetWindowRect($hWb, [ref]$wbRect) | Out-Null
  $wbW = $wbRect.Right - $wbRect.Left
  $wbH = $wbRect.Bottom - $wbRect.Top

  if (${newChat ? "$true" : "$false"}) {
    [System.Windows.Forms.SendKeys]::SendWait('^n')
    Start-Sleep -Milliseconds 260
    # Ensure input box focus on the new-task landing view (center-upper composer)
    if ($wbW -gt 400 -and $wbH -gt 300) {
      $inX = [int]($wbRect.Left + $wbW * 0.58)
      $inY = [int]($wbRect.Top + $wbH * 0.42)
      [FastWin32]::SetCursorPos($inX, $inY) | Out-Null
      [FastWin32]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
      [FastWin32]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 80
    }
  }

  [System.Windows.Forms.SendKeys]::SendWait('^v')
  Start-Sleep -Milliseconds 140
  [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
  Start-Sleep -Milliseconds 100
}
finally {
  [FastWin32]::SetCursorPos($savedPt.X, $savedPt.Y) | Out-Null
  if (-not $sameWindow) {
    if ($hPrev -ne [IntPtr]::Zero) {
      [FastWin32]::ForceForeground($hPrev)
    }
    if ($wasMin) {
      [FastWin32]::ShowWindow($hWb, [FastWin32]::SW_SHOWMINNOACTIVE) | Out-Null
    }
    [FastWin32]::SetLayeredWindowAttributes($hWb, 0, 255, [FastWin32]::LWA_ALPHA) | Out-Null
    if (-not $hadLayered) {
      [FastWin32]::SetWindowLong($hWb, [FastWin32]::GWL_EXSTYLE, $origEx) | Out-Null
    }
  }
  try {
    if ($hadClipText -and $null -ne $savedClipText) {
      [System.Windows.Forms.Clipboard]::SetText($savedClipText)
    } elseif (-not $hadClipText) {
      [System.Windows.Forms.Clipboard]::Clear()
    }
  } catch {}
}

@{ ok = $true; launched = $launched; wasMinimized = $wasMin; sameWindow = $sameWindow } | ConvertTo-Json -Compress
`;

  const encoded = Buffer.from(psScript, "utf16le").toString("base64");
  const { stdout } = await execFileP(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", encoded],
    { encoding: "utf8", windowsHide: true, timeout: 30_000 }
  );

  const out = String(stdout || "").trim();
  const lastLine = out.split(/\r?\n/).filter(Boolean).pop() || "{}";
  return JSON.parse(lastLine);
}

/**
 * Background zero-focus check via Win32 `PrintWindow` + offline `Windows.Media.Ocr`
 * for the rate-limit banner ("消耗积分使用该模型"). If detected, performs one ~200ms
 * invisible click on the exact OCR word bounding box and restores focus immediately.
 */
async function checkAndConfirmCreditBannerBackground({ edition = "cn" } = {}) {
  if (!IS_WIN) return { checked: false, confirmed: false };
  const isAi = edition === "ai";
  const procPattern = isAi ? "WorkBuddy*AI*" : "WorkBuddy*";
  const psOcr = `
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

public class BgOcrWin {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
  [DllImport("user32.dll")] public static extern bool SetLayeredWindowAttributes(IntPtr hwnd, uint crKey, byte bAlpha, uint dwFlags);
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
}
"@

$proc = Get-Process -Name '${procPattern}' -ErrorAction SilentlyContinue |
  Where-Object { ($_.ProcessName -notmatch 'WorkBuddy\\s*AI' -or ${isAi ? "$true" : "$false"}) -and $_.MainWindowHandle -ne 0 } |
  Select-Object -First 1
if (-not $proc) { '{"checked":false,"confirmed":false}'; exit 0 }
$hWb = $proc.MainWindowHandle
if ([BgOcrWin]::IsIconic($hWb)) { '{"checked":false,"confirmed":false,"reason":"minimized"}'; exit 0 }

$rect = New-Object BgOcrWin+RECT
[BgOcrWin]::GetWindowRect($hWb, [ref]$rect) | Out-Null
$w = $rect.Right - $rect.Left
$h = $rect.Bottom - $rect.Top
if ($w -lt 300 -or $h -lt 300) { '{"checked":false,"confirmed":false}'; exit 0 }

$bmp = New-Object System.Drawing.Bitmap($w, $h)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$hdc = $g.GetHdc()
[BgOcrWin]::PrintWindow($hWb, $hdc, 2) | Out-Null
$g.ReleaseHdc($hdc)
$g.Dispose()

# Crop only the bottom banner strip above the input box (70%..90% height)
$cropY = [int]($h * 0.70)
$cropH = [int]($h * 0.22)
$cropRect = New-Object System.Drawing.Rectangle(0, $cropY, $w, $cropH)
$crop = $bmp.Clone($cropRect, $bmp.PixelFormat)
$bmp.Dispose()

$tmpPng = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), "wb_banner_" + [Guid]::NewGuid().ToString("N") + ".png")
$crop.Save($tmpPng, [System.Drawing.Imaging.ImageFormat]::Png)
$crop.Dispose()

try {
  [Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime] | Out-Null
  [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType=WindowsRuntime] | Out-Null
  [Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType=WindowsRuntime] | Out-Null

  $file = Await-WinRT ([Windows.Storage.StorageFile]::GetFileFromPathAsync($tmpPng)) ([Windows.Storage.StorageFile])
  $stream = Await-WinRT ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  $decoder = Await-WinRT ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $softBmp = Await-WinRT ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  $ocr = Await-WinRT ($engine.RecognizeAsync($softBmp)) ([Windows.Media.Ocr.OcrResult])
  $stream.Dispose()

  $hitLine = $null
  foreach ($line in $ocr.Lines) {
    $txt = ($line.Text -replace '\\s+', '')
    if ($txt -match '消耗积分使用该模型|消耗积分') {
      $hitLine = $line
      break
    }
  }

  if (-not $hitLine) {
    '{"checked":true,"confirmed":false}'
    exit 0
  }

  # Locate exact click center on the matched text
  $minX = 999999; $minY = 999999; $maxX = 0; $maxY = 0
  foreach ($wd in $hitLine.Words) {
    $b = $wd.BoundingRect
    if ($b.X -lt $minX) { $minX = $b.X }
    if ($b.Y -lt $minY) { $minY = $b.Y }
    if (($b.X + $b.Width) -gt $maxX) { $maxX = $b.X + $b.Width }
    if (($b.Y + $b.Height) -gt $maxY) { $maxY = $b.Y + $b.Height }
  }
  $clickX = [int]($rect.Left + ($minX + $maxX) / 2)
  $clickY = [int]($rect.Top + $cropY + ($minY + $maxY) / 2)

  $hPrev = [BgOcrWin]::GetForegroundWindow()
  $pt = New-Object BgOcrWin+POINT
  [BgOcrWin]::GetCursorPos([ref]$pt) | Out-Null
  $origEx = [BgOcrWin]::GetWindowLong($hWb, -20)
  $hadLayered = (($origEx -band 0x80000) -ne 0)

  if ($hPrev -ne $hWb) {
    if (-not $hadLayered) { [BgOcrWin]::SetWindowLong($hWb, -20, ($origEx -bor 0x80000)) | Out-Null }
    [BgOcrWin]::SetLayeredWindowAttributes($hWb, 0, 0, 2) | Out-Null
    [BgOcrWin]::SetForegroundWindow($hWb) | Out-Null
    Start-Sleep -Milliseconds 60
  }
  [BgOcrWin]::SetCursorPos($clickX, $clickY) | Out-Null
  [BgOcrWin]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
  [BgOcrWin]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 60
  [BgOcrWin]::SetCursorPos($pt.X, $pt.Y) | Out-Null
  if ($hPrev -ne $hWb) {
    if ($hPrev -ne [IntPtr]::Zero) { [BgOcrWin]::SetForegroundWindow($hPrev) | Out-Null }
    [BgOcrWin]::SetLayeredWindowAttributes($hWb, 0, 255, 2) | Out-Null
    if (-not $hadLayered) { [BgOcrWin]::SetWindowLong($hWb, -20, $origEx) | Out-Null }
  }
  '{"checked":true,"confirmed":true}'
}
finally {
  Remove-Item -LiteralPath $tmpPng -Force -ErrorAction SilentlyContinue
}
`;

  try {
    const encoded = Buffer.from(psOcr, "utf16le").toString("base64");
    const { stdout } = await execFileP(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      { encoding: "utf8", windowsHide: true, timeout: 12_000 }
    );
    const out = String(stdout || "").trim();
    const last = out.split(/\r?\n/).filter(Boolean).pop() || "{}";
    return JSON.parse(last);
  } catch {
    return { checked: false, confirmed: false };
  }
}

/**
 * Send a prompt to Desktop WorkBuddy via invisible Win32 fast-paste.
 * Compatible with dispatcher.mjs's sendPromptViaCdp return contract.
 */
export async function sendPromptViaFast({
  prompt,
  newChat = true,
  exePath = null,
  edition = "cn",
  autoConfirmCredits = true
} = {}) {
  if (!IS_WIN) {
    throw new Error("Invisible fast-sender is only supported on Windows");
  }
  if (!prompt || !String(prompt).trim()) {
    throw new Error("Prompt must be non-empty");
  }

  const resolvedExe = exePath || resolveDesktopWorkBuddyExe(edition);
  const lock = await acquireIgnitionLock();
  const tmpPromptFile = path.join(os.tmpdir(), `wb_prompt_${process.pid}_${Date.now()}.txt`);

  try {
    fs.writeFileSync(tmpPromptFile, String(prompt), "utf8");
    const res = await runWin32InvisibleSend({
      promptFile: tmpPromptFile,
      exePath: resolvedExe,
      edition,
      newChat
    });

    // Optional zero-focus background OCR check after 4.5s for rate-limit credit banner
    let creditConfirmed = false;
    if (autoConfirmCredits) {
      await sleep(4500);
      const ocrRes = await checkAndConfirmCreditBannerBackground({ edition });
      creditConfirmed = Boolean(ocrRes?.confirmed);
    }

    return {
      ok: true,
      backend: "desktop-fast",
      ignitionWaitedMs: lock.waitedMs,
      launched: Boolean(res?.launched),
      creditConfirmed,
      activeModel: null
    };
  } finally {
    lock.release();
    try { fs.unlinkSync(tmpPromptFile); } catch {}
  }
}

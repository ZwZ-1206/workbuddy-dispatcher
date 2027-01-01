#!/usr/bin/env node
/**
 * child-session-sender.mjs — Phoenix v2.0.0 Zero-Disruption Child Session Engine
 *
 * Uses Microsoft's documented Windows Child Sessions (WTSEnableChildSessions) via
 * open-source BgDesk (MIT, https://github.com/enwong93-sketch/background-computer-use)
 * to drive Desktop WorkBuddy (5.14.2+) in an isolated off-screen loopback session:
 *   - Fully async subprocess I/O (never blocks MCP event loop or lock heartbeats)
 *   - Token-verified cross-process ignition lock with 5s heartbeat & atomic rename stale recovery
 *   - In-process input mutex preventing console clicks from interleaving with dispatch paste sequences
 *   - Explicit `committed` boundary before Enter to guarantee zero double-dispatch on fallback
 *   - Cross-session single-instance conflict guard (detects WorkBuddy running in host session)
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { resolveDesktopWorkBuddyExe, resolveDesktopWorkBuddyExeAsync } from "./config.mjs";

const execFileP = promisify(execFile);
const IS_WIN = process.platform === "win32";
const DATA_DIR = path.join(os.homedir(), ".workbuddy-dispatcher");
const IGNITION_LOCK_FILE = path.join(DATA_DIR, "ignition.lock");
const LAYER_NAME = "workbuddy";
const STATUS_CACHE_MS = 2500;
const STATUS_ERROR_CACHE_MS = 500;
const BGDESK_PATH_CACHE_MS = 60_000;
const FRAME_CACHE_MS = 1200;
const STREAM_IDLE_MS = 20_000;
const STREAM_BACKOFF_MS = 10_000;
const RAW_PNG_PASSTHROUGH_MAX_BYTES = 450 * 1024;

let cachedBgDeskPath = undefined;
let cachedBgDeskAt = 0;

let cachedProbe = null;
let cachedProbeAt = 0;
let probeInFlight = null;
let internalWebPort = null;

let frameCache = null;
let frameInFlight = null;
let lastShot = { w: 1440, h: 900 };

// Persistent on-demand BgDesk localhost /ws dirty-frame push stream (tokens stay strictly private in memory)
let streamWs = null;
let streamGen = 0;
let streamWebPort = null;
let streamConnectPromise = null;
let streamLayerKey = LAYER_NAME;
let streamWatchWidth = 960;
let streamWatchQuality = 74;
let streamWatchSentKey = "";
let streamLatestFrame = null; // { rev, bgdeskRev, jpegBuf, _b64, sourceWidth, sourceHeight, capturedAt }
let streamFrameSeq = Date.now();
let streamBackoffUntil = 0;
let lastStreamConsumerAt = 0;
let streamIdleTimer = null;
const frameWaiters = new Set();

let lastStartRequestedAt = 0;

// In-process input mutex: ensures click -> clipboard -> paste -> enter sequences are atomic
let inputChain = Promise.resolve();
let dispatchInputBusy = false;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function hasLiveForeignIgnitionLock(staleMs = 20_000) {
  try {
    const st = fs.statSync(IGNITION_LOCK_FILE);
    if (Date.now() - st.mtimeMs > staleMs) return false;
    const parsed = JSON.parse(fs.readFileSync(IGNITION_LOCK_FILE, "utf8"));
    if (!parsed?.pid) return true;
    if (Number(parsed.pid) === process.pid) return dispatchInputBusy;
    return pidAlive(parsed.pid);
  } catch {
    return false;
  }
}

/**
 * In-process mutual exclusion for all child-session input operations.
 * Interactive monitor clicks pass `{ reject: true }` so they queue cleanly behind each other
 * while rejecting whenever a dispatch/launch sequence is actively holding the input pipeline.
 */
export function withChildInput(fn, { reject = false, exclusive = false } = {}) {
  if (reject && (dispatchInputBusy || hasLiveForeignIgnitionLock())) {
    const err = new Error("派单输入中，请稍候");
    err.code = "INPUT_BUSY";
    return Promise.reject(err);
  }
  const run = inputChain.then(async () => {
    if (exclusive) dispatchInputBusy = true;
    try {
      return await fn();
    } finally {
      if (exclusive) dispatchInputBusy = false;
    }
  });
  inputChain = run.catch(() => {});
  return run;
}

/**
 * Token-verified cross-process lock with 5s mtime heartbeat & atomic stale-lock recovery.
 * Shared across MCP dispatcher, interactive launch actions, and scheduled daily check-in.
 */
export async function acquireIgnitionLock({ waitMs = 120_000, staleMs = 20_000 } = {}) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const t0 = Date.now();
  const deadline = t0 + waitMs;
  const token = `${process.pid}:${t0}:${Math.random().toString(36).slice(2, 10)}`;

  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(IGNITION_LOCK_FILE, "wx");
      try {
        fs.writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, token, engine: "child", acquiredAt: Date.now() }),
          "utf8"
        );
      } finally {
        fs.closeSync(fd);
      }

      const beat = setInterval(() => {
        try {
          const now = new Date();
          fs.utimesSync(IGNITION_LOCK_FILE, now, now);
        } catch {}
      }, 5000);
      if (typeof beat.unref === "function") beat.unref();

      let released = false;
      return {
        token,
        waitedMs: Date.now() - t0,
        release() {
          if (released) return;
          released = true;
          clearInterval(beat);
          try {
            const raw = fs.readFileSync(IGNITION_LOCK_FILE, "utf8");
            const data = JSON.parse(raw);
            if (data?.token === token) {
              fs.unlinkSync(IGNITION_LOCK_FILE);
            }
          } catch {}
        }
      };
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      let isStale = false;
      try {
        const st = fs.statSync(IGNITION_LOCK_FILE);
        const ageMs = Date.now() - st.mtimeMs;
        let ownerAlive = true;
        try {
          const parsed = JSON.parse(fs.readFileSync(IGNITION_LOCK_FILE, "utf8"));
          if (parsed?.pid && !pidAlive(parsed.pid)) ownerAlive = false;
        } catch {}
        if (!ownerAlive || ageMs > staleMs) {
          isStale = true;
        }
      } catch {
        // Lock disappeared between EEXIST and stat; retry immediately
        continue;
      }

      if (isStale) {
        // Atomic rename ensures at most one waiter reclaims a stale lock
        const tombstone = `${IGNITION_LOCK_FILE}.stale-${process.pid}-${Date.now()}`;
        try {
          fs.renameSync(IGNITION_LOCK_FILE, tombstone);
          try { fs.unlinkSync(tombstone); } catch {}
          continue;
        } catch {}
      }
      await sleep(300);
    }
  }

  throw new Error(`Timed out waiting ${Math.round(waitMs / 1000)}s for WorkBuddy ignition lock`);
}

/**
 * Auto-locate bgdesk.exe without hardcoding any username or drive path.
 */
export async function resolveBgDeskExe(env = process.env) {
  if (!IS_WIN) return null;
  if (env.WORKBUDDY_BGDESK_PATH) {
    const explicit = path.resolve(env.WORKBUDDY_BGDESK_PATH);
    if (fs.existsSync(explicit)) return explicit;
  }
  const now = Date.now();
  if (cachedBgDeskPath !== undefined && now - cachedBgDeskAt < BGDESK_PATH_CACHE_MS) {
    if (!cachedBgDeskPath || fs.existsSync(cachedBgDeskPath)) {
      return cachedBgDeskPath;
    }
  }
  const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const candidates = [
    path.join(localAppData, "Programs", "BgDesk", "bgdesk.exe"),
    path.join(localAppData, "Programs", "BgDesk", "bgdesk", "bgdesk.exe")
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      cachedBgDeskPath = p;
      cachedBgDeskAt = now;
      return p;
    }
  }
  try {
    const { stdout } = await execFileP("where.exe", ["bgdesk"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 3000
    });
    const first = String(stdout || "").trim().split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    if (first && fs.existsSync(first)) {
      cachedBgDeskPath = first;
      cachedBgDeskAt = now;
      return first;
    }
  } catch {}
  cachedBgDeskPath = null;
  cachedBgDeskAt = now;
  return null;
}

async function probeChildSessionStatusImpl() {
  const bgdeskPath = await resolveBgDeskExe();
  if (!bgdeskPath) {
    return {
      supported: false,
      installed: false,
      childSessionsEnabled: false,
      hostAlive: false,
      agentReachable: false,
      ready: false,
      probeError: false,
      parentSession: null,
      state: null,
      bgdeskPath: null
    };
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { stdout } = await execFileP(bgdeskPath, ["status"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 6000
      });
      const parsed = JSON.parse(String(stdout || "").trim());
      const childSessionsEnabled = Boolean(parsed?.childSessionsEnabled);
      const hostAlive = Boolean(parsed?.hostAlive);
      const agentReachable = Boolean(parsed?.agentReachable);
      const ready = childSessionsEnabled && hostAlive && agentReachable;
      const parentSession = Number.isInteger(parsed?.host?.parentSession) ? parsed.host.parentSession : null;
      const webPort = Number.isInteger(parsed?.host?.webPort) ? parsed.host.webPort : null;
      internalWebPort = ready ? webPort : null;
      if (streamWs && (!ready || (webPort && streamWebPort && streamWebPort !== webPort))) {
        closeChildSessionStream();
      }
      // Note: intentionally omit workplaceUrl/web.token/webPort so session secrets are never exposed to UI state
      return {
        supported: childSessionsEnabled,
        installed: true,
        childSessionsEnabled,
        hostAlive,
        agentReachable,
        ready,
        probeError: false,
        parentSession,
        state: parsed?.host?.state || null,
        bgdeskPath
      };
    } catch {
      if (attempt === 0) await sleep(250);
    }
  }

  return {
    supported: cachedProbe?.supported ?? true,
    installed: true,
    childSessionsEnabled: cachedProbe?.childSessionsEnabled ?? true,
    hostAlive: false,
    agentReachable: false,
    ready: false,
    probeError: true,
    parentSession: cachedProbe?.parentSession ?? null,
    state: null,
    bgdeskPath
  };
}

/**
 * Async, short-cached, coalesced probe of BgDesk & Windows Child Sessions readiness.
 */
export async function probeChildSessionStatus(forceRefresh = false) {
  if (!IS_WIN) {
    return {
      supported: false,
      installed: false,
      childSessionsEnabled: false,
      hostAlive: false,
      agentReachable: false,
      ready: false,
      probeError: false,
      parentSession: null,
      state: null,
      bgdeskPath: null
    };
  }
  const now = Date.now();
  const ttl = cachedProbe?.probeError ? STATUS_ERROR_CACHE_MS : STATUS_CACHE_MS;
  if (!forceRefresh && cachedProbe && now - cachedProbeAt < ttl) {
    return cachedProbe;
  }
  if (!forceRefresh && probeInFlight) {
    return probeInFlight;
  }
  const p = probeChildSessionStatusImpl()
    .then((res) => {
      cachedProbe = res;
      cachedProbeAt = Date.now();
      return res;
    })
    .finally(() => {
      if (probeInFlight === p) probeInFlight = null;
    });
  probeInFlight = p;
  return p;
}

export async function callBgDesk(bgdeskPath, op, payload = {}, timeoutMs = 15_000) {
  const arg = JSON.stringify({ layer: LAYER_NAME, ...payload });
  const { stdout } = await execFileP(bgdeskPath, ["call", op, arg], {
    encoding: "utf8",
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 24 * 1024 * 1024
  });
  return JSON.parse(String(stdout || "").trim());
}

/**
 * Trigger `bgdesk up` asynchronously (detached, hidden) with 30s re-entry guard.
 */
export async function startChildSessionHost() {
  const bgdeskPath = await resolveBgDeskExe();
  if (!bgdeskPath) {
    throw new Error("BgDesk 未安装，请先安装 BgDesk v2.0.0（Win11 专业版/企业版）");
  }
  const st = await probeChildSessionStatus(true);
  if (st.ready) {
    return { ok: true, alreadyReady: true, status: st };
  }
  if (!st.childSessionsEnabled && !st.probeError) {
    throw new Error("当前 Windows 未启用 Child Sessions（家庭版不支持；专业版请以管理员执行一次 bgdesk enable）");
  }
  const now = Date.now();
  if (now - lastStartRequestedAt < 30_000) {
    return { ok: true, starting: true, deduplicated: true, status: st };
  }
  lastStartRequestedAt = now;
  const child = spawn(bgdeskPath, ["up"], {
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });
  child.on("error", () => {});
  child.unref();
  cachedProbeAt = 0;
  return { ok: true, starting: true, status: st };
}

/**
 * Open BgDesk's 31fps standalone app window (`bgdesk workplace --app`) for full takeover.
 */
export async function openChildSessionWorkplace() {
  const bgdeskPath = await resolveBgDeskExe();
  if (!bgdeskPath) {
    throw new Error("BgDesk 未安装");
  }
  const child = spawn(bgdeskPath, ["workplace", "--app"], {
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });
  child.on("error", () => {});
  child.unref();
  return { ok: true };
}

/**
 * Check whether WorkBuddy is already running in the host interactive desktop session.
 * Uses fast native `tasklist.exe /NH /FO CSV` (~40ms, zero PowerShell).
 * Fails closed (`HOST_PROBE_FAILED`) if the process list cannot be inspected.
 */
async function hasWorkBuddyInHostSession(edition = "cn", parentSession = null) {
  if (!IS_WIN) return false;
  try {
    const { stdout } = await execFileP("tasklist.exe", ["/NH", "/FO", "CSV"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 4000,
      maxBuffer: 4 * 1024 * 1024
    });
    const rows = [];
    for (const line of String(stdout || "").split(/\r?\n/)) {
      const m = line.match(/^"([^"]*)","([^"]*)","([^"]*)","([^"]*)"/);
      if (!m) continue;
      rows.push({
        proc: m[1],
        pid: Number(m[2]),
        sessId: Number(m[4])
      });
    }
    let curSid = Number.isInteger(parentSession) ? parentSession : null;
    if (curSid === null) {
      const selfRow = rows.find((r) => r.pid === process.pid && Number.isInteger(r.sessId));
      curSid = selfRow ? selfRow.sessId : null;
    }
    if (curSid === null) {
      const err = new Error("无法确认主桌面会话编号，已中止拉起以防单实例冲突");
      err.code = "HOST_PROBE_FAILED";
      throw err;
    }
    const wantAi = edition === "ai";
    return rows.some((r) => {
      if (r.sessId !== curSid) return false;
      const isAi = /^WorkBuddy\s*AI/i.test(r.proc);
      return wantAi ? isAi : /^WorkBuddy/i.test(r.proc) && !isAi;
    });
  } catch (err) {
    if (err?.code === "HOST_PROBE_FAILED") throw err;
    const wrapped = new Error(`主桌面 WorkBuddy 冲突检测失败（${err?.message || "tasklist_err"}），拒绝静默抢焦点`);
    wrapped.code = "HOST_PROBE_FAILED";
    throw wrapped;
  }
}

async function findWorkBuddyWindowInLayer(bgdeskPath, edition = "cn") {
  const res = await callBgDesk(bgdeskPath, "windows", {}, 8000);
  const list = Array.isArray(res?.windows) ? res.windows : [];
  const wantAi = edition === "ai";
  return (
    list.find((w) => {
      const proc = String(w.process || "");
      const title = String(w.title || "");
      const isAi = /WorkBuddyAI|WorkBuddy AI/i.test(proc) || /WorkBuddy AI/i.test(title);
      if (wantAi !== isAi) return false;
      return /WorkBuddy/i.test(proc) || /WorkBuddy/i.test(title);
    }) || null
  );
}

/**
 * Ensure Desktop WorkBuddy is running inside the isolated child session layer.
 * Uses `bgdesk call launch` directly on the resolved executable path so WorkBuddy
 * launches cleanly and preserves the user's existing logged-in profile.
 */
export async function ensureWorkBuddyInChildSession({
  bgdeskPath,
  exePath = null,
  edition = "cn",
  parentSession = null
} = {}) {
  const bg = bgdeskPath || (await resolveBgDeskExe());
  if (!bg) throw new Error("BgDesk executable not found");

  const existing = await findWorkBuddyWindowInLayer(bg, edition);
  if (existing && Array.isArray(existing.rect) && existing.rect.length === 4) {
    return { launched: false, window: existing };
  }

  // Guard against Chromium/Electron single-instance profile collision with host desktop
  if (await hasWorkBuddyInHostSession(edition, parentSession)) {
    const err = new Error(
      "主桌面已运行 WorkBuddy（单实例配置互斥），请先关闭主桌面 WorkBuddy 窗口后再在离屏子会话启动"
    );
    err.code = "HOST_INSTANCE_CONFLICT";
    throw err;
  }

  const resolvedExe = exePath || (await resolveDesktopWorkBuddyExeAsync(edition));
  if (!resolvedExe || !fs.existsSync(resolvedExe)) {
    throw new Error("Desktop WorkBuddy executable not found");
  }

  const launchRes = await callBgDesk(bg, "launch", {
    command: resolvedExe
  });
  if (launchRes && launchRes.ok === false) {
    throw new Error(`BgDesk launch failed: ${launchRes.error || "unknown error"}`);
  }

  const deadline = Date.now() + 20_000;
  let win = null;
  while (Date.now() < deadline) {
    await sleep(600);
    try {
      const found = await findWorkBuddyWindowInLayer(bg, edition);
      if (found && Array.isArray(found.rect) && found.rect.length === 4) {
        win = found;
        break;
      }
    } catch {}
  }
  if (!win) {
    throw new Error("Timed out waiting for WorkBuddy window inside child session");
  }
  await sleep(5000);
  const refreshed = await findWorkBuddyWindowInLayer(bg, edition);
  return { launched: true, window: refreshed?.rect?.length === 4 ? refreshed : win };
}

/**
 * Async offline Windows.Media.Ocr on a local PNG file with explicit zh-Hans-CN language priority.
 */
export async function runOfflineOcrOnImage(pngPath) {
  if (!IS_WIN || !pngPath || !fs.existsSync(pngPath)) {
    return { ok: false, error: "FILE_MISSING", text: "", lines: [] };
  }
  const escaped = pngPath.replaceAll("'", "''");
  const ps = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
function Await-WinRT($op, $resultType) {
  $t = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($op))
  $t.Wait() | Out-Null
  return $t.Result
}
[Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime] | Out-Null
[Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType=WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType=WindowsRuntime] | Out-Null
$engine = $null
try { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage((New-Object Windows.Globalization.Language('zh-Hans-CN'))) } catch {}
if (-not $engine) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
if (-not $engine) { '{"ok":false,"error":"NO_OCR_ENGINE","text":"","lines":[]}'; exit 0 }

$file = Await-WinRT ([Windows.Storage.StorageFile]::GetFileFromPathAsync('${escaped}')) ([Windows.Storage.StorageFile])
$stream = Await-WinRT ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
try {
  $dec = Await-WinRT ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $sb = Await-WinRT ($dec.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  $ocr = Await-WinRT ($engine.RecognizeAsync($sb)) ([Windows.Media.Ocr.OcrResult])
  $lines = @()
  foreach ($l in $ocr.Lines) {
    $minX = 999999; $minY = 999999; $maxX = 0; $maxY = 0
    foreach ($w in $l.Words) {
      $b = $w.BoundingRect
      if ($b.X -lt $minX) { $minX = $b.X }
      if ($b.Y -lt $minY) { $minY = $b.Y }
      if (($b.X + $b.Width) -gt $maxX) { $maxX = $b.X + $b.Width }
      if (($b.Y + $b.Height) -gt $maxY) { $maxY = $b.Y + $b.Height }
    }
    $lines += @{ text = $l.Text; x = [int]$minX; y = [int]$minY; w = [int]([Math]::Max(0, $maxX - $minX)); h = [int]([Math]::Max(0, $maxY - $minY)) }
  }
  @{ ok = $true; text = $ocr.Text; lines = $lines } | ConvertTo-Json -Compress -Depth 4
} finally {
  $stream.Dispose()
}
`;
  try {
    const enc = Buffer.from(ps, "utf16le").toString("base64");
    const { stdout } = await execFileP(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", enc],
      { encoding: "utf8", windowsHide: true, timeout: 12_000 }
    );
    const last = String(stdout || "").trim().split(/\r?\n/).filter(Boolean).pop() || "{}";
    return JSON.parse(last);
  } catch (err) {
    return { ok: false, error: err?.message || "OCR_FAILED", text: "", lines: [] };
  }
}

/**
 * Inspect latest WorkBuddy screen inside child session via offline OCR:
 * - Picks the bottom-most credit line (highest y) with sanity cap (<= 50) to avoid reading older chats or missing decimals
 * - Detects active model label & rate-limit confirmation banner coordinates
 */
export async function inspectChildSessionViaOcr({ edition = "cn" } = {}) {
  const st = await probeChildSessionStatus(false);
  if (!st.ready || !st.bgdeskPath) {
    return { ok: false, reachable: false, creditsUsed: null, activeModel: null, creditConfirmPoint: null };
  }
  const tmpPng = path.join(os.tmpdir(), `wb_cs_ocr_${process.pid}_${Date.now()}.png`);
  try {
    const shot = await callBgDesk(st.bgdeskPath, "screenshot", {}, 8000);
    if (!shot?.ok || !shot.png) {
      return { ok: false, reachable: true, creditsUsed: null, activeModel: null, creditConfirmPoint: null };
    }
    fs.writeFileSync(tmpPng, Buffer.from(shot.png, "base64"));
    const ocr = await runOfflineOcrOnImage(tmpPng);
    if (!ocr?.ok) {
      return {
        ok: false,
        reachable: true,
        error: ocr?.error || "OCR_FAILED",
        creditsUsed: null,
        activeModel: null,
        creditConfirmPoint: null
      };
    }

    const lines = Array.isArray(ocr.lines) ? ocr.lines : [];
    const sortedByYDesc = [...lines].sort((a, b) => (Number(b.y) || 0) - (Number(a.y) || 0));

    let creditsUsed = null;
    for (const line of sortedByYDesc) {
      const c = String(line.text || "").replace(/\s+/g, "");
      const m = c.match(/(?:共消耗|已消耗)[^\d]{0,4}(\d+(?:\.\d+)?)\s*积分?/);
      if (m) {
        const n = Number(m[1]);
        if (Number.isFinite(n) && n >= 0 && n <= 50) {
          creditsUsed = n;
          break;
        }
      }
    }

    let activeModel = null;
    for (const line of sortedByYDesc) {
      const mm = String(line.text || "").match(
        /(Hy4\.1\s*flash|Kimi-K[\d.]+-?\w*|DeepSeek-[\w.-]+|MiniMax-[\w.-]+|Qwen[\w.-]+|Hy4(?!\.))/i
      );
      if (mm) {
        activeModel = mm[1].replace(/\s+/g, " ").trim();
        break;
      }
    }

    let creditConfirmPoint = null;
    const hit = sortedByYDesc.find((l) => /消耗积分使用该模型/.test(String(l.text || "").replace(/\s+/g, "")));
    if (hit && hit.w > 0 && hit.h > 0) {
      creditConfirmPoint = {
        x: Math.round(hit.x + hit.w / 2),
        y: Math.round(hit.y + hit.h / 2)
      };
    }

    const compact = String(ocr.text || "").replace(/\s+/g, "");
    return {
      ok: true,
      reachable: true,
      edition,
      creditsUsed,
      activeModel,
      rateLimitExhausted: /免费?额度暂时用尽|用量已超出频率限制/.test(compact),
      creditConfirmPoint,
      hasHomeBanner: /WorkBuddy.*(?:我帮你|有什么可以帮)|今天有什么可以帮|欢迎使用WorkBuddy/.test(compact),
      hasProgressHint: /正在思考|思考中|生成中|停止生成/.test(compact),
      compactText: compact.slice(0, 6000)
    };
  } catch {
    return { ok: false, reachable: false, creditsUsed: null, activeModel: null, creditConfirmPoint: null };
  } finally {
    try { fs.unlinkSync(tmpPng); } catch {}
  }
}

function flushFrameWaiters(frameOrNull) {
  for (const w of [...frameWaiters]) {
    if (frameOrNull === null || frameOrNull.rev > w.afterSeq) {
      frameWaiters.delete(w);
      clearTimeout(w.timer);
      w.resolve(frameOrNull);
    }
  }
}

function waitForStreamFrameAfter(afterSeq, timeoutMs = 280) {
  if (streamLatestFrame && streamLatestFrame.rev > afterSeq) {
    return Promise.resolve(streamLatestFrame);
  }
  return new Promise((resolve) => {
    const waiter = {
      afterSeq,
      resolve,
      timer: setTimeout(() => {
        frameWaiters.delete(waiter);
        resolve(null);
      }, timeoutMs)
    };
    frameWaiters.add(waiter);
  });
}

function formatStreamFrame(frame) {
  if (!frame) return null;
  if (!frame._b64) {
    frame._b64 = frame.jpegBuf.toString("base64");
  }
  return {
    ok: true,
    unchanged: false,
    rev: frame.rev,
    mimeType: "image/jpeg",
    base64: frame._b64,
    sourceWidth: frame.sourceWidth,
    sourceHeight: frame.sourceHeight,
    capturedAt: frame.capturedAt,
    syncedAt: Date.now(),
    stream: true
  };
}

function sendStreamWatch(ws) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const sig = `${streamLayerKey}:${streamWatchWidth}:${streamWatchQuality}`;
  if (sig === streamWatchSentKey) return;
  streamWatchSentKey = sig;
  try {
    ws.send(
      JSON.stringify({
        type: "watch",
        layers: {
          [streamLayerKey]: {
            mode: "focus",
            width: streamWatchWidth,
            quality: streamWatchQuality
          }
        }
      })
    );
  } catch {}
}

/**
 * Cleanly tear down the on-demand BgDesk WebSocket stream and wake any pending frame waiters.
 */
export function closeChildSessionStream() {
  streamGen += 1;
  const ws = streamWs;
  streamWs = null;
  streamWebPort = null;
  streamConnectPromise = null;
  streamWatchSentKey = "";
  streamLatestFrame = null;
  if (streamIdleTimer) {
    clearInterval(streamIdleTimer);
    streamIdleTimer = null;
  }
  if (ws) {
    try {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "watch", layers: {} }));
      }
    } catch {}
    try {
      ws.close();
    } catch {}
  }
  flushFrameWaiters(null);
}

function startStreamIdleMonitor() {
  if (streamIdleTimer) return;
  streamIdleTimer = setInterval(() => {
    if (!streamWs) {
      clearInterval(streamIdleTimer);
      streamIdleTimer = null;
      return;
    }
    if (Date.now() - lastStreamConsumerAt > STREAM_IDLE_MS) {
      closeChildSessionStream();
    }
  }, 5000);
  if (typeof streamIdleTimer.unref === "function") streamIdleTimer.unref();
}

async function ensureBgDeskStream(bgdeskPath, { width = 960, quality = 74 } = {}) {
  if (typeof WebSocket !== "function") return null;
  streamWatchWidth = Math.max(320, Math.min(1440, Number(width) || 960));
  streamWatchQuality = Math.max(40, Math.min(92, Number(quality) || 74));
  lastStreamConsumerAt = Date.now();

  if (streamWs && streamWs.readyState === WebSocket.OPEN) {
    sendStreamWatch(streamWs);
    return streamWs;
  }
  if (streamConnectPromise) {
    return streamConnectPromise;
  }
  if (streamWs) {
    closeChildSessionStream();
  }

  let p;
  p = (async () => {
    const myGen = ++streamGen;
    try {
      const { stdout } = await execFileP(bgdeskPath, ["workplace", "--print"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 4000
      });
      const rawUrl = String(stdout || "").trim();
      if (!rawUrl) throw new Error("empty_workplace_url");
      const u = new URL(rawUrl);
      if (u.protocol !== "http:" || (u.hostname !== "127.0.0.1" && u.hostname !== "localhost")) {
        throw new Error("non_loopback_workplace_url");
      }

      const authRes = await fetch(rawUrl, {
        redirect: "manual",
        signal: AbortSignal.timeout(4000)
      });
      const setCookie = authRes.headers.get("set-cookie") || "";
      const cookie = setCookie.split(";")[0].trim();
      if (!cookie) throw new Error("missing_stream_cookie");

      if (myGen !== streamGen) return null;

      const wsUrl = `ws://${u.host}/ws`;
      const ws = new WebSocket(wsUrl, {
        headers: {
          Cookie: cookie,
          Origin: u.origin
        }
      });
      ws.binaryType = "arraybuffer";

      await new Promise((resolve, reject) => {
        let settled = false;
        let timer = null;
        const settle = (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (err) reject(err);
          else resolve();
        };
        timer = setTimeout(() => {
          try { ws.close(); } catch {}
          settle(new Error("ws_open_timeout"));
        }, 3500);

        ws.addEventListener("open", () => {
          if (myGen !== streamGen) {
            try { ws.close(); } catch {}
            settle();
            return;
          }
          streamWs = ws;
          streamWebPort = Number(u.port) || internalWebPort || null;
          streamWatchSentKey = "";
          startStreamIdleMonitor();
          sendStreamWatch(ws);
          settle();
        });

        ws.addEventListener("error", () => {
          if (myGen === streamGen && streamWs === ws) {
            closeChildSessionStream();
          }
          settle(new Error("ws_error"));
        });

        ws.addEventListener("close", () => {
          if (myGen === streamGen && streamWs === ws) {
            closeChildSessionStream();
          }
          settle(new Error("ws_closed"));
        });

        ws.addEventListener("message", (ev) => {
          if (myGen !== streamGen) return;
          if (typeof ev.data === "string") {
            try {
              const msg = JSON.parse(ev.data);
              if (msg?.type === "layers" && Array.isArray(msg.layers) && msg.layers.length > 0) {
                const picked = msg.layers.find((l) => l.key === LAYER_NAME);
                if (!picked) return;
                if (picked.key !== streamLayerKey) {
                  streamLayerKey = picked.key;
                  streamWatchSentKey = "";
                }
                if (Array.isArray(picked.tile) && picked.tile.length === 4) {
                  const tw = Number(picked.tile[2]);
                  const th = Number(picked.tile[3]);
                  if (tw > 0 && th > 0) {
                    lastShot = { w: tw, h: th };
                  }
                }
                sendStreamWatch(ws);
              }
            } catch {}
            return;
          }

          if (!(ev.data instanceof ArrayBuffer) || ev.data.byteLength < 8) return;
          try {
            const view = new DataView(ev.data);
            const headerLen = view.getUint32(0);
            if (headerLen <= 0 || 4 + headerLen >= ev.data.byteLength) return;
            const header = JSON.parse(
              new TextDecoder().decode(new Uint8Array(ev.data, 4, headerLen))
            );
            if (header?.mode !== "focus") return;
            if (header?.layer && header.layer !== streamLayerKey) return;
            const jpegBuf = Buffer.from(ev.data, 4 + headerLen);
            if (jpegBuf.length < 32) return;

            const nextFrame = {
              rev: ++streamFrameSeq,
              bgdeskRev: Number(header?.rev) || 0,
              jpegBuf,
              _b64: null,
              sourceWidth: lastShot.w || 1440,
              sourceHeight: lastShot.h || 900,
              capturedAt: Date.now()
            };
            streamLatestFrame = nextFrame;
            flushFrameWaiters(nextFrame);
          } catch {}
        });
      });

      return streamWs;
    } catch {
      if (myGen === streamGen) {
        streamBackoffUntil = Date.now() + STREAM_BACKOFF_MS;
      }
      return null;
    } finally {
      if (streamConnectPromise === p) {
        streamConnectPromise = null;
      }
    }
  })();

  streamConnectPromise = p;
  return p;
}

async function captureFrameFallbackImpl({ maxWidth = 960, quality = 74 } = {}) {
  const st = await probeChildSessionStatus(false);
  if (!st.ready || !st.bgdeskPath) {
    return { ok: false, reason: st.installed ? "session_offline" : "not_installed" };
  }

  const tmpPng = path.join(os.tmpdir(), `wb_cs_frame_${process.pid}_${Date.now()}.png`);
  try {
    const shot = await callBgDesk(st.bgdeskPath, "screenshot", {}, 8000);
    if (!shot?.ok || !shot.png) {
      return { ok: false, reason: shot?.error || "screenshot_failed" };
    }
    const srcW = Number(shot.width) || 1440;
    const srcH = Number(shot.height) || 900;
    lastShot = { w: srcW, h: srcH };

    // Fast path: BgDesk PNG is typically ~250 KB; skip the ~720ms PowerShell cold-start transcode when already lean
    const rawPngBytes = Buffer.byteLength(shot.png, "utf8") * 0.75;
    if (rawPngBytes <= RAW_PNG_PASSTHROUGH_MAX_BYTES) {
      const now = Date.now();
      return {
        ok: true,
        unchanged: false,
        rev: ++streamFrameSeq,
        mimeType: "image/png",
        base64: shot.png,
        sourceWidth: srcW,
        sourceHeight: srcH,
        capturedAt: now,
        syncedAt: now,
        stream: false
      };
    }

    fs.writeFileSync(tmpPng, Buffer.from(shot.png, "base64"));

    const escaped = tmpPng.replaceAll("'", "''");
    const targetMaxW = Math.max(320, Math.min(1440, Number(maxWidth) || 960));
    const targetQ = Math.max(40, Math.min(92, Number(quality) || 74));
    const ps = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$src = [System.Drawing.Image]::FromFile('${escaped}')
try {
  $w = $src.Width; $h = $src.Height
  $targetW = [Math]::Min(${targetMaxW}, $w)
  $targetH = [int][Math]::Round($h * ($targetW / [double]$w))
  $dst = New-Object System.Drawing.Bitmap($targetW, $targetH)
  try {
    $g = [System.Drawing.Graphics]::FromImage($dst)
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.DrawImage($src, 0, 0, $targetW, $targetH)
    $g.Dispose()
    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
    $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
    $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]${targetQ})
    $ms = New-Object System.IO.MemoryStream
    $dst.Save($ms, $codec, $ep)
    [Convert]::ToBase64String($ms.ToArray())
    $ms.Dispose()
  } finally { $dst.Dispose() }
} finally { $src.Dispose() }
`;
    const enc = Buffer.from(ps, "utf16le").toString("base64");
    const { stdout } = await execFileP(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", enc],
      { encoding: "utf8", windowsHide: true, timeout: 8000, maxBuffer: 4 * 1024 * 1024 }
    );
    const b64 = String(stdout || "").trim();
    const now = Date.now();

    return {
      ok: true,
      unchanged: false,
      rev: ++streamFrameSeq,
      mimeType: "image/jpeg",
      base64: b64,
      sourceWidth: srcW,
      sourceHeight: srcH,
      capturedAt: now,
      syncedAt: now,
      stream: false
    };
  } catch (err) {
    return { ok: false, reason: err?.message || "frame_encode_failed" };
  } finally {
    try { fs.unlinkSync(tmpPng); } catch {}
  }
}

/**
 * Low-latency Live Viewport frame reader:
 * - Primary: In-memory BgDesk /ws dirty-frame JPEG push stream (< 2ms RAM read, 0 PowerShell overhead)
 * - Supports `sinceRev` delta check: returns `{ ok: true, unchanged: true }` (~100 B) when pixels haven't moved
 * - Auto-sleeps WS stream after 20s with no viewer; transparently falls back to CLI screenshot if WS unavailable
 */
export async function captureChildSessionFrame(opts = {}) {
  const force = Boolean(opts.force);
  const sinceRev = Number.isInteger(Number(opts.sinceRev)) ? Math.max(0, Number(opts.sinceRev)) : 0;
  const maxWidth = opts.maxWidth || 960;
  const quality = opts.quality || 74;

  const st = await probeChildSessionStatus(false);
  if (!st.ready || !st.bgdeskPath) {
    // Do not tear down a healthy open WebSocket stream on a single transient probe hiccup
    if (st.probeError && streamWs && streamWs.readyState === WebSocket.OPEN && streamLatestFrame) {
      lastStreamConsumerAt = Date.now();
      if (!force && sinceRev > 0 && streamLatestFrame.rev === sinceRev) {
        return {
          ok: true,
          unchanged: true,
          rev: streamLatestFrame.rev,
          sourceWidth: streamLatestFrame.sourceWidth,
          sourceHeight: streamLatestFrame.sourceHeight,
          capturedAt: streamLatestFrame.capturedAt,
          syncedAt: Date.now(),
          stream: true
        };
      }
      return formatStreamFrame(streamLatestFrame);
    }
    if (!st.probeError) {
      closeChildSessionStream();
    }
    return { ok: false, reason: st.probeError ? "probe_timeout" : st.installed ? "session_offline" : "not_installed" };
  }

  lastStreamConsumerAt = Date.now();

  if (Date.now() >= streamBackoffUntil) {
    const ws = await ensureBgDeskStream(st.bgdeskPath, { width: maxWidth, quality });
    if (ws && ws.readyState === WebSocket.OPEN) {
      let latest = streamLatestFrame;
      if (!latest) {
        latest = await waitForStreamFrameAfter(0, 1500);
      }
      if (latest) {
        if (!force && sinceRev > 0 && latest.rev === sinceRev) {
          return {
            ok: true,
            unchanged: true,
            rev: latest.rev,
            sourceWidth: latest.sourceWidth,
            sourceHeight: latest.sourceHeight,
            capturedAt: latest.capturedAt,
            syncedAt: Date.now(),
            stream: true
          };
        }
        return formatStreamFrame(latest);
      }
    }
  }

  // Fallback path (non-WS BgDesk builds or temporary WS backoff)
  if (!force && frameCache && Date.now() - frameCache.capturedAt < FRAME_CACHE_MS) {
    if (sinceRev > 0 && frameCache.rev === sinceRev) {
      return {
        ok: true,
        unchanged: true,
        rev: frameCache.rev,
        sourceWidth: frameCache.sourceWidth,
        sourceHeight: frameCache.sourceHeight,
        capturedAt: frameCache.capturedAt,
        syncedAt: Date.now(),
        stream: false
      };
    }
    return { ...frameCache, syncedAt: Date.now() };
  }
  if (!frameInFlight) {
    const fp = captureFrameFallbackImpl(opts)
      .then((f) => {
        if (f?.ok) frameCache = f;
        return f;
      })
      .finally(() => {
        if (frameInFlight === fp) frameInFlight = null;
      });
    frameInFlight = fp;
  }
  return frameInFlight;
}

/**
 * Forward a single interactive action from the Console Live Viewport into the child session.
 * Protected by `withChildInput(..., { reject: true })` so interactive clicks never corrupt an active dispatch.
 * Round-trip collapse: after releasing input mutex, waits up to 280ms for the next WS dirty frame and piggybacks it.
 */
export async function performChildSessionAction({
  action,
  x,
  y,
  keys,
  direction = "down",
  edition = "cn",
  exePath = null
} = {}) {
  const st = await probeChildSessionStatus(false);
  if (!st.ready || !st.bgdeskPath) {
    throw new Error("离屏子会话未在线，请先启动子会话");
  }

  lastStreamConsumerAt = Date.now();

  if (action === "launch_workbuddy") {
    const lock = await acquireIgnitionLock({ waitMs: 30_000 });
    try {
      return await withChildInput(
        async () => {
          const res = await ensureWorkBuddyInChildSession({
            bgdeskPath: st.bgdeskPath,
            exePath,
            edition,
            parentSession: st.parentSession
          });
          frameCache = null;
          return { ok: true, launched: res.launched };
        },
        { exclusive: true }
      );
    } finally {
      lock.release();
    }
  }

  const beforeSeq = streamLatestFrame?.rev || 0;
  const actionRes = await withChildInput(
    async () => {
      if (action === "click") {
        const cx = Math.max(0, Math.min(lastShot.w - 1, Math.round(Number(x) || 0)));
        const cy = Math.max(0, Math.min(lastShot.h - 1, Math.round(Number(y) || 0)));
        const res = await callBgDesk(st.bgdeskPath, "click", {
          x: cx,
          y: cy,
          button: "left",
          count: 1,
          input: "real"
        });
        if (!res?.ok) throw new Error(res?.error || "click_failed");
        frameCache = null;
        return { ok: true, x: cx, y: cy };
      }
      if (action === "key" && keys) {
        const res = await callBgDesk(st.bgdeskPath, "key", { keys: String(keys), input: "real" });
        if (!res?.ok) throw new Error(res?.error || "key_failed");
        frameCache = null;
        return { ok: true };
      }
      if (action === "scroll") {
        const cx = Math.max(0, Math.min(lastShot.w - 1, Math.round(Number(x) || lastShot.w / 2)));
        const cy = Math.max(0, Math.min(lastShot.h - 1, Math.round(Number(y) || lastShot.h / 2)));
        const res = await callBgDesk(st.bgdeskPath, "scroll", {
          x: cx,
          y: cy,
          direction: direction === "up" ? "up" : "down",
          amount: 5,
          input: "real"
        });
        if (!res?.ok) throw new Error(res?.error || "scroll_failed");
        frameCache = null;
        return { ok: true };
      }
      throw new Error(`Unsupported action: ${action}`);
    },
    { reject: true }
  );

  // Piggyback post-action dirty frame AFTER releasing input mutex (zero extra RPC round-trip)
  let postFrame = null;
  if (streamWs && streamWs.readyState === WebSocket.OPEN) {
    const arrived = await waitForStreamFrameAfter(beforeSeq, 280);
    if (arrived) {
      postFrame = formatStreamFrame(arrived);
    }
  }
  return postFrame ? { ...actionRes, frame: postFrame } : actionRes;
}

/**
 * Send a prompt to Desktop WorkBuddy running inside the isolated Windows Child Session.
 * Marks `err.committed = true` strictly before sending Enter so callers never double-dispatch.
 */
let bgdeskUpInFlight = null;

async function ensureChildSessionUpSingleFlight(bgdeskPath) {
  if (bgdeskUpInFlight) return bgdeskUpInFlight;
  const p = (async () => {
    await execFileP(bgdeskPath, ["up"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 30_000
    });
    cachedProbeAt = 0;
    const readyDeadline = Date.now() + 20_000;
    while (Date.now() < readyDeadline) {
      const s = await probeChildSessionStatus(true);
      if (s.ready) return s;
      await sleep(800);
    }
    const err = new Error("子会话启动后 20s 内未就绪（CHILD_NOT_READY），拒绝回退到主桌面");
    err.code = "CHILD_NOT_READY";
    throw err;
  })().finally(() => {
    if (bgdeskUpInFlight === p) bgdeskUpInFlight = null;
  });
  bgdeskUpInFlight = p;
  return p;
}

export async function sendPromptViaChildSession({
  prompt,
  newChat = true,
  exePath = null,
  edition = "cn",
  autoConfirmCredits = true
} = {}) {
  if (!IS_WIN) {
    throw new Error("Child Session engine is only supported on Windows 10/11 Pro/Enterprise");
  }
  if (!prompt || !String(prompt).trim()) {
    throw new Error("Prompt must be non-empty");
  }

  let st = await probeChildSessionStatus(true);
  if (!st.installed || !st.bgdeskPath) {
    throw new Error("BgDesk not installed");
  }
  if (!st.childSessionsEnabled && !st.probeError) {
    throw new Error("Windows Child Sessions not enabled");
  }
  if (!st.ready) {
    st = await ensureChildSessionUpSingleFlight(st.bgdeskPath);
  }

  const lock = await acquireIgnitionLock();
  let committed = false;
  try {
    const res = await withChildInput(
      async () => {
      const { launched, window: win } = await ensureWorkBuddyInChildSession({
        bgdeskPath: st.bgdeskPath,
        exePath,
        edition,
        parentSession: st.parentSession
      });

      if (!Array.isArray(win?.rect) || win.rect.length !== 4) {
        throw new Error("WorkBuddy window rect unavailable inside child session");
      }

      const [wLeft, wTop, wRight, wBottom] = win.rect;
      const wWidth = Math.max(400, wRight - wLeft);
      const wHeight = Math.max(300, wBottom - wTop);

      const composerX = Math.round(wLeft + wWidth * 0.56);
      const composerY = Math.round(wTop + (newChat ? wHeight * 0.42 : wHeight * 0.86));

      // Guard against stuck modifier keys (e.g. Alt stuck in RDP Child Session after host Alt+Tab)
      // and dismiss any accidentally opened menu bar before sending Ctrl+N / Ctrl+V / Enter.
      await callBgDesk(st.bgdeskPath, "key", { keys: "alt", input: "real" });
      await sleep(50);
      await callBgDesk(st.bgdeskPath, "key", { keys: "esc", input: "real" });
      await sleep(70);

      if (newChat) {
        // Click inside Electron WebContents top-center safe area (below native menu bar) so Ctrl+N reaches the renderer
        await callBgDesk(st.bgdeskPath, "click", {
          x: Math.round(wLeft + wWidth * 0.56),
          y: Math.round(wTop + 68),
          button: "left",
          count: 1,
          input: "real"
        });
        await sleep(160);
        await callBgDesk(st.bgdeskPath, "key", { keys: "ctrl+n", input: "real" });
        await sleep(420);
      }

      const clickRes = await callBgDesk(st.bgdeskPath, "click", {
        x: composerX,
        y: composerY,
        button: "left",
        count: 1,
        input: "real"
      });
      if (!clickRes?.ok) {
        throw new Error(`Child session click failed: ${clickRes?.error || "unknown"}`);
      }
      await sleep(120);
      // Clear any leftover draft in composer before pasting new prompt
      await callBgDesk(st.bgdeskPath, "key", { keys: "ctrl+a", input: "real" });
      await sleep(60);
      await callBgDesk(st.bgdeskPath, "key", { keys: "backspace", input: "real" });
      await sleep(80);

      // Chunk very long prompts so Windows CreateProcessW 32,767-char CLI arg limit is never exceeded
      const promptStr = String(prompt);
      const MAX_CHUNK_CHARS = 14_000;
      const chunks = [];
      if (JSON.stringify({ layer: LAYER_NAME, text: promptStr }).length <= 24_000) {
        chunks.push(promptStr);
      } else {
        for (let i = 0; i < promptStr.length; i += MAX_CHUNK_CHARS) {
          chunks.push(promptStr.slice(i, i + MAX_CHUNK_CHARS));
        }
      }
      const lineCount = (promptStr.match(/\n/g) || []).length;
      const finalPasteWaitMs = Math.min(950, Math.max(260, 220 + Math.floor(promptStr.length / 6) + lineCount * 12));
      for (let i = 0; i < chunks.length; i++) {
        const clipRes = await callBgDesk(st.bgdeskPath, "clipboard_write", { text: chunks[i] });
        if (!clipRes?.ok) {
          throw new Error(`Child session clipboard_write failed: ${clipRes?.error || "unknown"}`);
        }
        await sleep(110);
        const pasteRes = await callBgDesk(st.bgdeskPath, "key", { keys: "ctrl+v", input: "real" });
        if (!pasteRes?.ok) {
          throw new Error(`Child session paste failed: ${pasteRes?.error || "unknown"}`);
        }
        const waitMs =
          i < chunks.length - 1
            ? Math.min(350, 120 + Math.floor(chunks[i].length / 100))
            : finalPasteWaitMs;
        await sleep(waitMs);
      }

      // Point of no return: once Enter is dispatched, never allow caller to fall back and re-send
      committed = true;
      const enterRes = await callBgDesk(st.bgdeskPath, "key", { keys: "enter", input: "real" });
      if (!enterRes?.ok) {
        const err = new Error(`Child session enter failed: ${enterRes?.error || "unknown"}`);
        err.committed = true;
        throw err;
      }
      frameCache = null;
      return { launched };
      },
      { exclusive: true }
    );

    // Post-commit credit banner check, model OCR & guarded single-Enter retry (never re-pastes after commit)
    let creditConfirmed = false;
    let activeModel = null;
    let ignitionConfirmed = !autoConfirmCredits;
    let enterRetried = false;
    const promptCompact = String(prompt).replace(/\s+/g, "");
    const draftHead = promptCompact.slice(0, 16);
    const draftTail = promptCompact.length > 16 ? promptCompact.slice(-16) : "";
    const hasDraftOnScreen = (ocr) => {
      if (!ocr?.ok) return false;
      const text = String(ocr.compactText || "");
      return (
        (draftHead.length >= 4 && text.includes(draftHead)) ||
        (draftTail.length >= 4 && text.includes(draftTail))
      );
    };
    const isSentConfirmed = (ocr) => {
      if (!ocr?.ok) return false;
      if (ocr.creditConfirmPoint || ocr.hasProgressHint) return true;
      if (!ocr.hasHomeBanner) return true;
      if (!hasDraftOnScreen(ocr)) return true;
      return false;
    };

    if (autoConfirmCredits) {
      try {
        await sleep(4200);
        let ocr = await inspectChildSessionViaOcr({ edition });
        activeModel = ocr.activeModel || null;
        if (ocr.ok) {
          if (isSentConfirmed(ocr)) {
            ignitionConfirmed = true;
          } else if (ocr.hasHomeBanner && !ocr.hasProgressHint && hasDraftOnScreen(ocr)) {
            // Draft is clearly still stuck inside the blank-home composer; send one guarded retry Enter (never re-paste)
            const retryRes = await withChildInput(() =>
              callBgDesk(st.bgdeskPath, "key", { keys: "enter", input: "real" })
            );
            if (retryRes?.ok) {
              enterRetried = true;
              frameCache = null;
              await sleep(1400);
              ocr = await inspectChildSessionViaOcr({ edition });
              activeModel = ocr.activeModel || activeModel;
              if (isSentConfirmed(ocr)) {
                ignitionConfirmed = true;
              }
            }
          }
        }
        if (ocr?.creditConfirmPoint) {
          const confirmClick = await withChildInput(() =>
            callBgDesk(st.bgdeskPath, "click", {
              x: ocr.creditConfirmPoint.x,
              y: ocr.creditConfirmPoint.y,
              button: "left",
              count: 1,
              input: "real"
            })
          );
          creditConfirmed = Boolean(confirmClick?.ok);
        }
      } catch {}
    }

    return {
      ok: true,
      backend: "desktop-childsession",
      ignitionWaitedMs: lock.waitedMs,
      ignitionConfirmed,
      enterRetried,
      launched: Boolean(res?.launched),
      creditConfirmed,
      activeModel
    };
  } catch (err) {
    err.committed = committed || Boolean(err?.committed);
    throw err;
  } finally {
    lock.release();
  }
}

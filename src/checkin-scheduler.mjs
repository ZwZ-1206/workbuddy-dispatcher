/**
 * OS-level Windows Task Scheduler manager for WorkBuddy Daily 100-Credit Check-in.
 * - Writes a hidden VBS launcher into ~/.workbuddy-dispatcher/run-checkin-hidden.vbs
 * - Registers / updates / disables the Windows Scheduled Task `WorkBuddyDailyCheckin`
 *   so daily check-in runs 100% independently even when Antigravity / Console is closed.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CHECKIN_SCRIPT_PATH = path.resolve(__dirname, "..", "scripts", "daily-checkin.mjs");
const DATA_DIR = path.join(os.homedir(), ".workbuddy-dispatcher");
const STATE_FILE = path.join(DATA_DIR, "checkin-state.json");
const VBS_FILE = path.join(DATA_DIR, "run-checkin-hidden.vbs");
const TASK_NAME = "WorkBuddyDailyCheckin";
const DEFAULT_TIME = "21:30";
const CACHE_TTL_MS = 60_000;

let cachedStatus = null;
let cachedAt = 0;
let checkinInFlight = null;

function todayStr() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function normalizeTime(raw) {
  const s = String(raw || "").trim();
  if (/^([01]\d|2[0-3]):([0-5]\d)$/.test(s)) return s;
  return DEFAULT_TIME;
}

function readCheckinState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return {};
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) || {};
  } catch {
    return {};
  }
}

function writeHiddenVbsLauncher() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const nodeExe = process.execPath.replaceAll('"', '""');
  const scriptPath = CHECKIN_SCRIPT_PATH.replaceAll('"', '""');
  const vbs = [
    'Set sh = CreateObject("WScript.Shell")',
    `sh.Run """${nodeExe}"" ""${scriptPath}""", 0, False`
  ].join("\r\n");
  fs.writeFileSync(VBS_FILE, "\uFEFF" + vbs, "utf16le");
  return VBS_FILE;
}

async function queryWindowsTaskAsync() {
  if (process.platform !== "win32") {
    return { supported: false, exists: false, enabled: false, time: DEFAULT_TIME };
  }

  const psScript = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'SilentlyContinue'
$t = Get-ScheduledTask -TaskName '${TASK_NAME}'
if (-not $t) {
  @{ exists = $false; enabled = $false; time = '${DEFAULT_TIME}' } | ConvertTo-Json -Compress
  exit 0
}
$info = Get-ScheduledTaskInfo -TaskName '${TASK_NAME}'
$trig = $t.Triggers | Select-Object -First 1
$timeStr = '${DEFAULT_TIME}'
if ($trig -and $trig.StartBoundary) {
  try {
    $dt = [DateTime]::Parse([string]$trig.StartBoundary)
    $timeStr = $dt.ToString('HH:mm')
  } catch {}
}
$enabled = ($t.Settings.Enabled -ne $false) -and ([string]$t.State -ne 'Disabled')
$act = $t.Actions | Select-Object -First 1
@{
  exists = $true
  enabled = [bool]$enabled
  state = [string]$t.State
  time = $timeStr
  execute = [string]$act.Execute
  arguments = [string]$act.Arguments
  lastRunTime = if ($info -and $info.LastRunTime -and $info.LastRunTime.Year -gt 2000) { $info.LastRunTime.ToString('yyyy-MM-dd HH:mm:ss') } else { $null }
  nextRunTime = if ($info -and $info.NextRunTime -and $info.NextRunTime.Year -gt 2000) { $info.NextRunTime.ToString('yyyy-MM-dd HH:mm:ss') } else { $null }
} | ConvertTo-Json -Compress
`;

  try {
    const encoded = Buffer.from(psScript, "utf16le").toString("base64");
    const { stdout } = await execFileP(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      { encoding: "utf8", windowsHide: true, timeout: 8000 }
    );
    const out = String(stdout || "").trim();
    if (!out) return { supported: true, exists: false, enabled: false, time: DEFAULT_TIME };
    const parsed = JSON.parse(out);
    return {
      supported: true,
      exists: Boolean(parsed.exists),
      enabled: Boolean(parsed.enabled),
      time: normalizeTime(parsed.time),
      state: parsed.state || null,
      arguments: parsed.arguments || null,
      lastRunTime: parsed.lastRunTime || null,
      nextRunTime: parsed.nextRunTime || null
    };
  } catch (err) {
    return {
      supported: true,
      exists: false,
      enabled: false,
      time: DEFAULT_TIME,
      error: err?.message || "query_failed"
    };
  }
}

export async function getCheckinStatusAsync(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedStatus && now - cachedAt < CACHE_TTL_MS) {
    const st = readCheckinState();
    const today = todayStr();
    return {
      ...cachedStatus,
      todayClaimed: st.lastSuccessDate === today,
      lastSuccessDate: st.lastSuccessDate || null,
      lastStatus: st.lastStatus || null,
      lastRunAt: st.lastRunAt || st.updatedAt || null
    };
  }
  if (!forceRefresh && checkinInFlight) {
    return checkinInFlight;
  }
  const p = (async () => {
    const task = await queryWindowsTaskAsync();
    const st = readCheckinState();
    const today = todayStr();
    const managedByPlugin = Boolean(
      task.arguments && String(task.arguments).toLowerCase().includes("run-checkin-hidden.vbs")
    );
    cachedStatus = {
      supported: task.supported,
      taskName: TASK_NAME,
      exists: task.exists,
      enabled: task.enabled,
      time: task.time || DEFAULT_TIME,
      managedByPlugin,
      todayClaimed: st.lastSuccessDate === today,
      lastSuccessDate: st.lastSuccessDate || null,
      lastStatus: st.lastStatus || null,
      lastRunAt: st.lastRunAt || st.updatedAt || task.lastRunTime || null,
      nextRunTime: task.nextRunTime || null,
      scriptPath: CHECKIN_SCRIPT_PATH
    };
    cachedAt = Date.now();
    return cachedStatus;
  })().finally(() => {
    if (checkinInFlight === p) checkinInFlight = null;
  });
  checkinInFlight = p;
  return p;
}

export function invalidateCheckinCache() {
  cachedStatus = null;
  cachedAt = 0;
}

export async function configureCheckin({ enabled, time } = {}) {
  if (process.platform !== "win32") {
    throw new Error("系统级定时任务目前仅支持 Windows 任务计划程序");
  }

  let nextEnabled;
  let nextTime;
  if (typeof enabled === "boolean" && time !== undefined) {
    nextEnabled = enabled;
    nextTime = normalizeTime(time);
  } else {
    const current = await getCheckinStatusAsync(true);
    nextEnabled = typeof enabled === "boolean" ? enabled : current.enabled;
    nextTime = time !== undefined ? normalizeTime(time) : current.time;
  }

  if (nextEnabled) {
    const vbsPath = writeHiddenVbsLauncher();
    const escapedVbs = vbsPath.replaceAll("'", "''");
    const [hh, mm] = nextTime.split(":").map(Number);
    const minsUntilEndOfDay = Math.max(0, 23 * 60 + 50 - (hh * 60 + mm));
    const repDurationMins = Math.min(180, minsUntilEndOfDay);
    const repLine =
      repDurationMins >= 30
        ? `$trigger.Repetition = (New-ScheduledTaskTrigger -Once -At '${nextTime}' -RepetitionInterval (New-TimeSpan -Minutes 30) -RepetitionDuration (New-TimeSpan -Minutes ${repDurationMins})).Repetition`
        : "";
    const psRegister = `
$ErrorActionPreference = 'Stop'
$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ('"' + '${escapedVbs}' + '"')
$trigger = New-ScheduledTaskTrigger -Daily -At '${nextTime}'
${repLine}
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 5)
Register-ScheduledTask -TaskName '${TASK_NAME}' -Action $action -Trigger $trigger -Settings $settings -Description 'WorkBuddy Daily 100-Credit Auto Check-in (managed by workbuddy-dispatcher)' -Force | Out-Null
Enable-ScheduledTask -TaskName '${TASK_NAME}' | Out-Null
`;
    await execFileP(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", psRegister],
      { encoding: "utf8", windowsHide: true, timeout: 12_000 }
    );
  } else {
    const psDisable = `
$ErrorActionPreference = 'Stop'
$existing = Get-ScheduledTask -TaskName '${TASK_NAME}' -ErrorAction SilentlyContinue
if ($existing) {
  Disable-ScheduledTask -TaskName '${TASK_NAME}' | Out-Null
}
`;
    await execFileP(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", psDisable],
      { encoding: "utf8", windowsHide: true, timeout: 12_000 }
    );
  }

  invalidateCheckinCache();
  return getCheckinStatusAsync(true);
}

export function runCheckinNow({ force = false } = {}) {
  const args = [CHECKIN_SCRIPT_PATH];
  if (force) args.push("--force");
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });
  child.on("error", () => {});
  child.unref();
  return { ok: true, started: true, pid: child.pid || null };
}

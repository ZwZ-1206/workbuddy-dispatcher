import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConsoleConfig, saveConsoleConfig } from "./console-config.mjs";
import { resolveWorkBuddyInstall } from "./config.mjs";
import { reconnectWorkBuddyCdp } from "./cdp-sender.mjs";
import { probeFastDesktopStatusAsync } from "./fast-sender.mjs";
import {
  probeChildSessionStatus,
  startChildSessionHost,
  openChildSessionWorkplace,
  captureChildSessionFrame,
  performChildSessionAction
} from "./child-session-sender.mjs";
import { getCheckinStatusAsync, configureCheckin, runCheckinNow } from "./checkin-scheduler.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONSOLE_HTML_PATH = path.resolve(__dirname, "..", "dist", "console-app.html");
const SERVER_SCRIPT_PATH = path.resolve(__dirname, "index.mjs");

const DEFAULT_PORT = 18765;
const PORT_SCAN_SPAN = 10; // 18765..18775
const MAX_HISTORY_LOAD = 200;
const MAX_HISTORY_API = 100;

function getHistoryFilePath() {
  return path.join(os.homedir(), ".workbuddy-dispatcher", "history.jsonl");
}

function loadHistoryFromDisk(filePath) {
  try {
    if (!fs.existsSync(filePath)) return [];
    const raw = fs.readFileSync(filePath, "utf8");
    const lines = raw.split(/\r?\n/).filter((l) => l.trim());
    const recent = lines.slice(-MAX_HISTORY_LOAD);
    const items = [];
    for (const line of recent) {
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === "object" && obj.id) items.push(obj);
      } catch {}
    }
    return items.reverse(); // newest first
  } catch {
    return [];
  }
}

function appendHistoryToDisk(filePath, record) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.appendFileSync(filePath, JSON.stringify(record) + "\n", "utf8");
  } catch {
    // Non-fatal: dashboard persistence must never break MCP tool execution
  }
}

function computeStats(history) {
  let total = 0;
  let freeCount = 0;
  let flagshipCount = 0;
  let okCount = 0;
  let reworkTotal = 0;
  let circuitOpenCount = 0;
  let elapsedSum = 0;
  let elapsedCount = 0;

  for (const h of history) {
    total += 1;
    if (h.tier === "flagship") flagshipCount += 1;
    else freeCount += 1;
    if (h.status === "OK") okCount += 1;
    if (h.status === "CIRCUIT_OPEN") circuitOpenCount += 1;
    if (Number.isFinite(h.reworkCount) && h.reworkCount > 0) reworkTotal += h.reworkCount;
    if (Number.isFinite(h.elapsedMs) && h.elapsedMs > 0) {
      elapsedSum += h.elapsedMs;
      elapsedCount += 1;
    }
  }

  return {
    total,
    freeCount,
    flagshipCount,
    okCount,
    reworkTotal,
    circuitOpenCount,
    avgElapsedMs: elapsedCount > 0 ? Math.round(elapsedSum / elapsedCount) : 0
  };
}

function tryListen(server, port) {
  return new Promise((resolve) => {
    const onError = (err) => {
      server.removeListener("listening", onListening);
      resolve({ ok: false, code: err?.code || "ERR" });
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolve({ ok: true, port });
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}

function renderDashboardHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>WorkBuddy Dispatcher · Local Live Dashboard</title>
<style>
  :root {
    --bg: #0a0e17;
    --panel: #111827;
    --panel-2: #161f33;
    --border: #243047;
    --text: #e5edf7;
    --muted: #8b9bb4;
    --idle: #10b981;
    --running: #38bdf8;
    --rework: #f59e0b;
    --circuit: #ef4444;
    --free-bg: rgba(16, 185, 129, 0.14);
    --free-fg: #34d399;
    --flag-bg: rgba(245, 158, 11, 0.16);
    --flag-fg: #fbbf24;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
    background: radial-gradient(circle at top right, #13203a 0%, var(--bg) 52%);
    color: var(--text);
    min-height: 100vh;
    padding: 24px 20px 48px;
  }
  .wrap { max-width: 1040px; margin: 0 auto; display: flex; flex-direction: column; gap: 18px; }
  .topbar {
    display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 12px;
    padding: 16px 20px; background: var(--panel); border: 1px solid var(--border); border-radius: 14px;
  }
  .brand { display: flex; align-items: center; gap: 12px; }
  .led {
    width: 12px; height: 12px; border-radius: 50%; background: var(--idle);
    box-shadow: 0 0 12px var(--idle); flex-shrink: 0;
  }
  .led.RUNNING { background: var(--running); box-shadow: 0 0 14px var(--running); animation: pulse 1.2s infinite; }
  .led.REWORKING { background: var(--rework); box-shadow: 0 0 14px var(--rework); animation: pulse 0.9s infinite; }
  .led.CIRCUIT_OPEN { background: var(--circuit); box-shadow: 0 0 16px var(--circuit); }
  @keyframes pulse { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: 0.45; transform: scale(0.86); } }
  h1 { margin: 0; font-size: 17px; font-weight: 650; letter-spacing: 0.2px; }
  .sub { font-size: 12px; color: var(--muted); margin-top: 2px; }
  .conn {
    font-size: 12px; padding: 5px 10px; border-radius: 999px; border: 1px solid var(--border);
    background: var(--panel-2); color: var(--muted); font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  }
  .conn.live { color: #34d399; border-color: rgba(52, 211, 153, 0.35); }

  .card {
    background: var(--panel); border: 1px solid var(--border); border-radius: 14px; padding: 18px 20px;
  }
  .live-header { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px; margin-bottom: 14px; }
  .badges { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .pill {
    font-size: 12px; font-weight: 600; padding: 4px 10px; border-radius: 999px;
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace; letter-spacing: 0.3px;
  }
  .pill.IDLE { background: rgba(16, 185, 129, 0.14); color: #34d399; }
  .pill.RUNNING { background: rgba(56, 189, 248, 0.16); color: #38bdf8; }
  .pill.REWORKING { background: rgba(245, 158, 11, 0.18); color: #fbbf24; }
  .pill.CIRCUIT_OPEN, .pill.TIMEOUT_HANDOFF, .pill.AUTH_REQUIRED, .pill.ERROR_HANDOFF {
    background: rgba(239, 68, 68, 0.18); color: #f87171;
  }
  .pill.OK { background: rgba(16, 185, 129, 0.16); color: #34d399; }
  .pill.tier-free { background: var(--free-bg); color: var(--free-fg); border: 1px solid rgba(52, 211, 153, 0.3); }
  .pill.tier-flagship { background: var(--flag-bg); color: var(--flag-fg); border: 1px solid rgba(251, 191, 36, 0.35); }
  .timer {
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 22px; font-weight: 700; color: var(--text);
  }
  .task-box {
    background: var(--panel-2); border: 1px solid var(--border); border-radius: 10px; padding: 12px 14px;
    font-size: 13.5px; line-height: 1.55; white-space: pre-wrap; word-break: break-word; color: #dbe7f6;
  }
  .meta-row {
    display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 12px;
    margin-top: 12px; font-size: 12.5px; color: var(--muted); font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  }
  .bar { height: 6px; background: #1e293b; border-radius: 999px; overflow: hidden; margin-top: 10px; }
  .bar-fill { height: 100%; background: linear-gradient(90deg, #38bdf8, #818cf8); transition: width 0.25s ease; }
  .bar-fill.rework { background: linear-gradient(90deg, #f59e0b, #fb7185); }

  .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px; }
  .stat {
    background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px;
  }
  .stat-k { font-size: 12px; color: var(--muted); }
  .stat-v { font-size: 22px; font-weight: 700; margin-top: 6px; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
  .stat-s { font-size: 11.5px; color: var(--muted); margin-top: 4px; }

  .section-title { font-size: 14px; font-weight: 600; color: var(--muted); margin: 2px 0 10px; display: flex; justify-content: space-between; }
  .history-list { display: flex; flex-direction: column; gap: 10px; }
  details.item {
    background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 12px 16px;
  }
  details.item[open] { border-color: #36496b; }
  summary.item-head {
    list-style: none; cursor: pointer; display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
  }
  summary.item-head::-webkit-details-marker { display: none; }
  .item-left { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; flex: 1; }
  .item-task {
    font-size: 13.5px; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 460px;
  }
  .item-right {
    font-size: 12px; color: var(--muted); font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    display: flex; align-items: center; gap: 10px;
  }
  .item-body { margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--border); display: flex; flex-direction: column; gap: 10px; }
  .lbl { font-size: 11.5px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 4px; }
  pre.blk {
    margin: 0; background: var(--panel-2); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px;
    font-size: 12.5px; line-height: 1.5; white-space: pre-wrap; word-break: break-word; max-height: 280px; overflow: auto;
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace; color: #cbd5e1;
  }
  .empty { text-align: center; padding: 28px; color: var(--muted); font-size: 13px; }
</style>
</head>
<body>
<div class="wrap">
  <div class="topbar">
    <div class="brand">
      <div id="led" class="led IDLE"></div>
      <div>
        <h1>WorkBuddy Dispatcher · Local Live Dashboard</h1>
        <div class="sub" id="subMeta">127.0.0.1 loopback · Zero-dependency SSE Monitor</div>
      </div>
    </div>
    <div id="conn" class="conn">SSE 连接中...</div>
  </div>

  <div class="card">
    <div class="live-header">
      <div class="badges" id="liveBadges">
        <span class="pill IDLE">IDLE</span>
      </div>
      <div class="timer" id="liveTimer">00:00.0</div>
    </div>
    <div id="liveBody">
      <div class="task-box">当前空闲，等待 Antigravity 发起 dispatch_workbuddy 派单...</div>
    </div>
  </div>

  <div class="stats" id="statsGrid"></div>

  <div>
    <div class="section-title">
      <span>历史派单记录（点击展开完整提示词与报告摘要）</span>
      <span id="histCount">0 条</span>
    </div>
    <div class="history-list" id="historyList">
      <div class="empty">暂无历史记录</div>
    </div>
  </div>
</div>

<script>
let appState = null;

function esc(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function fmtSec(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "0.0s";
  return (ms / 1000).toFixed(1) + "s";
}

function fmtClock(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "00:00.0";
  const totalSec = ms / 1000;
  const m = Math.floor(totalSec / 60);
  const s = (totalSec % 60).toFixed(1).padStart(4, "0");
  return String(m).padStart(2, "0") + ":" + s;
}

function fmtTime(ts) {
  if (!ts) return "-";
  try {
    return new Date(ts).toLocaleString("zh-CN", { hour12: false });
  } catch { return String(ts); }
}

function tierBadge(tier, model) {
  const isFlag = tier === "flagship";
  const cls = isFlag ? "tier-flagship" : "tier-free";
  const label = isFlag ? "FLAGSHIP · 消耗积分" : "FREE · 免费";
  return '<span class="pill ' + cls + '">' + label + (model ? " · " + esc(model) : "") + "</span>";
}

function render() {
  if (!appState) return;
  const st = appState.status || "IDLE";
  const led = document.getElementById("led");
  led.className = "led " + st;

  const subMeta = document.getElementById("subMeta");
  subMeta.textContent = (appState.meta?.url || "127.0.0.1") + " · PID " + (appState.meta?.pid || "-") + " · 历史持久化 ~/.workbuddy-dispatcher/history.jsonl";

  const cur = appState.current;
  const badges = document.getElementById("liveBadges");
  const liveBody = document.getElementById("liveBody");

  if (cur && (st === "RUNNING" || st === "REWORKING")) {
    badges.innerHTML =
      '<span class="pill ' + esc(st) + '">' + esc(st) + "</span>" +
      tierBadge(cur.tier, cur.model);
    const pct = Math.min(100, Math.round((cur.attempt / Math.max(1, cur.maxAttempts)) * 100));
    liveBody.innerHTML =
      '<div class="task-box">' + esc(cur.task) + "</div>" +
      '<div class="meta-row">' +
        '<span>进度: 第 ' + cur.attempt + " / " + cur.maxAttempts + " 轮（已返工 " + Math.max(0, cur.attempt - 1) + " / 上限 " + cur.maxRework + " 次）</span>" +
        '<span>目录: ' + esc(cur.cwd) + " · 报告: " + esc(cur.reportFile) + "</span>" +
      "</div>" +
      '<div class="bar"><div class="bar-fill ' + (st === "REWORKING" ? "rework" : "") + '" style="width:' + pct + '%"></div></div>';
  } else {
    const last = appState.history && appState.history[0];
    badges.innerHTML =
      '<span class="pill ' + esc(st) + '">' + esc(st) + "</span>" +
      (last ? tierBadge(last.tier, last.model) : "");
    if (st === "CIRCUIT_OPEN" && last) {
      liveBody.innerHTML =
        '<div class="task-box">⚠️ 上一次派单已触发自动熔断（已返工 ' + last.reworkCount + " 次），已交回 Antigravity 亲自接手。\n\n任务：" + esc(last.task) + "</div>";
    } else {
      liveBody.innerHTML =
        '<div class="task-box">当前空闲，等待 Antigravity 发起 dispatch_workbuddy 派单...</div>';
    }
    document.getElementById("liveTimer").textContent = last ? fmtClock(last.elapsedMs) : "00:00.0";
  }

  const s = appState.stats || {};
  document.getElementById("statsGrid").innerHTML =
    '<div class="stat"><div class="stat-k">累计派单</div><div class="stat-v">' + (s.total || 0) + '</div><div class="stat-s">成功 ' + (s.okCount || 0) + " 次</div></div>" +
    '<div class="stat"><div class="stat-k">免费档 vs 旗舰档</div><div class="stat-v" style="font-size:18px"><span style="color:#34d399">' + (s.freeCount || 0) + '</span> / <span style="color:#fbbf24">' + (s.flagshipCount || 0) + '</span></div><div class="stat-s">free / flagship</div></div>' +
    '<div class="stat"><div class="stat-k">平均耗时</div><div class="stat-v">' + fmtSec(s.avgElapsedMs || 0) + '</div><div class="stat-s">单次闭环均值</div></div>' +
    '<div class="stat"><div class="stat-k">返工 / 熔断</div><div class="stat-v">' + (s.reworkTotal || 0) + ' / <span style="color:#f87171">' + (s.circuitOpenCount || 0) + '</span></div><div class="stat-s">最多返工 2 次自动熔断</div></div>';

  const hist = appState.history || [];
  document.getElementById("histCount").textContent = hist.length + " 条";
  const list = document.getElementById("historyList");
  if (hist.length === 0) {
    list.innerHTML = '<div class="empty">暂无历史记录</div>';
  } else {
    list.innerHTML = hist.map((h) => {
      const summary = h.reportSummary || h.error || "(无摘要)";
      return '<details class="item">' +
        '<summary class="item-head">' +
          '<div class="item-left">' +
            '<span class="pill ' + esc(h.status) + '">' + esc(h.status) + "</span>" +
            tierBadge(h.tier, h.model) +
            '<span class="item-task" title="' + esc(h.task) + '">' + esc(h.task) + "</span>" +
          "</div>" +
          '<div class="item-right">' +
            '<span>轮次 ' + (h.attempts || 1) + (h.reworkCount ? " (返工" + h.reworkCount + ")" : "") + "</span>" +
            '<span>' + fmtSec(h.elapsedMs) + "</span>" +
            '<span>' + esc(fmtTime(h.finishedAt || h.startedAt)) + "</span>" +
          "</div>" +
        "</summary>" +
        '<div class="item-body">' +
          '<div><div class="lbl">任务提示词 (cwd: ' + esc(h.cwd) + " · report: " + esc(h.reportFile) + ')</div><pre class="blk">' + esc(h.task) + "</pre></div>" +
          '<div><div class="lbl">报告摘要 / 结果</div><pre class="blk">' + esc(summary) + "</pre></div>" +
        "</div>" +
      "</details>";
    }).join("");
  }
}

setInterval(() => {
  if (appState && appState.current && (appState.status === "RUNNING" || appState.status === "REWORKING")) {
    const elapsed = Date.now() - (appState.current.startedAt || Date.now());
    document.getElementById("liveTimer").textContent = fmtClock(elapsed);
  }
}, 100);

let wbAuthKey = "";
try {
  const m = String(window.location.hash || "").match(/(?:^#|&)k=([a-f0-9]+)/i);
  if (m && m[1]) {
    wbAuthKey = m[1];
    try { sessionStorage.setItem("wb_auth_key", wbAuthKey); } catch {}
    try { window.history.replaceState(null, "", window.location.pathname + window.location.search); } catch {}
  } else {
    try { wbAuthKey = sessionStorage.getItem("wb_auth_key") || ""; } catch {}
  }
} catch {}

let activeEs = null;
function markUnauthorized() {
  try { sessionStorage.removeItem("wb_auth_key"); } catch {}
  wbAuthKey = "";
  if (activeEs) {
    try { activeEs.close(); } catch {}
    activeEs = null;
  }
  const conn = document.getElementById("conn");
  if (conn) {
    conn.textContent = "访问密钥已过期，请从控制台链接重新打开";
    conn.className = "conn";
  }
}

function connectSse() {
  const conn = document.getElementById("conn");
  if (!wbAuthKey) {
    conn.textContent = "缺少访问密钥 (#k=...)";
    conn.className = "conn";
    return;
  }
  const es = new EventSource("/events?k=" + encodeURIComponent(wbAuthKey));
  activeEs = es;
  es.onopen = () => {
    conn.textContent = "SSE 实时已连接";
    conn.className = "conn live";
  };
  es.addEventListener("state", (ev) => {
    try {
      appState = JSON.parse(ev.data);
      render();
    } catch {}
  });
  es.onerror = () => {
    if (es.readyState === EventSource.CLOSED) {
      markUnauthorized();
      return;
    }
    conn.textContent = "SSE 重连中...";
    conn.className = "conn";
  };
}

if (wbAuthKey) {
  fetch("/api/state", { headers: { "X-WB-Key": wbAuthKey } })
    .then((r) => {
      if (r.status === 401) {
        markUnauthorized();
        return null;
      }
      if (!r.ok) return null;
      return r.json();
    })
    .then((d) => { if (d && d.ok !== false) { appState = d; render(); } })
    .catch(() => {});
}
connectSse();
</script>
</body>
</html>`;
}

/**
 * Start the zero-dependency local loopback HTTP + SSE dashboard.
 * - Controlled by `WB_DASHBOARD_PORT` (default 18765; "0" disables dashboard)
 * - Auto-increments up to +10 ports on EADDRINUSE so multiple IDE windows never collide
 */
export async function startDashboard(env = process.env) {
  const rawPort = env.WB_DASHBOARD_PORT;
  if (rawPort !== undefined && String(rawPort).trim() === "0") {
    return createNoopDashboard();
  }

  let basePort = DEFAULT_PORT;
  if (rawPort !== undefined && String(rawPort).trim() !== "") {
    const parsed = Number(rawPort);
    if (Number.isInteger(parsed) && parsed >= 1024 && parsed <= 65520) {
      basePort = parsed;
    }
  }

  const historyFile = getHistoryFilePath();
  const history = loadHistoryFromDisk(historyFile);
  const sseClients = new Set();
  const activeTasks = new Map();

  const state = {
    status: "IDLE",
    current: null,
    activeTasks: [],
    lastStatus: history[0]?.status || "IDLE",
    stats: computeStats(history),
    history: history.slice(0, MAX_HISTORY_API),
    meta: {
      url: null,
      pid: process.pid,
      startedAt: Date.now()
    }
  };

  async function getSnapshot() {
    const cfg = loadConsoleConfig();
    const install = resolveWorkBuddyInstall();
    const [childSession, fastProbe, checkin] = await Promise.all([
      probeChildSessionStatus(false),
      install.backend === "desktop-fast" || install.backend === "desktop-childsession"
        ? probeFastDesktopStatusAsync(install.edition, install.desktopExePath)
        : Promise.resolve(null),
      getCheckinStatusAsync(false)
    ]);
    const enrichedActive = state.activeTasks.map((t) => {
      let reportExists = false;
      let reportBytes = 0;
      if (t.reportPath) {
        try {
          if (fs.existsSync(t.reportPath)) {
            reportExists = true;
            reportBytes = fs.statSync(t.reportPath).size;
          }
        } catch {}
      }
      return { ...t, reportExists, reportBytes };
    });
    return {
      status: state.status,
      current: state.current,
      activeTasks: enrichedActive,
      lastStatus: state.lastStatus,
      stats: state.stats,
      history: state.history,
      meta: state.meta,
      config: cfg,
      backend: install.backend,
      edition: install.edition,
      childSession,
      fastReady: Boolean(fastProbe?.ok),
      fastRunning: Boolean(fastProbe?.running),
      checkin,
      serverScriptPath: SERVER_SCRIPT_PATH,
      liveDashboard: {
        status: state.status,
        activeCount: enrichedActive.length,
        activeTasks: enrichedActive,
        current: state.current,
        stats: state.stats,
        history: state.history
      }
    };
  }

  function broadcast() {
    if (sseClients.size === 0) return;
    getSnapshot()
      .then((snap) => {
        const payload = `event: state\ndata: ${JSON.stringify(snap)}\n\n`;
        for (const res of sseClients) {
          try {
            res.write(payload);
          } catch {
            sseClients.delete(res);
          }
        }
      })
      .catch(() => {});
  }

  function loadConsoleHtml() {
    try {
      if (fs.existsSync(CONSOLE_HTML_PATH)) {
        return fs.readFileSync(CONSOLE_HTML_PATH, "utf8");
      }
    } catch {}
    return renderDashboardHtml();
  }

  const authKey = crypto.randomBytes(16).toString("hex");
  const authKeyBuf = Buffer.from(authKey, "utf8");
  let boundPort = null;

  function isValidAuthKey(candidate) {
    if (typeof candidate !== "string" || !candidate) return false;
    const candBuf = Buffer.from(candidate, "utf8");
    if (candBuf.length !== authKeyBuf.length) return false;
    return crypto.timingSafeEqual(candBuf, authKeyBuf);
  }

  function isValidLoopbackHost(req) {
    const host = String(req.headers?.host || "").trim().toLowerCase();
    if (!host) return false;
    if (boundPort !== null) {
      return host === `127.0.0.1:${boundPort}` || host === `localhost:${boundPort}`;
    }
    return /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(host);
  }

  function isValidLoopbackOrigin(req) {
    const origin = String(req.headers?.origin || "").trim().toLowerCase();
    if (!origin) return true; // Same-origin GET or non-browser client
    if (boundPort !== null) {
      return origin === `http://127.0.0.1:${boundPort}` || origin === `http://localhost:${boundPort}`;
    }
    return false;
  }

  function isSafeFetchSite(req) {
    const sfs = String(req.headers?.["sec-fetch-site"] || "").trim().toLowerCase();
    if (!sfs) return true;
    // Allow "same-site" when embedded as a local loopback iframe inside DSH Desktop (exact Origin + 128-bit X-WB-Key still enforced)
    return sfs === "same-origin" || sfs === "same-site" || sfs === "none";
  }

  function readJsonBody(req, limitBytes = 32768) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let bytes = 0;
      req.on("data", (c) => {
        bytes += c.length;
        if (bytes <= limitBytes) chunks.push(c);
      });
      req.on("error", reject);
      req.on("end", () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
        } catch (err) {
          reject(err);
        }
      });
    });
  }

  async function handleRequest(req, res) {
    // Strict DNS-rebinding & exact-port same-origin protection for local loopback API
    if (!isValidLoopbackHost(req) || !isValidLoopbackOrigin(req)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden: invalid Host or Origin");
      return;
    }

    let urlObj;
    try {
      urlObj = new URL(req.url || "/", "http://127.0.0.1");
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Bad Request");
      return;
    }
    const urlPath = urlObj.pathname;

    if (req.method === "GET" && (urlPath === "/" || urlPath === "/index.html")) {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store"
      });
      res.end(loadConsoleHtml());
      return;
    }

    // All API and SSE endpoints require exact-port Host/Origin (already checked above)
    // + 128-bit per-process X-WB-Key (or ?k= for EventSource).
    // Note: when embedded in a local desktop shell iframe (e.g. DSH on localhost/app:// -> 127.0.0.1),
    // Chromium sets Sec-Fetch-Site: cross-site due to ancestor origin mismatch even on same-origin iframe fetches.
    // Checking the 128-bit secret key first guarantees only an authorized console instance passes.
    const providedKey =
      String(req.headers?.["x-wb-key"] || "").trim() ||
      (req.method === "GET" && urlPath === "/events" ? String(urlObj.searchParams.get("k") || "").trim() : "");
    if (!isValidAuthKey(providedKey)) {
      // Same-origin console iframe inside desktop shells (e.g. DSH dsh-app://app -> 127.0.0.1)
      // receives Sec-Fetch-Site: cross-site from Chromium. Return 401 (not 403) when the request
      // provably comes from our own console origin so the iframe can trigger wb-auth-expired recovery.
      const hasCustomAuthHeader = Boolean(String(req.headers?.["x-wb-key"] || "").trim());
      const hasOwnOrigin = Boolean(String(req.headers?.origin || "").trim());
      const referer = String(req.headers?.referer || "");
      const hasOwnReferer =
        referer.startsWith(`http://127.0.0.1:${boundPort}/`) ||
        referer.startsWith(`http://localhost:${boundPort}/`);
      const isOwnConsoleClient = hasCustomAuthHeader || hasOwnOrigin || hasOwnReferer;
      if (!isOwnConsoleClient && !isSafeFetchSite(req)) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Forbidden: cross-site request");
        return;
      }
      res.writeHead(401, {
        "Content-Type": "application/json; charset=utf-8",
        "X-Content-Type-Options": "nosniff"
      });
      res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
      return;
    }

    if (req.method === "GET" && urlPath === "/api/config") {
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store"
      });
      res.end(JSON.stringify(loadConsoleConfig()));
      return;
    }

    if (req.method === "POST" && urlPath === "/api/config") {
      try {
        const patch = await readJsonBody(req, 32768);
        const saved = saveConsoleConfig(patch);
        broadcast();
        const snap = await getSnapshot();
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "X-Content-Type-Options": "nosniff"
        });
        res.end(JSON.stringify({ ok: true, config: saved, state: snap }));
      } catch (err) {
        if (!res.headersSent) res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    if (req.method === "POST" && urlPath === "/api/checkin") {
      try {
        const patch = await readJsonBody(req, 32768);
        const saved = await configureCheckin(patch);
        broadcast();
        const snap = await getSnapshot();
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "X-Content-Type-Options": "nosniff"
        });
        res.end(JSON.stringify({ ok: true, checkin: saved, state: snap }));
      } catch (err) {
        if (!res.headersSent) res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    if (req.method === "POST" && urlPath === "/api/checkin/run") {
      try {
        const result = runCheckinNow({ force: false });
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "X-Content-Type-Options": "nosniff"
        });
        res.end(JSON.stringify(result));
      } catch (err) {
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    if (req.method === "POST" && urlPath === "/api/cdp/reconnect") {
      try {
        const install = resolveWorkBuddyInstall();
        const r = await reconnectWorkBuddyCdp({
          port: install.cdpPort,
          exePath: install.desktopExePath,
          edition: install.edition
        });
        broadcast();
        const snap = await getSnapshot();
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "X-Content-Type-Options": "nosniff"
        });
        res.end(JSON.stringify({ ok: true, ...r, state: snap }));
      } catch (err) {
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    if (req.method === "POST" && urlPath === "/api/child/start") {
      try {
        const result = await startChildSessionHost();
        broadcast();
        const snap = await getSnapshot();
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "X-Content-Type-Options": "nosniff"
        });
        res.end(JSON.stringify({ ok: true, ...result, state: snap }));
      } catch (err) {
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    if (req.method === "GET" && urlPath === "/api/child/frame") {
      const force = urlObj.searchParams.get("force") === "1";
      const sinceRev = Number(urlObj.searchParams.get("sinceRev") || 0) || 0;
      const frame = await captureChildSessionFrame({ maxWidth: 960, quality: 74, force, sinceRev });
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store"
      });
      res.end(JSON.stringify(frame));
      return;
    }

    if (req.method === "POST" && urlPath === "/api/child/action") {
      try {
        const body = await readJsonBody(req, 16384);
        const install = resolveWorkBuddyInstall();
        const result = await performChildSessionAction({
          ...body,
          edition: install.edition,
          exePath: install.desktopExePath
        });
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "X-Content-Type-Options": "nosniff"
        });
        res.end(JSON.stringify(result));
      } catch (err) {
        if (!res.headersSent) res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    if (req.method === "POST" && urlPath === "/api/child/workplace") {
      try {
        const result = await openChildSessionWorkplace();
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "X-Content-Type-Options": "nosniff"
        });
        res.end(JSON.stringify(result));
      } catch (err) {
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    if (req.method === "GET" && urlPath === "/api/state") {
      const snap = await getSnapshot();
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store"
      });
      res.end(JSON.stringify(snap));
      return;
    }

    if (req.method === "GET" && urlPath === "/events") {
      const snap = await getSnapshot();
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "Connection": "keep-alive",
        "X-Content-Type-Options": "nosniff"
      });
      res.write(`event: state\ndata: ${JSON.stringify(snap)}\n\n`);
      sseClients.add(res);
      req.on("close", () => {
        sseClients.delete(res);
      });
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch(() => {
      try {
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Internal Server Error");
      } catch {}
    });
  });

  // Try basePort .. basePort + PORT_SCAN_SPAN
  for (let offset = 0; offset <= PORT_SCAN_SPAN; offset++) {
    const candidate = basePort + offset;
    const res = await tryListen(server, candidate);
    if (res.ok) {
      boundPort = candidate;
      break;
    }
    if (res.code !== "EADDRINUSE") {
      break;
    }
  }

  if (boundPort === null) {
    try { server.close(); } catch {}
    return createNoopDashboard();
  }

  state.meta.url = `http://127.0.0.1:${boundPort}`;
  const authedUrl = `http://127.0.0.1:${boundPort}/#k=${authKey}`;

  const heartbeat = setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(": ping\n\n");
      } catch {
        sseClients.delete(res);
      }
    }
  }, 25_000);
  if (typeof heartbeat.unref === "function") heartbeat.unref();

  function onProgress(ev) {
    if (!ev || typeof ev !== "object") return;
    if (ev.type === "running" || ev.type === "reworking") {
      const taskEntry = {
        id: ev.id,
        task: ev.task,
        summary: ev.summary || "",
        sourceConversation: ev.sourceConversation || "",
        cwd: ev.cwd,
        tier: ev.tier,
        model: ev.model,
        attempt: ev.attempt,
        maxAttempts: ev.maxAttempts,
        maxRework: ev.maxRework,
        reportFile: ev.reportFile,
        reportPath: ev.reportPath || (ev.cwd && ev.reportFile ? path.resolve(ev.cwd, ev.reportFile) : null),
        startedAt: ev.startedAt,
        phaseStartedAt: Date.now()
      };
      activeTasks.set(ev.id, taskEntry);
      state.activeTasks = [...activeTasks.values()];
      state.status = ev.type === "reworking" ? "REWORKING" : "RUNNING";
      state.current = taskEntry;
      broadcast();
      return;
    }

    if (ev.type === "finished") {
      const record = {
        id: ev.id,
        startedAt: ev.startedAt,
        finishedAt: Date.now(),
        elapsedMs: ev.elapsedMs,
        status: ev.status,
        tier: ev.tier,
        model: ev.model,
        creditsUsed: ev.creditsUsed ?? null,
        sourceConversation: ev.sourceConversation || "",
        summary: ev.summary || "",
        attempts: ev.attempts,
        reworkCount: ev.reworkCount,
        maxRework: ev.maxRework,
        cwd: ev.cwd,
        reportFile: ev.reportFile,
        task: ev.task,
        reportSummary: ev.reportSummary || "",
        error: ev.error || null
      };
      history.unshift(record);
      if (history.length > MAX_HISTORY_LOAD) history.length = MAX_HISTORY_LOAD;
      appendHistoryToDisk(historyFile, record);

      activeTasks.delete(ev.id);
      state.activeTasks = [...activeTasks.values()];
      state.lastStatus = ev.status;
      if (state.activeTasks.length > 0) {
        state.current = state.activeTasks[state.activeTasks.length - 1];
        state.status = "RUNNING";
      } else {
        state.current = null;
        state.status = ev.status === "CIRCUIT_OPEN" ? "CIRCUIT_OPEN" : "IDLE";
      }
      state.history = history.slice(0, MAX_HISTORY_API);
      state.stats = computeStats(history);
      broadcast();
    }
  }

  function close() {
    clearInterval(heartbeat);
    for (const res of sseClients) {
      try { res.end(); } catch {}
    }
    sseClients.clear();
    try { server.close(); } catch {}
    try { server.closeAllConnections?.(); } catch {}
  }

  return {
    enabled: true,
    port: boundPort,
    url: authedUrl,
    baseUrl: state.meta.url,
    authKey,
    historyFile,
    getSnapshot,
    broadcast,
    onProgress,
    close
  };
}

function createNoopDashboard() {
  return {
    enabled: false,
    port: null,
    url: null,
    baseUrl: null,
    historyFile: getHistoryFilePath(),
    getSnapshot: () => ({ status: "IDLE", current: null, lastStatus: "IDLE", stats: {}, history: [], meta: {} }),
    broadcast: () => {},
    onProgress: () => {},
    close: () => {}
  };
}

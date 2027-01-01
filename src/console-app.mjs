import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables
} from "@modelcontextprotocol/ext-apps";

const BRAINS = [
  { id: "antigravity", label: "Antigravity" },
  { id: "dsh", label: "DeepSeek Harness" },
  { id: "claude-code", label: "Claude Code" },
  { id: "codex", label: "Codex CLI" },
  { id: "cursor", label: "Cursor" },
  { id: "workbuddy", label: "WorkBuddy 自驱" }
];

const WORKERS = [
  { id: "cn-child", edition: "cn", backend: "child", label: "零感子会话" },
  { id: "cn-fast", edition: "cn", backend: "fast", label: "隐形快传" },
  { id: "ai-cdp", edition: "ai", backend: "cdp", label: "AI · CDP" },
  { id: "cn-cli", edition: "cn", backend: "cli", label: "CodeBuddy CLI" }
];

const BGDESK_INSTALL_CMD =
  "irm https://raw.githubusercontent.com/enwong93-sketch/background-computer-use/main/install.ps1 | iex";

function applyRequestedTheme(theme) {
  if (theme === "light" || theme === "dark") {
    document.documentElement.dataset.wbTheme = theme;
  }
}

let isEmbeddedFrame = false;
try {
  isEmbeddedFrame = window.self !== window.top;
} catch {
  isEmbeddedFrame = true;
}

try {
  if (isEmbeddedFrame) {
    document.documentElement.classList.add("embedded");
  }
  const initialTheme = new URLSearchParams(window.location.search).get("theme");
  applyRequestedTheme(initialTheme);
  window.addEventListener("message", (event) => {
    if (window.parent === window || event.source !== window.parent) return;
    const data = event?.data;
    if (data && typeof data === "object" && data.type === "wb-theme") {
      applyRequestedTheme(data.theme);
    }
  });
} catch {}

let appState = null;
let lastSig = "";
let stateEpoch = 0;
let configInFlight = 0;
let checkinEpoch = 0;
let checkinInFlight = 0;
let checkinTimeTimer = null;
let pendingRenderAfterTimeBlur = false;
let consecutiveProbeErrors = 0;
let saving = false;
let reconnectingCdp = false;
let startingChild = false;
let toastMsg = "";
let toastTimer = null;

// UI persistence states across re-renders
let snippetOpen = false;
let drawerOpen = false;
let monitorOpen = false;
let monitorTouched = false;
let monitorAuto = true;
let monitorInFlight = false;
let pullQueued = false;
let monitorFrame = null; // { sourceWidth, sourceHeight, capturedAt, syncedAt, rev }
let monitorRev = 0;
let lastMonitorActivityAt = 0;
let monitorStale = false;
let monitorDisconnected = false;
let monitorError = "";
let stageArmed = false;
let wheelAt = 0;

let histPage = 1;
let selectedId = null;
let detailEnter = false;
let gridCols = 2;
let pageSize = 4;

const VOLATILE_KEYS = new Set(["now", "timestamp", "serverTime", "checkedAt", "polledAt", "capturedAt"]);

function stateSignature(state) {
  try {
    return JSON.stringify(state, (key, val) => (VOLATILE_KEYS.has(key) ? undefined : val));
  } catch {
    return String(Date.now());
  }
}

function stabilizeChildSession(next) {
  if (!next || typeof next !== "object") return next;
  const incoming = next.childSession;
  const prev = appState?.childSession;
  if (incoming?.probeError && prev?.ready) {
    consecutiveProbeErrors += 1;
    // Ignore a single transient probe hiccup so the Live Stage never flickers to the fallback card
    if (consecutiveProbeErrors < 2) {
      return { ...next, childSession: { ...prev, probeError: true } };
    }
  } else {
    consecutiveProbeErrors = 0;
  }
  return next;
}

function isEditingCheckinTime() {
  return document.hasFocus() && document.activeElement?.id === "checkinTime";
}

function getCheckinBadgeText(checkin) {
  if (!checkin) return "未开启";
  if (checkin.todayClaimed) return "今日已领";
  return checkin.enabled ? `${checkin.time || "21:30"} 自动` : "未开启";
}

function syncCheckinMetaInPlace() {
  const el = document.getElementById("checkinMeta");
  if (!el || !appState?.checkin) return;
  el.textContent = getCheckinBadgeText(appState.checkin);
  el.classList.toggle("ok-txt", Boolean(appState.checkin.todayClaimed));
}

function applyState(next, force = false) {
  if (!next) return;
  if (!force && appState?.config?.updatedAt && next?.config?.updatedAt && next.config.updatedAt < appState.config.updatedAt) {
    return;
  }
  const merged = stabilizeChildSession(next);
  if (!merged?.childSession?.ready && monitorFrame) {
    monitorFrame = null;
    monitorRev = 0;
    monitorStale = false;
    monitorDisconnected = false;
    clearMonitorCanvas();
  }
  if (merged?.childSession?.ready && startingChild) {
    startingChild = false;
  }
  const sig = stateSignature(merged);
  if (sig === lastSig && !force) return;
  lastSig = sig;
  appState = merged;
  if (!force && isEditingCheckinTime()) {
    pendingRenderAfterTimeBlur = true;
    syncCheckinMetaInPlace();
    return;
  }
  render();
}

function computeLayout(width) {
  if (width >= 860) return { cols: 4, size: 8 };
  if (width >= 600) return { cols: 3, size: 6 };
  if (width >= 340) return { cols: 2, size: 4 };
  return { cols: 1, size: 3 };
}

function esc(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function fmtSec(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  const sec = ms / 1000;
  return sec >= 60 ? `${(sec / 60).toFixed(1)}m` : `${sec.toFixed(1)}s`;
}

function fmtClock(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "00:00";
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const r = s % 60;
  return String(m).padStart(2, "0") + ":" + String(r).padStart(2, "0");
}

function fmtTime(ts) {
  if (!ts) return "-";
  try {
    return new Date(ts).toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false
    });
  } catch {
    return String(ts);
  }
}

function mapStatus(raw) {
  if (raw === "RUNNING" || raw === "REWORKING" || raw === "DISPATCHED_ASYNC") {
    return { cls: "RUNNING", label: "进行中" };
  }
  if (raw === "OK") {
    return { cls: "OK", label: "已完成" };
  }
  return { cls: "FAIL", label: "失败" };
}

function extractSource(item) {
  if (item.sourceConversation && String(item.sourceConversation).trim()) {
    return String(item.sourceConversation).trim();
  }
  const cwd = String(item.cwd || "").trim().replace(/[\\/]+$/, "");
  if (cwd) {
    const parts = cwd.split(/[\\/]/).filter(Boolean);
    const codeIdx = parts.findIndex((p) => /^code$/i.test(p));
    if (codeIdx !== -1 && parts[codeIdx + 1]) {
      return parts[codeIdx + 1];
    }
    return parts[parts.length - 1] || cwd;
  }
  return "默认对话";
}

function extractTargetSummary(item) {
  if (item.summary && String(item.summary).trim()) {
    return String(item.summary).trim();
  }
  const rf = String(item.reportFile || "").trim();
  if (rf && !/^workbuddy_report\.md$/i.test(rf) && !/^wb_report\.md$/i.test(rf)) {
    const base = rf.split(/[\\/]/).pop() || rf;
    const clean = base.replace(/\.md$/i, "").trim();
    if (clean.length >= 2) return clean;
  }
  const t = String(item.task || "")
    .replace(/【[^】]*】/g, " ")
    .replace(/^\s*\d+\.\s*全程[^\n]+\n?/gm, "")
    .replace(/^\s*请(作为|在|通过|控制|执行)[^，。:\n]{0,16}[，。:\s]*/u, "")
    .replace(/\*\*|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > 26 ? t.slice(0, 26) + "…" : (t || "未命名任务");
}

function formatCredits(item) {
  if (typeof item.creditsUsed === "number" && Number.isFinite(item.creditsUsed)) {
    return item.creditsUsed === 0 ? "0" : item.creditsUsed.toFixed(2);
  }
  if (item.tier === "free" && item.status === "OK") return "0";
  return "—";
}

function showToast(msg) {
  toastMsg = msg;
  const el = document.getElementById("toast");
  if (el) {
    el.textContent = msg;
    el.classList.add("show");
  }
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastMsg = "";
    const t = document.getElementById("toast");
    if (t) t.classList.remove("show");
  }, 2000);
}

function buildConfigSnippet(brain, scriptPath) {
  const p = (scriptPath || "/path/to/workbuddy-dispatcher/src/index.mjs").replaceAll("\\", "/");
  if (brain === "dsh") {
    return "npm run install:dsh  # 一键安装原生 DSH 插件（右侧栏控制台 + 3 个原生工具）";
  }
  if (brain === "claude-code") {
    return `claude mcp add workbuddy-dispatcher -- node "${p}"`;
  }
  if (brain === "codex") {
    return [
      "[mcp_servers.workbuddy-dispatcher]",
      'command = "node"',
      `args = ["${p}"]`
    ].join("\n");
  }
  if (brain === "workbuddy") {
    return JSON.stringify(
      {
        mcpServers: {
          "workbuddy-dispatcher": {
            type: "stdio",
            command: "node",
            args: [p],
            env: { WORKBUDDY_MAX_CONCURRENT: "3" }
          }
        }
      },
      null,
      2
    );
  }
  return JSON.stringify(
    {
      mcpServers: {
        "workbuddy-dispatcher": {
          command: "node",
          args: [p]
        }
      }
    },
    null,
    2
  );
}

function stagePoint(e, el, f) {
  const r = el.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return null;
  const sw = f.sourceWidth || 1440;
  const sh = f.sourceHeight || 900;
  const s = Math.min(r.width / sw, r.height / sh);
  const w = sw * s;
  const h = sh * s;
  const px = e.clientX - (r.left + (r.width - w) / 2);
  const py = e.clientY - (r.top + (r.height - h) / 2);
  if (px < 0 || py < 0 || px > w || py > h) return null;
  return { x: Math.round(px / s), y: Math.round(py / s) };
}

function clearMonitorCanvas() {
  monitorRev = 0;
  const canvas = document.getElementById("monCanvas");
  if (canvas) {
    const ctx = canvas.getContext("2d");
    if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
    canvas.classList.remove("ready");
  }
}

async function drawBase64ToCanvas(b64, mimeType = "image/jpeg", shouldPaint = null) {
  const canvas = document.getElementById("monCanvas");
  if (!canvas || !b64) return false;
  const raw = b64.startsWith("data:") ? b64.slice(b64.indexOf(",") + 1) : b64;
  const bin = atob(raw);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const blob = new Blob([bytes], { type: mimeType });
  const bitmap = await createImageBitmap(blob);
  try {
    // Re-check monotonic revision right before painting so slower async decodes never overwrite newer frames
    if (shouldPaint && !shouldPaint()) return false;
    const liveCanvas = document.getElementById("monCanvas");
    if (!liveCanvas) return false;
    if (liveCanvas.width !== bitmap.width || liveCanvas.height !== bitmap.height) {
      liveCanvas.width = bitmap.width;
      liveCanvas.height = bitmap.height;
    }
    const ctx = liveCanvas.getContext("2d");
    if (ctx) ctx.drawImage(bitmap, 0, 0);
    liveCanvas.classList.add("ready");
    return true;
  } finally {
    bitmap.close();
  }
}

function render() {
  const root = document.getElementById("app");
  if (!root || !appState) return;

  const cfg = appState.config || {};
  const checkin = appState.checkin || { supported: true, enabled: false, time: "21:30", todayClaimed: false };
  const dash = appState.liveDashboard || {};
  const desktop = appState.desktopLive || {};
  const active = Array.isArray(dash.activeTasks) ? dash.activeTasks : [];
  const stats = dash.stats || {};
  const hist = Array.isArray(dash.history) ? dash.history : [];

  const checkinBadgeText = getCheckinBadgeText(checkin);

  const isSelfBrain = cfg.brain === "workbuddy";
  const brainLabel = BRAINS.find((b) => b.id === cfg.brain)?.label || cfg.brain || "Antigravity";
  const workerObj =
    WORKERS.find((w) => w.edition === cfg.workerEdition && w.backend === cfg.backend) || WORKERS[0];

  const statusText = active.length > 0 ? `${active.length} 进行中` : "空闲";
  const statusClass = active.length > 0 ? "RUNNING" : "IDLE";
  const isChildMode = cfg.backend === "child";
  const isFastMode = cfg.backend === "fast";
  const isCliMode = cfg.backend === "cli";
  const cs = appState.childSession || {};
  const childReady = Boolean(cs.ready);
  const childInstalled = Boolean(cs.installed);
  const childEnabled = Boolean(cs.childSessionsEnabled);
  const cdpOnline = Boolean(desktop.reachable || appState.cdpReachable);
  const fastReady = Boolean(appState.fastReady || appState.ok);

  // Auto-open Live Stage when child session is ready OR needs one-click start (so Start button isn't hidden)
  if (isChildMode && !monitorTouched && !monitorOpen && (childReady || (childInstalled && childEnabled))) {
    monitorOpen = true;
  }

  const subStatusHtml = isChildMode
    ? childReady
      ? `<span class="ok-txt">子会话在线</span>`
      : childInstalled && childEnabled
        ? `<span class="warn-txt">子会话未运行</span>`
        : `<span class="muted">当前使用隐形快传</span>`
    : isFastMode
      ? `<span class="${fastReady ? "ok-txt" : "warn-txt"}">隐形快传 · ${appState.fastRunning ? "就绪" : "待唤醒"}</span>`
      : isCliMode
        ? `<span class="ok-txt">CLI 无头通道</span>`
        : `<span class="${cdpOnline ? "ok-txt" : "warn-txt"}">CDP ${cfg.cdpPort || 9222} ${cdpOnline ? "在线" : "离线"}</span>`;
  const snippet = buildConfigSnippet(cfg.brain, appState.serverScriptPath);

  const allItems = [
    ...active.map((t) => ({ ...t, status: "RUNNING", _isActive: true })),
    ...hist
  ];
  const totalPages = Math.max(1, Math.ceil(allItems.length / pageSize));
  if (histPage > totalPages) histPage = totalPages;
  if (histPage < 1) histPage = 1;
  const pageItems = allItems.slice((histPage - 1) * pageSize, histPage * pageSize);
  const selectedItem = selectedId ? allItems.find((x) => x.id === selectedId) : null;

  const phaseMs = Date.now() % 1600;
  const enterClass = detailEnter ? "enter" : "";
  detailEnter = false;

  // Preserve live canvas stage node across full re-renders so the video viewport never flashes black.
  // If we left child mode or no existing stage exists, reset monitorFrame so the fresh canvas pulls a frame immediately.
  const keepStage = isChildMode && childReady ? document.getElementById("stageWrap") : null;
  if (keepStage) {
    keepStage.remove();
  } else if (monitorFrame || monitorRev) {
    monitorFrame = null;
    monitorRev = 0;
    monitorStale = false;
    monitorDisconnected = false;
    monitorError = "";
  }

  root.innerHTML = `
    <div class="wrap" id="wrapRoot" style="--phase:-${phaseMs}ms">
      <header class="topbar">
        <div class="brand">
          <span class="led ${esc(statusClass)}"></span>
          <div>
            <h1>WorkBuddy 控制台</h1>
            <div class="sub">
              ${subStatusHtml}
              ${desktop.activeModel ? `<span>·</span><span>${esc(desktop.activeModel)}</span>` : ""}
            </div>
          </div>
        </div>
        <div class="top-actions">
          <span class="pill ${esc(statusClass)}">${esc(statusText)}</span>
          ${
            !isChildMode && !isFastMode && !isCliMode && !cdpOnline
              ? `<button class="btn-primary" id="btnReconnectCdp" ${reconnectingCdp ? "disabled" : ""}>${reconnectingCdp ? "重连中..." : "连接 CDP"}</button>`
              : ""
          }
          <button class="btn-icon" id="btnRefresh" aria-label="刷新状态" title="刷新状态">⟳</button>
        </div>
      </header>

      <section class="card">
        <div class="sec-head">
          <span class="sec-title">节点配置</span>
          ${saving ? '<span class="saving" aria-label="保存中"></span>' : ""}
        </div>

        <div class="group-label">🧠 大脑</div>
        <div class="chip-grid" id="brainGrid">
          ${BRAINS.map(
            (b) => `
            <button class="chip ${cfg.brain === b.id ? "active" : ""} ${b.id === "workbuddy" ? "self-chip" : ""}" data-brain="${b.id}">
              ${esc(b.label)}
            </button>`
          ).join("")}
        </div>

        <div class="group-label" style="margin-top:12px">🦾 苦力</div>
        <div class="chip-grid" id="workerGrid">
          ${WORKERS.map(
            (w) => `
            <button class="chip ${workerObj.id === w.id ? "active" : ""}" data-edition="${w.edition}" data-backend="${w.backend}">
              ${esc(w.label)}
            </button>`
          ).join("")}
        </div>

        ${
          isSelfBrain
            ? `<div class="guard-banner">防套娃已开启 · 子任务禁派单 · 并发 ≤ 4</div>`
            : ""
        }

        <div class="controls-row">
          <label class="ctrl">
            <span>并发上限</span>
            <div class="stepper">
              <button class="step-btn" id="decConc" aria-label="减少并发">−</button>
              <strong id="concVal">${cfg.maxConcurrent || 4}</strong>
              <button class="step-btn" id="incConc" aria-label="增加并发">+</button>
            </div>
          </label>

          <label class="ctrl">
            <span>默认档位</span>
            <div class="seg">
              <button class="seg-btn ${cfg.defaultTier !== "flagship" ? "on" : ""}" data-tier="free">免费</button>
              <button class="seg-btn ${cfg.defaultTier === "flagship" ? "on" : ""}" data-tier="flagship">旗舰</button>
            </div>
          </label>

          <label class="ctrl toggle-ctrl">
            <input type="checkbox" id="chkAutoCredit" ${cfg.autoConfirmCredits ? "checked" : ""} />
            <span>限流自动确认积分</span>
          </label>
        </div>

        <div class="checkin-row">
          <div class="checkin-left">
            <label class="ctrl toggle-ctrl">
              <input type="checkbox" id="chkDailyCheckin" ${checkin.enabled ? "checked" : ""} ${checkin.supported === false ? "disabled" : ""} />
              <span>每日 100 积分</span>
            </label>
            <input type="time" class="time-input" id="checkinTime" value="${esc(checkin.time || "21:30")}" aria-label="每日领取时间" ${checkin.supported === false ? "disabled" : ""} />
          </div>
          <div class="checkin-right">
            <span class="checkin-meta ${checkin.todayClaimed ? "ok-txt" : ""}" id="checkinMeta">${esc(checkinBadgeText)}</span>
            <button class="btn-ghost btn-sm" id="btnRunCheckin">立即领取</button>
          </div>
        </div>

        <details class="snippet-box" id="snippetBox" ${snippetOpen ? "open" : ""}>
          <summary>复制 ${esc(brainLabel)} 接入配置</summary>
          <div class="snippet-inner">
            <pre id="snippetPre">${esc(snippet)}</pre>
            <button class="btn-primary" id="btnCopySnippet">复制</button>
          </div>
        </details>
      </section>

      <section class="stats-grid">
        <div class="stat"><div class="stat-k">累计派单</div><div class="stat-v">${stats.total || 0}</div></div>
        <div class="stat"><div class="stat-k">免费 / 旗舰</div><div class="stat-v">${stats.freeCount || 0}<span class="den"> / ${stats.flagshipCount || 0}</span></div></div>
        <div class="stat"><div class="stat-k">平均耗时</div><div class="stat-v">${fmtSec(stats.avgElapsedMs || 0)}</div></div>
        <div class="stat"><div class="stat-k">进行中 / 上限</div><div class="stat-v"><span class="${active.length > 0 ? "run-txt" : ""}">${active.length}</span><span class="den"> / ${cfg.maxConcurrent || 4}</span></div></div>
      </section>

      <section class="card drawer-card ${drawerOpen ? "open" : ""}">
        <button class="drawer-toggle" id="btnToggleDrawer" aria-expanded="${drawerOpen}">
          <span class="drawer-left">
            <span class="chev"></span>
            <span class="sec-title">任务日志</span>
            <span class="count-pill">${allItems.length}</span>
          </span>
        </button>

        <div class="drawer-clip">
          <div class="drawer-inner" ${drawerOpen ? "" : "inert"}>
            <div class="drawer-body">
              ${
                pageItems.length === 0
                  ? '<div class="empty-live">暂无记录</div>'
                  : `<div class="tile-grid" style="grid-template-columns:repeat(${gridCols}, minmax(0, 1fr))">
                      ${pageItems
                        .map((item) => {
                          const st = mapStatus(item.status);
                          const src = extractSource(item);
                          const tgt = extractTargetSummary(item);
                          const cr = formatCredits(item);
                          const isSel = selectedId === item.id;
                          return `
                            <div class="tile st-${st.cls} ${isSel ? "selected" : ""}" data-tile-id="${esc(item.id)}">
                              <div class="tile-head">
                                <span class="pill ${st.cls}">${st.label}</span>
                                ${
                                  item._isActive
                                    ? `<span class="tile-time run-txt" data-clock="${item.startedAt || Date.now()}">${fmtClock(Date.now() - (item.startedAt || Date.now()))}</span>`
                                    : `<span class="tile-time">${fmtSec(item.elapsedMs)}</span>`
                                }
                              </div>
                              <div class="tile-row">
                                <span class="tile-k">来源</span>
                                <span class="tile-v single" title="${esc(src)}">${esc(src)}</span>
                              </div>
                              <div class="tile-row">
                                <span class="tile-k">指向</span>
                                <span class="tile-v clamp2" title="${esc(tgt)}">${esc(tgt)}</span>
                              </div>
                              <div class="tile-foot">
                                <span class="tile-model" title="${esc(item.model || "")}">${esc(item.model || "—")}</span>
                                <span class="tile-credit">积分 ${esc(cr)}</span>
                              </div>
                            </div>`;
                        })
                        .join("")}
                    </div>
                    ${
                      selectedItem
                        ? `<div class="detail-pane ${enterClass}">
                            <div class="detail-head">
                              <strong>${esc(extractTargetSummary(selectedItem))}</strong>
                              <span class="muted">${esc(fmtTime(selectedItem.finishedAt || selectedItem.startedAt))}</span>
                              <button class="btn-icon" id="btnCloseDetail" aria-label="关闭">✕</button>
                            </div>
                            <div class="lbl">${esc(selectedItem.cwd || "")} / ${esc(selectedItem.reportFile || "")}</div>
                            <pre>${esc(selectedItem.reportSummary || selectedItem.error || selectedItem.task || "(无详情)")}</pre>
                          </div>`
                        : ""
                    }
                    ${
                      totalPages > 1
                        ? `<div class="pager">
                            <button class="btn-icon" id="btnPrevPage" aria-label="上一页" ${histPage <= 1 ? "disabled" : ""}>‹</button>
                            <span class="pager-num">${histPage}<i>/</i>${totalPages}</span>
                            <button class="btn-icon" id="btnNextPage" aria-label="下一页" ${histPage >= totalPages ? "disabled" : ""}>›</button>
                          </div>`
                        : ""
                    }`
              }
            </div>
          </div>
        </div>
      </section>

      ${
        isChildMode
          ? `<section class="card drawer-card monitor-card ${monitorOpen ? "open" : ""}" id="monitorCard">
              <div class="monitor-head">
                <button class="mon-hit" id="btnToggleMonitor" aria-expanded="${monitorOpen}">
                  <span class="chev"></span>
                  <span class="sec-title">离屏监工</span>
                </button>
                ${
                  childReady
                    ? `<button class="mon-badge ${monitorDisconnected ? "off" : monitorAuto ? "live" : "paused"}" id="monBadge" aria-pressed="${monitorAuto}" title="暂停 / 恢复">${monitorDisconnected ? "断连" : monitorAuto ? "LIVE" : "暂停"}</button>`
                    : `<span class="mon-badge off" id="monBadge">${childInstalled && childEnabled ? "待启动" : "已降级"}</span>`
                }
                ${
                  childReady
                    ? `<span class="mon-actions">
                        <button class="btn-icon" id="btnMonShot" aria-label="刷新一帧" title="刷新一帧" ${monitorAuto ? "hidden" : ""}>↻</button>
                        <button class="btn-icon" id="btnOpenWorkplace" aria-label="独立窗口" title="独立窗口">⤢</button>
                      </span>`
                    : ""
                }
              </div>

              <div class="drawer-clip">
                <div class="drawer-inner" ${monitorOpen ? "" : "inert"}>
                  <div class="drawer-body monitor-body">
                    ${
                      childReady
                        ? `<div class="stage-wrap" id="stageWrap">
                            <canvas id="monCanvas" class="stage-img" aria-label="离屏子会话画面"></canvas>
                            <div class="stage-empty" id="monPlaceholder">正在接入画面...</div>
                            <span class="stage-age" id="monTime"></span>
                          </div>
                          <div class="stage-tools" id="stageBar">
                            <button class="stage-btn" data-act="key" data-keys="ctrl+n" title="给子会话发送 Ctrl+N 新建对话">新建</button>
                            <button class="stage-btn" data-act="key" data-keys="escape" title="给子会话发送 Esc 关闭弹窗或取消操作">Esc</button>
                            <span class="stage-tools-sp"></span>
                            <button class="stage-btn" data-act="launch_workbuddy" title="在离屏子会话中启动或恢复 WorkBuddy 客户端">重新拉起</button>
                          </div>`
                        : childInstalled && childEnabled
                          ? `<div class="stage-fallback">
                              <div class="sf-text"><strong>子会话未运行</strong></div>
                              <button class="btn-primary" id="btnStageStartChild" ${startingChild ? "disabled" : ""}>${startingChild ? "启动中..." : "启动子会话"}</button>
                            </div>`
                          : `<div class="stage-fallback">
                              <div class="sf-text">
                                <strong>${childInstalled ? "未启用 Child Sessions" : "未检测到 BgDesk"}</strong>
                                <span>需 Win11 专业版 + BgDesk · 当前使用隐形快传</span>
                              </div>
                              <button class="btn-ghost btn-sm" id="btnCopyBgdeskCmd">复制安装命令</button>
                            </div>`
                    }
                  </div>
                </div>
              </div>
            </section>`
          : ""
      }
    </div>
    <div id="toast" class="toast ${toastMsg ? "show" : ""}">${esc(toastMsg)}</div>
  `;

  if (keepStage) {
    const slot = document.getElementById("stageWrap");
    if (slot) slot.replaceWith(keepStage);
  }

  bindEvents(totalPages);
  syncMonitorDom();
  if (isChildMode && childReady && monitorOpen && !monitorFrame) {
    pullMonitorFrame(true);
  }
}

function bindEvents(totalPages) {
  document.getElementById("btnRefresh")?.addEventListener("click", () => refreshState(true));
  document.getElementById("btnReconnectCdp")?.addEventListener("click", () => reconnectCdp());
  document.getElementById("btnStageStartChild")?.addEventListener("click", () => triggerStartChildSession());
  document.getElementById("btnOpenWorkplace")?.addEventListener("click", () => triggerOpenWorkplace());
  document.getElementById("btnMonShot")?.addEventListener("click", () => pullMonitorFrame(true));

  const badgeBtn = document.getElementById("monBadge");
  if (badgeBtn && badgeBtn.tagName === "BUTTON") {
    badgeBtn.addEventListener("click", () => {
      monitorAuto = !monitorAuto;
      syncMonitorDom();
      if (monitorAuto && monitorOpen) pullMonitorFrame(false);
    });
  }

  document.getElementById("btnCopyBgdeskCmd")?.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(BGDESK_INSTALL_CMD);
      showToast("已复制安装命令");
    } catch {
      showToast("请查看 README 复制");
    }
  });

  document.getElementById("btnToggleMonitor")?.addEventListener("click", (e) => {
    monitorTouched = true;
    monitorOpen = !monitorOpen;
    const card = document.getElementById("monitorCard");
    if (card) {
      card.classList.toggle("open", monitorOpen);
      e.currentTarget.setAttribute("aria-expanded", String(monitorOpen));
      const inner = card.querySelector(".drawer-inner");
      if (inner) inner.inert = !monitorOpen;
    }
    if (monitorOpen && appState?.childSession?.ready) {
      pullMonitorFrame(false);
    }
  });

  document.getElementById("snippetBox")?.addEventListener("toggle", (e) => {
    snippetOpen = Boolean(e.currentTarget.open);
  });

  document.getElementById("btnToggleDrawer")?.addEventListener("click", (e) => {
    drawerOpen = !drawerOpen;
    const card = e.currentTarget.closest(".drawer-card");
    if (card) {
      card.classList.toggle("open", drawerOpen);
      e.currentTarget.setAttribute("aria-expanded", String(drawerOpen));
      const inner = card.querySelector(".drawer-inner");
      if (inner) inner.inert = !drawerOpen;
    }
    if (!drawerOpen && selectedId) {
      selectedId = null;
      setTimeout(render, 300);
    }
  });

  document.querySelectorAll(".tile[data-tile-id]").forEach((el) => {
    el.addEventListener("click", () => {
      const id = el.getAttribute("data-tile-id");
      const nextSel = selectedId === id ? null : id;
      selectedId = nextSel;
      if (selectedId) detailEnter = true;
      render();
    });
  });

  document.getElementById("btnCloseDetail")?.addEventListener("click", () => {
    selectedId = null;
    render();
  });

  document.getElementById("btnPrevPage")?.addEventListener("click", () => {
    if (histPage > 1) {
      histPage -= 1;
      selectedId = null;
      render();
    }
  });

  document.getElementById("btnNextPage")?.addEventListener("click", () => {
    if (histPage < totalPages) {
      histPage += 1;
      selectedId = null;
      render();
    }
  });

  document.querySelectorAll("#brainGrid .chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      const brain = btn.getAttribute("data-brain");
      if (brain) savePatch({ brain });
    });
  });

  document.querySelectorAll("#workerGrid .chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      const workerEdition = btn.getAttribute("data-edition");
      const backend = btn.getAttribute("data-backend");
      savePatch({ workerEdition, backend });
    });
  });

  document.getElementById("decConc")?.addEventListener("click", () => {
    const cur = appState?.config?.maxConcurrent || 4;
    if (cur > 1) savePatch({ maxConcurrent: cur - 1 });
  });

  document.getElementById("incConc")?.addEventListener("click", () => {
    const cur = appState?.config?.maxConcurrent || 4;
    const cap = appState?.config?.brain === "workbuddy" ? 4 : 6;
    if (cur < cap) savePatch({ maxConcurrent: cur + 1 });
  });

  document.querySelectorAll(".seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const defaultTier = btn.getAttribute("data-tier");
      if (defaultTier) savePatch({ defaultTier });
    });
  });

  document.getElementById("chkAutoCredit")?.addEventListener("change", (e) => {
    savePatch({ autoConfirmCredits: Boolean(e.target.checked) });
  });

  document.getElementById("chkDailyCheckin")?.addEventListener("change", (e) => {
    clearTimeout(checkinTimeTimer);
    checkinTimeTimer = null;
    const rawTime = String(document.getElementById("checkinTime")?.value || "").trim();
    const timeVal = /^([01]\d|2[0-3]):([0-5]\d)$/.test(rawTime) ? rawTime : (appState?.checkin?.time || "21:30");
    saveCheckin({ enabled: Boolean(e.target.checked), time: timeVal });
  });

  const timeInput = document.getElementById("checkinTime");
  if (timeInput) {
    const commitTime = (raw) => {
      clearTimeout(checkinTimeTimer);
      checkinTimeTimer = null;
      const timeVal = String(raw || "").trim();
      const savedTime = appState?.checkin?.time || "21:30";
      if (/^([01]\d|2[0-3]):([0-5]\d)$/.test(timeVal) && timeVal !== savedTime) {
        // Preserve current enabled state — changing the time does not silently turn the schedule on
        saveCheckin({ enabled: Boolean(appState?.checkin?.enabled), time: timeVal });
        return true;
      }
      return false;
    };

    const scheduleTimeCommit = (raw) => {
      clearTimeout(checkinTimeTimer);
      const timeVal = String(raw || "").trim();
      if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(timeVal)) return;
      pendingTimeVal = timeVal;
      // Chromium fires change after the 1st typed digit; debounce so 2-digit entry never loses focus
      checkinTimeTimer = setTimeout(() => {
        const val = pendingTimeVal || document.getElementById("checkinTime")?.value || timeVal;
        pendingTimeVal = null;
        commitTime(val);
      }, 1200);
    };

    timeInput.addEventListener("input", (e) => scheduleTimeCommit(e.target.value));
    timeInput.addEventListener("change", (e) => scheduleTimeCommit(e.target.value));
    timeInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        e.currentTarget.blur();
      }
    });
    timeInput.addEventListener("blur", (e) => {
      clearTimeout(checkinTimeTimer);
      checkinTimeTimer = null;
      const val = pendingTimeVal || e.currentTarget.value;
      pendingTimeVal = null;
      setTimeout(() => {
        if (isEditingCheckinTime()) return;
        const triggered = commitTime(val);
        if (!triggered && pendingRenderAfterTimeBlur) {
          pendingRenderAfterTimeBlur = false;
          render();
        }
      }, 40);
    });
  }

  document.getElementById("btnRunCheckin")?.addEventListener("click", () => {
    triggerCheckinNow();
  });

  document.getElementById("btnCopySnippet")?.addEventListener("click", async () => {
    const txt = document.getElementById("snippetPre")?.textContent || "";
    try {
      await navigator.clipboard.writeText(txt);
      showToast("已复制");
    } catch {
      showToast("请手动选中复制");
    }
  });
}

function updateAdaptiveGrid() {
  const w = document.getElementById("app")?.clientWidth || window.innerWidth || 500;
  const next = computeLayout(w);
  if (next.cols !== gridCols || next.size !== pageSize) {
    gridCols = next.cols;
    pageSize = next.size;
    if (appState) render();
  }
}

window.addEventListener("resize", updateAdaptiveGrid);

let pendingTimeVal = null;
window.addEventListener("blur", () => {
  if (checkinTimeTimer) {
    clearTimeout(checkinTimeTimer);
    checkinTimeTimer = null;
  }
  let triggered = false;
  if (pendingTimeVal) {
    const timeVal = pendingTimeVal;
    pendingTimeVal = null;
    const savedTime = appState?.checkin?.time || "21:30";
    if (/^([01]\d|2[0-3]):([0-5]\d)$/.test(timeVal) && timeVal !== savedTime) {
      saveCheckin({ enabled: Boolean(appState?.checkin?.enabled), time: timeVal });
      triggered = true;
    }
  }
  if (!triggered && pendingRenderAfterTimeBlur) {
    pendingRenderAfterTimeBlur = false;
    render();
  }
});

function refreshFrameAge() {
  const stage = document.getElementById("stageWrap");
  const timeEl = document.getElementById("monTime");
  const livenessTs = monitorFrame?.syncedAt || monitorFrame?.capturedAt;
  if (!livenessTs || !appState?.childSession?.ready) {
    if (timeEl) timeEl.textContent = "";
    stage?.classList.remove("stale");
    return;
  }
  const ageSec = Math.max(0, Math.floor((Date.now() - livenessTs) / 1000));
  if (timeEl) {
    timeEl.textContent = monitorDisconnected ? `断连 · ${ageSec}s` : `${ageSec}s`;
  }
  const isStale = monitorDisconnected || (monitorAuto && ageSec > 8);
  monitorStale = isStale;
  stage?.classList.toggle("stale", isStale);
}

setInterval(() => {
  document.querySelectorAll("[data-clock]").forEach((el) => {
    const started = Number(el.getAttribute("data-clock"));
    if (Number.isFinite(started) && started > 0) {
      el.textContent = fmtClock(Date.now() - started);
    }
  });
  refreshFrameAge();
}, 1000);

const hasStandaloneParam = new URLSearchParams(window.location.search).get("standalone") === "1";
const hasStandaloneKeyInUrl = /(?:^#|&)k=[a-f0-9]+/i.test(String(window.location.hash || ""));
let hasStoredStandaloneKey = false;
try { hasStoredStandaloneKey = Boolean(sessionStorage.getItem("wb_auth_key")); } catch {}
const isMcpApp = isEmbeddedFrame && !hasStandaloneParam && !hasStandaloneKeyInUrl && !hasStoredStandaloneKey;
let mcpApp = null;
let wbAuthKey = "";
let sseSource = null;
let authExpiredNotified = false;

function handleAuthExpired() {
  wbAuthKey = "";
  try { sessionStorage.removeItem("wb_auth_key"); } catch {}
  if (sseSource) {
    try { sseSource.close(); } catch {}
    sseSource = null;
  }
  monitorAuto = false;
  monitorDisconnected = true;
  monitorStale = true;
  if (isEmbeddedFrame && !authExpiredNotified) {
    authExpiredNotified = true;
    try { window.parent?.postMessage({ type: "wb-auth-expired" }, "*"); } catch {}
  }
}

function initStandaloneAuthKey() {
  if (isMcpApp) return;
  try {
    const m = String(window.location.hash || "").match(/(?:^#|&)k=([a-f0-9]+)/i);
    if (m && m[1]) {
      wbAuthKey = m[1];
      try { sessionStorage.setItem("wb_auth_key", wbAuthKey); } catch {}
      try { window.history.replaceState(null, "", window.location.pathname + window.location.search); } catch {}
      return;
    }
    try { wbAuthKey = sessionStorage.getItem("wb_auth_key") || ""; } catch {}
  } catch {}
}

async function apiFetch(url, opts = {}) {
  const headers = new Headers(opts.headers || {});
  if (wbAuthKey) headers.set("X-WB-Key", wbAuthKey);
  const res = await fetch(url, { ...opts, headers });
  if (res.status === 401) {
    handleAuthExpired();
    throw Object.assign(new Error("unauthorized"), { status: 401 });
  }
  if (!res.ok) {
    throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
  }
  return res;
}

async function refreshState(manual = false) {
  const reqEpoch = stateEpoch;
  const reqCheckinEpoch = checkinEpoch;
  try {
    if (isMcpApp && mcpApp) {
      const res = await mcpApp.callServerTool({ name: "console_get_state", arguments: {} });
      if (!manual && (configInFlight > 0 || checkinInFlight > 0 || reqEpoch !== stateEpoch || reqCheckinEpoch !== checkinEpoch)) return;
      if (res?.structuredContent) {
        applyState(res.structuredContent, manual);
        if (manual) showToast("已刷新");
      }
    } else if (!isMcpApp) {
      const res = await apiFetch("/api/state");
      const next = await res.json();
      if (!manual && (configInFlight > 0 || checkinInFlight > 0 || reqEpoch !== stateEpoch || reqCheckinEpoch !== checkinEpoch)) return;
      applyState(next, manual);
      if (manual) showToast("已刷新");
    }
  } catch (err) {
    if (err?.status === 401) {
      const root = document.getElementById("app");
      if (root && !appState) {
        root.innerHTML = `<div class="wrap"><div class="card"><strong>需要访问密钥</strong><p class="muted" style="margin:6px 0 0">请使用 MCP 工具返回的带 <code>#k=...</code> 独立控制台链接打开本页面</p></div></div>`;
      } else {
        showToast("访问密钥无效，请从控制台链接重新打开");
      }
      return;
    }
    if (manual) showToast("刷新失败");
  }
}

async function savePatch(patch) {
  const myEpoch = ++stateEpoch;
  const startCheckinEpoch = checkinEpoch;
  configInFlight += 1;
  const prev = appState?.config;
  if (appState && prev) {
    const optimistic = { ...prev, ...patch };
    if (optimistic.brain === "workbuddy") {
      optimistic.maxConcurrent = Math.min(optimistic.maxConcurrent || 4, 4);
      optimistic.antiRecursion = true;
      optimistic.antiRecursionLocked = true;
    }
    appState.config = optimistic;
  }
  if (patch.backend === "child") {
    monitorOpen = true;
    monitorError = "";
  }
  saving = true;
  if (isEditingCheckinTime()) {
    pendingRenderAfterTimeBlur = true;
  } else {
    render();
  }

  try {
    let nextState = null;
    if (isMcpApp && mcpApp) {
      const res = await mcpApp.callServerTool({ name: "console_save_config", arguments: patch });
      if (res?.isError) throw new Error(res?.content?.[0]?.text || "save_failed");
      if (res?.structuredContent) nextState = res.structuredContent;
    } else {
      const res = await apiFetch("/api/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch)
      });
      const data = await res.json();
      if (!data?.ok) throw new Error(data?.error || "save_failed");
      if (data.state) {
        nextState = data.state;
      } else if (data.config && appState) {
        nextState = { ...appState, config: data.config };
      }
    }
    if (myEpoch !== stateEpoch) return;
    if (nextState) {
      const stabilized = stabilizeChildSession(nextState);
      if ((checkinInFlight > 0 || checkinEpoch !== startCheckinEpoch) && appState?.checkin) {
        stabilized.checkin = appState.checkin;
      }
      appState = stabilized;
      lastSig = stateSignature(stabilized);
    }
    showToast(patch.brain === "workbuddy" ? "已切换自驱模式（防套娃已开启）" : "已保存");
  } catch (err) {
    if (myEpoch !== stateEpoch) return;
    if (appState && prev) appState.config = prev;
    showToast(err?.status === 401 ? "未授权，请用带密钥链接打开" : "保存失败");
  } finally {
    configInFlight = Math.max(0, configInFlight - 1);
    saving = configInFlight + checkinInFlight > 0;
    if (myEpoch === stateEpoch) {
      if (isEditingCheckinTime()) {
        pendingRenderAfterTimeBlur = true;
      } else {
        render();
      }
    }
  }
}

async function saveCheckin(patch) {
  const myCheckinEpoch = ++checkinEpoch;
  const startStateEpoch = stateEpoch;
  checkinInFlight += 1;
  const prev = appState?.checkin;
  if (appState) {
    appState.checkin = { ...(prev || {}), ...patch };
  }
  saving = true;
  if (isEditingCheckinTime()) {
    pendingRenderAfterTimeBlur = true;
    syncCheckinMetaInPlace();
  } else {
    render();
  }

  try {
    let nextState = null;
    if (isMcpApp && mcpApp) {
      const res = await mcpApp.callServerTool({ name: "console_save_checkin", arguments: patch });
      if (res?.isError) throw new Error(res?.content?.[0]?.text || "save_failed");
      if (res?.structuredContent) nextState = res.structuredContent;
    } else {
      const res = await apiFetch("/api/checkin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch)
      });
      const data = await res.json();
      if (!data?.ok) throw new Error(data?.error || "save_failed");
      if (data.state) {
        nextState = data.state;
      } else if (data.checkin && appState) {
        nextState = { ...appState, checkin: data.checkin };
      }
    }
    if (myCheckinEpoch !== checkinEpoch) return;
    if (nextState) {
      const stabilized = stabilizeChildSession(nextState);
      if (configInFlight === 0 && stateEpoch === startStateEpoch) {
        appState = stabilized;
      } else if (appState && stabilized.checkin) {
        appState.checkin = stabilized.checkin;
      }
      lastSig = stateSignature(appState);
    }
    showToast(patch.enabled ? `已设每日 ${patch.time || "21:30"} 自动领取` : "已保存");
  } catch (err) {
    if (myCheckinEpoch !== checkinEpoch) return;
    if (appState && prev) appState.checkin = prev;
    const msg = String(err?.message || "");
    showToast(/not found|unknown tool/i.test(msg) ? "后端未重载，请先刷新 MCP 服务器" : "定时任务更新失败");
  } finally {
    checkinInFlight = Math.max(0, checkinInFlight - 1);
    saving = configInFlight + checkinInFlight > 0;
    if (myCheckinEpoch === checkinEpoch) {
      if (isEditingCheckinTime()) {
        pendingRenderAfterTimeBlur = true;
        syncCheckinMetaInPlace();
      } else {
        pendingRenderAfterTimeBlur = false;
        render();
      }
    }
  }
}

async function triggerCheckinNow() {
  try {
    if (isMcpApp && mcpApp) {
      const res = await mcpApp.callServerTool({ name: "console_run_checkin", arguments: { force: false } });
      if (res?.isError) throw new Error(res?.content?.[0]?.text || "run_failed");
    } else {
      const res = await apiFetch("/api/checkin/run", { method: "POST" });
      if (!res.ok) throw new Error("run_failed");
    }
    showToast("已在后台静默触发领取");
    setTimeout(() => refreshState(false), 5000);
    setTimeout(() => refreshState(false), 12000);
  } catch (err) {
    const msg = String(err?.message || "");
    showToast(/not found|unknown tool/i.test(msg) ? "后端未重载，请先刷新 MCP 服务器" : "触发失败");
  }
}

async function reconnectCdp() {
  if (reconnectingCdp) return;
  reconnectingCdp = true;
  render();
  showToast("正在重启 WorkBuddy 并连接 CDP...");
  try {
    if (isMcpApp && mcpApp) {
      const res = await mcpApp.callServerTool({ name: "console_reconnect_cdp", arguments: {} });
      if (res?.isError) throw new Error(res?.content?.[0]?.text || "reconnect_failed");
      if (res?.structuredContent) {
        appState = res.structuredContent;
        lastSig = stateSignature(appState);
      }
    } else {
      const res = await apiFetch("/api/cdp/reconnect", { method: "POST" });
      const data = await res.json();
      if (!data?.ok) throw new Error(data?.error || "reconnect_failed");
      if (data.state) {
        appState = data.state;
        lastSig = stateSignature(appState);
      }
    }
    showToast("CDP 9222 已上线");
  } catch (err) {
    const msg = String(err?.message || "");
    showToast(/not found|unknown tool/i.test(msg) ? "后端未重载，请先刷新 MCP 服务器" : "重连失败：" + (msg.slice(0, 32) || "请重试"));
  } finally {
    reconnectingCdp = false;
    render();
  }
}

function syncMonitorDom() {
  const stage = document.getElementById("stageWrap");
  const ph = document.getElementById("monPlaceholder");
  const badge = document.getElementById("monBadge");
  const shotBtn = document.getElementById("btnMonShot");
  const ready = Boolean(appState?.childSession?.ready);

  if (badge) {
    if (ready) {
      badge.className = "mon-badge " + (monitorDisconnected ? "off" : monitorAuto ? "live" : "paused");
      badge.textContent = monitorDisconnected ? "断连" : monitorAuto ? "LIVE" : "暂停";
      badge.setAttribute("aria-pressed", String(monitorAuto));
    } else {
      badge.className = "mon-badge off";
      badge.textContent =
        appState?.childSession?.installed && appState?.childSession?.childSessionsEnabled ? "待启动" : "已降级";
    }
  }
  if (shotBtn) {
    shotBtn.hidden = monitorAuto;
  }
  if (stage && monitorFrame?.sourceWidth && monitorFrame?.sourceHeight) {
    stage.style.setProperty("--ar", String(monitorFrame.sourceWidth / monitorFrame.sourceHeight));
  }
  if (ph) {
    if (monitorFrame) {
      ph.hidden = true;
    } else {
      ph.hidden = false;
      ph.textContent = monitorError || "正在接入画面...";
    }
  }
  refreshFrameAge();
}

async function applyIncomingFrame(frame) {
  if (!frame?.ok) return false;
  if (frame.unchanged) {
    if (monitorFrame) {
      monitorFrame.syncedAt = frame.syncedAt || Date.now();
      monitorDisconnected = false;
      monitorStale = false;
      monitorError = "";
      document.getElementById("stageWrap")?.classList.remove("busy", "stale");
      syncMonitorDom();
      return true;
    }
    return false;
  }
  const payloadB64 = frame.base64 || frame.dataUrl;
  if (!payloadB64) return false;
  const rev = Number(frame.rev) || 0;
  if (rev > 0 && monitorRev > 0 && rev < monitorRev) return true;
  let staleDecode = false;
  const drawn = await drawBase64ToCanvas(payloadB64, frame.mimeType || "image/jpeg", () => {
    if (rev > 0 && monitorRev > 0 && rev < monitorRev) {
      staleDecode = true;
      return false;
    }
    return true;
  });
  if (staleDecode) return true;
  if (!drawn) return false;
  if (rev > 0 && rev !== monitorRev) {
    lastMonitorActivityAt = Date.now();
  }
  monitorRev = rev || monitorRev;
  monitorFrame = {
    sourceWidth: frame.sourceWidth || 1440,
    sourceHeight: frame.sourceHeight || 900,
    capturedAt: frame.capturedAt || Date.now(),
    syncedAt: frame.syncedAt || Date.now(),
    rev: monitorRev
  };
  monitorDisconnected = false;
  monitorStale = false;
  monitorError = "";
  document.getElementById("stageWrap")?.classList.remove("busy", "stale");
  syncMonitorDom();
  return true;
}

async function pullMonitorFrame(manual = false) {
  if (monitorInFlight) {
    if (manual) pullQueued = true;
    return;
  }
  if (!appState?.childSession?.ready) return;
  if (!manual && (!monitorOpen || document.visibilityState === "hidden")) return;
  monitorInFlight = true;
  try {
    const sinceRev = manual || !monitorFrame ? 0 : monitorRev;
    let frame = null;
    if (isMcpApp && mcpApp) {
      const res = await mcpApp.callServerTool({
        name: "console_child_frame",
        arguments: { maxWidth: 960, quality: 74, force: manual, sinceRev }
      });
      if (res?.isError) throw new Error(res?.content?.[0]?.text || "frame_err");
      frame = res?.structuredContent || null;
    } else {
      const qs = new URLSearchParams();
      if (manual) qs.set("force", "1");
      if (sinceRev > 0) qs.set("sinceRev", String(sinceRev));
      const res = await apiFetch(`/api/child/frame?${qs.toString()}`);
      frame = await res.json();
    }
    const applied = await applyIncomingFrame(frame);
    if (!applied) {
      if (monitorFrame) {
        monitorDisconnected = true;
        monitorStale = true;
      } else if (frame?.reason) {
        monitorError = "画面暂不可用：" + String(frame.reason).slice(0, 28);
      }
      syncMonitorDom();
    }
  } catch (err) {
    const msg = String(err?.message || "");
    if (monitorFrame) {
      monitorDisconnected = true;
      monitorStale = true;
    } else {
      monitorError = /not found|unknown tool/i.test(msg) ? "请先刷新 MCP 服务器以启用离屏监工" : "画面拉取失败";
    }
    syncMonitorDom();
  } finally {
    monitorInFlight = false;
    if (pullQueued) {
      pullQueued = false;
      pullMonitorFrame(true);
    }
  }
}

async function sendMonitorAction(payload) {
  lastMonitorActivityAt = Date.now();
  const stage = document.getElementById("stageWrap");
  stage?.classList.add("busy");
  try {
    let resData = null;
    if (isMcpApp && mcpApp) {
      const res = await mcpApp.callServerTool({ name: "console_child_action", arguments: payload });
      if (res?.isError) throw new Error(res?.content?.[0]?.text || "action_failed");
      resData = res?.structuredContent || null;
    } else {
      const res = await apiFetch("/api/child/action", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      resData = await res.json();
      if (!resData?.ok) throw new Error(resData?.error || "action_failed");
    }
    if (payload.action === "launch_workbuddy") {
      showToast("正在子会话中拉起 WorkBuddy...");
      setTimeout(() => pullMonitorFrame(true), 2500);
      setTimeout(() => pullMonitorFrame(true), 6000);
      return;
    }
    // Round-trip collapse: paint piggybacked post-action frame immediately without waiting for a second RPC
    if (resData?.frame?.ok && resData.frame.base64) {
      await applyIncomingFrame(resData.frame);
    } else {
      setTimeout(() => pullMonitorFrame(true), 120);
    }
  } catch (err) {
    stage?.classList.remove("busy");
    const msg = String(err?.message || "");
    showToast(/not found|unknown tool/i.test(msg) ? "后端未重载，请先刷新 MCP 服务器" : msg.slice(0, 36) || "操作失败");
  }
}

async function triggerStartChildSession() {
  if (startingChild) return;
  startingChild = true;
  render();
  showToast("正在拉起离屏子会话...");
  try {
    if (isMcpApp && mcpApp) {
      const res = await mcpApp.callServerTool({ name: "console_child_start", arguments: {} });
      if (res?.isError) throw new Error(res?.content?.[0]?.text || "start_failed");
      if (res?.structuredContent) applyState(res.structuredContent, false);
    } else {
      const res = await apiFetch("/api/child/start", { method: "POST" });
      const data = await res.json();
      if (!data?.ok) throw new Error(data?.error || "start_failed");
      if (data.state) applyState(data.state, false);
    }
    // Keep "启动中..." locked until childSession.ready turns true or 30s elapses
    const deadline = Date.now() + 30_000;
    const pollUp = async () => {
      await refreshState(false);
      if (appState?.childSession?.ready || Date.now() >= deadline) {
        startingChild = false;
        render();
        return;
      }
      setTimeout(pollUp, 2000);
    };
    setTimeout(pollUp, 2000);
  } catch (err) {
    startingChild = false;
    render();
    const msg = String(err?.message || "");
    showToast(/not found|unknown tool/i.test(msg) ? "后端未重载，请先刷新 MCP 服务器" : msg.slice(0, 36) || "启动失败");
  }
}

async function triggerOpenWorkplace() {
  try {
    if (isMcpApp && mcpApp) {
      const res = await mcpApp.callServerTool({ name: "console_child_workplace", arguments: {} });
      if (res?.isError) throw new Error(res?.content?.[0]?.text || "workplace_failed");
    } else {
      const res = await apiFetch("/api/child/workplace", { method: "POST" });
      if (!res.ok) throw new Error("workplace_failed");
    }
    showToast("已打开独立窗口");
  } catch (err) {
    const msg = String(err?.message || "");
    showToast(/not found|unknown tool/i.test(msg) ? "后端未重载，请先刷新 MCP 服务器" : "无法打开独立窗口");
  }
}

async function monitorLoop() {
  const t0 = performance.now();
  const r = document.getElementById("stageWrap")?.getBoundingClientRect();
  if (
    monitorOpen &&
    monitorAuto &&
    r &&
    r.bottom > 0 &&
    r.top < window.innerHeight &&
    document.visibilityState === "visible" &&
    appState?.config?.backend === "child" &&
    appState?.childSession?.ready
  ) {
    await pullMonitorFrame(false);
  }
  const activeBurst = Date.now() - lastMonitorActivityAt < 6000;
  const baseInterval = activeBurst ? 280 : 800;
  setTimeout(monitorLoop, Math.max(baseInterval, (performance.now() - t0) * 2));
}

async function boot() {
  initStandaloneAuthKey();
  document.documentElement.classList.toggle("embedded", isMcpApp || isEmbeddedFrame);
  updateAdaptiveGrid();

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && monitorOpen && monitorAuto && appState?.childSession?.ready) {
      pullMonitorFrame(false);
    }
  });

  const appEl = document.getElementById("app");
  if (appEl) {
    if (typeof ResizeObserver !== "undefined") {
      new ResizeObserver(() => updateAdaptiveGrid()).observe(appEl);
    }
    appEl.addEventListener("pointermove", (e) => {
      const t = e.target.closest(".tile");
      if (!t) return;
      const r = t.getBoundingClientRect();
      t.style.setProperty("--mx", `${e.clientX - r.left}px`);
      t.style.setProperty("--my", `${e.clientY - r.top}px`);
    });
    // Delegated stage click & toolbar clicks (survives render() via keepStage)
    appEl.addEventListener("click", (e) => {
      const canvas = e.target.closest("#monCanvas");
      if (canvas) {
        if (monitorStale || !monitorFrame) return;
        const pt = stagePoint(e, canvas, monitorFrame);
        if (!pt) return;
        stageArmed = true;
        const stage = document.getElementById("stageWrap");
        if (stage) {
          const sRect = stage.getBoundingClientRect();
          const ring = document.createElement("span");
          ring.className = "tap-ring";
          ring.style.left = `${e.clientX - sRect.left}px`;
          ring.style.top = `${e.clientY - sRect.top}px`;
          stage.appendChild(ring);
          setTimeout(() => ring.remove(), 360);
        }
        sendMonitorAction({ action: "click", x: pt.x, y: pt.y });
        return;
      }
      const btn = e.target.closest("#stageBar .stage-btn");
      if (btn) {
        const action = btn.getAttribute("data-act");
        const keys = btn.getAttribute("data-keys");
        const direction = btn.getAttribute("data-dir");
        if (action === "key") sendMonitorAction({ action, keys });
        else if (action === "scroll") sendMonitorAction({ action, direction });
        else if (action) sendMonitorAction({ action });
      }
    });
    appEl.addEventListener(
      "pointerleave",
      (e) => {
        if (e.target && e.target.id === "stageWrap") stageArmed = false;
      },
      true
    );
    appEl.addEventListener(
      "wheel",
      (e) => {
        const canvas = e.target.closest("#monCanvas");
        if (!canvas || !stageArmed || monitorStale || !monitorFrame) return;
        e.preventDefault();
        if (performance.now() - wheelAt < 220) return;
        wheelAt = performance.now();
        const pt = stagePoint(e, canvas, monitorFrame);
        if (pt) {
          sendMonitorAction({
            action: "scroll",
            x: pt.x,
            y: pt.y,
            direction: e.deltaY < 0 ? "up" : "down"
          });
        }
      },
      { passive: false }
    );
  }

  if (isMcpApp) {
    mcpApp = new App({ name: "WorkBuddy Console", version: "2.1.0" }, {});
    mcpApp.ontoolresult = (result) => {
      if (result?.structuredContent) {
        applyState(result.structuredContent, false);
      }
    };
    mcpApp.onhostcontextchanged = (ctx) => {
      if (ctx?.theme) applyDocumentTheme(ctx.theme);
      if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    };
    await mcpApp.connect();
    const ctx = mcpApp.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

    await refreshState(false);
    setInterval(() => refreshState(false), 5000);
  } else {
    if (!wbAuthKey && isEmbeddedFrame) {
      handleAuthExpired();
      return;
    }
    await refreshState(false);
    if (wbAuthKey) {
      try {
        const es = new EventSource(`/events?k=${encodeURIComponent(wbAuthKey)}`);
        sseSource = es;
        es.addEventListener("state", (ev) => {
          if (configInFlight > 0 || checkinInFlight > 0) return;
          try {
            applyState(JSON.parse(ev.data), false);
          } catch {}
        });
        es.onerror = () => {
          if (!wbAuthKey || es.readyState === EventSource.CLOSED) {
            handleAuthExpired();
          }
        };
      } catch {}
    }
  }

  monitorLoop();
}

boot();

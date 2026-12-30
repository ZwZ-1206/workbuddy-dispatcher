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
  { id: "cn-fast", edition: "cn", backend: "fast", label: "WorkBuddy 国内版 · 隐形快传" },
  { id: "ai-cdp", edition: "ai", backend: "cdp", label: "WorkBuddy AI · CDP" },
  { id: "cn-cli", edition: "cn", backend: "cli", label: "CodeBuddy CLI" }
];

let appState = null;
let lastSig = "";
let saving = false;
let reconnectingCdp = false;
let toastMsg = "";
let toastTimer = null;

// UI persistence states across re-renders
let snippetOpen = false;
let drawerOpen = false;
let histPage = 1;
let selectedId = null;
let detailEnter = false;
let gridCols = 2;
let pageSize = 4;

const VOLATILE_KEYS = new Set(["now", "timestamp", "serverTime", "checkedAt", "polledAt"]);

function stateSignature(state) {
  try {
    return JSON.stringify(state, (key, val) => (VOLATILE_KEYS.has(key) ? undefined : val));
  } catch {
    return String(Date.now());
  }
}

function applyState(next, force = false) {
  if (!next) return;
  const sig = stateSignature(next);
  if (sig === lastSig && !force) return;
  lastSig = sig;
  appState = next;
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

// Normalize all internal states into 3 clean UI states: 进行中 / 已完成 / 失败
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
  let t = String(item.task || "")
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

  const checkinBadgeText = checkin.todayClaimed
    ? "今日已领"
    : checkin.enabled
      ? "系统托管"
      : "未开启";

  const isSelfBrain = cfg.brain === "workbuddy";
  const brainLabel = BRAINS.find((b) => b.id === cfg.brain)?.label || cfg.brain || "Antigravity";
  const workerObj =
    WORKERS.find((w) => w.edition === cfg.workerEdition && w.backend === cfg.backend) || WORKERS[0];

  const statusText = active.length > 0 ? `${active.length} 进行中` : "空闲";
  const statusClass = active.length > 0 ? "RUNNING" : "IDLE";
  const isFastMode = cfg.backend === "fast";
  const isCliMode = cfg.backend === "cli";
  const cdpOnline = Boolean(desktop.reachable || appState.cdpReachable);
  const fastReady = Boolean(appState.fastReady || appState.ok);
  const subStatusHtml = isFastMode
    ? `<span class="${fastReady ? "ok-txt" : "warn-txt"}">隐形快传 ${appState.fastRunning ? "就绪" : "待唤醒"}</span>`
    : isCliMode
      ? `<span class="ok-txt">CLI 无头通道</span>`
      : `<span class="${cdpOnline ? "ok-txt" : "warn-txt"}">CDP ${cfg.cdpPort || 9222} ${cdpOnline ? "在线" : "离线"}</span>`;
  const snippet = buildConfigSnippet(cfg.brain, appState.serverScriptPath);

  // Merge active tasks on top of history for the unified 3-state card drawer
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
            !isFastMode && !isCliMode && !cdpOnline
              ? `<button class="btn-primary" id="btnReconnectCdp" ${reconnectingCdp ? "disabled" : ""}>${reconnectingCdp ? "重连中..." : "连接 CDP"}</button>`
              : ""
          }
          <button class="btn-ghost" id="btnRefresh">刷新</button>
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
            <span class="checkin-meta ${checkin.todayClaimed ? "ok-txt" : ""}">${esc(checkinBadgeText)}</span>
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
    </div>
    <div id="toast" class="toast ${toastMsg ? "show" : ""}">${esc(toastMsg)}</div>
  `;

  bindEvents(totalPages);
}

function bindEvents(totalPages) {
  document.getElementById("btnRefresh")?.addEventListener("click", () => refreshState(true));

  document.getElementById("btnReconnectCdp")?.addEventListener("click", () => reconnectCdp());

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
    const timeVal = document.getElementById("checkinTime")?.value || appState?.checkin?.time || "21:30";
    saveCheckin({ enabled: Boolean(e.target.checked), time: timeVal });
  });

  document.getElementById("checkinTime")?.addEventListener("change", (e) => {
    const timeVal = String(e.target.value || "").trim();
    if (/^([01]\d|2[0-3]):([0-5]\d)$/.test(timeVal)) {
      saveCheckin({ enabled: true, time: timeVal });
    }
  });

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

setInterval(() => {
  document.querySelectorAll("[data-clock]").forEach((el) => {
    const started = Number(el.getAttribute("data-clock"));
    if (Number.isFinite(started) && started > 0) {
      el.textContent = fmtClock(Date.now() - started);
    }
  });
}, 1000);

const isMcpApp = window.parent !== window;
let mcpApp = null;

async function refreshState(manual = false) {
  try {
    if (isMcpApp && mcpApp) {
      const res = await mcpApp.callServerTool({ name: "console_get_state", arguments: {} });
      if (res?.structuredContent) {
        applyState(res.structuredContent, manual);
        if (manual) showToast("已刷新");
      }
    } else if (!isMcpApp) {
      const res = await fetch("/api/state");
      const next = await res.json();
      applyState(next, manual);
      if (manual) showToast("已刷新");
    }
  } catch {
    if (manual) showToast("刷新失败");
  }
}

async function savePatch(patch) {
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
  saving = true;
  render();

  try {
    if (isMcpApp && mcpApp) {
      const res = await mcpApp.callServerTool({ name: "console_save_config", arguments: patch });
      if (res?.structuredContent) {
        appState = res.structuredContent;
        lastSig = stateSignature(appState);
      }
    } else {
      const res = await fetch("/api/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch)
      });
      const data = await res.json();
      if (data?.state) {
        appState = data.state;
        lastSig = stateSignature(appState);
      } else if (data?.config && appState) {
        appState.config = data.config;
        lastSig = stateSignature(appState);
      }
    }
    showToast(patch.brain === "workbuddy" ? "已切换自驱模式（防套娃已开启）" : "已保存");
  } catch {
    if (appState && prev) appState.config = prev;
    showToast("保存失败");
  } finally {
    saving = false;
    render();
  }
}

async function saveCheckin(patch) {
  const prev = appState?.checkin;
  if (appState) {
    appState.checkin = { ...(prev || {}), ...patch };
  }
  saving = true;
  render();

  try {
    if (isMcpApp && mcpApp) {
      const res = await mcpApp.callServerTool({ name: "console_save_checkin", arguments: patch });
      if (res?.isError) {
        const msg = res?.content?.[0]?.text || "save_failed";
        throw new Error(msg);
      }
      if (res?.structuredContent) {
        appState = res.structuredContent;
        lastSig = stateSignature(appState);
      }
    } else {
      const res = await fetch("/api/checkin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch)
      });
      const data = await res.json();
      if (!data?.ok) throw new Error(data?.error || "save_failed");
      if (data.state) {
        appState = data.state;
        lastSig = stateSignature(appState);
      } else if (data.checkin && appState) {
        appState.checkin = data.checkin;
        lastSig = stateSignature(appState);
      }
    }
    showToast(patch.enabled ? `已设每日 ${patch.time || "21:30"} 系统定时领取` : "已关闭每日定时领取");
  } catch (err) {
    if (appState && prev) appState.checkin = prev;
    const msg = String(err?.message || "");
    showToast(/not found|unknown tool/i.test(msg) ? "后端未重载，请先刷新 MCP 服务器" : "定时任务更新失败");
  } finally {
    saving = false;
    render();
  }
}

async function triggerCheckinNow() {
  try {
    if (isMcpApp && mcpApp) {
      const res = await mcpApp.callServerTool({ name: "console_run_checkin", arguments: { force: false } });
      if (res?.isError) throw new Error(res?.content?.[0]?.text || "run_failed");
    } else {
      const res = await fetch("/api/checkin/run", { method: "POST" });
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
      const res = await fetch("/api/cdp/reconnect", { method: "POST" });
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

async function boot() {
  document.documentElement.classList.toggle("embedded", isMcpApp);
  updateAdaptiveGrid();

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
  }

  if (isMcpApp) {
    mcpApp = new App({ name: "WorkBuddy Console", version: "1.5.0" }, {});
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
    await refreshState(false);
    try {
      const es = new EventSource("/events");
      es.addEventListener("state", (ev) => {
        try {
          applyState(JSON.parse(ev.data), false);
        } catch {}
      });
    } catch {}
  }
}

boot();

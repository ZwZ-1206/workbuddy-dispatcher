---
name: delegate-workbuddy
description: >-
  Offload heavy read-only codebase exploration, multi-file audits, architecture
  analysis, long-log triage, and logged-in Chrome web/forum/docs research to
  the local `workbuddy-dispatcher` MCP server (`dispatch_workbuddy` /
  `workbuddy_bridge_status` v2.1.0) via zero-disruption Windows Child Sessions
  (`desktop-childsession`, 0 host focus/mouse/clipboard interference, with
  Win11 Home `desktop-fast`, `desktop-cdp`, and `cli` fallbacks and staggered
  parallel async dispatch). 适用场景：大仓库/多文件只读探路、全仓审计、长日志排查、
  省主模型额度派单 WorkBuddy、以及复用本地已登录 Chrome 扩展逛论坛/抓资料的网页调研任务。
---

# Delegate Heavy Read-Only & Chrome Research Tasks to `workbuddy-dispatcher` (v2.1.0)

Follow these **four rules** across all sessions to save main-agent quota while keeping engineering quality, safety, and user experience rock-solid:

## 1. 小活不派单（Keep Small Work Local）
- Tasks involving **1–2 small files** or **a few hundred lines of changes** must be handled directly by the main (brain) agent.
- Do NOT dispatch quick targeted lookups, small edits, or trivial fixes to WorkBuddy (handoff overhead outweighs savings).

## 2. 核心重活不盲信报告（Never Blindly Trust Reports on Core Changes）
- **Architecture design and critical code modifications** must always be executed directly by the main agent.
- Before modifying any core logic based on a WorkBuddy report, **always read and verify the referenced source lines and surrounding dependencies directly** so compressed summaries never hide edge cases.

## 3. 纯体力活双通道分流（Dual-Channel Offloading via `v2.0.0` MCP）

### Channel A — Local Heavy Read-Only Tasks (`dispatch_workbuddy`)
Use `dispatch_workbuddy` for full-repo mapping, multi-doc synthesis, multi-file read-only audits, and long-log triage:
- **Zero-Disruption Child Session Backend (`desktop-childsession`, v2.0 default)**:
  - Runs WorkBuddy inside an isolated off-screen Windows Child Session (Win11 Pro/Enterprise + BgDesk): **0 host focus loss, 0 mouse jump, 0 clipboard pollution, 0 taskbar clutter**.
  - On Win11 Home or systems without BgDesk, automatically falls back to `desktop-fast` (or honors `desktop-cdp` / `cli` configured in the Control Console).
- **Key `v2.0.0` Parameters**:
  - `tier`: `"free"` (default, `Hy4.1 flash`, 0 credits) for routine inventory/summaries/recon; `"flagship"` (paid credits) for complex cross-module audits or hard root-cause debugging.
  - `reportFile`: relative Markdown path inside `cwd` (default `"workbuddy_report.md"`).
  - `sourceConversation` & `summary` (recommended): pass a short 4–12 char label of the current conversation topic as `sourceConversation`, and a crisp 8–20 char task title as `summary` so Control Console log cards stay readable.
  - `waitForCompletion`:
    - `true` (default) for fast local tasks expected to finish within ~2 minutes.
    - **`false`** for long multi-file or multi-page tasks (>2 minutes): returns `DISPATCHED_ASYNC` immediately so the host never hits MCP call timeouts.
  - `strictSections`: **`false` by default** (accepts any structured Markdown report with headings, preventing false rework loops). Only set `true` when exact `## 结论` / `## 关键文件` headings are required.
- **Staggered Parallel Fan-Out（错峰点火真并发）**:
  - The main agent CAN safely dispatch multiple independent `dispatch_workbuddy` calls in the same turn, as long as each task has `waitForCompletion: false` and a **distinct `reportFile`**.
  - All engines share a unified cross-process heartbeat lock (`~/.workbuddy-dispatcher/ignition.lock`): it holds the lock only during the brief "New Task → paste prompt → Enter" window, then releases immediately so queued tasks ignite right away while earlier sessions run concurrently in the background.
  - Track all concurrent tasks via `workbuddy_bridge_status` → `liveDashboard.activeTasks[]` (`reportExists`, `reportBytes`, `elapsedSec`).
- **Silent Live Monitoring (`workbuddy_bridge_status`)**:
  - Call `workbuddy_bridge_status` (`includeLivePreview: true`, `maxPreviewChars: 1600`) to inspect active tasks, backend readiness, and live progress with **zero host focus stealing**.
  - For `DISPATCHED_ASYNC` tasks, do **NOT** busy-poll in a tight loop:
    - If your host provides a non-blocking timer/scheduler (e.g., Antigravity `schedule` with `TimerCondition: "any"`), set **30 seconds for the first post-dispatch check** (to catch early errors or rate-limit banners) and **3–5 minutes for subsequent checks** until the report lands on disk.
    - If your host has **no non-blocking scheduler** (e.g., Claude Code / Codex CLI / Cursor), wait calmly with a low-frequency sleep (`Start-Sleep -Seconds 30` / `sleep 30`, then 120–180s intervals) followed by `workbuddy_bridge_status` so you verify and read the completed report before closing the turn.
- **Circuit Breaker & Failure Handling**:
  - In synchronous mode, up to **2 automatic reworks** are allowed.
  - On `CIRCUIT_OPEN`, `TIMEOUT_HANDOFF`, `HOST_INSTANCE_CONFLICT`, or `ERROR_HANDOFF`, **stop retrying immediately**: report the blocker clearly or take over directly in the main agent.

### Channel B — Logged-In Chrome Browser Research (Mandatory Chrome Plugin Rule)
When a task requires browsing logged-in sites (forums, internal portals, docs, course sites) or collecting web materials:
- **Cross-Session Chrome Advantage**: Even when WorkBuddy runs in the off-screen Child Session (`desktop-childsession`), it connects directly to the user's host Chrome extension over Windows Named Pipe (`wb-browser-*`) — keeping work invisible while letting the user complete any unexpected QR/login right on their main desktop without switching sessions.
- **Preferred Dispatch**: Call `dispatch_workbuddy` with **`waitForCompletion: false`**, `strictSections: false`, `tier: "free"`, and a distinct `reportFile` inside `cwd`. Multiple independent Chrome tasks can run in parallel in separate tabs.
- **Mandatory Prompt Clauses (Never Omit)**:
  1. **Chrome plugin only**: 「全程在本地已登录的 Chrome 浏览器中通过插件操作，严禁使用 WorkBuddy 内置浏览器」
  2. **Silent tab isolation & no focus steal**: 「全程静默后台执行：新建独立后台标签页操作，不要关闭或切换其他标签页；优先通过 DOM 文本提取或浏览器网页内视口截图读取内容，严禁调用系统级桌面截屏、严禁激活/置顶 Chrome 窗口抢占前台焦点」
  3. **Read-only safety boundary** (unless the user explicitly asks to write): 「仅执行只读浏览、检索与整理，严禁发帖、回帖、点赞、私信或改动任何账号设置」
  4. **Explicit report path**: State the exact target path inside `cwd` so WorkBuddy writes the Markdown report cleanly to disk.
- Track parallel completion via each task's `reportFile` (`workbuddy_bridge_status` → `liveDashboard.activeTasks[]`).

## 4. 透明回执规则（Mandatory Handoff Badge）
After completing any **code modification, full-repo exploration, or research task**, append a single-line `[分工回执]` badge at the end of the reply (use the actual backend reported by `workbuddy-dispatcher`: `desktop-childsession` / `desktop-fast` / `desktop-cdp` / `cli`):
- **Handled solely by the main agent**:
  `[分工回执] 本次由主 Agent 独立完成（未派单 WorkBuddy）`
- **Offloaded via `dispatch_workbuddy` MCP (Completed)**:
  `[分工回执] 已调用 WorkBuddy（后端：<backend>，模型：<model>，档位：免费 free / 消耗积分 flagship，返工：<reworkCount> 次）+ 主 Agent 复核验收`
- **Offloaded via `dispatch_workbuddy` MCP (Async Dispatched)**:
  `[分工回执] 已异步派单 WorkBuddy（后端：<backend>，档位：免费 free / 消耗积分 flagship，目标产物：<reportFile>），静默后台执行中，完成后复核验收`

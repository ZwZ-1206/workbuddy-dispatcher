#!/usr/bin/env node
/**
 * workbuddy-dispatcher v2.1.0 — Universal local stdio MCP server + Dual-Mode Control Console
 * - Works with Antigravity (native MCP App side-pane & sidebar console), DeepSeek Harness,
 *   Claude Code, Codex CLI, Cursor, and WorkBuddy self-orchestration (with anti-recursion guardrail).
 * - Default backend: Zero-disruption Windows Child Session (`desktop-childsession` via BgDesk, 0 focus loss).
 * - Fallback/optional backends: `desktop-fast` (Win11 Home), `desktop-cdp` (AI/legacy CDP), `cli` (CodeBuddy CLI).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { getUiCapability } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { resolveWorkBuddyInstall, warmupDesktopExeCache } from "./config.mjs";
import { loadConsoleConfig, saveConsoleConfig } from "./console-config.mjs";
import { executeDispatchLoop } from "./dispatcher.mjs";
import { probeCdpPort, inspectWorkBuddyViaCdp, reconnectWorkBuddyCdp } from "./cdp-sender.mjs";
import { probeFastDesktopStatusAsync } from "./fast-sender.mjs";
import {
  probeChildSessionStatus,
  startChildSessionHost,
  openChildSessionWorkplace,
  captureChildSessionFrame,
  performChildSessionAction,
  closeChildSessionStream
} from "./child-session-sender.mjs";
import { startDashboard } from "./dashboard.mjs";
import { getCheckinStatusAsync, configureCheckin, runCheckinNow } from "./checkin-scheduler.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_SCRIPT_PATH = path.resolve(__dirname, "index.mjs");
const CONSOLE_HTML_PATH = path.resolve(__dirname, "..", "dist", "console-app.html");
const CONSOLE_APP_URI = "ui://workbuddy-console/app.html";

const dashboard = await startDashboard();
warmupDesktopExeCache();

let cleanedUp = false;
const cleanup = () => {
  if (cleanedUp) return;
  cleanedUp = true;
  try { closeChildSessionStream(); } catch {}
  try { dashboard.close(); } catch {}
};
process.on("SIGINT", () => { cleanup(); process.exit(0); });
process.on("SIGTERM", () => { cleanup(); process.exit(0); });
process.on("exit", cleanup);
process.on("unhandledRejection", (err) => {
  console.error("[workbuddy-dispatcher] unhandledRejection:", err?.message || err);
});
process.stdin.on("end", () => { cleanup(); process.exit(0); });
process.stdin.on("close", () => { cleanup(); process.exit(0); });
process.stdout.on("error", () => { cleanup(); process.exit(0); });

const server = new McpServer(
  {
    name: "workbuddy-dispatcher",
    version: "2.1.0"
  },
  {
    debouncedNotificationMethods: ["notifications/tools/list_changed"]
  }
);

async function buildConsolePayload({ includeLivePreview = true, maxPreviewChars = 800, forceCheckinRefresh = false } = {}) {
  const install = resolveWorkBuddyInstall();
  const config = loadConsoleConfig();
  const [checkin, childSession, cdpProbe, fastProbe, snap] = await Promise.all([
    getCheckinStatusAsync(forceCheckinRefresh),
    probeChildSessionStatus(false),
    install.backend === "desktop-cdp" ? probeCdpPort(install.cdpPort, 800) : Promise.resolve(null),
    install.backend === "desktop-fast" || install.backend === "desktop-childsession"
      ? probeFastDesktopStatusAsync(install.edition, install.desktopExePath)
      : Promise.resolve(null),
    typeof dashboard.getSnapshot === "function" ? dashboard.getSnapshot() : Promise.resolve(null)
  ]);
  const desktopLive =
    install.backend === "desktop-cdp" && includeLivePreview && cdpProbe?.ok
      ? await inspectWorkBuddyViaCdp({ port: install.cdpPort, maxChars: maxPreviewChars })
      : install.backend === "desktop-childsession"
        ? { ok: Boolean(childSession.ready || fastProbe?.ok), reachable: Boolean(childSession.ready), isBusy: false }
        : { ok: Boolean(fastProbe?.ok), reachable: Boolean(fastProbe?.running), isBusy: false };
  return {
    ok: install.backend === "desktop-childsession"
      ? Boolean(childSession.ready || fastProbe?.ok)
      : install.backend === "desktop-fast"
        ? Boolean(fastProbe?.ok)
        : install.backend === "desktop-cdp"
          ? Boolean(cdpProbe?.ok || install.desktopExePath)
          : Boolean(install.cliPath),
    config,
    checkin,
    childSession,
    backend: install.backend,
    edition: install.edition,
    cdpPort: install.cdpPort,
    cdpReachable: Boolean(cdpProbe?.ok),
    fastReady: Boolean(fastProbe?.ok),
    fastRunning: Boolean(fastProbe?.running),
    desktopExePath: install.desktopExePath,
    dashboardUrl: dashboard.baseUrl || null,
    serverScriptPath: SERVER_SCRIPT_PATH,
    liveDashboard: snap?.liveDashboard || {
      status: snap?.status || "IDLE",
      activeCount: 0,
      activeTasks: [],
      current: null,
      stats: snap?.stats || {},
      history: snap?.history || []
    },
    desktopLive
  };
}

// 1. Register MCP App UI resource (SEP-1865) for Antigravity native side-pane & left-sidebar console
server.registerResource(
  "workbuddy-console-ui",
  CONSOLE_APP_URI,
  {
    title: "WorkBuddy 控制台",
    description: "Interactive Brain x Worker Control Console & live concurrent monitor",
    mimeType: "text/html;profile=mcp-app",
    _meta: {
      ui: {
        prefersBorder: false
      }
    }
  },
  async () => {
    const html = fs.existsSync(CONSOLE_HTML_PATH)
      ? fs.readFileSync(CONSOLE_HTML_PATH, "utf8")
      : "<!doctype html><html><body><p>Console UI bundle missing. Run <code>npm run build:ui</code>.</p></body></html>";
    return {
      contents: [
        {
          uri: CONSOLE_APP_URI,
          mimeType: "text/html;profile=mcp-app",
          text: html
        }
      ]
    };
  }
);

// 2. Open Console tool (exposed in Antigravity side-pane "+" menu and left sidebar)
server.registerTool(
  "open_workbuddy_console",
  {
    title: "WorkBuddy 控制台",
    description: "Open the interactive WorkBuddy Control Console to select Brain & Worker, toggle anti-recursion guardrails, copy universal MCP configs, and monitor concurrent tasks live.",
    inputSchema: {},
    _meta: {
      ui: {
        resourceUri: CONSOLE_APP_URI
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "WorkBuddy 控制台" },
          { type: "global", title: "WorkBuddy 控制台" }
        ]
      }
    }
  },
  async () => {
    const payload = await buildConsolePayload({ includeLivePreview: true, maxPreviewChars: 800 });
    const clientName = String(server.server.getClientVersion?.()?.name || "");
    const allowAuthedLink = payload.config.brain !== "workbuddy" && !/workbuddy|codebuddy/i.test(clientName);
    const consoleLink = allowAuthedLink ? (dashboard.url || "disabled") : (dashboard.baseUrl || "disabled");
    return {
      content: [
        {
          type: "text",
          text: `WorkBuddy 控制台已就绪（大脑：${payload.config.brain} → 苦力：${payload.backend}/${payload.edition}，防套娃：${payload.config.antiRecursion ? "开启" : "关闭"}，最大并发：${payload.config.maxConcurrent}，独立窗口地址：${consoleLink}）。`
        }
      ],
      structuredContent: payload
    };
  }
);

// 3. App-only tools (called exclusively by the Console UI over JSON-RPC, hidden from LLM)
// Automatically disabled at handshake for non-MCP-App hosts (Claude Code, Codex, Cursor, WorkBuddy self-drive)
const appOnlyTools = [];

appOnlyTools.push(
  server.registerTool(
    "console_get_state",
    {
      title: "Console Get State",
      description: "Internal app-only state reader for the WorkBuddy Control Console.",
      inputSchema: {},
      _meta: {
        ui: { visibility: ["app"] }
      }
    },
    async () => {
      const payload = await buildConsolePayload({ includeLivePreview: true, maxPreviewChars: 600 });
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: payload
      };
    }
  )
);

appOnlyTools.push(
  server.registerTool(
    "console_save_config",
    {
      title: "Console Save Config",
      description: "Internal app-only live config writer for the WorkBuddy Control Console.",
      inputSchema: {
        brain: z.enum(["antigravity", "dsh", "claude-code", "codex", "cursor", "workbuddy"]).optional(),
        workerEdition: z.enum(["cn", "ai"]).optional(),
        backend: z.enum(["child", "fast", "cdp", "cli"]).optional(),
        defaultTier: z.enum(["free", "flagship"]).optional(),
        maxConcurrent: z.number().int().min(1).max(6).optional(),
        antiRecursion: z.boolean().optional(),
        autoConfirmCredits: z.boolean().optional(),
        cdpPort: z.number().int().min(1024).max(65535).optional()
      },
      _meta: {
        ui: { visibility: ["app"] }
      }
    },
    async (patch) => {
      saveConsoleConfig(patch || {});
      if (typeof dashboard.broadcast === "function") dashboard.broadcast();
      const payload = await buildConsolePayload({ includeLivePreview: true, maxPreviewChars: 600 });
      return {
        content: [{ type: "text", text: "saved" }],
        structuredContent: payload
      };
    }
  )
);

appOnlyTools.push(
  server.registerTool(
    "console_save_checkin",
    {
      title: "Console Save Daily Check-in",
      description: "Internal app-only Windows Task Scheduler writer for WorkBuddy daily 100-credit check-in.",
      inputSchema: {
        enabled: z.boolean().optional(),
        time: z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/).optional()
      },
      _meta: {
        ui: { visibility: ["app"] }
      }
    },
    async (patch) => {
      await configureCheckin(patch || {});
      if (typeof dashboard.broadcast === "function") dashboard.broadcast();
      const payload = await buildConsolePayload({ includeLivePreview: true, maxPreviewChars: 600, forceCheckinRefresh: true });
      return {
        content: [{ type: "text", text: "checkin_saved" }],
        structuredContent: payload
      };
    }
  )
);

appOnlyTools.push(
  server.registerTool(
    "console_run_checkin",
    {
      title: "Console Run Daily Check-in",
      description: "Internal app-only trigger to run WorkBuddy daily check-in immediately in background.",
      inputSchema: {
        force: z.boolean().optional()
      },
      _meta: {
        ui: { visibility: ["app"] }
      }
    },
    async ({ force = false } = {}) => {
      const res = runCheckinNow({ force });
      return {
        content: [{ type: "text", text: "checkin_started" }],
        structuredContent: res
      };
    }
  )
);

appOnlyTools.push(
  server.registerTool(
    "console_reconnect_cdp",
    {
      title: "Console Reconnect CDP",
      description: "Internal app-only one-click recovery that restarts WorkBuddy with --remote-debugging-port when offline (e.g. after auto-update).",
      inputSchema: {},
      _meta: {
        ui: { visibility: ["app"] }
      }
    },
    async () => {
      const install = resolveWorkBuddyInstall();
      await reconnectWorkBuddyCdp({
        port: install.cdpPort,
        exePath: install.desktopExePath,
        edition: install.edition
      });
      if (typeof dashboard.broadcast === "function") dashboard.broadcast();
      const payload = await buildConsolePayload({ includeLivePreview: true, maxPreviewChars: 600, forceCheckinRefresh: true });
      return {
        content: [{ type: "text", text: "cdp_reconnected" }],
        structuredContent: payload
      };
    }
  )
);

appOnlyTools.push(
  server.registerTool(
    "console_child_start",
    {
      title: "Console Start Child Session",
      description: "Internal app-only trigger to start Windows Child Session host via BgDesk.",
      inputSchema: {},
      _meta: { ui: { visibility: ["app"] } }
    },
    async () => {
      const res = await startChildSessionHost();
      if (typeof dashboard.broadcast === "function") dashboard.broadcast();
      const payload = await buildConsolePayload({ includeLivePreview: false });
      return {
        content: [{ type: "text", text: "child_session_starting" }],
        structuredContent: { ...payload, startResult: res }
      };
    }
  )
);

appOnlyTools.push(
  server.registerTool(
    "console_child_frame",
    {
      title: "Console Child Session Frame",
      description: "Internal app-only low-latency JPEG frame reader (with sinceRev delta skip) for the embedded Live Viewport.",
      inputSchema: {
        maxWidth: z.number().int().min(320).max(1440).optional(),
        quality: z.number().int().min(40).max(92).optional(),
        force: z.boolean().optional(),
        sinceRev: z.number().int().min(0).optional()
      },
      _meta: { ui: { visibility: ["app"] } }
    },
    async ({ maxWidth = 960, quality = 74, force = false, sinceRev = 0 } = {}) => {
      const frame = await captureChildSessionFrame({ maxWidth, quality, force, sinceRev });
      return {
        content: [{ type: "text", text: frame.ok ? (frame.unchanged ? "frame_unchanged" : "frame_ok") : String(frame.reason || "frame_err") }],
        structuredContent: frame
      };
    }
  )
);

appOnlyTools.push(
  server.registerTool(
    "console_child_action",
    {
      title: "Console Child Session Action",
      description: "Internal app-only interactive click/key/scroll/launch bridge for the Live Viewport.",
      inputSchema: {
        action: z.enum(["click", "key", "scroll", "launch_workbuddy"]),
        x: z.number().optional(),
        y: z.number().optional(),
        keys: z.string().max(64).optional(),
        direction: z.enum(["up", "down"]).optional()
      },
      _meta: { ui: { visibility: ["app"] } }
    },
    async (args) => {
      const install = resolveWorkBuddyInstall();
      const res = await performChildSessionAction({
        ...args,
        edition: install.edition,
        exePath: install.desktopExePath
      });
      return {
        content: [{ type: "text", text: "action_ok" }],
        structuredContent: res
      };
    }
  )
);

appOnlyTools.push(
  server.registerTool(
    "console_child_workplace",
    {
      title: "Console Open Child Session Workplace",
      description: "Internal app-only trigger to open BgDesk 31fps standalone app window.",
      inputSchema: {},
      _meta: { ui: { visibility: ["app"] } }
    },
    async () => {
      const res = await openChildSessionWorkplace();
      return {
        content: [{ type: "text", text: "workplace_opened" }],
        structuredContent: res
      };
    }
  )
);

// Enforce strict app-only isolation: hide & disable console_* tools on MCP hosts that do not support SEP-1865 UI
// Fail-closed: disable all app-only tools BEFORE transport connect (zero tools/list_changed spam on non-UI hosts).
// Re-enable them only after handshake confirms an MCP App-capable host (e.g. Antigravity).
for (const tool of appOnlyTools) {
  if (tool && typeof tool.disable === "function") tool.disable();
}

server.server.oninitialized = () => {
  try {
    const caps = server.server.getClientCapabilities?.();
    const clientName = String(server.server.getClientVersion?.()?.name || "");
    const supportsMcpApps =
      Boolean(getUiCapability(caps)) ||
      Boolean(caps?.experimental?.["io.modelcontextprotocol/ui"]) ||
      Boolean(caps?.extensions?.["com.google.antigravity/ui"]) ||
      /antigravity|jetski/i.test(clientName);
    if (supportsMcpApps) {
      for (const tool of appOnlyTools) {
        if (tool && typeof tool.enable === "function") tool.enable();
      }
    }
  } catch {}
};

// 4. Universal status tool (compatible with every MCP host)
server.tool(
  "workbuddy_bridge_status",
  "Silently inspect WorkBuddy dispatch backend (Child Session / Fast / CDP / CLI), live running task status, concurrent activeTasks, and real-time Desktop WorkBuddy progress without stealing focus or taking host screenshots.",
  {
    includeLivePreview: z
      .boolean()
      .optional()
      .default(true)
      .describe("When true (default), silently reads Desktop WorkBuddy's current status/output via Child Session OCR or CDP without stealing host focus."),
    maxPreviewChars: z
      .number()
      .int()
      .min(200)
      .max(6000)
      .optional()
      .default(1600)
      .describe("Maximum tail characters to return from Desktop WorkBuddy's live transcript.")
  },
  {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: false
  },
  async ({ includeLivePreview = true, maxPreviewChars = 1600 } = {}) => {
    const install = resolveWorkBuddyInstall();
    const payload = await buildConsolePayload({ includeLivePreview, maxPreviewChars });
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              ok: payload.ok,
              brain: payload.config.brain,
              backend: install.backend,
              edition: install.edition,
              antiRecursion: install.antiRecursion,
              maxConcurrent: install.maxConcurrent,
              cdpPort: install.cdpPort,
              cdpReachable: payload.cdpReachable,
              childSession: payload.childSession,
              desktopExePath: install.desktopExePath,
              cliPath: install.cliPath,
              models: install.models,
              timeoutMs: install.timeoutMs,
              maxRework: install.maxRework,
              maxTurns: install.maxTurns,
              dashboardUrl: dashboard.baseUrl || null,
              liveDashboard: {
                status: payload.liveDashboard.status,
                activeCount: payload.liveDashboard.activeCount,
                activeTasks: payload.liveDashboard.activeTasks.map((t) => ({
                  id: t.id,
                  tier: t.tier,
                  model: t.model,
                  reportFile: t.reportFile,
                  reportPath: t.reportPath,
                  reportExists: Boolean(t.reportExists),
                  reportBytes: Number(t.reportBytes) || 0,
                  elapsedSec: Math.round((Date.now() - (t.startedAt || Date.now())) / 1000)
                })),
                current: payload.liveDashboard.current,
                lastRecord: payload.liveDashboard.history?.[0] || null
              },
              desktopLive: payload.desktopLive
            },
            null,
            2
          )
        }
      ]
    };
  }
);

// 5. Universal dispatch tool (supports staggered parallel fan-out + anti-recursion guardrails)
server.tool(
  "dispatch_workbuddy",
  "Dispatch a heavy read-only codebase exploration, audit, or browser research task to local WorkBuddy (zero-disruption Child Session by default, with Fast / CDP / CLI fallback and staggered parallel ignition). Set waitForCompletion=false for long or parallel tasks (>2 min) and poll progress silently with workbuddy_bridge_status.",
  {
    task: z
      .string()
      .min(1)
      .describe("Clear, self-contained read-only analysis task for WorkBuddy."),
    cwd: z
      .string()
      .optional()
      .describe("Target project directory (strictly confines report output inside this directory)."),
    tier: z
      .enum(["free", "flagship"])
      .optional()
      .describe("Model tier: 'free' for routine exploration/summaries, 'flagship' for complex/hard analysis (defaults to console setting)."),
    model: z
      .string()
      .optional()
      .describe("Optional explicit model ID override (used in CLI mode or reported in metadata)."),
    reportFile: z
      .string()
      .optional()
      .default("workbuddy_report.md")
      .describe("Relative path inside cwd where the structured Markdown report must be written (default: 'workbuddy_report.md')."),
    waitForCompletion: z
      .boolean()
      .optional()
      .default(true)
      .describe("Wait synchronously for report arrival (default true). Set false for long or parallel Chrome/codebase tasks to return immediately without hitting MCP 3-minute timeouts."),
    sourceConversation: z
      .string()
      .optional()
      .describe("Optional short label of the originating conversation/session (shown as '对话来源' in the Console)."),
    summary: z
      .string()
      .optional()
      .describe("Optional ultra-concise 8-20 char task summary (shown as '对话指向' in the Console)."),
    strictSections: z
      .boolean()
      .optional()
      .default(false)
      .describe("Require exact `## 结论` and `## 关键文件` headings (default false; accepts any structured Markdown report with headings).")
  },
  async ({ task, cwd, tier, model, reportFile, waitForCompletion, sourceConversation, summary, strictSections }) => {
    const install = resolveWorkBuddyInstall();
    const effectiveTier = tier || install.defaultTier || "free";
    let result;
    try {
      result = await executeDispatchLoop({
        install,
        task,
        cwd,
        tier: effectiveTier,
        modelOverride: model || "",
        reportFile,
        waitForCompletion,
        sourceConversation: sourceConversation || "",
        summary: summary || "",
        strictSections,
        onProgress: dashboard.onProgress
      });
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `[workbuddy-dispatcher 参数/执行异常] ${err.message}`
          }
        ]
      };
    }

    if (result.status === "OK") {
      const header = `[workbuddy-dispatcher OK] backend=${result.backend || install.backend} | tier=${result.tier} | model=${result.model} | attempts=${result.attempts} (rework=${result.reworkCount}) | elapsed=${(result.elapsedMs / 1000).toFixed(1)}s | report=${result.reportPath}`;
      return {
        content: [
          {
            type: "text",
            text: `${header}\n\n${result.report}`
          }
        ]
      };
    }

    if (result.status === "DISPATCHED_ASYNC" || result.status === "CONCURRENCY_LIMIT_REACHED") {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(result, null, 2)
          }
        ]
      };
    }

    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify(result, null, 2)
        }
      ]
    };
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);

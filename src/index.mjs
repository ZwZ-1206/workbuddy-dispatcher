#!/usr/bin/env node
/**
 * workbuddy-dispatcher v1.5.0 — Universal local stdio MCP server + Dual-Mode Control Console
 * - Works with Antigravity (native MCP App side-pane & sidebar console), Claude Code, Codex CLI,
 *   Cursor, and WorkBuddy self-orchestration (with mandatory anti-recursion guardrail).
 * - Default backend: Silent Desktop WorkBuddy CDP channel (staggered parallel ignition, zero focus stealing).
 * - Optional fallback backend: Headless CodeBuddy/WorkBuddy CLI (`WORKBUDDY_BACKEND=cli`).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { resolveWorkBuddyInstall } from "./config.mjs";
import { loadConsoleConfig, saveConsoleConfig } from "./console-config.mjs";
import { executeDispatchLoop } from "./dispatcher.mjs";
import { probeCdpPort, inspectWorkBuddyViaCdp, reconnectWorkBuddyCdp } from "./cdp-sender.mjs";
import { probeFastDesktopStatus } from "./fast-sender.mjs";
import { startDashboard } from "./dashboard.mjs";
import { getCheckinStatus, configureCheckin, runCheckinNow } from "./checkin-scheduler.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_SCRIPT_PATH = path.resolve(__dirname, "index.mjs");
const CONSOLE_HTML_PATH = path.resolve(__dirname, "..", "dist", "console-app.html");
const CONSOLE_APP_URI = "ui://workbuddy-console/app.html";

const dashboard = await startDashboard();

const cleanup = () => {
  try { dashboard.close(); } catch {}
};
process.on("SIGINT", () => { cleanup(); process.exit(0); });
process.on("SIGTERM", () => { cleanup(); process.exit(0); });
process.on("exit", cleanup);

const server = new McpServer({
  name: "workbuddy-dispatcher",
  version: "1.6.0"
});

async function buildConsolePayload({ includeLivePreview = true, maxPreviewChars = 800, forceCheckinRefresh = false } = {}) {
  const install = resolveWorkBuddyInstall();
  const config = loadConsoleConfig();
  const checkin = getCheckinStatus(forceCheckinRefresh);
  const cdpProbe = install.backend === "desktop-cdp" ? await probeCdpPort(install.cdpPort, 1200) : null;
  const fastProbe = install.backend === "desktop-fast" ? probeFastDesktopStatus(install.edition, install.desktopExePath) : null;
  const desktopLive =
    install.backend === "desktop-cdp" && includeLivePreview && cdpProbe?.ok
      ? await inspectWorkBuddyViaCdp({ port: install.cdpPort, maxChars: maxPreviewChars })
      : { ok: Boolean(fastProbe?.ok), reachable: Boolean(fastProbe?.running), isBusy: false };
  const snap = typeof dashboard.getSnapshot === "function" ? dashboard.getSnapshot() : null;
  return {
    ok: install.backend === "desktop-fast"
      ? Boolean(fastProbe?.ok)
      : install.backend === "desktop-cdp"
        ? Boolean(cdpProbe?.ok || install.desktopExePath)
        : Boolean(install.cliPath),
    config,
    checkin,
    backend: install.backend,
    edition: install.edition,
    cdpPort: install.cdpPort,
    cdpReachable: Boolean(cdpProbe?.ok),
    fastReady: Boolean(fastProbe?.ok),
    fastRunning: Boolean(fastProbe?.running),
    desktopExePath: install.desktopExePath,
    dashboardUrl: dashboard.url,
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
    return {
      content: [
        {
          type: "text",
          text: `WorkBuddy 控制台已就绪（大脑：${payload.config.brain} → 苦力：${payload.backend}/${payload.edition}，防套娃：${payload.config.antiRecursion ? "开启" : "关闭"}，最大并发：${payload.config.maxConcurrent}，独立窗口地址：${payload.dashboardUrl || "disabled"}）。`
        }
      ],
      structuredContent: payload
    };
  }
);

// 3. App-only tools (called exclusively by the Console UI over JSON-RPC, hidden from LLM)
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
);

server.registerTool(
  "console_save_config",
  {
    title: "Console Save Config",
    description: "Internal app-only live config writer for the WorkBuddy Control Console.",
    inputSchema: {
      brain: z.enum(["antigravity", "dsh", "claude-code", "codex", "cursor", "workbuddy"]).optional(),
      workerEdition: z.enum(["cn", "ai"]).optional(),
      backend: z.enum(["fast", "cdp", "cli"]).optional(),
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
);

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
    configureCheckin(patch || {});
    if (typeof dashboard.broadcast === "function") dashboard.broadcast();
    const payload = await buildConsolePayload({ includeLivePreview: true, maxPreviewChars: 600, forceCheckinRefresh: true });
    return {
      content: [{ type: "text", text: "checkin_saved" }],
      structuredContent: payload
    };
  }
);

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
);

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
);

// 4. Universal status tool (compatible with every MCP host)
server.tool(
  "workbuddy_bridge_status",
  "Silently inspect WorkBuddy dispatch backend, live running task status, concurrent activeTasks, and real-time Desktop WorkBuddy UI progress (isBusy, activeModel, latestText) over CDP without stealing focus or taking screenshots.",
  {
    includeLivePreview: z
      .boolean()
      .optional()
      .default(true)
      .describe("When true (default), silently reads Desktop WorkBuddy's current busy state and latest output text over CDP without stealing focus."),
    maxPreviewChars: z
      .number()
      .int()
      .min(200)
      .max(6000)
      .optional()
      .default(1600)
      .describe("Maximum tail characters to return from Desktop WorkBuddy's live transcript.")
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
              desktopExePath: install.desktopExePath,
              cliPath: install.cliPath,
              models: install.models,
              timeoutMs: install.timeoutMs,
              maxRework: install.maxRework,
              maxTurns: install.maxTurns,
              dashboardUrl: dashboard.url,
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
  "Dispatch a heavy read-only codebase exploration, audit, or browser research task to local WorkBuddy (silent Desktop CDP channel with staggered parallel ignition and zero focus stealing). Set waitForCompletion=false for long or parallel tasks (>2 min) and poll progress silently with workbuddy_bridge_status.",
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

/**
 * Native DeepSeek Harness (DSH) Cordis plugin backend for workbuddy-dispatcher.
 * - Starts the local loopback glassmorphic console + SSE/WS live monitor
 * - Exposes `/workbuddy-dispatcher/info` on DSH's webServer for the native sidebar iframe
 * - Registers native DSH agent tools (`dispatch_workbuddy`, `workbuddy_bridge_status`, `open_workbuddy_console`)
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveWorkBuddyInstall, warmupDesktopExeCache } from "../src/config.mjs";
import { loadConsoleConfig } from "../src/console-config.mjs";
import { executeDispatchLoop } from "../src/dispatcher.mjs";
import { startDashboard } from "../src/dashboard.mjs";
import { probeCdpPort, inspectWorkBuddyViaCdp } from "../src/cdp-sender.mjs";
import { probeFastDesktopStatusAsync } from "../src/fast-sender.mjs";
import { probeChildSessionStatus, closeChildSessionStream } from "../src/child-session-sender.mjs";
import { getCheckinStatusAsync } from "../src/checkin-scheduler.mjs";

export const name = "dsh-workbuddy-dispatcher";
export const inject = [];

function clampOptionalInt(raw, min, max) {
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) return undefined;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function isLoopbackHostHeader(hostHeader, trustedHosts) {
  const raw = String(hostHeader || "").trim().toLowerCase();
  if (!raw) return false;
  let hostname = raw;
  if (raw.startsWith("[")) {
    const closeIdx = raw.indexOf("]");
    if (closeIdx === -1) return false;
    hostname = raw.slice(1, closeIdx);
  } else {
    hostname = raw.split(":")[0];
  }
  if (hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1") {
    return true;
  }
  if (trustedHosts) {
    const list = trustedHosts instanceof Set ? [...trustedHosts] : Array.isArray(trustedHosts) ? trustedHosts : [];
    for (const h of list) {
      const normalized = String(h || "").trim().toLowerCase();
      if (normalized && (normalized === raw || normalized === hostname)) return true;
    }
  }
  return false;
}

function writeDshToolsDebug(info) {
  try {
    const dir = path.join(os.homedir(), ".workbuddy-dispatcher");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "dsh-tools-debug.json"),
      JSON.stringify({ updatedAt: new Date().toISOString(), ...info }, null, 2) + "\n",
      "utf8"
    );
  } catch {}
}

async function buildStatusPayload(dashboard, { includeLivePreview = true, maxPreviewChars = 1600 } = {}) {
  const install = resolveWorkBuddyInstall();
  const config = loadConsoleConfig();
  const [checkin, childSession, cdpProbe, fastProbe, snap] = await Promise.all([
    getCheckinStatusAsync(false),
    probeChildSessionStatus(false),
    install.backend === "desktop-cdp" ? probeCdpPort(install.cdpPort, 800) : Promise.resolve(null),
    install.backend === "desktop-fast" || install.backend === "desktop-childsession"
      ? probeFastDesktopStatusAsync(install.edition, install.desktopExePath)
      : Promise.resolve(null),
    typeof dashboard?.getSnapshot === "function" ? dashboard.getSnapshot() : Promise.resolve(null)
  ]);

  const desktopLive =
    install.backend === "desktop-cdp" && includeLivePreview && cdpProbe?.ok
      ? await inspectWorkBuddyViaCdp({ port: install.cdpPort, maxChars: maxPreviewChars })
      : install.backend === "desktop-childsession"
        ? { ok: Boolean(childSession.ready || fastProbe?.ok), reachable: Boolean(childSession.ready), isBusy: false }
        : { ok: Boolean(fastProbe?.ok), reachable: Boolean(fastProbe?.running), isBusy: false };

  return {
    ok:
      install.backend === "desktop-childsession"
        ? Boolean(childSession.ready || fastProbe?.ok)
        : install.backend === "desktop-fast"
          ? Boolean(fastProbe?.ok)
          : install.backend === "desktop-cdp"
            ? Boolean(cdpProbe?.ok || install.desktopExePath)
            : Boolean(install.cliPath),
    brain: config.brain,
    backend: install.backend,
    edition: install.edition,
    antiRecursion: install.antiRecursion,
    maxConcurrent: install.maxConcurrent,
    cdpPort: install.cdpPort,
    cdpReachable: Boolean(cdpProbe?.ok),
    desktopExePath: install.desktopExePath,
    cliPath: install.cliPath,
    models: install.models,
    timeoutMs: install.timeoutMs,
    maxRework: install.maxRework,
    maxTurns: install.maxTurns,
    checkin,
    childSession,
    dashboardUrl: dashboard?.baseUrl || null,
    liveDashboard: {
      status: snap?.liveDashboard?.status || snap?.status || "IDLE",
      activeCount: snap?.liveDashboard?.activeCount || 0,
      activeTasks: (snap?.liveDashboard?.activeTasks || []).map((t) => ({
        id: t.id,
        tier: t.tier,
        model: t.model,
        reportFile: t.reportFile,
        reportPath: t.reportPath,
        reportExists: Boolean(t.reportExists),
        reportBytes: Number(t.reportBytes) || 0,
        elapsedSec: Math.round((Date.now() - (t.startedAt || Date.now())) / 1000)
      })),
      current: snap?.liveDashboard?.current || snap?.current || null,
      lastRecord: snap?.liveDashboard?.history?.[0] || snap?.history?.[0] || null
    },
    desktopLive
  };
}

export function createDshPlugin({ defineTool: injectedDefineTool = null, importError: injectedImportError = null } = {}) {
  function applyPlugin(ctx) {
    warmupDesktopExeCache();

    let dashboard = null;
    let disposed = false;
    let toolsRegistered = [];
    let toolsError = injectedImportError || null;
    let defineToolLoaded = typeof injectedDefineTool === "function";

    // Register lifecycle cleanup BEFORE starting dashboard so an inactive fiber throws immediately without leaking a server
    ctx.effect(() => {
      return () => {
        disposed = true;
        try { closeChildSessionStream(); } catch {}
        try { dashboard?.close?.(); } catch {}
        dashboard = null;
      };
    }, "dsh-workbuddy-dispatcher: dashboard lifecycle");

    const dashboardReady = startDashboard()
      .then((d) => {
        if (disposed) {
          try { d.close(); } catch {}
          return null;
        }
        dashboard = d;
        ctx.logger?.info?.(`dsh-workbuddy-dispatcher: console ready on ${d.baseUrl || "disabled"}`);
        return d;
      })
      .catch((err) => {
        ctx.logger?.warn?.(`dsh-workbuddy-dispatcher: dashboard startup failed: ${err?.message || err}`);
        return null;
      });

    // 1. Expose console URL to DSH frontend sidebar / settings iframe (with strict host/origin & DSH auth gate)
    ctx.inject(["webServer"], (hostCtx) => {
      hostCtx.effect(() => {
        return hostCtx.webServer.register({
          kind: "exact",
          path: "/workbuddy-dispatcher/info",
          handler: async (req, res) => {
            if (req.method !== "GET") {
              res.writeHead(405, { Allow: "GET" });
              res.end();
              return;
            }
            const conn = hostCtx.get?.("connection") || ctx.get?.("connection");
            if (typeof conn?.requestRejection === "function") {
              let rejectStatus;
              try {
                rejectStatus = conn.requestRejection(req);
              } catch {
                rejectStatus = 403;
              }
              if (rejectStatus !== undefined) {
                res.writeHead(rejectStatus);
                res.end();
                return;
              }
            }
            const hostHeader = String(req.headers?.host || "").trim();
            if (!isLoopbackHostHeader(hostHeader, conn?.trustedHosts)) {
              res.writeHead(403);
              res.end();
              return;
            }
            const fetchSite = String(req.headers?.["sec-fetch-site"] || "").trim().toLowerCase();
            if (fetchSite === "cross-site") {
              res.writeHead(403);
              res.end();
              return;
            }
            const originHeader = req.headers?.origin;
            if (originHeader) {
              let originHost = "";
              try {
                originHost = new URL(String(originHeader)).host;
              } catch {
                res.writeHead(403);
                res.end();
                return;
              }
              if (originHost.toLowerCase() !== hostHeader.toLowerCase()) {
                res.writeHead(403);
                res.end();
                return;
              }
            }

            const d = dashboard || (await dashboardReady);
            const iframeUrl = d?.url
              ? d.url.replace("/#k=", "/?standalone=1#k=")
              : null;
            res.writeHead(200, {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "no-store"
            });
            res.end(
              JSON.stringify({
                ok: Boolean(d?.enabled && iframeUrl),
                enabled: Boolean(d?.enabled),
                port: d?.port || null,
                url: iframeUrl,
                baseUrl: d?.baseUrl || null,
                toolsRegistered,
                defineToolLoaded,
                toolsError
              })
            );
          }
        });
      }, "dsh-workbuddy-dispatcher: /workbuddy-dispatcher/info route");
    });

    // 2. Register native DSH agent tools synchronously when defineTool is pre-resolved
    const buildToolDefs = (defineTool) => {
      const statusTool = defineTool({
        name: "workbuddy_bridge_status",
        description:
          "Silently inspect WorkBuddy dispatch backend (Child Session / Fast / CDP / CLI), live running task status, concurrent activeTasks, and real-time Desktop WorkBuddy progress without stealing focus.",
        parameters: {
          includeLivePreview: {
            type: "boolean",
            description: "When true (default), silently reads Desktop WorkBuddy status via Child Session OCR or CDP."
          },
          maxPreviewChars: {
            type: "number",
            description: "Maximum tail characters to return from Desktop WorkBuddy output (200-6000)."
          }
        },
        output: {
          schema: { type: "json" },
          render(_args, value) {
            return [{ type: "text", text: value?.text || "" }];
          }
        },
        timeoutMs: 30_000,
        isConcurrencySafe: () => true,
        async execute(args = {}) {
          const d = dashboard || (await dashboardReady);
          const payload = await buildStatusPayload(d, {
            includeLivePreview: args.includeLivePreview !== false,
            maxPreviewChars: clampOptionalInt(args.maxPreviewChars, 200, 6000) ?? 1600
          });
          return { text: JSON.stringify(payload, null, 2) };
        }
      });

      const consoleTool = defineTool({
        name: "open_workbuddy_console",
        description:
          "Return WorkBuddy Dispatcher Control Console status and keyless loopback URL (remind user to open the native right-sidebar 'WorkBuddy 控制台' tab in DSH or run `npm run console`).",
        parameters: {},
        output: {
          schema: { type: "json" },
          render(_args, value) {
            return [{ type: "text", text: value?.text || "" }];
          }
        },
        timeoutMs: 15_000,
        isConcurrencySafe: () => true,
        async execute() {
          const d = dashboard || (await dashboardReady);
          const payload = await buildStatusPayload(d, { includeLivePreview: false });
          const baseUrl = d?.baseUrl || "disabled";
          return {
            text: `WorkBuddy 控制台已就绪（后端：${payload.backend}/${payload.edition}，最大并发：${payload.maxConcurrent}，本地服务：${baseUrl}）。请直接点击 DSH 右侧栏「WorkBuddy 控制台」标签页（或右上角 WorkBuddy 按钮）查看实时离屏监工；如需独立桌面窗口，请在仓库目录运行 \`npm run console\`。`
          };
        }
      });

      const dispatchTool = defineTool({
        name: "dispatch_workbuddy",
        description:
          "Dispatch a heavy read-only codebase exploration, audit, or logged-in Chrome browser research task to local WorkBuddy (zero-disruption Child Session by default, with Fast / CDP / CLI fallback and staggered parallel ignition). Set waitForCompletion=false for long or parallel tasks (>2 min) and monitor with workbuddy_bridge_status.",
        parameters: {
          task: {
            type: "string",
            required: true,
            description: "Clear, self-contained read-only analysis task for WorkBuddy."
          },
          cwd: {
            type: "string",
            description: "Target project directory (strictly confines report output inside this directory)."
          },
          tier: {
            type: "string",
            enum: ["free", "flagship"],
            description: "free (default, Hy4.1 flash, 0 credits) or flagship (paid credits)."
          },
          model: {
            type: "string",
            description: "Optional explicit model override."
          },
          reportFile: {
            type: "string",
            description: "Relative Markdown report path inside cwd (default: workbuddy_report.md). Must be distinct for parallel tasks."
          },
          waitForCompletion: {
            type: "boolean",
            description: "true (default) for short tasks (<2 min); false for long or parallel tasks (returns DISPATCHED_ASYNC immediately)."
          },
          strictSections: {
            type: "boolean",
            description: "false by default. Set true only when exact ## 结论 / ## 关键文件 headings are required."
          },
          sourceConversation: {
            type: "string",
            description: "Short 4-12 char label of the current conversation topic for console log display."
          },
          summary: {
            type: "string",
            description: "Short 8-20 char task title for console log display."
          },
          maxRework: {
            type: "number",
            description: "Maximum automatic rework attempts (0-5)."
          },
          timeoutMs: {
            type: "number",
            description: "Timeout per attempt in milliseconds (15000-600000)."
          }
        },
        output: {
          schema: { type: "json" },
          render(_args, value) {
            return [{ type: "text", text: value?.text || "" }];
          }
        },
        timeoutMs: 600_000,
        isConcurrencySafe: () => true,
        async execute(args = {}) {
          const taskText = String(args.task || "").trim();
          if (!taskText) {
            return {
              text: JSON.stringify(
                {
                  status: "ERROR_HANDOFF",
                  handoffRequired: true,
                  error: "Invalid parameter: `task` must be a non-empty string."
                },
                null,
                2
              )
            };
          }
          const d = dashboard || (await dashboardReady);
          const install = resolveWorkBuddyInstall();
          const tier = args.tier === "free" || args.tier === "flagship"
            ? args.tier
            : (install.defaultTier || "free");
          const result = await executeDispatchLoop({
            install,
            task: taskText,
            cwd: args.cwd,
            tier,
            modelOverride: args.model || "",
            reportFile: args.reportFile || "workbuddy_report.md",
            maxReworkOverride: clampOptionalInt(args.maxRework, 0, 5),
            timeoutMsOverride: clampOptionalInt(args.timeoutMs, 15_000, 600_000),
            waitForCompletion: args.waitForCompletion !== false,
            sourceConversation: args.sourceConversation || "",
            summary: args.summary || "",
            strictSections: Boolean(args.strictSections),
            onProgress: d?.onProgress
          });
          return { text: JSON.stringify(result, null, 2) };
        }
      });

      return [statusTool, consoleTool, dispatchTool];
    };

    const registerAll = (toolsService, defineTool, disposers) => {
      const defs = buildToolDefs(defineTool);
      for (const def of defs) {
        disposers.push(toolsService.register(def));
      }
      toolsRegistered = defs.map((d) => d.name);
      toolsError = null;
      writeDshToolsDebug({
        defineToolLoaded,
        hasCtxTools: Boolean(toolsService),
        toolsRegistered,
        toolsError: null
      });
      ctx.logger?.info?.(`dsh-workbuddy-dispatcher: registered ${toolsRegistered.length} native DSH tools (${toolsRegistered.join(", ")})`);
    };

    ctx.inject(["tools"], (toolsCtx) => {
      toolsCtx.effect(() => {
        let cancelled = false;
        const disposers = [];
        const toolsService = toolsCtx.tools;

        if (!toolsService || typeof toolsService.register !== "function") {
          toolsError = "ctx.tools.register is unavailable";
          writeDshToolsDebug({ defineToolLoaded, hasCtxTools: false, toolsRegistered: [], toolsError });
          return () => {};
        }

        if (typeof injectedDefineTool === "function") {
          try {
            registerAll(toolsService, injectedDefineTool, disposers);
          } catch (err) {
            toolsError = String(err?.message || err);
            writeDshToolsDebug({ defineToolLoaded, hasCtxTools: true, toolsRegistered, toolsError });
            ctx.logger?.warn?.(`dsh-workbuddy-dispatcher: failed to register DSH tools: ${toolsError}`);
          }
        } else {
          (async () => {
            try {
              let defineTool = null;
              try {
                const mod = await import("@deepseek-ai/dsh-tools");
                if (typeof mod?.defineTool === "function") {
                  defineTool = mod.defineTool;
                  defineToolLoaded = true;
                }
              } catch (importErr) {
                toolsError = `import(@deepseek-ai/dsh-tools) failed: ${importErr?.message || importErr}`;
              }
              if (cancelled) return;
              if (!defineTool) {
                writeDshToolsDebug({ defineToolLoaded: false, hasCtxTools: true, toolsRegistered: [], toolsError });
                ctx.logger?.warn?.(`dsh-workbuddy-dispatcher: defineTool unavailable (${toolsError})`);
                return;
              }
              registerAll(toolsService, defineTool, disposers);
            } catch (err) {
              toolsError = String(err?.message || err);
              writeDshToolsDebug({ defineToolLoaded, hasCtxTools: true, toolsRegistered, toolsError });
              ctx.logger?.warn?.(`dsh-workbuddy-dispatcher: failed to register DSH tools: ${toolsError}`);
            }
          })();
        }

        return () => {
          cancelled = true;
          toolsRegistered = [];
          for (const dispose of disposers.reverse()) {
            try { dispose(); } catch {}
          }
        };
      }, "dsh-workbuddy-dispatcher: native DSH tools");
    });
  }

  return { name, inject, apply: applyPlugin };
}

export const apply = createDshPlugin().apply;

import fs from "node:fs";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { sendPromptViaCdp, inspectWorkBuddyViaCdp } from "./cdp-sender.mjs";
import { sendPromptViaFast } from "./fast-sender.mjs";
import {
  sendPromptViaChildSession,
  probeChildSessionStatus,
  inspectChildSessionViaOcr
} from "./child-session-sender.mjs";

const IS_WIN = process.platform === "win32";
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const MIN_REPORT_BYTES = 40;
let inFlightCount = 0;
const inFlightReportPaths = new Set();

/**
 * Resolve and confine cwd & reportFile strictly inside cwd (no path traversal or symlink escape).
 */
export function resolveScopedPaths(cwdInput, reportFileInput = "workbuddy_report.md") {
  const resolvedCwd = path.resolve(cwdInput ? String(cwdInput).trim() : process.cwd());
  if (!fs.existsSync(resolvedCwd)) {
    throw new Error(`Working directory does not exist: ${resolvedCwd}`);
  }
  if (!fs.statSync(resolvedCwd).isDirectory()) {
    throw new Error(`Specified cwd is not a directory: ${resolvedCwd}`);
  }
  const realCwd = fs.realpathSync(resolvedCwd);

  const rawReport = String(reportFileInput || "workbuddy_report.md").trim();
  if (!rawReport || path.isAbsolute(rawReport)) {
    throw new Error(`reportFile must be a non-empty relative path inside cwd: "${rawReport}"`);
  }
  const resolvedReport = path.resolve(resolvedCwd, rawReport);
  const rel = path.relative(resolvedCwd, resolvedReport);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Path traversal blocked: reportFile "${rawReport}" escapes cwd`);
  }

  // Verify existing parent directory realpath stays inside realCwd
  let parent = path.dirname(resolvedReport);
  while (!fs.existsSync(parent)) {
    const next = path.dirname(parent);
    if (next === parent) break;
    parent = next;
  }
  if (fs.existsSync(parent)) {
    const realParent = fs.realpathSync(parent);
    const relReal = path.relative(realCwd, realParent);
    if (relReal.startsWith("..") || path.isAbsolute(relReal)) {
      throw new Error(`Symlink escape blocked: reportFile parent "${parent}" resolves outside cwd`);
    }
  }

  return {
    resolvedCwd,
    resolvedReport,
    reportRelPosix: rel.replaceAll("\\", "/")
  };
}

function killProcessTree(pid) {
  if (!pid) return;
  if (IS_WIN) {
    try {
      execFileSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 5000
      });
    } catch {}
  } else {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      try {
        process.kill(pid, "SIGTERM");
      } catch {}
    }
  }
}

export function parseCliJson(stdout) {
  const trimmed = String(stdout || "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Handle diagnostic lines before/after JSON or NDJSON last result line
    const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].startsWith("{") && lines[i].endsWith("}")) {
        try {
          return JSON.parse(lines[i]);
        } catch {}
      }
    }
    const first = trimmed.indexOf("{");
    const last = trimmed.lastIndexOf("}");
    if (first !== -1 && last > first) {
      try {
        return JSON.parse(trimmed.slice(first, last + 1));
      } catch {}
    }
    return null;
  }
}

function buildInitialPrompt(task, reportRelPosix, absoluteTargets = null, { antiRecursion = false } = {}) {
  const targetLine = absoluteTargets
    ? `2. 目标项目目录为 \`${absoluteTargets.cwd}\`；完成分析后，必须将结构化 Markdown 报告写入绝对路径 \`${absoluteTargets.reportPath}\`（严禁写入其他业务文件）。`
    : `2. 完成分析后，必须将结构化 Markdown 报告写入工作目录内的 \`${reportRelPosix}\`（仅允许写入此报告文件）。`;
  const lines = [
    "【受控只读侦察 + 报告落盘协议】",
    "你正在作为后台分析与侦察助手执行任务，必须严格遵守以下边界："
  ];
  if (antiRecursion) {
    lines.push("0. 【防套娃护栏 — 严禁违反】你是被派发的子执行节点，严禁再次调用 `dispatch_workbuddy` 或任何派单/分身工具向下继续派生新任务！");
  }
  lines.push(
    "1. 严禁修改、删除任何业务源代码或配置文件，严禁执行有副作用的 Shell 命令。",
    targetLine,
    "3. 报告必须包含以下清晰章节（缺一不可）：",
    "   - `## 结论`（核心发现与直接回答，精炼准确）",
    "   - `## 关键文件`（涉及的相对路径、符号名与关键行号）",
    "   - `## 细节与建议`（可落地的分析依据或下一步建议）",
    "",
    "【任务内容】",
    task.trim()
  );
  return lines.join("\n");
}

function buildReworkPrompt(reportRelPosix, issues, absoluteReportPath = null) {
  const target = absoluteReportPath || reportRelPosix;
  return [
    `上一轮验收未通过，请立刻返工补齐以下问题并重新完整写入 \`${target}\`：`,
    ...issues.map((x, idx) => `${idx + 1}. ${x}`),
    "",
    "要求：仍保持严格只读分析业务代码，仅更新报告文件，确保包含 `## 结论`、`## 关键文件`、`## 细节与建议` 三个非空章节。"
  ].join("\n");
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Poll the target report.md on disk until it passes validation and its file size stabilizes,
 * or until timeoutMs elapses.
 */
async function waitForCdpReport({ reportPath, startedAtMs, timeoutMs, pollIntervalMs = 1500, strictSections = false }) {
  const deadline = Date.now() + timeoutMs;
  let lastValidBytes = -1;
  let stableCount = 0;

  while (Date.now() < deadline) {
    await sleep(pollIntervalMs);
    const check = validateReportFile(reportPath, startedAtMs, { strictSections });
    if (check.ok) {
      if (check.bytes === lastValidBytes) {
        stableCount++;
        if (stableCount >= 1) {
          return { timedOut: false, check };
        }
      } else {
        lastValidBytes = check.bytes;
        stableCount = 0;
      }
    }
  }

  return {
    timedOut: true,
    check: validateReportFile(reportPath, startedAtMs, { strictSections })
  };
}

/**
 * Dual validation of report.md on disk:
 * - File exists & updated after launch baseline
 * - Size >= MIN_REPORT_BYTES
 * - Contains structured Markdown headings (or strict required sections when strictSections=true)
 */
export function validateReportFile(reportPath, startedAtMs, { strictSections = false } = {}) {
  const issues = [];
  if (!fs.existsSync(reportPath)) {
    return { ok: false, issues: [`未检测到报告文件落盘: ${reportPath}`], content: "" };
  }
  let stat;
  try {
    stat = fs.statSync(reportPath);
  } catch (err) {
    return { ok: false, issues: [`无法读取报告文件状态: ${err.message}`], content: "" };
  }

  if (stat.mtimeMs < startedAtMs - 1000) {
    issues.push("报告文件修改时间早于本轮任务启动时间（疑似旧文件未更新）");
  }
  if (stat.size < MIN_REPORT_BYTES) {
    issues.push(`报告内容过短（${stat.size} bytes < ${MIN_REPORT_BYTES} bytes），疑似空壳或未写完`);
  }

  let content = "";
  try {
    content = fs.readFileSync(reportPath, "utf8").trim();
  } catch (err) {
    return { ok: false, issues: [`读取报告内容失败: ${err.message}`], content: "" };
  }

  if (strictSections) {
    if (!/##\s*(?:结论|Summary|Conclusion)/i.test(content)) {
      issues.push("缺少必需章节 `## 结论`");
    }
    if (!/##\s*(?:关键文件|Key Files|Files)/i.test(content)) {
      issues.push("缺少必需章节 `## 关键文件`");
    }
  } else {
    if (!/^#{1,3}\s+\S+/m.test(content)) {
      issues.push("报告缺少基本的 Markdown 标题结构（至少包含 `#` 或 `##` 标题）");
    }
  }

  return { ok: issues.length === 0, issues, content, bytes: stat.size };
}

function runSingleCliAttempt({
  install,
  cwd,
  model,
  prompt,
  resumeSessionId,
  maxTurns,
  timeoutMs
}) {
  return new Promise((resolve) => {
    const inv = install.invocation;
    // Minimal permission: read-only tools + Write (for report.md only). Never pass `-y` / `--dangerously-skip-permissions`.
    const args = [
      ...inv.prefixArgs,
      "-p",
      prompt,
      "--output-format",
      "json",
      "--model",
      model,
      "--permission-mode",
      "acceptEdits",
      "--allowedTools",
      "Read,Glob,Grep,Write",
      "--max-turns",
      String(maxTurns)
    ];

    if (resumeSessionId) {
      args.push("--resume", resumeSessionId);
    }

    const env = { ...process.env };
    // Only inject ACC_PRODUCT_CONFIG_PATH for bundled WorkBuddy sidecar fallback (not standalone `codebuddy`)
    if (install.backend === "workbuddy-bundled" && install.productConfigPath) {
      env.ACC_PRODUCT_CONFIG_PATH = install.productConfigPath;
    }

    const t0 = Date.now();
    const child = spawn(inv.exe, args, {
      cwd,
      shell: Boolean(inv.shell),
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;

    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...res, elapsedMs: Date.now() - t0 });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid);
    }, timeoutMs);

    child.stdout.on("data", (c) => {
      if (stdoutBytes < MAX_BUFFER_BYTES) {
        stdoutChunks.push(c);
        stdoutBytes += c.length;
      }
    });
    child.stderr.on("data", (c) => {
      if (stderrBytes < MAX_BUFFER_BYTES) {
        stderrChunks.push(c);
        stderrBytes += c.length;
      }
    });

    child.on("error", (err) => {
      finish({
        ok: false,
        exitCode: -1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: err.message,
        timedOut
      });
    });

    child.on("close", (code) => {
      finish({
        ok: code === 0 && !timedOut,
        exitCode: code ?? -1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut
      });
    });
  });
}

/**
 * Execute the full closed-loop dispatch state machine:
 * - Initial attempt + up to `maxRework` (default 2) `--resume` reworks
 * - Hard timeout with process-tree kill -> TIMEOUT_HANDOFF
 * - Auth / fatal CLI error -> ERROR_HANDOFF
 * - Exhausted reworks -> CIRCUIT_OPEN (automatic circuit breaker for caller takeover)
 */
async function readLatestCreditsUsed({ backend, port, edition = "cn", fallbackZero = false }) {
  if (backend === "desktop-childsession") {
    try {
      const ocr = await inspectChildSessionViaOcr({ edition });
      if (typeof ocr?.creditsUsed === "number" && Number.isFinite(ocr.creditsUsed)) {
        return ocr.creditsUsed;
      }
    } catch {}
    return fallbackZero ? 0 : null;
  }
  if (backend === "desktop-cdp") {
    try {
      const live = await inspectWorkBuddyViaCdp({ port, maxChars: 900, timeoutMs: 1800 });
      const txt = String(live?.latestText || "");
      const m = txt.match(/(?:共消耗|已消耗)[^\d]{0,4}([\d.]+)/);
      if (m) {
        const n = Number(m[1]);
        if (Number.isFinite(n)) return n;
      }
    } catch {}
  }
  return fallbackZero ? 0 : null;
}

export async function executeDispatchLoop({
  install,
  task,
  cwd,
  tier = "free",
  modelOverride = "",
  reportFile = "workbuddy_report.md",
  maxReworkOverride,
  timeoutMsOverride,
  waitForCompletion = true,
  sourceConversation = "",
  summary = "",
  strictSections = false,
  onProgress = null
}) {
  const emit = (ev) => {
    if (typeof onProgress === "function") {
      try { onProgress(ev); } catch {}
    }
  };
  const dispatchId = `wb_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const loopStartedAt = Date.now();

  const isChildPref = install.backend === "desktop-childsession";
  const isCdp = install.backend === "desktop-cdp";
  const isFast = install.backend === "desktop-fast";
  // Graceful Home-edition / no-BgDesk auto-fallback: child -> fast
  // Never fall back to focus-stealing desktop-fast on transient probe errors!
  let effectiveBackend = install.backend;
  let fallbackReason = null;
  if (isChildPref) {
    let cs = await probeChildSessionStatus(true);
    if (cs.probeError) {
      await sleep(800);
      cs = await probeChildSessionStatus(true);
    }
    if (cs.probeError) {
      return {
        status: "ERROR_HANDOFF",
        handoffRequired: true,
        backend: "desktop-childsession",
        error: "BgDesk status probe timed out/failed transiently. Refusing to steal host desktop focus via fast-sender; please verify BgDesk status and retry."
      };
    }
    if (!cs.installed || !cs.childSessionsEnabled) {
      effectiveBackend = "desktop-fast";
      fallbackReason = !cs.installed
        ? "BgDesk not installed; fallback to desktop-fast"
        : "Windows Child Sessions unavailable (e.g. Home edition); fallback to desktop-fast";
    }
  }
  const isDesktop =
    effectiveBackend === "desktop-childsession" ||
    effectiveBackend === "desktop-cdp" ||
    effectiveBackend === "desktop-fast";
  if (!isDesktop && (!install.cliPath || !install.invocation)) {
    return {
      status: "ERROR_HANDOFF",
      handoffRequired: true,
      error: "No CodeBuddy/WorkBuddy CLI found. Switch to WORKBUDDY_BACKEND=child, fast, or cdp, install `@tencent-ai/codebuddy-code` globally, or set WORKBUDDY_CLI_PATH."
    };
  }

  const maxConcurrent = Number.isInteger(install.maxConcurrent) ? install.maxConcurrent : 4;
  if (inFlightCount >= maxConcurrent) {
    return {
      status: "CONCURRENCY_LIMIT_REACHED",
      handoffRequired: false,
      backend: install.backend,
      activeCount: inFlightCount,
      maxConcurrent,
      antiRecursion: Boolean(install.antiRecursion),
      error: `Concurrency guardrail reached (${inFlightCount}/${maxConcurrent} active tasks). Wait for an in-flight task to finish or raise maxConcurrent in the WorkBuddy Console.`
    };
  }

  const scoped = resolveScopedPaths(cwd, reportFile);
  const reportKey = IS_WIN ? scoped.resolvedReport.toLowerCase() : scoped.resolvedReport;
  if (inFlightReportPaths.has(reportKey)) {
    return {
      status: "REPORT_FILE_CONFLICT",
      handoffRequired: false,
      backend: effectiveBackend,
      reportFile: scoped.reportRelPosix,
      reportPath: scoped.resolvedReport,
      error: `Another in-flight WorkBuddy task is already writing to "${scoped.reportRelPosix}". Pass a distinct reportFile for each parallel task.`
    };
  }

  let selectedModel =
    (modelOverride && String(modelOverride).trim()) ||
    (tier === "flagship" ? install.models.flagship : install.models.free);
  const isPresent = (v) => v !== undefined && v !== null && !(typeof v === "string" && v.trim() === "");
  const rawMaxRework = isPresent(maxReworkOverride) && Number.isFinite(Number(maxReworkOverride))
    ? Math.trunc(Number(maxReworkOverride))
    : install.maxRework;
  const maxRework = Math.max(0, Math.min(5, Number.isInteger(rawMaxRework) ? rawMaxRework : 2));
  const rawTimeoutMs = isPresent(timeoutMsOverride) && Number.isFinite(Number(timeoutMsOverride))
    ? Math.trunc(Number(timeoutMsOverride))
    : install.timeoutMs;
  const timeoutMs = Math.max(15_000, Math.min(600_000, Number.isInteger(rawTimeoutMs) ? rawTimeoutMs : 240_000));
  const maxAttempts = maxRework + 1;

  // Clean stale report before starting fresh
  try {
    if (fs.existsSync(scoped.resolvedReport)) {
      fs.unlinkSync(scoped.resolvedReport);
    }
  } catch {}

  let sessionId = null;
  const history = [];
  inFlightCount += 1;
  inFlightReportPaths.add(reportKey);
  let releasedInFlight = false;
  const releaseInFlight = () => {
    if (releasedInFlight) return;
    releasedInFlight = true;
    inFlightCount = Math.max(0, inFlightCount - 1);
    inFlightReportPaths.delete(reportKey);
  };

  try {
  for (let attempt = 0; attempt <= maxRework; attempt++) {
    const startedAtMs = Date.now();
    const isRework = attempt > 0;
    const prompt = isRework
      ? buildReworkPrompt(scoped.reportRelPosix, history[history.length - 1].issues, isDesktop ? scoped.resolvedReport : null)
      : buildInitialPrompt(
          task,
          scoped.reportRelPosix,
          isDesktop ? { cwd: scoped.resolvedCwd, reportPath: scoped.resolvedReport } : null,
          { antiRecursion: Boolean(install.antiRecursion) }
        );

    emit({
      type: isRework ? "reworking" : "running",
      id: dispatchId,
      task,
      summary,
      sourceConversation,
      cwd: scoped.resolvedCwd,
      tier,
      model: selectedModel,
      attempt: attempt + 1,
      maxAttempts,
      maxRework,
      reportFile: scoped.reportRelPosix,
      reportPath: scoped.resolvedReport,
      startedAt: loopStartedAt
    });

    if (isDesktop) {
      let sendRes;
      try {
        if (effectiveBackend === "desktop-childsession") {
          // Permanent unsupported fallback (no BgDesk / Home edition) was already decided before the loop.
          // Never silently degrade to focus-stealing desktop-fast on runtime child-session errors.
          sendRes = await sendPromptViaChildSession({
            prompt,
            newChat: !isRework,
            exePath: install.desktopExePath,
            edition: install.edition,
            autoConfirmCredits: install.autoConfirmCredits
          });
        } else if (effectiveBackend === "desktop-fast") {
          sendRes = await sendPromptViaFast({
            prompt,
            newChat: !isRework,
            exePath: install.desktopExePath,
            edition: install.edition,
            autoConfirmCredits: install.autoConfirmCredits
          });
        } else {
          sendRes = await sendPromptViaCdp({
            prompt,
            newChat: !isRework,
            port: install.cdpPort,
            exePath: install.desktopExePath,
            edition: install.edition,
            autoConfirmCredits: install.autoConfirmCredits
          });
        }
      } catch (err) {
        const out = {
          status: "ERROR_HANDOFF",
          handoffRequired: true,
          backend: effectiveBackend,
          fallbackReason,
          model: selectedModel,
          tier,
          attempt: attempt + 1,
          elapsedMs: Date.now() - loopStartedAt,
          error: `${effectiveBackend} dispatch failed: ${err.message}`
        };
        emit({
          type: "finished",
          id: dispatchId,
          startedAt: loopStartedAt,
          elapsedMs: out.elapsedMs,
          status: out.status,
          tier,
          model: selectedModel,
          attempts: attempt + 1,
          reworkCount: attempt,
          maxRework,
          cwd: scoped.resolvedCwd,
          reportFile: scoped.reportRelPosix,
          task,
          error: out.error
        });
        return out;
      }

      if (sendRes.activeModel) {
        selectedModel = sendRes.activeModel;
      }

      if (!waitForCompletion) {
        // Fire-and-return async mode for long / parallel browser & research tasks (avoids 180s MCP timeout).
        // Transfer in-flight ownership to the async background watcher so concurrency stays accurate
        const asyncWatchMs = Math.max(timeoutMs, 30 * 60 * 1000);
        releasedInFlight = true; // Prevent synchronous finally block from releasing early
        let releasedAsync = false;
        const releaseAsync = () => {
          if (releasedAsync) return;
          releasedAsync = true;
          inFlightCount = Math.max(0, inFlightCount - 1);
          inFlightReportPaths.delete(reportKey);
        };
        waitForCdpReport({
          reportPath: scoped.resolvedReport,
          startedAtMs,
          timeoutMs: asyncWatchMs,
          strictSections
        }).then(async (waitedAsync) => {
          releaseAsync();
          const creditsUsed = await readLatestCreditsUsed({
            backend: effectiveBackend,
            port: install.cdpPort,
            edition: install.edition,
            fallbackZero: tier === "free" && !sendRes.creditConfirmed
          });
          emit({
            type: "finished",
            id: dispatchId,
            startedAt: loopStartedAt,
            elapsedMs: Date.now() - loopStartedAt,
            status: waitedAsync.check.ok ? "OK" : "TIMEOUT_HANDOFF",
            tier,
            model: selectedModel,
            creditsUsed,
            sourceConversation,
            summary,
            attempts: 1,
            reworkCount: 0,
            maxRework,
            cwd: scoped.resolvedCwd,
            reportFile: scoped.reportRelPosix,
            task,
            reportSummary: waitedAsync.check.content ? waitedAsync.check.content.slice(0, 1200) : "",
            error: waitedAsync.check.ok ? null : "Async watch timed out waiting for report file"
          });
        }).catch(() => {
          releaseAsync();
        });

        return {
          status: "DISPATCHED_ASYNC",
          handoffRequired: false,
          backend: effectiveBackend,
          fallbackReason,
          dispatchId,
          launchedDesktop: Boolean(sendRes.launched),
          ignitionWaitedMs: sendRes.ignitionWaitedMs ?? 0,
          ignitionConfirmed: Boolean(sendRes.ignitionConfirmed),
          creditConfirmed: Boolean(sendRes.creditConfirmed),
          model: selectedModel,
          tier,
          reportPath: scoped.resolvedReport,
          elapsedMs: Date.now() - loopStartedAt,
          message: `Task silently ignited in Desktop WorkBuddy (${effectiveBackend}). Call workbuddy_bridge_status to monitor activeTasks & disk arrival without stealing focus.`
        };
      }

      const waited = await waitForCdpReport({
        reportPath: scoped.resolvedReport,
        startedAtMs,
        timeoutMs,
        strictSections
      });

      if (waited.check.ok) {
        const totalElapsedMs = Date.now() - loopStartedAt;
        const creditsUsed = await readLatestCreditsUsed({
          backend: effectiveBackend,
          port: install.cdpPort,
          edition: install.edition,
          fallbackZero: tier === "free" && !sendRes.creditConfirmed
        });
        const out = {
          status: "OK",
          handoffRequired: false,
          backend: effectiveBackend,
          fallbackReason,
          launchedDesktop: Boolean(sendRes.launched),
          model: selectedModel,
          tier,
          creditsUsed,
          attempts: attempt + 1,
          reworkCount: attempt,
          sessionId: null,
          reportPath: scoped.resolvedReport,
          reportBytes: waited.check.bytes,
          elapsedMs: totalElapsedMs,
          report: waited.check.content,
          history
        };
        emit({
          type: "finished",
          id: dispatchId,
          startedAt: loopStartedAt,
          elapsedMs: totalElapsedMs,
          status: out.status,
          tier,
          model: selectedModel,
          creditsUsed,
          sourceConversation,
          summary,
          attempts: out.attempts,
          reworkCount: out.reworkCount,
          maxRework,
          cwd: scoped.resolvedCwd,
          reportFile: scoped.reportRelPosix,
          task,
          reportSummary: waited.check.content.slice(0, 1200)
        });
        return out;
      }

      history.push({
        attempt: attempt + 1,
        exitCode: waited.timedOut ? 124 : 1,
        elapsedMs: Date.now() - startedAtMs,
        issues: waited.check.issues,
        cliPreview: waited.timedOut ? `${effectiveBackend} report wait timed out after ${Math.round(timeoutMs / 1000)}s` : ""
      });

      if (attempt >= maxRework) {
        const totalElapsedMs = Date.now() - loopStartedAt;
        const out = {
          status: waited.timedOut ? "TIMEOUT_HANDOFF" : "CIRCUIT_OPEN",
          handoffRequired: true,
          backend: effectiveBackend,
          fallbackReason,
          model: selectedModel,
          tier,
          attempts: attempt + 1,
          reworkCount: attempt,
          maxRework,
          reportPath: scoped.resolvedReport,
          partialReport: waited.check.content ? waited.check.content.slice(0, 2000) : null,
          elapsedMs: totalElapsedMs,
          history,
          error: `Desktop dispatch (${effectiveBackend}) did not produce a valid report after ${attempt + 1} attempt(s). Caller should take over directly.`
        };
        emit({
          type: "finished",
          id: dispatchId,
          startedAt: loopStartedAt,
          elapsedMs: totalElapsedMs,
          status: out.status,
          tier,
          model: selectedModel,
          attempts: out.attempts,
          reworkCount: out.reworkCount,
          maxRework,
          cwd: scoped.resolvedCwd,
          reportFile: scoped.reportRelPosix,
          task,
          reportSummary: waited.check.content ? waited.check.content.slice(0, 1200) : "",
          error: out.error
        });
        return out;
      }
      continue;
    }

    const run = await runSingleCliAttempt({
      install,
      cwd: scoped.resolvedCwd,
      model: selectedModel,
      prompt,
      resumeSessionId: isRework ? sessionId : null,
      maxTurns: install.maxTurns,
      timeoutMs
    });

    const parsed = parseCliJson(run.stdout);
    if (parsed?.session_id && typeof parsed.session_id === "string") {
      sessionId = parsed.session_id;
    }

    if (run.timedOut) {
      const out = {
        status: "TIMEOUT_HANDOFF",
        handoffRequired: true,
        model: selectedModel,
        tier,
        attempt: attempt + 1,
        maxAttempts,
        sessionId,
        reportPath: scoped.resolvedReport,
        elapsedMs: Date.now() - loopStartedAt,
        history,
        error: `Attempt ${attempt + 1} timed out after ${Math.round(timeoutMs / 1000)}s; process tree terminated. Antigravity should take over directly.`
      };
      emit({
        type: "finished",
        id: dispatchId,
        startedAt: loopStartedAt,
        elapsedMs: out.elapsedMs,
        status: out.status,
        tier,
        model: selectedModel,
        attempts: attempt + 1,
        reworkCount: attempt,
        maxRework,
        cwd: scoped.resolvedCwd,
        reportFile: scoped.reportRelPosix,
        task,
        error: out.error
      });
      return out;
    }

    const combinedErr = `${run.stderr || ""}\n${run.stdout || ""}`.trim();
    if (/Authentication required\.?\s*Please use \/login/i.test(combinedErr)) {
      const out = {
        status: "AUTH_REQUIRED",
        handoffRequired: true,
        model: selectedModel,
        tier,
        attempt: attempt + 1,
        cliPath: install.cliPath,
        productConfigPath: install.productConfigPath,
        error: "WorkBuddy CLI requires one-time interactive login. Run the CLI in a terminal and execute `/login` to authenticate.",
        rawError: combinedErr.slice(0, 600)
      };
      emit({
        type: "finished",
        id: dispatchId,
        startedAt: loopStartedAt,
        elapsedMs: Date.now() - loopStartedAt,
        status: out.status,
        tier,
        model: selectedModel,
        attempts: attempt + 1,
        reworkCount: attempt,
        maxRework,
        cwd: scoped.resolvedCwd,
        reportFile: scoped.reportRelPosix,
        task,
        error: out.error
      });
      return out;
    }

    const reportCheck = validateReportFile(scoped.resolvedReport, startedAtMs, { strictSections });

    if (reportCheck.ok) {
      const totalElapsedMs = Date.now() - loopStartedAt;
      const out = {
        status: "OK",
        handoffRequired: false,
        model: selectedModel,
        tier,
        attempts: attempt + 1,
        reworkCount: attempt,
        sessionId,
        reportPath: scoped.resolvedReport,
        reportBytes: reportCheck.bytes,
        elapsedMs: totalElapsedMs,
        report: reportCheck.content,
        history
      };
      emit({
        type: "finished",
        id: dispatchId,
        startedAt: loopStartedAt,
        elapsedMs: totalElapsedMs,
        status: out.status,
        tier,
        model: selectedModel,
        attempts: out.attempts,
        reworkCount: out.reworkCount,
        maxRework,
        cwd: scoped.resolvedCwd,
        reportFile: scoped.reportRelPosix,
        task,
        reportSummary: reportCheck.content.slice(0, 1200)
      });
      return out;
    }

    const attemptSummary = {
      attempt: attempt + 1,
      exitCode: run.exitCode,
      elapsedMs: run.elapsedMs,
      issues: reportCheck.issues,
      cliPreview: (parsed?.result || parsed?.response || run.stderr || run.stdout || "").toString().trim().slice(0, 400)
    };
    history.push(attemptSummary);

    if (attempt >= maxRework) {
      const totalElapsedMs = Date.now() - loopStartedAt;
      const out = {
        status: "CIRCUIT_OPEN",
        handoffRequired: true,
        model: selectedModel,
        tier,
        attempts: attempt + 1,
        reworkCount: attempt,
        maxRework,
        sessionId,
        reportPath: scoped.resolvedReport,
        partialReport: reportCheck.content ? reportCheck.content.slice(0, 2000) : null,
        history,
        error: `Automatic circuit breaker tripped after ${attempt} reworks (${attempt + 1} total attempts). Antigravity should take over directly using the diagnostics above.`
      };
      emit({
        type: "finished",
        id: dispatchId,
        startedAt: loopStartedAt,
        elapsedMs: totalElapsedMs,
        status: out.status,
        tier,
        model: selectedModel,
        attempts: out.attempts,
        reworkCount: out.reworkCount,
        maxRework,
        cwd: scoped.resolvedCwd,
        reportFile: scoped.reportRelPosix,
        task,
        reportSummary: reportCheck.content ? reportCheck.content.slice(0, 1200) : "",
        error: out.error
      });
      return out;
    }
  }
  } finally {
    releaseInFlight();
  }
}

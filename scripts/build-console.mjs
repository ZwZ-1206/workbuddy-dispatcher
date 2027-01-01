#!/usr/bin/env node
/**
 * Bundle src/console-app.mjs + @modelcontextprotocol/ext-apps into a single
 * self-contained, CSP-compliant HTML file (dist/console-app.html) used by BOTH:
 * 1. Antigravity native MCP App (ui://workbuddy-console/app.html)
 * 2. Standalone loopback console (http://127.0.0.1:18765)
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const entryPath = path.join(rootDir, "src", "console-app.mjs");
const outDir = path.join(rootDir, "dist");
const outHtml = path.join(outDir, "console-app.html");

const built = await esbuild.build({
  entryPoints: [entryPath],
  bundle: true,
  write: false,
  format: "esm",
  platform: "browser",
  target: ["es2022"],
  minify: true
});

const jsCode = built.outputFiles[0].text.replaceAll("</script>", "<\\/script>");

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>WorkBuddy 调度控制台</title>
<style>
  :root {
    color-scheme: dark;
    /* 文本三级对比 */
    --t1: var(--color-text-primary,   #E8EAF0);
    --t2: var(--color-text-secondary, #A0A6B4);
    --t3: var(--color-text-tertiary,  #6B7180);
    /* 线 */
    --line:   var(--color-border-primary,   rgba(255,255,255,.09));
    --line-2: var(--color-border-secondary, rgba(255,255,255,.055));
    /* 材质：半透明层级 */
    --glass-1: color-mix(in srgb, var(--color-background-secondary,#12151C) 62%, transparent);
    --glass-2: color-mix(in srgb, var(--color-background-tertiary, #1A1E27) 55%, transparent);
    --glass-3: rgba(255,255,255,.035);
    --well:    rgba(0,0,0,.22);
    --blur:    saturate(150%) blur(16px);
    --hl:   inset 0 1px 0 0 rgba(255,255,255,.06);
    --hl-2: inset 0 1px 0 0 rgba(255,255,255,.10);
    --sh-1: 0 1px 2px rgba(0,0,0,.28), 0 10px 28px -14px rgba(0,0,0,.55);
    --sh-2: 0 2px 6px rgba(0,0,0,.30), 0 18px 36px -16px rgba(0,0,0,.65);
    /* 强调色：只用于选中 / 激活 / 焦点 */
    --accent:      #8A94FF;
    --accent-bg:   color-mix(in srgb, var(--accent) 13%, transparent);
    --accent-line: color-mix(in srgb, var(--accent) 48%, transparent);
    --ring: 0 0 0 1px var(--accent-line), 0 0 0 4px color-mix(in srgb, var(--accent) 12%, transparent);
    --glow: var(--ring), 0 10px 28px -10px color-mix(in srgb, var(--accent) 55%, transparent);
    /* 三态语义：进行中 / 已完成 / 失败（+ 警示） */
    --run:  var(--color-text-info,    #5CB8FF);
    --ok:   var(--color-text-success, #4ADE9A);
    --fail: var(--color-text-danger,  #FF7A7A);
    --warn: var(--color-text-warning, #F2B54C);
    --run-bg:  color-mix(in srgb, var(--run)  14%, transparent);
    --ok-bg:   color-mix(in srgb, var(--ok)   12%, transparent);
    --fail-bg: color-mix(in srgb, var(--fail) 13%, transparent);
    --warn-bg: color-mix(in srgb, var(--warn) 12%, transparent);
    --run-line:  color-mix(in srgb, var(--run)  40%, transparent);
    --fail-line: color-mix(in srgb, var(--fail) 40%, transparent);
    --warn-line: color-mix(in srgb, var(--warn) 38%, transparent);
    /* 字体（零外链，只用本地字体栈） */
    --font: var(--font-sans, "Segoe UI Variable Text","Segoe UI",-apple-system,"PingFang SC","Microsoft YaHei UI",sans-serif);
    --mono: var(--font-mono, "Cascadia Mono","JetBrains Mono",ui-monospace,Consolas,monospace);
    /* 尺度与动效 */
    --r-sm:6px; --r-md:8px; --r-lg:10px; --r-xl:14px; --r-pill:999px;
    --pad:16px; --gap:10px;
    --ease-out: cubic-bezier(.16,1,.3,1);
    --d1:120ms; --d2:180ms; --d3:280ms;
  }

  /* 浅色自适应毛玻璃主题（供 DSH 浅色模式等浅色宿主使用，不影响 Antigravity 暗色壁纸） */
  html[data-wb-theme="light"] {
    color-scheme: light;
    --t1: #181B23;
    --t2: #4B5565;
    --t3: #7A8394;
    --line: rgba(15,23,42,.13);
    --line-2: rgba(15,23,42,.08);
    --glass-1: rgba(255,255,255,.84);
    --glass-2: rgba(255,255,255,.96);
    --glass-3: rgba(15,23,42,.04);
    --well: rgba(15,23,42,.042);
    --hl: inset 0 1px 0 0 rgba(255,255,255,.90);
    --hl-2: inset 0 1px 0 0 #FFFFFF;
    --sh-1: 0 1px 2px rgba(15,23,42,.05), 0 8px 22px -14px rgba(15,23,42,.14);
    --sh-2: 0 2px 6px rgba(15,23,42,.07), 0 14px 28px -14px rgba(15,23,42,.18);
    --accent: #5562EB;
    --accent-bg: rgba(85,98,235,.10);
    --accent-line: rgba(85,98,235,.40);
    --ring: 0 0 0 1px var(--accent-line), 0 0 0 4px rgba(85,98,235,.12);
    --glow: var(--ring), 0 8px 22px -10px rgba(85,98,235,.32);
    --run: #0284C7;
    --ok: #059669;
    --fail: #DC2626;
    --warn: #D97706;
    --run-bg: rgba(2,132,199,.10);
    --ok-bg: rgba(5,150,105,.10);
    --fail-bg: rgba(220,38,38,.10);
    --warn-bg: rgba(217,119,6,.10);
    --run-line: rgba(2,132,199,.36);
    --fail-line: rgba(220,38,38,.36);
    --warn-line: rgba(217,119,6,.34);
  }
  html[data-wb-theme="light"]:not(.embedded) body {
    background: radial-gradient(900px 420px at 12% -10%, rgba(85,98,235,.07), transparent 60%), #F6F7F9;
  }
  html[data-wb-theme="light"] .time-input { color-scheme: light; box-shadow: inset 0 1px 2px rgba(15,23,42,.07); }
  html[data-wb-theme="light"] .stepper,
  html[data-wb-theme="light"] .seg { box-shadow: inset 0 1px 2px rgba(15,23,42,.06); }
  html[data-wb-theme="light"] .seg-btn.on { box-shadow: 0 1px 2px rgba(15,23,42,.10), 0 0 0 1px rgba(15,23,42,.06); }
  html[data-wb-theme="light"] .tile::after {
    background: radial-gradient(180px circle at var(--mx, 50%) var(--my, 0%), rgba(85,98,235,.06), transparent 65%);
  }
  html[data-wb-theme="light"] .stage-wrap {
    box-shadow: inset 0 1px 0 rgba(255,255,255,.7), 0 6px 20px -12px rgba(15,23,42,.20);
  }
  html[data-wb-theme="light"] .stage-age {
    color: #F8FAFC;
    background: rgba(15,23,42,.68);
  }
  html[data-wb-theme="light"] .toast {
    background: rgba(255,255,255,.92);
  }
  html[data-wb-theme="light"] ::-webkit-scrollbar-thumb {
    background: rgba(15,23,42,.16);
  }
  html[data-wb-theme="light"] ::-webkit-scrollbar-thumb:hover {
    background-color: rgba(15,23,42,.28);
  }

  /* 底座与材质 */
  * { box-sizing: border-box; }
  html, body { background: transparent; }
  html:not(.embedded) body {
    min-height: 100vh;
    background: radial-gradient(1200px 600px at 10% -10%, #1B2140, transparent 60%), #0A0C11;
  }
  body {
    margin: 0;
    padding: 12px;
    color: var(--t1);
    font: 400 13px/1.5 var(--font);
    -webkit-font-smoothing: antialiased;
  }
  @media (min-width: 1000px) { body { padding: 20px; } }
  #app { container: app / inline-size; }
  .wrap { max-width: 1120px; margin: 0 auto; display: flex; flex-direction: column; gap: var(--gap); }
  @container app (min-width: 960px) { .wrap { --pad: 20px; --gap: 12px; } }

  .topbar, .card, .stats-grid {
    background: var(--glass-1);
    border: 1px solid var(--line-2);
    border-radius: var(--r-xl);
    box-shadow: var(--hl), var(--sh-1);
  }
  .topbar, .card { padding: var(--pad); }
  .topbar {
    position: sticky;
    top: 8px;
    z-index: 5;
    padding: 10px 12px 10px 14px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 10px;
    backdrop-filter: var(--blur);
    -webkit-backdrop-filter: var(--blur);
  }
  .brand { display: flex; align-items: center; gap: 10px; }
  .top-actions { display: flex; align-items: center; gap: 8px; }
  .sec-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 10px; }

  button:focus-visible, summary:focus-visible { outline: none; box-shadow: var(--ring); }
  ::-webkit-scrollbar { width: 10px; height: 10px; }
  ::-webkit-scrollbar-thumb {
    background: rgba(255,255,255,.1);
    border: 3px solid transparent;
    background-clip: padding-box;
    border-radius: 999px;
  }
  ::-webkit-scrollbar-thumb:hover { background-color: rgba(255,255,255,.18); }
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { animation: none !important; transition-duration: 1ms !important; }
  }

  /* 排版与语义色 */
  h1 { margin: 0; font-size: 14px; font-weight: 600; line-height: 1.3; letter-spacing: -.01em; }
  @container app (min-width: 960px) { h1 { font-size: 15px; } }
  .sub { font-size: 11.5px; color: var(--t3); display: flex; gap: 6px; flex-wrap: wrap; margin-top: 1px; }
  .sec-title { font-size: 12.5px; font-weight: 600; line-height: 1.4; }
  .group-label { font-size: 11px; font-weight: 500; color: var(--t3); letter-spacing: .02em; margin: 0 0 8px; }
  .muted { font-size: 11.5px; color: var(--t3); }
  .ok-txt { color: var(--ok); }
  .run-txt { color: var(--run); }
  .warn-txt { color: var(--warn); }
  .err-txt { color: var(--fail); }

  /* 大脑 / 苦力胶囊 */
  .chip-grid { display: flex; flex-wrap: wrap; gap: 6px; }
  .chip {
    display: inline-flex; align-items: center; gap: 7px; height: 30px; padding: 0 12px 0 10px;
    border-radius: var(--r-pill); border: 1px solid var(--line-2); background: var(--glass-2);
    color: var(--t2); font: 500 12.5px/1 var(--font); box-shadow: var(--hl); cursor: pointer;
    transition: color var(--d1), background-color var(--d2), border-color var(--d2), box-shadow var(--d2), transform var(--d1);
  }
  .chip::before {
    content: ""; width: 6px; height: 6px; border-radius: 50%;
    background: currentColor; opacity: .35; transition: inherit;
  }
  .chip:hover { color: var(--t1); border-color: var(--line); background-image: linear-gradient(var(--glass-3), var(--glass-3)); }
  .chip:active { transform: scale(.97); }
  .chip.active {
    color: var(--t1); background-color: var(--accent-bg); border-color: var(--accent-line);
    box-shadow: var(--hl-2), 0 0 14px -4px color-mix(in srgb, var(--accent) 50%, transparent);
  }
  .chip.active::before {
    background: var(--accent); opacity: 1;
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 22%, transparent);
  }
  .chip.self-chip.active { --accent: var(--warn); --accent-bg: var(--warn-bg); --accent-line: var(--warn-line); }

  /* 控件行：凹陷底座 + 凸起选中块 */
  .controls-row {
    margin-top: 14px; padding-top: 14px; border-top: 1px solid var(--line-2);
    display: flex; flex-wrap: wrap; align-items: center; gap: 10px 18px;
  }
  .ctrl { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--t2); }
  .stepper, .seg {
    display: inline-flex; align-items: center; gap: 2px; padding: 2px;
    background: var(--well); border: 1px solid var(--line-2); border-radius: var(--r-md);
    box-shadow: inset 0 1px 2px rgba(0,0,0,.25);
  }
  .stepper strong {
    min-width: 22px; text-align: center;
    font: 600 12.5px/1 var(--mono); font-variant-numeric: tabular-nums; color: var(--t1);
  }
  .step-btn {
    width: 24px; height: 24px; border: 0; border-radius: var(--r-sm);
    background: transparent; color: var(--t2); cursor: pointer;
    transition: background var(--d1), color var(--d1);
  }
  .step-btn:hover { background: var(--glass-3); color: var(--t1); }
  .seg-btn {
    height: 24px; padding: 0 10px; border: 0; border-radius: var(--r-sm);
    background: transparent; color: var(--t3); font: 500 12px/1 var(--font); cursor: pointer;
    transition: color var(--d1), background var(--d2);
  }
  .seg-btn.on { background: var(--glass-2); color: var(--t1); box-shadow: var(--hl-2), 0 1px 2px rgba(0,0,0,.3); }
  .toggle-ctrl { cursor: pointer; user-select: none; }
  .toggle-ctrl input {
    appearance: none; margin: 0; position: relative; width: 28px; height: 16px; border-radius: 999px;
    background: var(--well); border: 1px solid var(--line); cursor: pointer;
    transition: background var(--d2), border-color var(--d2);
  }
  .toggle-ctrl input::after {
    content: ""; position: absolute; top: 1px; left: 1px; width: 12px; height: 12px; border-radius: 50%;
    background: var(--t2); transition: transform var(--d2) var(--ease-out), background var(--d2);
  }
  .toggle-ctrl input:checked { background: var(--accent-bg); border-color: var(--accent-line); }
  .toggle-ctrl input:checked::after { transform: translateX(12px); background: var(--accent); }

  /* 每日 100 积分系统定时条 */
  .checkin-row {
    margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--line-2);
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 14px;
  }
  .checkin-left, .checkin-right { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .time-input {
    height: 26px; padding: 0 8px; border-radius: var(--r-md);
    border: 1px solid var(--line-2); background: var(--well); color: var(--t1);
    font: 500 12px/1 var(--mono); font-variant-numeric: tabular-nums; color-scheme: dark;
    box-shadow: inset 0 1px 2px rgba(0,0,0,.25);
    transition: border-color var(--d1), box-shadow var(--d1);
  }
  .time-input:hover { border-color: var(--line); }
  .time-input:focus-visible { outline: none; border-color: var(--accent-line); box-shadow: var(--ring); }
  .checkin-meta { font-size: 11.5px; color: var(--t3); }
  .btn-sm { height: 26px; padding: 0 9px; font-size: 11.5px; }

  /* 配置片段 */
  .snippet-box { margin-top: 14px; border: 1px solid var(--line-2); border-radius: var(--r-lg); background: var(--well); }
  .snippet-box summary {
    list-style: none; cursor: pointer; padding: 9px 12px;
    font-size: 12px; font-weight: 500; color: var(--t2); transition: color var(--d1);
  }
  .snippet-box summary::-webkit-details-marker { display: none; }
  .snippet-box summary:hover, .snippet-box[open] summary { color: var(--t1); }
  .snippet-box[open] summary { border-bottom: 1px solid var(--line-2); }
  .snippet-inner { position: relative; padding: 10px 12px; }
  .snippet-inner .btn-primary { position: absolute; top: 8px; right: 8px; }
  .snippet-inner pre { padding-right: 56px; }
  pre {
    margin: 0; font: 400 11.5px/1.65 var(--mono); color: var(--t2);
    white-space: pre-wrap; word-break: break-all; background: transparent; border: 0; padding: 0;
  }

  /* 统计条：一整块玻璃，内部 1px 分隔线 */
  .stats-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); overflow: hidden; }
  .stat { padding: 12px 14px 13px; }
  .stat + .stat { box-shadow: inset 1px 0 0 var(--line-2); }
  @container app (max-width: 520px) {
    .stats-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .stat + .stat { box-shadow: none; }
    .stat:nth-child(2) { box-shadow: inset 1px 0 0 var(--line-2); }
    .stat:nth-child(3) { box-shadow: inset 0 1px 0 var(--line-2); }
    .stat:nth-child(4) { box-shadow: inset 1px 1px 0 var(--line-2); }
  }
  .stat-k { font-size: 11px; font-weight: 500; color: var(--t3); letter-spacing: .02em; }
  .stat-v {
    margin-top: 4px; font: 600 22px/1.1 var(--font); letter-spacing: -.02em;
    font-variant-numeric: tabular-nums lining-nums; color: var(--t1);
  }
  .stat-v .den { font-size: 14px; font-weight: 500; color: var(--t3); letter-spacing: 0; }
  @container app (min-width: 960px) { .stat-v { font-size: 24px; } }

  /* 按钮、状态 pill、状态灯（含相位锁定呼吸光环） */
  .btn-ghost, .btn-primary {
    height: 28px; padding: 0 10px; border-radius: var(--r-md); border: 1px solid var(--line-2);
    font: 500 12px/1 var(--font); cursor: pointer; box-shadow: var(--hl);
    transition: color var(--d1), border-color var(--d1);
  }
  .btn-ghost { background: var(--glass-2); color: var(--t2); }
  .btn-ghost:hover { color: var(--t1); border-color: var(--line); background-image: linear-gradient(var(--glass-3), var(--glass-3)); }
  .btn-primary { background: var(--accent-bg); border-color: var(--accent-line); color: var(--t1); }
  .pill {
    display: inline-flex; align-items: center; gap: 5px; height: 20px; padding: 0 8px 0 7px;
    border-radius: var(--r-pill); font: 600 11px/1 var(--font);
  }
  .pill::before { content: ""; width: 5px; height: 5px; border-radius: 50%; background: currentColor; }
  .pill.RUNNING { color: var(--run); background: var(--run-bg); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--run) 22%, transparent); }
  .pill.RUNNING::before { animation: blink 1.6s ease-in-out infinite; animation-delay: var(--phase, 0ms); }
  .pill.OK, .pill.IDLE { color: var(--ok); background: var(--ok-bg); }
  .pill.FAIL { color: var(--fail); background: var(--fail-bg); }

  .led {
    position: relative; width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0;
    background: var(--ok); box-shadow: 0 0 0 3px var(--ok-bg);
  }
  .led.RUNNING { background: var(--run); box-shadow: 0 0 0 3px var(--run-bg); }
  .led.RUNNING::after {
    content: ""; position: absolute; inset: 0; border-radius: inherit; border: 1px solid var(--run);
    animation: halo 1.6s var(--ease-out) infinite; animation-delay: var(--phase, 0ms);
  }
  @keyframes halo { from { transform: scale(1); opacity: .7; } to { transform: scale(3); opacity: 0; } }
  @keyframes blink { 50% { opacity: .35; } }

  .guard-banner {
    margin-top: 12px; padding: 8px 10px; border-radius: var(--r-md); font-size: 12px;
    color: var(--warn); background: var(--warn-bg);
    border: 1px solid color-mix(in srgb, var(--warn) 25%, transparent);
  }
  .saving { width: 6px; height: 6px; border-radius: 50%; background: var(--run); animation: blink 1s infinite; }

  /* 抽屉：grid 0fr -> 1fr 真高度过渡 */
  .drawer-card { padding: 0; overflow: hidden; }
  .drawer-toggle {
    width: 100%; height: 44px; padding: 0 var(--pad);
    display: flex; align-items: center; justify-content: space-between;
    background: transparent; border: 0; color: var(--t1); cursor: pointer;
    transition: background var(--d1);
  }
  .drawer-toggle:hover { background: var(--glass-3); }
  .drawer-left { display: flex; align-items: center; gap: 10px; }
  .chev {
    width: 6px; height: 6px; border-right: 1.5px solid var(--t3); border-bottom: 1.5px solid var(--t3);
    transform: rotate(-45deg); transition: transform var(--d3) var(--ease-out);
  }
  .drawer-card.open .chev { transform: rotate(45deg); }
  .count-pill {
    min-width: 20px; height: 18px; padding: 0 6px; border-radius: 999px;
    background: var(--well); color: var(--t2);
    font: 600 11px/18px var(--mono); font-variant-numeric: tabular-nums; text-align: center;
  }
  .drawer-clip { display: grid; grid-template-rows: 0fr; transition: grid-template-rows var(--d3) var(--ease-out); }
  .drawer-card.open .drawer-clip { grid-template-rows: 1fr; }
  .drawer-inner { min-height: 0; overflow: hidden; }
  .drawer-body {
    border-top: 1px solid var(--line-2); padding: 12px var(--pad) var(--pad);
    opacity: 0; transform: translateY(-6px);
    transition: opacity var(--d2), transform var(--d3) var(--ease-out);
  }
  .drawer-card.open .drawer-body { opacity: 1; transform: none; transition-delay: 40ms; }

  /* 方块卡片：顶部 1px 状态高光 + 光标聚光灯 */
  .tile-grid { display: grid; gap: 8px; }
  @container app (min-width: 960px) { .tile-grid { gap: 10px; } }
  .tile {
    --edge: rgba(255,255,255,.06);
    position: relative; display: flex; flex-direction: column; gap: 8px; min-height: 116px;
    padding: 11px 12px 10px; background: var(--glass-2); border: 1px solid var(--line-2);
    border-radius: var(--r-lg); box-shadow: inset 0 1px 0 var(--edge); cursor: pointer;
    transition: transform var(--d2) var(--ease-out), border-color var(--d2), box-shadow var(--d2), background-color var(--d2);
  }
  .tile::after {
    content: ""; position: absolute; inset: 0; border-radius: inherit; pointer-events: none; opacity: 0;
    transition: opacity var(--d2);
    background: radial-gradient(180px circle at var(--mx, 50%) var(--my, 0%), rgba(255,255,255,.07), transparent 65%);
  }
  .tile:hover::after { opacity: 1; }
  .tile.st-RUNNING { --edge: var(--run-line); }
  .tile.st-FAIL { --edge: var(--fail-line); }
  .tile:hover { transform: translateY(-2px); border-color: var(--line); box-shadow: inset 0 1px 0 var(--edge), var(--sh-2); }
  .tile:active { transform: translateY(0) scale(.99); transition-duration: var(--d1); }
  .tile.selected {
    background-color: color-mix(in srgb, var(--accent) 8%, var(--glass-2));
    border-color: var(--accent-line);
    box-shadow: inset 0 1px 0 var(--edge), var(--glow);
  }
  .tile-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
  .tile-time { font: 500 11px/1 var(--mono); font-variant-numeric: tabular-nums; color: var(--t3); }
  .tile-time.run-txt { color: var(--run); }
  .tile-row { display: flex; flex-direction: column; gap: 2px; }
  .tile-k { font-size: 10.5px; font-weight: 500; color: var(--t3); letter-spacing: .02em; }
  .tile-v { font-size: 12.5px; font-weight: 500; color: var(--t1); }
  .tile-v.single { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .tile-v.clamp2 {
    display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
    overflow: hidden; line-height: 1.45; min-height: 36px;
  }
  .tile-foot {
    margin-top: auto; padding-top: 7px; border-top: 1px solid var(--line-2);
    display: flex; justify-content: space-between; gap: 6px; font: 400 11px/1.3 var(--mono);
  }
  .tile-model { color: var(--t2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .tile-credit { color: var(--t3); flex-shrink: 0; font-variant-numeric: tabular-nums; }

  /* 详情面板 */
  .detail-pane {
    margin-top: 10px; padding: 12px; border-radius: var(--r-lg);
    background: var(--well); border: 1px solid var(--accent-line); box-shadow: var(--hl);
    display: flex; flex-direction: column; gap: 8px;
  }
  .detail-pane.enter { animation: rise var(--d3) var(--ease-out); }
  @keyframes rise { from { opacity: 0; transform: translateY(-4px); } }
  .detail-head { display: grid; grid-template-columns: 1fr auto auto; align-items: center; gap: 10px; }
  .detail-head strong { font-size: 13px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .detail-pane pre { max-height: min(320px, 45vh); overflow: auto; }
  .lbl { font: 400 11px/1.5 var(--mono); color: var(--t3); word-break: break-all; }

  /* 分页栏 */
  .pager { margin-top: 12px; display: flex; justify-content: center; align-items: center; gap: 6px; }
  .btn-icon {
    width: 26px; height: 26px; display: grid; place-items: center;
    border-radius: var(--r-md); border: 1px solid transparent; background: transparent;
    color: var(--t2); font-size: 15px; line-height: 1; cursor: pointer;
    transition: background var(--d1), color var(--d1), border-color var(--d1);
  }
  .btn-icon:hover:not(:disabled) { background: var(--glass-3); border-color: var(--line-2); color: var(--t1); }
  .btn-icon:disabled { opacity: .3; cursor: default; }
  .pager-num {
    min-width: 44px; text-align: center;
    font: 500 11.5px/1 var(--mono); font-variant-numeric: tabular-nums; color: var(--t2);
  }
  .pager-num i { font-style: normal; color: var(--t3); margin: 0 4px; }
  .empty-live { padding: 28px 0; text-align: center; color: var(--t3); font-size: 12px; }

  /* 离屏监工影院视窗 */
  .monitor-head {
    display: flex; align-items: center; gap: 8px; height: 44px; padding-right: 10px;
    transition: background var(--d1);
  }
  .monitor-head:hover { background: var(--glass-3); }
  .mon-hit {
    flex: 1; min-width: 0; height: 100%; display: flex; align-items: center; gap: 10px;
    padding: 0 0 0 var(--pad); background: none; border: 0; color: var(--t1);
    cursor: pointer; text-align: left;
  }
  .mon-hit:focus-visible, button.mon-badge:focus-visible {
    outline: none; box-shadow: inset 0 0 0 1px var(--accent-line);
  }
  .mon-badge {
    display: inline-flex; align-items: center; gap: 5px; height: 18px; padding: 0 7px;
    border-radius: var(--r-pill); font: 600 10.5px/1 var(--mono); letter-spacing: .03em;
  }
  .mon-badge::before { content: ""; width: 5px; height: 5px; border-radius: 50%; background: currentColor; }
  .mon-badge.live { color: var(--ok); background: var(--ok-bg); }
  .mon-badge.live::before { animation: blink 1.6s ease-in-out infinite; animation-delay: var(--phase, 0ms); }
  .mon-badge.paused { color: var(--t2); background: var(--well); }
  .mon-badge.off { color: var(--warn); background: var(--warn-bg); }
  button.mon-badge { border: 0; cursor: pointer; transition: box-shadow var(--d1); }
  button.mon-badge:hover { box-shadow: inset 0 0 0 1px currentColor; }
  .mon-actions { display: flex; gap: 2px; flex-shrink: 0; }
  .mon-actions [hidden] { display: none; }
  .monitor-body { padding: 12px var(--pad) var(--pad); }

  .stage-wrap {
    position: relative; aspect-ratio: var(--ar, 1.6);
    width: min(100%, calc(min(62vh, 640px) * var(--ar, 1.6)));
    margin-inline: auto; border-radius: var(--r-lg); overflow: hidden;
    background: var(--well); border: 1px solid var(--line-2);
    box-shadow: inset 0 1px 0 rgba(255,255,255,.05), 0 8px 28px -12px rgba(0,0,0,.65);
  }
  .stage-wrap::after {
    content: ""; position: absolute; inset: 0; border-radius: inherit;
    pointer-events: none; box-shadow: inset 0 0 0 1px rgba(255,255,255,.04);
  }
  .stage-wrap.stale .stage-img { opacity: .45; filter: saturate(.4); cursor: not-allowed; }
  .stage-wrap.busy::before {
    content: ""; position: absolute; top: 0; left: 0; z-index: 2; width: 40%; height: 1.5px;
    background: linear-gradient(90deg, transparent, var(--accent), transparent);
    animation: scan 900ms var(--ease-out) infinite;
  }
  @keyframes scan { from { transform: translateX(-100%); } to { transform: translateX(250%); } }
  .stage-img {
    display: block; width: 100%; height: 100%; object-fit: contain;
    opacity: 0; cursor: crosshair; user-select: none;
    transition: opacity var(--d2) var(--ease-out), filter var(--d2);
  }
  .stage-img.ready { opacity: 1; }
  .stage-empty {
    position: absolute; inset: 0; display: grid; place-items: center;
    font-size: 12px; color: var(--t3); pointer-events: none;
    background: linear-gradient(100deg, transparent 30%, rgba(255,255,255,.035) 50%, transparent 70%) 0 0 / 200% 100%;
    animation: shimmer 1.4s linear infinite;
  }
  .stage-empty[hidden] { display: none; }
  @keyframes shimmer { to { background-position: -200% 0; } }
  .stage-age {
    position: absolute; top: 8px; left: 8px; height: 18px; padding: 0 6px; border-radius: 999px;
    font: 500 10.5px/18px var(--mono); font-variant-numeric: tabular-nums; color: var(--t2);
    background: rgba(0,0,0,.45); backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px);
    opacity: 0; pointer-events: none; transition: opacity var(--d2);
  }
  .stage-age:empty { display: none; }
  .stage-wrap:hover .stage-age, .stage-wrap.stale .stage-age { opacity: 1; }
  .stage-wrap.stale .stage-age { color: var(--warn); }

  .stage-tools { display: flex; align-items: center; gap: 4px; margin-top: 8px; }
  .stage-tools-sp { flex: 1; }
  .stage-btn {
    height: 24px; padding: 0 9px; border-radius: var(--r-pill);
    border: 1px solid var(--line-2); background: var(--glass-2); box-shadow: var(--hl);
    color: var(--t2); font: 500 11.5px/1 var(--font); cursor: pointer; white-space: nowrap;
    transition: background var(--d1), color var(--d1), border-color var(--d1);
  }
  .stage-btn:hover { background-image: linear-gradient(var(--glass-3), var(--glass-3)); border-color: var(--line); color: var(--t1); }
  .stage-btn:active { transform: scale(.96); }

  .tap-ring {
    position: absolute; width: 18px; height: 18px; margin: -9px 0 0 -9px;
    border-radius: 50%; border: 1.5px solid var(--accent);
    box-shadow: 0 0 12px color-mix(in srgb, var(--accent) 60%, transparent);
    pointer-events: none;
    animation: tapPulse 340ms var(--ease-out) forwards;
  }
  @keyframes tapPulse {
    from { transform: scale(.4); opacity: .95; }
    to { transform: scale(2.2); opacity: 0; }
  }

  .stage-fallback {
    display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 12px;
    padding: 14px 16px; border-radius: var(--r-lg);
    background: var(--well); border: 1px solid var(--line-2);
  }
  .sf-text { display: flex; flex-direction: column; gap: 3px; min-width: 0; flex: 1; }
  .sf-text strong { font-size: 12.5px; font-weight: 600; color: var(--t1); }
  .sf-text span { font-size: 11.5px; color: var(--t3); line-height: 1.45; }

  /* Toast：居中胶囊 + 真实毛玻璃 */
  .toast {
    position: fixed; left: 50%; bottom: 16px; padding: 7px 14px; border-radius: var(--r-pill);
    background: color-mix(in srgb, var(--color-background-secondary,#14171F) 78%, transparent);
    backdrop-filter: var(--blur); -webkit-backdrop-filter: var(--blur);
    border: 1px solid var(--line); box-shadow: var(--hl-2), var(--sh-2);
    color: var(--t1); font-size: 12px; opacity: 0; pointer-events: none;
    transform: translate(-50%, 8px) scale(.98);
    transition: opacity var(--d2), transform var(--d3) var(--ease-out);
  }
  .toast.show { opacity: 1; transform: translate(-50%, 0) scale(1); }
</style>
</head>
<body>
<div id="app"><div class="wrap"><div class="card">正在加载 WorkBuddy 控制台...</div></div></div>
<script type="module">${jsCode}</script>
</body>
</html>
`;

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(outHtml, html, "utf8");
console.log(`Built ${outHtml} (${Math.round(Buffer.byteLength(html, "utf8") / 1024)} KB)`);

#!/usr/bin/env node
/**
 * Install the companion `delegate-workbuddy` routing Skill (universal: Claude Code / Codex / Cursor / Antigravity)
 * or the full Antigravity Plugin bundle (plugin.json + logo + Skill + dynamic mcp_config.json).
 *
 * Usage:
 *   node scripts/install-plugin.mjs                         # Install full Antigravity plugin (default)
 *   node scripts/install-plugin.mjs --target antigravity    # Same as above
 *   node scripts/install-plugin.mjs --target claude         # Install skill to ~/.claude/skills/delegate-workbuddy
 *   node scripts/install-plugin.mjs --target codex          # Install skill to ~/.codex/skills/delegate-workbuddy
 *   node scripts/install-plugin.mjs --target cursor         # Install skill to ~/.cursor/skills/delegate-workbuddy
 *   node scripts/install-plugin.mjs --target all            # Install skill only into all detected agent home dirs
 *   node scripts/install-plugin.mjs --skill-only            # Same as --target all (never writes plugin mcp_config.json)
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const HOME = os.homedir();

const SRC_SKILL = path.join(REPO_ROOT, "skills", "delegate-workbuddy", "SKILL.md");
const SRC_PLUGIN_JSON = path.join(REPO_ROOT, "plugin.json");
const SRC_LOGO = path.join(REPO_ROOT, "assets", "logo.svg");
const SERVER_ENTRY = path.join(REPO_ROOT, "src", "index.mjs").replaceAll("\\", "/");
const VALID_TARGETS = new Set(["antigravity", "claude", "codex", "cursor", "all"]);

function parseArgs(argv) {
  let target = null;
  let skillOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--skill-only") {
      skillOnly = true;
      continue;
    }
    if (arg === "--target") {
      if (i + 1 >= argv.length || !String(argv[i + 1]).trim() || argv[i + 1].startsWith("-")) {
        console.error("Missing value for --target. Supported: antigravity | claude | codex | cursor | all");
        process.exit(1);
      }
      target = String(argv[++i]).trim().toLowerCase();
      continue;
    }
    if (arg.startsWith("--target=")) {
      target = arg.slice("--target=".length).trim().toLowerCase();
      if (!target) {
        console.error("Empty value for --target=. Supported: antigravity | claude | codex | cursor | all");
        process.exit(1);
      }
      continue;
    }
    console.error(`Unknown argument "${arg}". Usage: node scripts/install-plugin.mjs [--target antigravity|claude|codex|cursor|all] [--skill-only]`);
    process.exit(1);
  }
  if (!target) {
    target = skillOnly ? "all" : "antigravity";
  }
  if (!VALID_TARGETS.has(target)) {
    console.error(`Unknown --target "${target}". Supported: antigravity | claude | codex | cursor | all`);
    process.exit(1);
  }
  return { target, skillOnly };
}

function copySkillTo(destSkillDir) {
  fs.mkdirSync(destSkillDir, { recursive: true });
  const dest = path.join(destSkillDir, "SKILL.md");
  fs.copyFileSync(SRC_SKILL, dest);
  console.log(`[ok] Installed skill -> ${dest}`);
}

function installAntigravitySkillOnly() {
  const existingPluginSkill = path.join(
    HOME,
    ".gemini",
    "config",
    "plugins",
    "workbuddy-dispatcher",
    "skills",
    "delegate-workbuddy"
  );
  if (fs.existsSync(path.join(HOME, ".gemini", "config", "plugins", "workbuddy-dispatcher", "plugin.json"))) {
    copySkillTo(existingPluginSkill);
    return;
  }
  copySkillTo(path.join(HOME, ".gemini", "antigravity", "skills", "delegate-workbuddy"));
  console.log("     (Tip: run `npm run install:plugin` if you want the full Antigravity sidebar plugin instead of manual global mcp_config.json)");
}

function installAntigravityPlugin() {
  const pluginRoot = path.join(HOME, ".gemini", "config", "plugins", "workbuddy-dispatcher");
  const assetsDir = path.join(pluginRoot, "assets");
  const skillDir = path.join(pluginRoot, "skills", "delegate-workbuddy");
  const mcpConfigPath = path.join(pluginRoot, "mcp_config.json");

  // Validate existing mcp_config.json BEFORE overwriting any plugin files
  let prevConfig = {};
  if (fs.existsSync(mcpConfigPath)) {
    const raw = fs.readFileSync(mcpConfigPath, "utf8").replace(/^\uFEFF/, "");
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Root JSON value must be an object");
      }
      prevConfig = parsed;
    } catch (err) {
      console.error(`[error] Existing ${mcpConfigPath} is not valid JSON (${err.message}). Refusing to overwrite; please fix or remove it first.`);
      process.exit(1);
    }
  }

  fs.mkdirSync(assetsDir, { recursive: true });
  fs.mkdirSync(skillDir, { recursive: true });

  fs.copyFileSync(SRC_PLUGIN_JSON, path.join(pluginRoot, "plugin.json"));
  fs.copyFileSync(SRC_LOGO, path.join(assetsDir, "logo.svg"));
  fs.copyFileSync(SRC_SKILL, path.join(skillDir, "SKILL.md"));

  const prevServers =
    prevConfig.mcpServers && typeof prevConfig.mcpServers === "object" && !Array.isArray(prevConfig.mcpServers)
      ? prevConfig.mcpServers
      : {};
  const prevDispatcher =
    prevServers.dispatcher && typeof prevServers.dispatcher === "object" && !Array.isArray(prevServers.dispatcher)
      ? prevServers.dispatcher
      : {};

  // Keep user's existing custom command/env intact; default fresh installs to empty env
  // so src/config.mjs dynamically picks edition-aware defaults (cn vs ai).
  const mcpConfig = {
    ...prevConfig,
    mcpServers: {
      ...prevServers,
      dispatcher: {
        ...prevDispatcher,
        command: prevDispatcher.command || "node",
        args: [SERVER_ENTRY],
        env:
          prevDispatcher.env && typeof prevDispatcher.env === "object" && !Array.isArray(prevDispatcher.env)
            ? prevDispatcher.env
            : {}
      }
    }
  };
  fs.writeFileSync(mcpConfigPath, JSON.stringify(mcpConfig, null, 2) + "\n", "utf8");

  let version = "2.0.1";
  try {
    version = JSON.parse(fs.readFileSync(SRC_PLUGIN_JSON, "utf8").replace(/^\uFEFF/, "")).version || version;
  } catch {}

  console.log(`[ok] Installed Antigravity plugin -> ${pluginRoot}`);
  console.log(`     - plugin.json (v${version})`);
  console.log(`     - skills/delegate-workbuddy/SKILL.md`);
  console.log(`     - mcp_config.json -> ${SERVER_ENTRY}`);
}

const { target, skillOnly } = parseArgs(process.argv.slice(2));

if (!fs.existsSync(SRC_SKILL)) {
  console.error(`Missing source skill: ${SRC_SKILL}`);
  process.exit(1);
}

if (target === "antigravity") {
  if (skillOnly) {
    installAntigravitySkillOnly();
  } else {
    installAntigravityPlugin();
  }
} else if (target === "claude") {
  copySkillTo(path.join(HOME, ".claude", "skills", "delegate-workbuddy"));
} else if (target === "codex") {
  copySkillTo(path.join(HOME, ".codex", "skills", "delegate-workbuddy"));
} else if (target === "cursor") {
  copySkillTo(path.join(HOME, ".cursor", "skills", "delegate-workbuddy"));
} else if (target === "all") {
  let installed = 0;
  if (fs.existsSync(path.join(HOME, ".gemini"))) {
    installAntigravitySkillOnly();
    installed += 1;
  }
  const skillHomes = [
    [".claude", path.join(HOME, ".claude", "skills", "delegate-workbuddy")],
    [".codex", path.join(HOME, ".codex", "skills", "delegate-workbuddy")],
    [".cursor", path.join(HOME, ".cursor", "skills", "delegate-workbuddy")]
  ];
  for (const [rootDir, destDir] of skillHomes) {
    if (fs.existsSync(path.join(HOME, rootDir))) {
      copySkillTo(destDir);
      installed += 1;
    }
  }
  if (installed === 0) {
    console.log("No detected agent home directories (~/.gemini, ~/.claude, ~/.codex, ~/.cursor).");
    console.log(`You can copy "${SRC_SKILL}" directly into your agent's skills directory.`);
  }
}

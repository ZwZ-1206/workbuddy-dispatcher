import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const VALID_BRAINS = ["antigravity", "dsh", "claude-code", "codex", "cursor", "workbuddy"];
export const VALID_EDITIONS = ["cn", "ai"];
export const VALID_BACKENDS = ["child", "fast", "cdp", "cli"];
export const VALID_TIERS = ["free", "flagship"];

export const DEFAULT_CONSOLE_CONFIG = {
  brain: "antigravity",
  workerEdition: "cn",
  backend: "child",
  defaultTier: "free",
  maxConcurrent: 4,
  antiRecursion: false,
  autoConfirmCredits: true,
  cdpPort: 9222
};

export function getConsoleConfigPath() {
  return path.join(os.homedir(), ".workbuddy-dispatcher", "console-config.json");
}

function clampInt(raw, fallback, min, max) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

export function normalizeConsoleConfig(raw = {}) {
  const brain = VALID_BRAINS.includes(raw.brain) ? raw.brain : DEFAULT_CONSOLE_CONFIG.brain;
  const workerEdition = VALID_EDITIONS.includes(raw.workerEdition)
    ? raw.workerEdition
    : DEFAULT_CONSOLE_CONFIG.workerEdition;
  const backend = VALID_BACKENDS.includes(raw.backend) ? raw.backend : DEFAULT_CONSOLE_CONFIG.backend;
  const defaultTier = VALID_TIERS.includes(raw.defaultTier)
    ? raw.defaultTier
    : DEFAULT_CONSOLE_CONFIG.defaultTier;

  // Hard guardrail: when WorkBuddy is selected as Brain (self-orchestration),
  // force antiRecursion ON and cap default concurrency safely to prevent runaway recursion.
  const isSelfBrain = brain === "workbuddy";
  const antiRecursion = isSelfBrain ? true : Boolean(raw.antiRecursion);
  const maxAllowed = isSelfBrain ? 4 : 6;
  const defaultMax = isSelfBrain ? 3 : DEFAULT_CONSOLE_CONFIG.maxConcurrent;
  const maxConcurrent = clampInt(raw.maxConcurrent, defaultMax, 1, maxAllowed);

  const autoConfirmCredits =
    raw.autoConfirmCredits === undefined ? DEFAULT_CONSOLE_CONFIG.autoConfirmCredits : Boolean(raw.autoConfirmCredits);
  const cdpPort = clampInt(raw.cdpPort, DEFAULT_CONSOLE_CONFIG.cdpPort, 1024, 65535);

  return {
    brain,
    workerEdition,
    backend,
    defaultTier,
    maxConcurrent,
    antiRecursion,
    antiRecursionLocked: isSelfBrain,
    autoConfirmCredits,
    cdpPort,
    updatedAt: Number(raw.updatedAt) || 0
  };
}

export function readPersistedConsoleConfig() {
  const filePath = getConsoleConfigPath();
  try {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    }
  } catch {}
  return null;
}

export function loadConsoleConfig(env = process.env) {
  const persisted = readPersistedConsoleConfig() || {};
  const envDefaults = {};
  const envEdition = String(env.WORKBUDDY_EDITION || "").trim().toLowerCase();
  if (VALID_EDITIONS.includes(envEdition)) envDefaults.workerEdition = envEdition;
  const envBackend = String(env.WORKBUDDY_BACKEND || "").trim().toLowerCase();
  if (VALID_BACKENDS.includes(envBackend)) envDefaults.backend = envBackend;
  if (env.WORKBUDDY_CDP_PORT !== undefined && String(env.WORKBUDDY_CDP_PORT).trim() !== "") {
    const p = Number(env.WORKBUDDY_CDP_PORT);
    if (Number.isFinite(p)) envDefaults.cdpPort = p;
  }
  const merged = {
    ...DEFAULT_CONSOLE_CONFIG,
    ...envDefaults,
    ...persisted
  };
  if (!VALID_EDITIONS.includes(persisted.workerEdition) && envDefaults.workerEdition) {
    merged.workerEdition = envDefaults.workerEdition;
  }
  if (!VALID_BACKENDS.includes(persisted.backend) && envDefaults.backend) {
    merged.backend = envDefaults.backend;
  }
  if ((persisted.cdpPort === undefined || persisted.cdpPort === null || !Number.isFinite(Number(persisted.cdpPort))) && envDefaults.cdpPort !== undefined) {
    merged.cdpPort = envDefaults.cdpPort;
  }
  return normalizeConsoleConfig(merged);
}

export function saveConsoleConfig(patch = {}) {
  const current = loadConsoleConfig();
  const merged = { ...current, ...patch, updatedAt: Date.now() };
  // If switching brain TO workbuddy, gently default maxConcurrent down to 3 unless explicitly passed
  if (patch.brain === "workbuddy" && patch.maxConcurrent === undefined && current.maxConcurrent > 3) {
    merged.maxConcurrent = 3;
  }
  const normalized = normalizeConsoleConfig(merged);
  const filePath = getConsoleConfigPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(normalized, null, 2), "utf8");
  return normalized;
}

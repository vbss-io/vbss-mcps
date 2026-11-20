import path from "node:path";
import { validateTimezone } from "./util.js";

const KEY_PATTERN = /^[A-Za-z0-9_-]+$/;
const PROJECT_PATTERN = /^[A-Za-z0-9_.-]+$/;
const DOT_SEGMENTS = new Set([".", ".."]);

export const HARD_DAILY_LIMIT = 10;
export const DEFAULT_DAILY_BUDGET = 6;

export function tokenVariable(key) {
  return `CLARITY_${key.toUpperCase().replace(/-/g, "_")}_TOKEN`;
}

export function parseProjects(value) {
  const entries = String(value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (entries.length === 0) {
    throw new Error("CLARITY_PROJECTS is required: comma-separated list of key:project");
  }
  const projects = [];
  const seenKeys = new Set();
  const seenVariables = new Set();
  for (const entry of entries) {
    const separator = entry.indexOf(":");
    const key = separator === -1 ? entry : entry.slice(0, separator).trim();
    const project = separator === -1 ? "" : entry.slice(separator + 1).trim();
    if (!KEY_PATTERN.test(key) || !PROJECT_PATTERN.test(project) || DOT_SEGMENTS.has(project)) {
      throw new Error(`Invalid CLARITY_PROJECTS entry "${entry}", expected key:project`);
    }
    const variable = tokenVariable(key);
    if (seenKeys.has(key) || seenVariables.has(variable)) {
      throw new Error(`Duplicate project "${key}" in CLARITY_PROJECTS`);
    }
    seenKeys.add(key);
    seenVariables.add(variable);
    projects.push({ key, project });
  }
  return projects;
}

function parseBudget(value) {
  const text = String(value ?? "").trim();
  if (text === "") return DEFAULT_DAILY_BUDGET;
  const budget = Number(text);
  if (!Number.isInteger(budget) || budget < 1 || budget > HARD_DAILY_LIMIT) {
    throw new Error(`CLARITY_DAILY_BUDGET must be an integer between 1 and ${HARD_DAILY_LIMIT}`);
  }
  return budget;
}

export function loadConfig(env = process.env) {
  const projects = parseProjects(env.CLARITY_PROJECTS);
  const missing = [];
  const withTokens = projects.map((entry) => {
    const variable = tokenVariable(entry.key);
    const token = (env[variable] ?? "").trim();
    if (!token) missing.push(variable);
    return { ...entry, token };
  });
  if (missing.length > 0) {
    throw new Error(`Missing project API token environment variable(s): ${missing.join(", ")}`);
  }
  const explicitDir = (env.CLARITY_STATE_DIR ?? "").trim();
  const legacyFile = (env.CLARITY_STATE_FILE ?? "").trim();
  if (!explicitDir && !legacyFile) {
    throw new Error("CLARITY_STATE_DIR environment variable is required (absolute path of the state directory; CLARITY_STATE_FILE is still accepted)");
  }
  if (explicitDir && !path.isAbsolute(explicitDir)) {
    throw new Error("CLARITY_STATE_DIR must be an absolute path");
  }
  if (legacyFile && !path.isAbsolute(legacyFile)) {
    throw new Error("CLARITY_STATE_FILE must be an absolute path");
  }
  const timezone = (env.CLARITY_TIMEZONE ?? "").trim() || "UTC";
  if (!validateTimezone(timezone)) {
    throw new Error(`CLARITY_TIMEZONE "${timezone}" is not a valid IANA timezone`);
  }
  return {
    projects: withTokens,
    stateDir: explicitDir || `${legacyFile}.d`,
    legacyFile: legacyFile || null,
    timezone,
    dailyBudget: parseBudget(env.CLARITY_DAILY_BUDGET),
    tokens: withTokens.map((entry) => entry.token),
  };
}

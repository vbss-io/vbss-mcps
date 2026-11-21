const ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const PROJECT_KEY_PATTERN = /^[A-Za-z0-9_.-]+$/;
const DOT_SEGMENTS = new Set([".", ".."]);

function isValidProjectKey(value) {
  return PROJECT_KEY_PATTERN.test(value) && !DOT_SEGMENTS.has(value);
}

export function parseProjects(value) {
  const entries = String(value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (entries.length === 0) {
    throw new Error("VERCEL_PROJECTS is required: comma-separated list of projectIdOrName:project");
  }
  const projects = [];
  const seen = new Set();
  for (const entry of entries) {
    const separator = entry.indexOf(":");
    const key = separator === -1 ? entry : entry.slice(0, separator).trim();
    const project = separator === -1 ? "" : entry.slice(separator + 1).trim();
    if (!isValidProjectKey(key) || !isValidProjectKey(project)) {
      throw new Error(`Invalid VERCEL_PROJECTS entry "${entry}", expected projectIdOrName:project`);
    }
    if (seen.has(key)) {
      throw new Error(`Duplicate project "${key}" in VERCEL_PROJECTS`);
    }
    seen.add(key);
    projects.push({ key, project });
  }
  return projects;
}

export const FEATURES = ["web-analytics", "billing", "domains", "observability"];

export function parseFeatures(value) {
  const text = String(value ?? "").trim();
  if (text === "") return new Set(FEATURES);
  if (text.toLowerCase() === "none") return new Set();
  const selected = new Set();
  for (const item of text.split(",")) {
    const name = item.trim().toLowerCase();
    if (!FEATURES.includes(name)) {
      throw new Error(`Invalid VERCEL_FEATURES entry "${item.trim()}", expected a comma-separated subset of ${FEATURES.join(", ")} or "none"`);
    }
    selected.add(name);
  }
  return selected;
}

export function parseWindowMonths(value) {
  const text = String(value ?? "").trim();
  if (text === "") return null;
  const months = Number(text);
  if (!Number.isInteger(months) || months < 1 || months > 36) {
    throw new Error("VERCEL_WEB_ANALYTICS_WINDOW_MONTHS must be an integer between 1 and 36");
  }
  return months;
}

export function loadConfig(env = process.env) {
  const token = (env.VERCEL_TOKEN ?? "").trim();
  if (!token) {
    throw new Error("VERCEL_TOKEN environment variable is required (read-only token)");
  }
  const teamId = (env.VERCEL_TEAM_ID ?? "").trim() || null;
  if (teamId !== null && !ID_PATTERN.test(teamId)) {
    throw new Error("VERCEL_TEAM_ID contains invalid characters");
  }
  return {
    token,
    teamId,
    projects: parseProjects(env.VERCEL_PROJECTS),
    features: parseFeatures(env.VERCEL_FEATURES),
    webAnalyticsWindowMonths: parseWindowMonths(env.VERCEL_WEB_ANALYTICS_WINDOW_MONTHS),
  };
}

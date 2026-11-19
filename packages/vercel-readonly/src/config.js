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

export function loadConfig(env = process.env) {
  const token = (env.VERCEL_TOKEN ?? "").trim();
  if (!token) {
    throw new Error("VERCEL_TOKEN environment variable is required (read-only token)");
  }
  const teamId = (env.VERCEL_TEAM_ID ?? "").trim() || null;
  if (teamId !== null && !ID_PATTERN.test(teamId)) {
    throw new Error("VERCEL_TEAM_ID contains invalid characters");
  }
  return { token, teamId, projects: parseProjects(env.VERCEL_PROJECTS) };
}

import { isSegment, isValidTimeZone } from "./util.js";

export function parseRepos(value) {
  const entries = String(value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (entries.length === 0) {
    throw new Error("GITHUB_REPOS is required: comma-separated list of owner/repo:project");
  }
  const repos = [];
  const seen = new Set();
  for (const entry of entries) {
    const separator = entry.indexOf(":");
    const key = separator === -1 ? entry : entry.slice(0, separator).trim();
    const project = separator === -1 ? "" : entry.slice(separator + 1).trim();
    const [owner, name, ...rest] = key.split("/");
    if (rest.length > 0 || !owner || !name || !isSegment(owner) || !isSegment(name) || !isSegment(project)) {
      throw new Error(`Invalid GITHUB_REPOS entry "${entry}", expected owner/repo:project`);
    }
    const id = `${owner}/${name}`.toLowerCase();
    if (seen.has(id)) {
      throw new Error(`Duplicate repository "${owner}/${name}" in GITHUB_REPOS`);
    }
    seen.add(id);
    repos.push({ key: `${owner}/${name}`, owner, name, project });
  }
  return repos;
}

export function loadConfig(env = process.env) {
  const token = (env.GITHUB_TOKEN ?? "").trim();
  if (!token) {
    throw new Error("GITHUB_TOKEN environment variable is required (read-only fine-grained token)");
  }
  const timeZone = (env.GITHUB_TIMEZONE ?? "").trim() || "UTC";
  if (!isValidTimeZone(timeZone)) {
    throw new Error(`GITHUB_TIMEZONE "${timeZone}" is not a valid IANA time zone`);
  }
  const owner = (env.GITHUB_OWNER ?? "").trim() || null;
  if (owner !== null && !isSegment(owner)) {
    throw new Error("GITHUB_OWNER contains invalid characters");
  }
  const accountProject = (env.GITHUB_ACCOUNT_PROJECT ?? "").trim() || null;
  if (accountProject !== null && !isSegment(accountProject)) {
    throw new Error("GITHUB_ACCOUNT_PROJECT contains invalid characters");
  }
  if (accountProject !== null && owner === null) {
    throw new Error("GITHUB_ACCOUNT_PROJECT requires GITHUB_OWNER");
  }
  return { token, repos: parseRepos(env.GITHUB_REPOS), timeZone, owner, accountProject };
}

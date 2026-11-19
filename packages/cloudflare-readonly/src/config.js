const TAG_PATTERN = /^[A-Za-z0-9_-]+$/;
const PROJECT_PATTERN = /^[A-Za-z0-9_.-]+$/;

export function parseZones(value) {
  const entries = String(value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (entries.length === 0) {
    throw new Error("CLOUDFLARE_ZONES is required: comma-separated list of zoneTag:project");
  }
  const zones = [];
  const seen = new Set();
  for (const entry of entries) {
    const separator = entry.indexOf(":");
    const zoneTag = separator === -1 ? entry : entry.slice(0, separator).trim();
    const project = separator === -1 ? "" : entry.slice(separator + 1).trim();
    if (!TAG_PATTERN.test(zoneTag) || !PROJECT_PATTERN.test(project)) {
      throw new Error(`Invalid CLOUDFLARE_ZONES entry "${entry}", expected zoneTag:project`);
    }
    if (seen.has(zoneTag)) {
      throw new Error(`Duplicate zone "${zoneTag}" in CLOUDFLARE_ZONES`);
    }
    seen.add(zoneTag);
    zones.push({ zoneTag, project });
  }
  return zones;
}

export function loadConfig(env = process.env) {
  const token = (env.CLOUDFLARE_API_TOKEN ?? "").trim();
  if (!token) {
    throw new Error("CLOUDFLARE_API_TOKEN environment variable is required (token with Analytics Read and Zone Read)");
  }
  const accountId = (env.CLOUDFLARE_ACCOUNT_ID ?? "").trim() || null;
  if (accountId !== null && !TAG_PATTERN.test(accountId)) {
    throw new Error("CLOUDFLARE_ACCOUNT_ID contains invalid characters");
  }
  return { token, accountId, zones: parseZones(env.CLOUDFLARE_ZONES) };
}

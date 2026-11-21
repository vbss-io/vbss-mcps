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

const HOST_PATTERN = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const BUCKET_PATTERN = /^[a-z0-9][a-z0-9._-]{1,62}$/;

function splitPairs(value) {
  return String(value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((entry) => {
      const separator = entry.lastIndexOf(":");
      return {
        entry,
        key: separator === -1 ? entry : entry.slice(0, separator).trim(),
        project: separator === -1 ? "" : entry.slice(separator + 1).trim(),
      };
    });
}

export function parseHosts(value) {
  const hosts = [];
  const seen = new Set();
  for (const { entry, key, project } of splitPairs(value)) {
    const host = key.toLowerCase();
    if (!HOST_PATTERN.test(host) || !PROJECT_PATTERN.test(project)) {
      throw new Error(`Invalid CLOUDFLARE_HOSTS entry "${entry}", expected host:project (exact host or *.wildcard)`);
    }
    if (seen.has(host)) {
      throw new Error(`Duplicate host "${host}" in CLOUDFLARE_HOSTS`);
    }
    seen.add(host);
    hosts.push({ host, project, wildcard: host.startsWith("*.") });
  }
  return hosts;
}

export function parseR2Buckets(value) {
  const buckets = [];
  const seen = new Set();
  for (const { entry, key, project } of splitPairs(value)) {
    if (!BUCKET_PATTERN.test(key) || !PROJECT_PATTERN.test(project)) {
      throw new Error(`Invalid CLOUDFLARE_R2_BUCKETS entry "${entry}", expected bucket:project`);
    }
    if (seen.has(key)) {
      throw new Error(`Duplicate bucket "${key}" in CLOUDFLARE_R2_BUCKETS`);
    }
    seen.add(key);
    buckets.push({ bucket: key, project });
  }
  return buckets;
}

export function projectForHost(hosts, host) {
  const name = String(host ?? "").toLowerCase();
  const exact = hosts.find((item) => !item.wildcard && item.host === name);
  if (exact) return exact.project;
  let best = null;
  for (const item of hosts) {
    if (!item.wildcard) continue;
    const suffix = item.host.slice(1);
    if (name.endsWith(suffix) && name.length > suffix.length && (best === null || suffix.length > best.suffix.length)) {
      best = { suffix, project: item.project };
    }
  }
  return best === null ? UNMAPPED_PROJECT : best.project;
}

export function projectForBucket(buckets, bucket) {
  return buckets.find((item) => item.bucket === bucket)?.project ?? UNMAPPED_PROJECT;
}

export const UNMAPPED_PROJECT = "unmapped";

export function loadConfig(env = process.env) {
  const token = (env.CLOUDFLARE_API_TOKEN ?? "").trim();
  if (!token) {
    throw new Error("CLOUDFLARE_API_TOKEN environment variable is required (token with Analytics Read and Zone Read)");
  }
  const accountId = (env.CLOUDFLARE_ACCOUNT_ID ?? "").trim() || null;
  if (accountId !== null && !TAG_PATTERN.test(accountId)) {
    throw new Error("CLOUDFLARE_ACCOUNT_ID contains invalid characters");
  }
  const restToken = (env.CLOUDFLARE_REST_API_TOKEN ?? "").trim() || token;
  return {
    token,
    restToken,
    accountId,
    zones: parseZones(env.CLOUDFLARE_ZONES),
    hosts: parseHosts(env.CLOUDFLARE_HOSTS),
    r2Buckets: parseR2Buckets(env.CLOUDFLARE_R2_BUCKETS),
  };
}

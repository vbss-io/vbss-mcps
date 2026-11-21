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
const BUCKET_PATTERN = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const OPT_IN_FEATURES = ["security", "certificates", "subscriptions"];
const FEATURE_NAMES = ["hosts", "r2", ...OPT_IN_FEATURES];

function splitPairs(value) {
  return String(value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((entry, index) => {
      const separator = entry.lastIndexOf(":");
      return {
        position: index + 1,
        key: separator === -1 ? entry : entry.slice(0, separator).trim(),
        project: separator === -1 ? "" : entry.slice(separator + 1).trim(),
      };
    });
}

export function parseHosts(value) {
  const hosts = [];
  const seen = new Set();
  for (const { position, key, project } of splitPairs(value)) {
    const host = key.toLowerCase();
    if (!HOST_PATTERN.test(host) || !PROJECT_PATTERN.test(project)) {
      throw new Error(`Invalid CLOUDFLARE_HOSTS entry #${position}, expected host:project (exact host or *.wildcard)`);
    }
    if (seen.has(host)) {
      throw new Error(`Duplicate host in CLOUDFLARE_HOSTS entry #${position}`);
    }
    seen.add(host);
    hosts.push({ host, project, wildcard: host.startsWith("*.") });
  }
  return hosts;
}

export function parseR2Buckets(value) {
  const buckets = [];
  const seen = new Set();
  for (const { position, key, project } of splitPairs(value)) {
    if (!BUCKET_PATTERN.test(key) || !PROJECT_PATTERN.test(project)) {
      throw new Error(`Invalid CLOUDFLARE_R2_BUCKETS entry #${position}, expected bucket:project`);
    }
    if (seen.has(key)) {
      throw new Error(`Duplicate bucket in CLOUDFLARE_R2_BUCKETS entry #${position}`);
    }
    seen.add(key);
    buckets.push({ bucket: key, project });
  }
  return buckets;
}

export function parseFeatures(value, { hosts, accountId }) {
  const items = String(value ?? "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  items.forEach((name, index) => {
    if (!FEATURE_NAMES.includes(name)) {
      throw new Error(`Invalid CLOUDFLARE_FEATURES entry #${index + 1}, expected one of ${FEATURE_NAMES.join(", ")}`);
    }
  });
  const listed = new Set(items);
  if (listed.has("hosts") && hosts.length === 0) throw new Error("CLOUDFLARE_FEATURES lists hosts but CLOUDFLARE_HOSTS is not set");
  if (listed.has("r2") && accountId === null) throw new Error("CLOUDFLARE_FEATURES lists r2 but CLOUDFLARE_ACCOUNT_ID is not set");
  return {
    hosts: hosts.length > 0,
    r2: listed.has("r2"),
    security: listed.has("security"),
    certificates: listed.has("certificates"),
    subscriptions: listed.has("subscriptions"),
  };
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
  const hosts = parseHosts(env.CLOUDFLARE_HOSTS);
  return {
    token,
    restToken,
    accountId,
    zones: parseZones(env.CLOUDFLARE_ZONES),
    hosts,
    r2Buckets: parseR2Buckets(env.CLOUDFLARE_R2_BUCKETS),
    features: parseFeatures(env.CLOUDFLARE_FEATURES, { hosts, accountId }),
  };
}

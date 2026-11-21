import path from "node:path";
import { createGlobMatcher } from "./glob.js";

export const SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";

const SITE_URL = /^(https?:\/\/\S+|sc-domain:[A-Za-z0-9.-]+)$/;
const PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/;

export function normalizeSiteUrl(value) {
  const text = String(value ?? "").trim();
  if (text.startsWith("sc-domain:") || text.endsWith("/")) return text;
  return `${text}/`;
}

function parseSites(value) {
  const entries = (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.length === 0) {
    throw new Error(
      "GSC_SITES is required: comma separated list of siteUrl|project (e.g. https://www.acme.test/|acme-site or sc-domain:acme.test|acme-site)"
    );
  }
  const sites = [];
  const urls = new Set();
  const projects = new Set();
  for (const entry of entries) {
    const separator = entry.lastIndexOf("|");
    if (separator === -1) {
      throw new Error(`GSC_SITES entry "${entry}" must be siteUrl|project`);
    }
    const rawSiteUrl = entry.slice(0, separator).trim();
    const project = entry.slice(separator + 1).trim();
    if (!SITE_URL.test(rawSiteUrl)) {
      throw new Error(`GSC_SITES entry "${entry}" has an invalid siteUrl (use https://host/ or sc-domain:host)`);
    }
    if (!PROJECT_NAME.test(project)) {
      throw new Error(`GSC_SITES entry "${entry}" has an invalid project name`);
    }
    const siteUrl = normalizeSiteUrl(rawSiteUrl);
    if (urls.has(siteUrl)) throw new Error(`GSC_SITES lists site ${siteUrl} more than once`);
    if (projects.has(project.toLowerCase())) {
      throw new Error(`GSC_SITES lists project "${project}" more than once`);
    }
    urls.add(siteUrl);
    projects.add(project.toLowerCase());
    sites.push({ siteUrl, project });
  }
  return sites;
}

export const SEARCH_TYPES = ["web", "image", "video", "news", "discover", "googleNews", "webMultimodal"];
export const SNAPSHOT_FEATURES = ["devices", "countries", "opportunities", "sitemaps"];
export const DEFAULT_MIN_IMPRESSIONS = 50;
export const DEFAULT_MOVER_MIN_CLICKS = 5;
export const MAX_INSPECT_PER_SITE = 20;
export const MAX_BRAND_REGEX_LENGTH = 200;

const GROUP_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const RESERVED_GROUP = "other";

export function siteKey(project) {
  return String(project).toUpperCase().replace(/[^A-Z0-9]+/g, "_");
}

function findProject(sites, name) {
  return sites.find((site) => site.project.toLowerCase() === String(name).trim().toLowerCase()) ?? null;
}

function parsePositiveInteger(value, name, fallback) {
  const text = (value ?? "").trim();
  if (!text) return fallback;
  if (!/^\d+$/.test(text) || Number(text) < 1) throw new Error(`${name} must be a positive integer`);
  return Number(text);
}

function parseFeatures(value) {
  const text = (value ?? "").trim();
  if (!text) return new Set(SNAPSHOT_FEATURES);
  if (text === "none") return new Set();
  const features = new Set();
  for (const item of text.split(",").map((entry) => entry.trim()).filter(Boolean)) {
    if (!SNAPSHOT_FEATURES.includes(item)) {
      throw new Error(`GSC_SNAPSHOT_FEATURES has an unknown feature "${item}" (use ${SNAPSHOT_FEATURES.join(", ")} or none)`);
    }
    features.add(item);
  }
  return features;
}

function parseTypes(value) {
  const types = [];
  for (const item of (value ?? "").split(",").map((entry) => entry.trim()).filter(Boolean)) {
    if (!SEARCH_TYPES.includes(item)) {
      throw new Error(`GSC_TYPES has an unknown search type "${item}" (use ${SEARCH_TYPES.join(", ")})`);
    }
    if (!types.includes(item)) types.push(item);
  }
  return types;
}

export function parsePageGroups(value, sites) {
  const groups = new Map();
  for (const raw of (value ?? "").split(";").map((entry) => entry.trim()).filter(Boolean)) {
    const colon = raw.indexOf(":");
    const equals = raw.indexOf("=");
    if (colon === -1 || equals === -1 || equals < colon) {
      throw new Error(`GSC_PAGE_GROUPS entry "${raw.slice(0, 40)}" must be project:name=glob[,glob]`);
    }
    const projectName = raw.slice(0, colon);
    const name = raw.slice(colon + 1, equals).trim();
    const globs = raw.slice(equals + 1).split(",").map((glob) => glob.trim());
    const site = findProject(sites, projectName);
    if (!site) throw new Error(`GSC_PAGE_GROUPS references project "${projectName}" which is not in GSC_SITES`);
    if (!GROUP_NAME.test(name) || name.toLowerCase() === RESERVED_GROUP) {
      throw new Error(`GSC_PAGE_GROUPS group name "${name}" is invalid (letters, digits, . _ - and not "${RESERVED_GROUP}")`);
    }
    const matches = createGlobMatcher(globs, `GSC_PAGE_GROUPS ${site.project}:${name}`);
    const list = groups.get(site.project) ?? [];
    if (list.some((group) => group.name === name)) {
      throw new Error(`GSC_PAGE_GROUPS lists ${site.project}:${name} more than once`);
    }
    list.push({ name, globs, matches });
    groups.set(site.project, list);
  }
  return groups;
}

export function validateBrandRegex(source, label) {
  if (!source) throw new Error(`${label} is empty`);
  if (source.length > MAX_BRAND_REGEX_LENGTH) throw new Error(`${label} is longer than ${MAX_BRAND_REGEX_LENGTH} characters`);
  if (source.includes("\n") || source.includes("\r")) throw new Error(`${label} must be a single line`);
  return source;
}

export function parseBrandRegexes(env, sites) {
  const brands = new Map();
  const keys = new Map(sites.map((site) => [siteKey(site.project), site]));
  for (const [name, value] of Object.entries(env)) {
    if (!name.startsWith("GSC_BRAND_REGEX_")) continue;
    const site = keys.get(name.slice("GSC_BRAND_REGEX_".length));
    if (!site) throw new Error(`${name} does not match any project in GSC_SITES (expected ${[...keys.keys()].map((key) => `GSC_BRAND_REGEX_${key}`).join(", ")})`);
    const source = String(value ?? "").trim();
    if (!source) continue;
    validateBrandRegex(source, name);
    brands.set(site.project, source);
  }
  return brands;
}

function urlBelongsTo(url, site) {
  if (site.siteUrl.startsWith("sc-domain:")) {
    const domain = site.siteUrl.slice("sc-domain:".length).toLowerCase();
    let host;
    try {
      host = new URL(url).hostname.toLowerCase();
    } catch {
      return false;
    }
    return host === domain || host.endsWith(`.${domain}`);
  }
  return url.startsWith(site.siteUrl);
}

export function parseInspectUrls(value, sites) {
  const urls = new Map();
  for (const raw of (value ?? "").split("|").map((entry) => entry.trim()).filter(Boolean)) {
    if (!/^https?:\/\/\S+$/.test(raw)) throw new Error("GSC_INSPECT_URLS entries must be absolute http(s) URLs separated by |");
    const owners = sites.filter((site) => urlBelongsTo(raw, site));
    if (owners.length === 0) throw new Error("GSC_INSPECT_URLS has a URL that is not under any property in GSC_SITES");
    const owner = owners.sort((a, b) => b.siteUrl.length - a.siteUrl.length)[0];
    const list = urls.get(owner.siteUrl) ?? [];
    if (list.includes(raw)) continue;
    if (list.length >= MAX_INSPECT_PER_SITE) {
      throw new Error(`GSC_INSPECT_URLS lists more than ${MAX_INSPECT_PER_SITE} URLs for ${owner.siteUrl}`);
    }
    list.push(raw);
    urls.set(owner.siteUrl, list);
  }
  return urls;
}

function parseStateDir(value) {
  const text = (value ?? "").trim();
  if (!text) return null;
  if (!path.isAbsolute(text)) throw new Error("GSC_STATE_DIR must be an absolute path");
  return text;
}

export function loadConfig(env = process.env) {
  const credentialsPath = (env.GOOGLE_APPLICATION_CREDENTIALS ?? "").trim();
  if (!credentialsPath) {
    throw new Error("GOOGLE_APPLICATION_CREDENTIALS is required: path to a service account JSON file");
  }
  const sites = parseSites(env.GSC_SITES);
  return {
    credentialsPath,
    sites,
    features: parseFeatures(env.GSC_SNAPSHOT_FEATURES),
    types: parseTypes(env.GSC_TYPES),
    pageGroups: parsePageGroups(env.GSC_PAGE_GROUPS, sites),
    brandRegexes: parseBrandRegexes(env, sites),
    inspectUrls: parseInspectUrls(env.GSC_INSPECT_URLS, sites),
    minImpressions: parsePositiveInteger(env.GSC_MIN_IMPRESSIONS, "GSC_MIN_IMPRESSIONS", DEFAULT_MIN_IMPRESSIONS),
    moverMinClicks: parsePositiveInteger(env.GSC_MOVER_MIN_CLICKS, "GSC_MOVER_MIN_CLICKS", DEFAULT_MOVER_MIN_CLICKS),
    allowRawQueries: (env.GSC_ALLOW_RAW_QUERIES ?? "").trim() === "1",
    stateDir: parseStateDir(env.GSC_STATE_DIR),
  };
}

export function settingsOf(config) {
  return {
    features: config.features ?? new Set(),
    types: config.types ?? [],
    pageGroups: config.pageGroups ?? new Map(),
    brandRegexes: config.brandRegexes ?? new Map(),
    inspectUrls: config.inspectUrls ?? new Map(),
    minImpressions: config.minImpressions ?? DEFAULT_MIN_IMPRESSIONS,
    moverMinClicks: config.moverMinClicks ?? DEFAULT_MOVER_MIN_CLICKS,
    allowRawQueries: config.allowRawQueries ?? false,
    stateDir: config.stateDir ?? null,
  };
}

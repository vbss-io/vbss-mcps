import { loadConfig } from "../src/config.js";
import { createEnv, jsonResponse } from "./helpers.js";

export const SCENARIO_RANGE = { from: "2026-09-01", to: "2026-11-18" };
export const SCENARIO_START = "2026-11-18T12:00:00Z";
export const ACME = "https://www.acme.test/";
export const GLOBEX = "sc-domain:globex.test";

export const FULL_ENV = {
  GOOGLE_APPLICATION_CREDENTIALS: "/fake/service-account.json",
  GSC_SITES: `${ACME}|acme-site,${GLOBEX}|globex-app`,
  GSC_SNAPSHOT_FEATURES: "devices,countries,opportunities,sitemaps",
  GSC_TYPES: "web,image",
  GSC_PAGE_GROUPS: "acme-site:blog=/blog/**;acme-site:games=/games/*",
  GSC_BRAND_REGEX_ACME_SITE: "acme",
  GSC_INSPECT_URLS: `${ACME}a|${ACME}b|${ACME}c|https://globex.test/x|https://app.globex.test/y`,
};

export function scenarioConfig(overrides = {}) {
  return { ...loadConfig({ ...FULL_ENV, ...overrides }), credentialsPath: "/fake/service-account.json" };
}

function hash(...parts) {
  let total = 7;
  for (const char of parts.join("|")) total = (total * 31 + char.charCodeAt(0)) % 100003;
  return total;
}

function daysBetween(from, to) {
  const days = [];
  for (let time = Date.parse(`${from}T00:00:00Z`); time <= Date.parse(`${to}T00:00:00Z`); time += 86400000) {
    days.push(new Date(time).toISOString().slice(0, 10));
  }
  return days;
}

const OTHER_KEYS = {
  device: ["DESKTOP", "MOBILE", "TABLET"],
  country: ["usa", "bra", "deu", "fra", "gbr", "ind", "jpn", "can"],
  page: ["/", "/blog/a", "/blog/b", "/games/x", "/games/y", "/about", "/blog/c?utm=1"],
  query: ["alpha beta", "gamma", "delta epsilon", "zeta", "eta theta", "iota", "kappa lambda", "mu"],
};

function siteOf(url) {
  return decodeURIComponent(url.split("/sites/")[1].split("/")[0]);
}

function rowFor(site, keys, scale, extra = "") {
  const seed = hash(site, keys.join(","), extra);
  const impressions = Math.round((200 + (seed % 900)) * scale);
  const clicks = Math.round(impressions * (0.02 + (seed % 7) / 100));
  return { keys, clicks, impressions, ctr: impressions === 0 ? 0 : clicks / impressions, position: 1 + (seed % 230) / 10 };
}

function searchResponse(site, body) {
  const dims = body.dimensions;
  const filters = body.dimensionFilterGroups?.[0]?.filters ?? [];
  const scale = filters.some((filter) => filter.operator === "includingRegex") ? 0.3 : filters.some((filter) => filter.operator === "excludingRegex") ? 0.5 : 1;
  const typeScale = body.type === "image" ? 0.4 : 1;
  const base = site === ACME ? 1 : 2;
  let keysList;
  if (dims.length === 0) {
    keysList = [[]];
  } else if (dims[0] === "date") {
    const dates = daysBetween(body.startDate, body.endDate);
    const others = dims.slice(1).map((name) => OTHER_KEYS[name]);
    keysList = others.length === 0 ? dates.map((day) => [day]) : dates.flatMap((day) => others[0].map((key) => [day, key]));
  } else {
    keysList = OTHER_KEYS[dims[0]].map((key) => [key]);
  }
  const rows = keysList.map((keys) => rowFor(site, keys, scale * typeScale * base, `${body.startDate}${body.endDate}`));
  const page = rows.slice(body.startRow ?? 0, (body.startRow ?? 0) + body.rowLimit);
  const response = { rows: page };
  if (site === ACME && dims[0] === "date") response.metadata = { first_incomplete_date: "2026-11-17" };
  return response;
}

function sitemapsResponse(site, url) {
  if (url.includes("sitemapIndex=")) {
    return { sitemap: [{ path: `${site}child.xml`, errors: "2", warnings: "0", lastDownloaded: "2026-11-17T08:00:00Z", isPending: false, contents: [{ type: "web", submitted: "40" }] }] };
  }
  return {
    sitemap: [
      { path: `${site}sitemap.xml`, errors: "0", warnings: "1", lastDownloaded: "2026-11-16T08:00:00Z", isPending: false, contents: [{ type: "web", submitted: "100" }, { type: "image", submitted: "7" }] },
      { path: `${site}index.xml`, isSitemapsIndex: true, errors: "0", warnings: "0", lastDownloaded: "2026-11-18T01:00:00Z", isPending: true },
    ],
  };
}

function inspectResponse(url) {
  const seed = hash(url);
  if (seed % 3 === 0) {
    return { inspectionResult: { indexStatusResult: { verdict: "NEUTRAL", coverageState: "Crawled - currently not indexed", lastCrawlTime: "2026-11-10T00:00:00Z" } } };
  }
  return {
    inspectionResult: {
      indexStatusResult: { verdict: "PASS", coverageState: "Submitted and indexed", lastCrawlTime: "2026-11-15T00:00:00Z", googleCanonical: url, userCanonical: seed % 2 === 0 ? url : `${url}/` },
    },
  };
}

function healthyApi(call) {
  const site = call.method === "GET" ? decodeURIComponent(call.url.split("/sites/")[1].split("/")[0].split("?")[0]) : null;
  if (call.method === "GET" && call.url.includes("/sitemaps")) return sitemapsResponse(site, call.url);
  if (call.method === "GET") return { permissionLevel: site === ACME ? "siteOwner" : "siteRestrictedUser" };
  if (call.url.includes("urlInspection")) return inspectResponse(call.body.inspectionUrl);
  return searchResponse(siteOf(call.url), call.body);
}

function degradedApi(call) {
  const site = call.method === "GET" ? decodeURIComponent(call.url.split("/sites/")[1].split("/")[0].split("?")[0]) : null;
  const dims = call.body?.dimensions?.join(",");
  if (call.method === "GET" && call.url.includes("/sitemaps") && site === GLOBEX) return jsonResponse(404, { error: { message: "secret", status: "NOT_FOUND" } });
  if (call.method === "POST" && call.url.includes("urlInspection") && call.body.inspectionUrl.includes("globex")) return jsonResponse(429, { error: { message: "quota" } });
  if (call.method === "POST" && siteOf(call.url) === GLOBEX && dims === "date,device") return jsonResponse(500, { error: { message: "boom" } });
  if (call.method === "POST" && siteOf(call.url) === ACME && dims === "query") return jsonResponse(403, { error: { message: "denied", status: "PERMISSION_DENIED" } });
  if (call.method === "POST" && siteOf(call.url) === ACME && call.body.type === "image") return { rows: [] };
  return healthyApi(call);
}

function brokenSiteApi(call) {
  if (call.method === "GET" && !call.url.includes("/sitemaps") && call.url.includes("globex")) return jsonResponse(404, { error: { message: "no such site", status: "NOT_FOUND" } });
  if (call.method === "POST" && siteOf(call.url) === ACME && call.body.dimensions.length === 0 && call.body.startDate.startsWith("2026-10")) {
    return jsonResponse(403, { error: { message: "denied", status: "PERMISSION_DENIED" } });
  }
  return healthyApi(call);
}

function unverifiedApi(call) {
  if (call.method === "GET" && !call.url.includes("/sitemaps")) return { permissionLevel: "siteUnverifiedUser" };
  return healthyApi(call);
}

export const SCENARIOS = {
  full: { api: healthyApi },
  degraded: { api: degradedApi },
  brokenSite: { api: brokenSiteApi },
  unverified: { api: unverifiedApi },
  monthlyOnly: { api: healthyApi, env: { GSC_SNAPSHOT_FEATURES: "none", GSC_TYPES: "", GSC_PAGE_GROUPS: "", GSC_BRAND_REGEX_ACME_SITE: "", GSC_INSPECT_URLS: "" } },
  pastPeriod: { api: healthyApi, range: { from: "2026-08-01", to: "2026-10-31" } },
};

export async function runScenarios({ collectSourceHealth, collectSourceSnapshot }) {
  const output = {};
  for (const [name, scenario] of Object.entries(SCENARIOS)) {
    const config = scenarioConfig(scenario.env);
    const env = createEnv({ sites: config.sites, start: SCENARIO_START, extraConfig: config, api: async (call) => scenario.api(call) });
    const health = await collectSourceHealth(env.ctx);
    const snapshot = await collectSourceSnapshot(env.ctx, scenario.range ?? SCENARIO_RANGE);
    output[name] = { health, snapshot };
  }
  return output;
}

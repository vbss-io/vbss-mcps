import {
  commit,
  dependabotAlert,
  githubFail,
  issue,
  json,
  linkHeader,
  pull,
  repoBody,
  run,
  scanningAlert,
} from "./helpers.js";

export const SCENARIO_NOW = new Date("2026-11-18T12:00:00Z");
export const SCENARIO_RANGE = { from: "2026-09-15", to: "2026-11-18" };
export const SCENARIO_REPOS = [
  { key: "acme/web", owner: "acme", name: "web", project: "alpha" },
  { key: "acme/api", owner: "acme", name: "api", project: "beta" },
  { key: "acme/docs", owner: "acme", name: "docs", project: "alpha" },
];
const LIMIT_HEADERS = { "x-ratelimit-remaining": "4990", "x-ratelimit-limit": "5000", "x-ratelimit-reset": "1795000000" };

function reply(body, init = {}) {
  return json(body, { ...init, headers: { ...LIMIT_HEADERS, ...(init.headers ?? {}) } });
}

function fail(status, message, headers = {}) {
  return githubFail(status, message, { ...LIMIT_HEADERS, ...headers });
}

function runsFor(call) {
  const created = call.query.created ?? "";
  if (call.query.per_page === "1") return { total: 1, items: [run("2026-11-17T10:00:00Z")] };
  if (created.startsWith("2026-09-15")) {
    return { total: 2, items: [run("2026-09-20T10:00:00Z", "success", { seconds: 45 }), run("2026-09-21T10:00:00Z", "failure", { seconds: 15 })] };
  }
  if (created.startsWith("2026-10-01")) {
    return {
      total: 4,
      items: [
        run("2026-10-02T10:00:00Z", "success", { seconds: 60 }),
        run("2026-10-03T10:00:00Z", "success", { seconds: 120 }),
        run("2026-10-04T10:00:00Z", "timed_out", { seconds: 30 }),
        run("2026-10-05T10:00:00Z", "cancelled", { name: "Deploy", seconds: 10 }),
      ],
    };
  }
  if (created.startsWith("2026-11-01")) {
    return { total: 2, items: [run("2026-11-02T10:00:00Z", "success", { seconds: 90 }), run("2026-11-03T10:00:00Z", null, { status: "in_progress" })] };
  }
  return { total: 0, items: [] };
}

function repoOf(path) {
  return path.split("/")[3];
}

function activityRoute(call) {
  const { path, query } = call;
  const name = repoOf(path);
  if (path.endsWith("/commits")) {
    if (name === "docs") return fail(409, "Git Repository is empty.");
    if (query.page === "2") return reply([commit("2026-09-18T10:00:00Z")]);
    const next = `https://api.github.com${path}?per_page=100&page=2&since=${query.since}&until=${query.until}`;
    return reply([commit("2026-10-02T10:00:00Z"), commit("2026-11-05T10:00:00Z")], name === "web" ? { headers: linkHeader(next) } : {});
  }
  if (path.endsWith("/pulls")) {
    return reply([pull("2026-11-04T10:00:00Z", "2026-11-06T10:00:00Z"), pull("2026-10-04T10:00:00Z", "2026-10-06T10:00:00Z"), pull("2026-11-10T10:00:00Z")]);
  }
  return reply([issue("2026-11-02T10:00:00Z", "2026-11-09T10:00:00Z"), issue("2026-10-02T10:00:00Z"), issue("2026-10-03T10:00:00Z", null, { isPull: true })]);
}

export function baseRoute(call) {
  const { path } = call;
  if (path === "/user") {
    return reply({ login: "octocat-login" }, { headers: { "github-authentication-token-expiration": "2027-06-01 00:00:00 UTC" } });
  }
  if (/^\/repos\/[^/]+\/[^/]+$/.test(path)) return reply(repoBody(path));
  if (path.endsWith("/actions/runs")) {
    const { total, items } = runsFor(call);
    const name = repoOf(path);
    const reported = name === "api" && (call.query.created ?? "").startsWith("2026-10-01") ? 900 : total;
    return reply({ total_count: reported, workflow_runs: items });
  }
  if (path.endsWith("/dependabot/alerts")) {
    return reply([dependabotAlert("high"), dependabotAlert("low"), dependabotAlert("critical"), { number: 9, state: "open" }]);
  }
  if (path.endsWith("/code-scanning/alerts")) return reply([scanningAlert("high"), scanningAlert(null), scanningAlert("medium")]);
  if (path.endsWith("/settings/billing/usage")) {
    const month = Number(call.query.month);
    return reply({
      usageItems: [
        { product: "Actions", unitType: "Minutes", quantity: month * 10.126, sku: "linux" },
        { product: "Actions", unitType: "Minutes", quantity: 3, sku: "windows" },
        { product: "Packages", unitType: "GigaBytes", quantity: 5 },
      ],
    });
  }
  return activityRoute(call);
}

function degradedRoute(call) {
  const { path, query } = call;
  const name = repoOf(path);
  if (path.endsWith("/dependabot/alerts") && name === "api") return fail(403, "Resource not accessible by personal access token");
  if (path.endsWith("/code-scanning/alerts") && name === "api") return fail(404, "no analysis found");
  if (path.endsWith("/actions/runs") && name === "web" && (query.created ?? "").startsWith("2026-10-01")) return fail(500, "boom");
  if (path.endsWith("/issues") && name === "web") return fail(403, "Resource not accessible");
  if (path.endsWith("/pulls") && name === "docs") return reply({ not: "an array" });
  if (path.endsWith("/settings/billing/usage")) return fail(404, "Not Found");
  return baseRoute(call);
}

function recoveringRoute() {
  const seen = new Map();
  return (call) => {
    const hits = (seen.get(call.path) ?? 0) + 1;
    seen.set(call.path, hits);
    const name = repoOf(call.path);
    if (call.path.endsWith("/dependabot/alerts") && name === "api" && hits % 2 === 1) {
      return fail(429, "rate limit", { "retry-after": "2" });
    }
    if (call.path.endsWith("/code-scanning/alerts") && name === "web" && hits % 2 === 1) return fail(502, "bad gateway");
    return baseRoute(call);
  };
}

function badTokenRoute(call) {
  if (call.path === "/user") return fail(401, "Bad credentials");
  return baseRoute(call);
}

export const SCENARIOS = {
  owner: { route: baseRoute },
  degraded: { route: degradedRoute },
  recovering: { route: recoveringRoute() },
  badToken: { route: badTokenRoute },
  noAccount: { route: baseRoute, owner: null, accountProject: null, timeZone: "America/Sao_Paulo" },
  ownerWithoutProject: { route: baseRoute, accountProject: null },
};

export async function runScenarios({ createClient, collectSourceHealth, collectSourceSnapshot }) {
  const output = {};
  for (const [name, scenario] of Object.entries(SCENARIOS)) {
    const calls = [];
    const fetchImpl = async (url, init) => {
      const parsed = new URL(url);
      const call = { url: parsed, path: parsed.pathname, method: init.method, headers: init.headers, query: Object.fromEntries(parsed.searchParams) };
      calls.push(call);
      return scenario.route(call);
    };
    const client = createClient({ token: "github_pat_11TESTTOKEN0123456789abcdef", fetchImpl, sleep: async () => {}, now: () => SCENARIO_NOW.getTime() });
    const config = {
      token: "github_pat_11TESTTOKEN0123456789abcdef",
      repos: SCENARIO_REPOS,
      timeZone: scenario.timeZone ?? "UTC",
      owner: "owner" in scenario ? scenario.owner : "acme",
      accountProject: "accountProject" in scenario ? scenario.accountProject : "platform",
    };
    const health = await collectSourceHealth({ client, config }, SCENARIO_NOW);
    const snapshot = await collectSourceSnapshot({ client, config }, SCENARIO_RANGE, SCENARIO_NOW);
    output[name] = { health, snapshot };
  }
  return output;
}

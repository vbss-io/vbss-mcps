import { generateKeyPairSync } from "node:crypto";
import { createTokenProvider, TOKEN_URL } from "../src/google-auth.js";
import { createGoogleClient } from "../src/http.js";
import { SCOPE } from "../src/config.js";

export const TEST_EMAIL = "reader@acme-demo.iam.gserviceaccount.com";
export const TEST_TOKEN = "ya29.test-access-token-0001";

export const TEST_KEYS = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

export function serviceAccountText(overrides = {}) {
  return JSON.stringify({
    type: "service_account",
    project_id: "acme-demo",
    private_key_id: "0123456789abcdef0123456789abcdef01234567",
    private_key: TEST_KEYS.privateKey,
    client_email: TEST_EMAIL,
    client_id: "100000000000000000000",
    ...overrides,
  });
}

export function jsonResponse(status, body, headers = {}) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function toResponse(value) {
  return value instanceof Response ? value : jsonResponse(200, value);
}

export const DEFAULT_PROPERTIES = [
  { id: "111111111", project: "acme-site" },
  { id: "222222222", project: "globex-app" },
];

export function createEnv({
  api = async () => ({}),
  token,
  properties = DEFAULT_PROPERTIES,
  snapshotChannels = false,
  timezone = "UTC",
  start = "2026-11-18T12:00:00Z",
  scope = SCOPE,
  extraConfig = {},
} = {}) {
  const clock = { time: new Date(start) };
  const now = () => clock.time;
  const tokenCalls = [];
  const apiCalls = [];
  const sleeps = [];
  const fetchImpl = async (url, init) => {
    if (url === TOKEN_URL) {
      tokenCalls.push({ url, init, body: new URLSearchParams(init.body) });
      if (token) return toResponse(await token(tokenCalls.length, init));
      return jsonResponse(200, { access_token: TEST_TOKEN, expires_in: 3600, token_type: "Bearer" });
    }
    const call = {
      url,
      method: init.method,
      headers: init.headers,
      body: init.body ? JSON.parse(init.body) : undefined,
    };
    apiCalls.push(call);
    return toResponse(await api(call, apiCalls.length));
  };
  const sleep = async (ms) => {
    sleeps.push(ms);
  };
  const auth = createTokenProvider({
    credentialsPath: "/fake/service-account.json",
    scope,
    fetchImpl,
    now,
    sleep,
    readFile: () => serviceAccountText(),
  });
  const client = createGoogleClient({ auth, fetchImpl, sleep, now: () => now().getTime() });
  const config = {
    credentialsPath: "/fake/service-account.json",
    properties,
    snapshotChannels,
    snapshotGranularity: "month",
    snapshotDimensions: [],
    keyEventsTop: 0,
    funnelEvents: {},
    timezone,
    ...extraConfig,
  };
  return { clock, now, tokenCalls, apiCalls, sleeps, fetchImpl, auth, client, config, ctx: { config, auth, client, now } };
}

export function makeFakeServer() {
  const tools = new Map();
  return {
    tools,
    tool(name, description, schema, handler) {
      tools.set(name, { description, schema, handler });
    },
    async call(name, args = {}) {
      return tools.get(name).handler(args);
    },
  };
}

export function parseText(result) {
  return JSON.parse(result.content[0].text);
}

export function reportRows(rows, extra = {}) {
  return {
    rows: rows.map(([dimensions, metrics]) => ({
      dimensionValues: dimensions.map((value) => ({ value })),
      metricValues: metrics.map((value) => ({ value: String(value) })),
    })),
    rowCount: rows.length,
    ...extra,
  };
}

import { ClientManager } from "../src/client-manager.js";
import { createPacing } from "../src/cost-gate.js";

export function fakeClock() {
  const clock = { at: 0, slept: [] };
  clock.now = () => clock.at;
  clock.sleep = async (ms) => {
    clock.slept.push(ms);
    clock.at += ms;
  };
  return clock;
}

export function fastSettings(base, clock = fakeClock()) {
  return { ...base, pacing: createPacing({ now: clock.now, sleep: clock.sleep }) };
}

export const SUB_A = "11111111-1111-1111-1111-111111111111";
export const SUB_B = "22222222-2222-2222-2222-222222222222";

function azureEnvKeys() {
  return Object.keys(process.env).filter((key) => key.startsWith("AZURE_"));
}

export function withEnv(vars, fn) {
  const saved = Object.fromEntries(azureEnvKeys().map((key) => [key, process.env[key]]));
  azureEnvKeys().forEach((key) => delete process.env[key]);
  Object.assign(process.env, vars);
  try {
    return fn();
  } finally {
    azureEnvKeys().forEach((key) => delete process.env[key]);
    Object.assign(process.env, saved);
  }
}

export function cliOrg(key, subscriptionIds, extra = {}) {
  return {
    key,
    label: key,
    authMode: "cli",
    tenantId: undefined,
    clientId: undefined,
    clientSecret: undefined,
    subscriptionId: subscriptionIds[0],
    subscriptionIds,
    ...extra,
  };
}

export function costResult(columns, rows) {
  return { columns: columns.map((name) => ({ name })), rows };
}

export function makeManager(orgs, behaviours = {}) {
  const calls = { usage: [], get: [], next: [] };
  const clientFactory = (config) => ({
    credential: {},
    subscriptionId: config.subscriptionId,
    subscriptions: {
      subscriptions: {
        get: async (id) => {
          calls.get.push({ org: config.key, id });
          if (behaviours.get) return behaviours.get(config.key, id);
          return {
            displayName: `Sub ${id.slice(0, 4)}`,
            state: "Enabled",
            subscriptionPolicies: { quotaId: "Sponsored_2016-01-01" },
          };
        },
      },
    },
    costManagement: {
      _client: {
        pathUnchecked: (url) => ({
          post: async (options) => {
            calls.next.push({ url, options });
            return behaviours.next(url, options, calls.next.length);
          },
        }),
      },
      query: {
        usage: async (scope, definition) => {
          calls.usage.push({ org: config.key, scope, definition });
          return behaviours.usage(config.key, scope, definition, calls.usage.length);
        },
      },
    },
    ...(behaviours.clients ? behaviours.clients(config) : {}),
  });
  const manager = new ClientManager({ clientFactory });
  manager.initialize(new Map(orgs.map((org) => [org.key, org])));
  return { manager, calls };
}

export function makeFakeServer() {
  const tools = new Map();
  return {
    tools,
    tool(name, description, schema, handler) {
      tools.set(name, { description, schema, handler });
    },
    async call(name, args = {}) {
      const entry = tools.get(name);
      const result = await entry.handler(args);
      return result;
    },
  };
}

export function parseText(result) {
  return JSON.parse(result.content[0].text);
}

export function badRequest(message) {
  const error = new Error(message);
  error.statusCode = 400;
  error.code = "BadRequest";
  return error;
}

export function fakeRest(handler) {
  const calls = [];
  const record = (method) => async (url, ...rest) => {
    calls.push({ method, url, rest });
    return handler(method, url, rest);
  };
  return { calls, get: record("GET"), post: record("POST"), getPaged: record("PAGED") };
}

export function fakeGraph(handler) {
  const calls = [];
  return {
    calls,
    resources: async (request) => {
      calls.push(request);
      return handler(request);
    },
  };
}

export function fakeMonitor({ definitions = {}, metrics }) {
  const calls = { metrics: [], definitions: [] };
  return {
    calls,
    metricDefinitions: {
      list: async function* (uri) {
        calls.definitions.push(uri);
        const entry = definitions[uri];
        if (entry instanceof Error) throw entry;
        for (const name of entry ?? []) yield { name: { value: name } };
      },
    },
    metrics: {
      list: async (uri, options) => {
        calls.metrics.push({ uri, options });
        return metrics(uri, options);
      },
    },
  };
}

export function timeseries(dimensions, data) {
  return {
    metadatavalues: Object.entries(dimensions).map(([name, value]) => ({ name: { value: name }, value })),
    data,
  };
}

export function httpError(statusCode, message = "secret body text") {
  return Object.assign(new Error(message), { statusCode });
}

export const VM_ID = `/subscriptions/${SUB_A}/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/k3s-vm`;
export const AI_ID = `/subscriptions/${SUB_A}/resourceGroups/rg/providers/Microsoft.CognitiveServices/accounts/aif-main`;

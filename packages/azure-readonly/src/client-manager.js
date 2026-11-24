import { AzureCliCredential, ClientSecretCredential } from "@azure/identity";
import { ResourceGraphClient } from "@azure/arm-resourcegraph";
import { ResourceManagementClient } from "@azure/arm-resources";
import { CostManagementClient } from "@azure/arm-costmanagement";
import { SubscriptionClient } from "@azure/arm-subscriptions";
import { MonitorClient } from "@azure/arm-monitor";
import { classifyError, InputError } from "./errors.js";
import { combineSignals, currentScope, raceAbort, scopedCall } from "./deadline.js";
import { createRestClient } from "./rest.js";

const TOKEN_SKEW_MS = 120000;

export function cachingCredential(inner, { now = () => Date.now() } = {}) {
  const cache = new Map();
  const inflight = new Map();
  const fetchToken = inner.getToken.bind(inner);
  inner.getToken = (scopes, options) => {
    const key = [].concat(scopes).join(" ");
    const cached = cache.get(key);
    if (cached && cached.expiresOnTimestamp - TOKEN_SKEW_MS > now()) return Promise.resolve(cached);
    if (!inflight.has(key)) {
      const pending = Promise.resolve()
        .then(() => fetchToken(scopes, options))
        .then((token) => {
          if (token && typeof token.expiresOnTimestamp === "number") cache.set(key, token);
          return token;
        })
        .finally(() => inflight.delete(key));
      inflight.set(key, pending);
    }
    return raceAbort(inflight.get(key), currentScope()?.signal);
  };
  return inner;
}

export function createCredential(config) {
  if (config.authMode === "cli") {
    return cachingCredential(new AzureCliCredential(config.tenantId ? { tenantId: config.tenantId } : undefined));
  }
  return new ClientSecretCredential(
    config.tenantId,
    config.clientId,
    config.clientSecret
  );
}

const callScopePolicy = {
  name: "vbssCallScope",
  sendRequest: (request, next) =>
    scopedCall((signal) => {
      if (signal) request.abortSignal = combineSignals(request.abortSignal, signal);
      return next(request);
    }),
};

export const SDK_OPTIONS = {
  retryOptions: { maxRetries: 0 },
  additionalPolicies: [{ policy: callScopePolicy, position: "perRetry" }],
};

export function createClients(config, { credential = createCredential(config), fetchImpl, ...extra } = {}) {
  const options = { ...SDK_OPTIONS, ...extra };
  return {
    credential,
    subscriptionId: config.subscriptionId,
    resourceGraph: new ResourceGraphClient(credential, options),
    resources: new ResourceManagementClient(credential, config.subscriptionId, options),
    costManagement: new CostManagementClient(credential, options),
    subscriptions: new SubscriptionClient(credential, options),
    monitor: new MonitorClient(credential, config.subscriptionId, options),
    rest: createRestClient({ credential, ...(fetchImpl ? { fetchImpl } : {}) }),
  };
}

export class ClientManager {
  constructor({ clientFactory = createClients } = {}) {
    this.configs = new Map();
    this.clients = new Map();
    this.clientFactory = clientFactory;
  }

  initialize(organizations) {
    for (const [key, config] of organizations) {
      this.configs.set(key, config);
    }
  }

  getConfig(orgKey) {
    const config = this.configs.get(orgKey);
    if (!config) {
      throw new InputError(
        `Organization "${orgKey}" not found. Available: ${[...this.configs.keys()].join(", ")}`
      );
    }
    return config;
  }

  getClients(orgKey) {
    if (this.clients.has(orgKey)) {
      return this.clients.get(orgKey);
    }
    const config = this.getConfig(orgKey);
    const clients = this.clientFactory(config);
    this.clients.set(orgKey, clients);
    return clients;
  }

  getSubscriptionIds(orgKey) {
    const config = this.getConfig(orgKey);
    return config.subscriptionIds || [config.subscriptionId];
  }

  getOrganizations() {
    return [...this.configs.entries()].map(([key, config]) => ({
      key,
      label: config.label,
      subscriptionId: config.subscriptionId,
    }));
  }

  async testConnection(orgKey, retry = (fn) => fn()) {
    try {
      const { subscriptions } = this.getClients(orgKey);
      const config = this.getConfig(orgKey);
      const sub = await retry(() => subscriptions.subscriptions.get(config.subscriptionId));
      return { connected: true, subscriptionName: sub.displayName, state: sub.state };
    } catch (error) {
      return { connected: false, error: classifyError(error, { resource: "subscription" }) };
    }
  }
}

import { AzureCliCredential, ClientSecretCredential } from "@azure/identity";
import { ResourceGraphClient } from "@azure/arm-resourcegraph";
import { ResourceManagementClient } from "@azure/arm-resources";
import { CostManagementClient } from "@azure/arm-costmanagement";
import { SubscriptionClient } from "@azure/arm-subscriptions";
import { MonitorClient } from "@azure/arm-monitor";
import { classifyError, InputError } from "./errors.js";
import { createRestClient } from "./rest.js";

export function createCredential(config) {
  if (config.authMode === "cli") {
    return new AzureCliCredential(config.tenantId ? { tenantId: config.tenantId } : undefined);
  }
  return new ClientSecretCredential(
    config.tenantId,
    config.clientId,
    config.clientSecret
  );
}

export const SDK_OPTIONS = { retryOptions: { maxRetries: 0 } };

export function createClients(config, { credential = createCredential(config), ...extra } = {}) {
  const options = { ...SDK_OPTIONS, ...extra };
  return {
    credential,
    subscriptionId: config.subscriptionId,
    resourceGraph: new ResourceGraphClient(credential, options),
    resources: new ResourceManagementClient(credential, config.subscriptionId, options),
    costManagement: new CostManagementClient(credential, options),
    subscriptions: new SubscriptionClient(credential, options),
    monitor: new MonitorClient(credential, config.subscriptionId, options),
    rest: createRestClient({ credential }),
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

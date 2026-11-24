import { MongoClient } from "mongodb";
import { isConnectionError } from "./connection-error.js";

function messageOf(error) {
  try {
    const { message } = error;
    return typeof message === "string" ? message : "";
  } catch {
    return "";
  }
}

export async function createClient(config, ClientClass = MongoClient) {
  const client = new ClientClass(config.url, {
    maxPoolSize: 3,
    serverSelectionTimeoutMS: 10000,
    connectTimeoutMS: 10000,
    ...(config.tlsAllowInvalidCertificates && { tlsAllowInvalidCertificates: true }),
  });
  await client.connect();
  return client;
}

export class ClientManager {
  constructor({ clientFactory = createClient } = {}) {
    this.configs = new Map();
    this.clients = new Map();
    this.clientFactory = clientFactory;
  }

  initialize(organizations) {
    for (const [key, config] of organizations) {
      this.configs.set(key, config);
    }
  }

  getOrgConfig(orgKey) {
    const config = this.configs.get(orgKey);
    if (!config) {
      throw new Error(
        `Organization "${orgKey}" not found. Available: ${[...this.configs.keys()].join(", ")}`
      );
    }
    return config;
  }

  async getClient(orgKey) {
    if (this.clients.has(orgKey)) {
      return this.clients.get(orgKey);
    }
    const config = this.getOrgConfig(orgKey);
    const client = await this.clientFactory(config);
    this.clients.set(orgKey, client);
    return client;
  }

  getDatabase(orgKey, database) {
    return this.getClient(orgKey).then((client) => {
      const config = this.getOrgConfig(orgKey);
      const db = database || config.database;
      return client.db(db);
    });
  }

  resolveDatabase(orgKey, database) {
    return database || this.getOrgConfig(orgKey).database;
  }

  getOrganizations() {
    return [...this.configs.entries()].map(([key, config]) => ({
      key,
      label: config.label,
      default_database: config.database,
      ...(config.allowlist && { allowlist_active: true }),
      ...(config.metrics && { metrics_active: true }),
    }));
  }

  async testConnection(orgKey) {
    try {
      const client = await this.getClient(orgKey);
      await client.db("admin").command({ ping: 1 });
      return { connected: true };
    } catch (error) {
      return { connected: false, error: messageOf(error), ...(isConnectionError(error) && { unreachable: true }) };
    }
  }

  async close() {
    const promises = [...this.clients.values()].map((client) => client.close());
    await Promise.all(promises);
  }
}

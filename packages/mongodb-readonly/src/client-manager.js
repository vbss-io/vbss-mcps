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

const UNREACHABLE_COOLDOWN_MS = 15000;

export class ClientManager {
  constructor({ clientFactory = createClient, unreachableCooldownMs = UNREACHABLE_COOLDOWN_MS, clock = Date.now } = {}) {
    this.configs = new Map();
    this.clients = new Map();
    this.pending = new Map();
    this.unreachable = new Map();
    this.clientFactory = clientFactory;
    this.unreachableCooldownMs = unreachableCooldownMs;
    this.clock = clock;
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
    const recent = this.unreachable.get(orgKey);
    if (recent && this.clock() - recent.at < this.unreachableCooldownMs) throw recent.error;
    if (!this.pending.has(orgKey)) this.pending.set(orgKey, this.connect(orgKey, config));
    return this.pending.get(orgKey);
  }

  async connect(orgKey, config) {
    try {
      const client = await this.clientFactory(config);
      this.clients.set(orgKey, client);
      this.unreachable.delete(orgKey);
      return client;
    } catch (error) {
      this.markUnreachable(orgKey, error);
      throw error;
    } finally {
      this.pending.delete(orgKey);
    }
  }

  markUnreachable(orgKey, error) {
    if (isConnectionError(error)) this.unreachable.set(orgKey, { error, at: this.clock() });
  }

  discard(orgKey, error) {
    const client = this.clients.get(orgKey);
    this.markUnreachable(orgKey, error);
    if (!client || !isConnectionError(error)) return;
    this.clients.delete(orgKey);
    Promise.resolve()
      .then(() => client.close())
      .catch(() => {});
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
      this.discard(orgKey, error);
      return { connected: false, error: messageOf(error), ...(isConnectionError(error) && { unreachable: true }) };
    }
  }

  async close() {
    const promises = [...this.clients.values()].map((client) => client.close());
    await Promise.all(promises);
  }
}

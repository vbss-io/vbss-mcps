import { MongoClient } from "mongodb";
import { isConnectionError } from "./connection-error.js";
import { isBudgetTimeout, withDeadline } from "./deadline.js";
import { MAX_QUERY_TIME_MS } from "./source-common.js";

function messageOf(error) {
  try {
    const { message } = error;
    return typeof message === "string" ? message : "";
  } catch {
    return "";
  }
}

const SOCKET_TIMEOUT_MS = MAX_QUERY_TIME_MS + 5000;
const PING_TIMEOUT_MS = 10000;

function timeoutError() {
  return Object.assign(new Error("connection test timed out"), { name: "MongoNetworkTimeoutError" });
}

export async function createClient(config, ClientClass = MongoClient) {
  const client = new ClientClass(config.url, {
    maxPoolSize: 3,
    serverSelectionTimeoutMS: 10000,
    connectTimeoutMS: 10000,
    socketTimeoutMS: SOCKET_TIMEOUT_MS,
    ...(config.tlsAllowInvalidCertificates && { tlsAllowInvalidCertificates: true }),
  });
  await client.connect();
  return client;
}

const UNREACHABLE_COOLDOWN_MS = 15000;

export class ClientManager {
  constructor({
    clientFactory = createClient,
    unreachableCooldownMs = UNREACHABLE_COOLDOWN_MS,
    pingTimeoutMs = PING_TIMEOUT_MS,
    clock = Date.now,
  } = {}) {
    this.configs = new Map();
    this.clients = new Map();
    this.pending = new Map();
    this.unreachable = new Map();
    this.epochs = new Map();
    this.users = new Map();
    this.clientFactory = clientFactory;
    this.unreachableCooldownMs = unreachableCooldownMs;
    this.clock = clock;
    this.pingTimeoutMs = pingTimeoutMs;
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
    if (!this.pending.has(orgKey)) {
      const attempt = this.connect(orgKey, config);
      this.pending.set(orgKey, attempt);
      const clear = () => {
        if (this.pending.get(orgKey) === attempt) this.pending.delete(orgKey);
      };
      attempt.then(clear, clear);
    }
    return this.pending.get(orgKey);
  }

  async connect(orgKey, config) {
    const epoch = this.epochs.get(orgKey) ?? 0;
    try {
      const client = await this.clientFactory(config);
      if ((this.epochs.get(orgKey) ?? 0) !== epoch) {
        this.forceClose(client);
        return client;
      }
      this.clients.set(orgKey, client);
      this.unreachable.delete(orgKey);
      return client;
    } catch (error) {
      this.markUnreachable(orgKey, error);
      throw error;
    }
  }

  markUnreachable(orgKey, error) {
    if (isConnectionError(error)) this.unreachable.set(orgKey, { error, at: this.clock() });
  }

  forceClose(client) {
    Promise.resolve()
      .then(() => client.close(true))
      .catch(() => {});
  }

  reset(orgKey) {
    this.epochs.set(orgKey, (this.epochs.get(orgKey) ?? 0) + 1);
    this.pending.delete(orgKey);
    const client = this.clients.get(orgKey);
    if (!client) return;
    this.clients.delete(orgKey);
    this.forceClose(client);
  }

  discard(orgKey, error) {
    if (!this.clients.has(orgKey) || !isConnectionError(error)) return;
    this.markUnreachable(orgKey, error);
    this.reset(orgKey);
  }

  async guarded(orgKey, start, ms) {
    this.users.set(orgKey, (this.users.get(orgKey) ?? 0) + 1);
    let expired = false;
    try {
      const work = Promise.resolve().then(start);
      return await (ms === undefined ? work : withDeadline(work, Math.max(ms, 1)));
    } catch (error) {
      expired = isBudgetTimeout(error);
      throw error;
    } finally {
      const remaining = this.users.get(orgKey) - 1;
      this.users.set(orgKey, remaining);
      if (expired && remaining === 0) this.reset(orgKey);
    }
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

  async testConnection(orgKey, { timeoutMs } = {}) {
    try {
      const check = async () => {
        const client = await this.getClient(orgKey);
        await withDeadline(Promise.resolve(client.db("admin").command({ ping: 1 })), this.pingTimeoutMs, timeoutError);
      };
      await this.guarded(orgKey, check, timeoutMs);
      return { connected: true };
    } catch (error) {
      if (isBudgetTimeout(error)) return { connected: false, exhausted: true, error: "time budget exhausted" };
      this.discard(orgKey, error);
      return { connected: false, error: messageOf(error), ...(isConnectionError(error) && { unreachable: true }) };
    }
  }

  async close() {
    const promises = [...this.clients.values()].map((client) => client.close());
    await Promise.all(promises);
  }
}

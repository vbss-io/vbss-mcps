const PIPELINE_REFERENCE_KEYS = new Set(["$lookup", "$graphLookup", "$unionWith"]);

function parseEntry(entry, envName) {
  const invalid = () =>
    new Error(
      `Invalid entry "${entry}" in ${envName}. Use "db", "db.*" or "db.collection" (no other wildcards).`
    );
  const dot = entry.indexOf(".");
  const database = dot === -1 ? entry : entry.slice(0, dot);
  if (!database || database.includes("*")) throw invalid();
  if (dot === -1) return { database, collection: null };
  const collection = entry.slice(dot + 1);
  if (!collection || (collection !== "*" && collection.includes("*"))) throw invalid();
  return { database, collection: collection === "*" ? null : collection };
}

export function parseAllowlist(raw, envName) {
  if (raw === undefined) return null;
  const entries = raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (entries.length === 0) {
    throw new Error(`${envName} must contain at least one entry (db, db.* or db.collection).`);
  }
  const databases = new Set();
  const collections = new Map();
  for (const entry of entries) {
    const parsed = parseEntry(entry, envName);
    if (parsed.collection === null) {
      databases.add(parsed.database);
      continue;
    }
    if (!collections.has(parsed.database)) collections.set(parsed.database, new Set());
    collections.get(parsed.database).add(parsed.collection);
  }
  return new Allowlist({ envName, databases, collections });
}

export class Allowlist {
  constructor({ envName, databases, collections }) {
    this.envName = envName;
    this.databases = databases;
    this.collections = collections;
  }

  isDatabaseVisible(database) {
    return this.databases.has(database) || this.collections.has(database);
  }

  isCollectionAllowed(database, collection) {
    if (this.databases.has(database)) return true;
    const names = this.collections.get(database);
    return names !== undefined && names.has(collection);
  }

  assertDatabase(database) {
    if (!this.isDatabaseVisible(database)) {
      throw new Error(`Database "${database}" is not allowed by ${this.envName}`);
    }
  }

  assertCollection(database, collection) {
    if (!this.isCollectionAllowed(database, collection)) {
      throw new Error(`Collection "${database}.${collection}" is not allowed by ${this.envName}`);
    }
  }

  assertPipeline(pipeline, database) {
    this.visit(pipeline, [database]);
  }

  assertReference(databases, collection) {
    if (typeof collection !== "string") {
      throw new Error(`Aggregation has an unsupported collection reference, not allowed by ${this.envName}`);
    }
    for (const database of databases) {
      if (!this.isCollectionAllowed(database, collection)) {
        throw new Error(`Aggregation references "${database}.${collection}" which is not allowed by ${this.envName}`);
      }
    }
  }

  checkReference(key, value, contexts) {
    if (key === "$lookup" || key === "$unionWith") {
      if (typeof value === "string" && key === "$unionWith") {
        this.assertReference(contexts, value);
        return contexts;
      }
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new Error(`Aggregation ${key} has an unsupported shape, not allowed by ${this.envName}`);
      }
      const target = key === "$lookup" ? value.from : value.coll;
      if (target === undefined) return contexts;
      if (key === "$lookup" && typeof target === "object" && target !== null && !Array.isArray(target)) {
        const database = target.db === undefined ? contexts : [target.db];
        this.assertReference(database, target.coll);
        return target.db === undefined ? contexts : [...contexts, target.db];
      }
      if (key === "$unionWith" && value.db !== undefined) {
        this.assertReference([value.db], target);
        return [...contexts, value.db];
      }
      this.assertReference(contexts, target);
      return contexts;
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error(`Aggregation $graphLookup has an unsupported shape, not allowed by ${this.envName}`);
    }
    this.assertReference(contexts, value.from);
    return contexts;
  }

  visit(node, contexts) {
    if (Array.isArray(node)) {
      for (const item of node) this.visit(item, contexts);
      return;
    }
    if (typeof node !== "object" || node === null) return;
    for (const [key, value] of Object.entries(node)) {
      const nested = PIPELINE_REFERENCE_KEYS.has(key) ? this.checkReference(key, value, contexts) : contexts;
      this.visit(value, nested);
    }
  }
}

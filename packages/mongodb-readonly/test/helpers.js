import { ClientManager } from "../src/client-manager.js";
import { parseAllowlist } from "../src/allowlist.js";

function mongoEnvKeys() {
  return Object.keys(process.env).filter((key) => key.startsWith("MONGO_"));
}

export function withEnv(vars, fn) {
  const saved = Object.fromEntries(mongoEnvKeys().map((key) => [key, process.env[key]]));
  mongoEnvKeys().forEach((key) => delete process.env[key]);
  Object.assign(process.env, vars);
  try {
    return fn();
  } finally {
    mongoEnvKeys().forEach((key) => delete process.env[key]);
    Object.assign(process.env, saved);
  }
}

export function org(key, allow, extra = {}) {
  return {
    key,
    label: key,
    url: "mongodb://127.0.0.1:1/demo",
    database: "demo",
    tlsAllowInvalidCertificates: false,
    allowlist: allow === undefined ? null : parseAllowlist(allow, `MONGO_${key.toUpperCase()}_ALLOW`),
    ...extra,
  };
}

export function makeManager(orgs, options = {}) {
  const calls = [];
  const pipelines = [];
  const aggregateOptions = [];
  const catalog = options.catalog || {
    demo: ["items", "secrets", "a.b"],
    other: ["logs", "items"],
    hidden: ["x"],
  };
  const clientFactory = async () => ({
    db(name) {
      calls.push(`db:${name}`);
      return {
        admin: () => ({
          listDatabases: async () => {
            calls.push("listDatabases");
            if (options.listDatabasesError) throw options.listDatabasesError;
            return {
              databases: Object.keys(catalog).map((dbName) => ({ name: dbName, sizeOnDisk: 1, empty: false })),
            };
          },
        }),
        listCollections: () => ({
          toArray: async () => {
            calls.push(`listCollections:${name}`);
            return (catalog[name] || []).map((colName) => ({ name: colName, type: "collection", options: {} }));
          },
        }),
        command: async (cmd) => {
          if (cmd.ping) {
            if (options.pingError) throw new Error(options.pingError);
            return { ok: 1 };
          }
          calls.push(`collStats:${name}.${cmd.collStats}`);
          if (options.statsError) throw new Error("stats failed");
          return { count: 2, size: 10, avgObjSize: 5, storageSize: 20, nindexes: 1, totalIndexSize: 4 };
        },
        collection: (colName) => ({
          find: () => ({
            limit: () => ({
              toArray: async () => {
                calls.push(`find:${name}.${colName}`);
                return [{ _id: 1, nested: { a: 1 }, when: new Date(0), tags: ["x"], nothing: null }];
              },
            }),
            toArray: async () => {
              calls.push(`find:${name}.${colName}`);
              return [{ _id: 1 }];
            },
          }),
          indexes: async () => {
            calls.push(`indexes:${name}.${colName}`);
            return [{ name: "_id_" }];
          },
          aggregate: (pipeline, aggregateOption) => {
            pipelines.push(pipeline);
            aggregateOptions.push(aggregateOption);
            return {
              toArray: async () => {
                calls.push(`aggregate:${name}.${colName}`);
                const failure = options.aggregateError && options.aggregateError(pipeline, name, colName);
                if (failure) throw failure;
                return options.aggregateResult ? options.aggregateResult(pipeline, name, colName) : [{ ok: true }];
              },
            };
          },
          countDocuments: async () => {
            calls.push(`count:${name}.${colName}`);
            return 3;
          },
          distinct: async () => {
            calls.push(`distinct:${name}.${colName}`);
            return ["a", "b"];
          },
        }),
      };
    },
    close: async () => {},
  });
  const manager = new ClientManager({ clientFactory });
  manager.initialize(new Map(orgs.map((item) => [item.key, item])));
  return { manager, calls, pipelines, aggregateOptions };
}

export function makeFakeServer() {
  const tools = new Map();
  return {
    tools,
    tool(name, description, schema, handler) {
      tools.set(name, { description, schema, handler });
    },
    call(name, args = {}) {
      return tools.get(name).handler(args);
    },
  };
}

export function parseText(result) {
  return JSON.parse(result.content[0].text);
}

import test from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadOrganizations, getMaxDocs, getTimezone } from "../src/config.js";
import { withEnv } from "./helpers.js";

test("organization without ALLOW has a null allowlist", () => {
  withEnv({ MONGO_ORGS: "demo", MONGO_DEMO_URL: "mongodb://127.0.0.1:1/demo" }, () => {
    const demo = loadOrganizations().get("demo");
    assert.equal(demo.allowlist, null);
    assert.equal(demo.database, "demo");
  });
});

test("URL organization parses ALLOW", () => {
  withEnv(
    { MONGO_ORGS: "demo", MONGO_DEMO_URL: "mongodb://127.0.0.1:1/demo", MONGO_DEMO_ALLOW: "demo.items, other" },
    () => {
      const allowlist = loadOrganizations().get("demo").allowlist;
      assert.equal(allowlist.isCollectionAllowed("demo", "items"), true);
      assert.equal(allowlist.isCollectionAllowed("demo", "x"), false);
      assert.equal(allowlist.isCollectionAllowed("other", "x"), true);
      assert.equal(allowlist.envName, "MONGO_DEMO_ALLOW");
    }
  );
});

test("host organization parses ALLOW with an uppercase prefix", () => {
  withEnv({ MONGO_ORGS: "acme", MONGO_ACME_HOST: "db.local", MONGO_ACME_ALLOW: "sales.*" }, () => {
    const acme = loadOrganizations().get("acme");
    assert.equal(acme.allowlist.isCollectionAllowed("sales", "anything"), true);
    assert.equal(acme.allowlist.envName, "MONGO_ACME_ALLOW");
  });
});

test("allowlists are independent per organization", () => {
  withEnv(
    {
      MONGO_ORGS: "a,b",
      MONGO_A_URL: "mongodb://127.0.0.1:1/x",
      MONGO_B_URL: "mongodb://127.0.0.1:1/y",
      MONGO_B_ALLOW: "y.only",
    },
    () => {
      const orgs = loadOrganizations();
      assert.equal(orgs.get("a").allowlist, null);
      assert.equal(orgs.get("b").allowlist.isCollectionAllowed("y", "only"), true);
    }
  );
});

test("invalid ALLOW fails at startup naming the variable", () => {
  withEnv({ MONGO_ORGS: "demo", MONGO_DEMO_URL: "mongodb://127.0.0.1:1/demo", MONGO_DEMO_ALLOW: "demo.a*" }, () => {
    assert.throws(() => loadOrganizations(), /MONGO_DEMO_ALLOW/);
  });
  withEnv({ MONGO_ORGS: "demo", MONGO_DEMO_URL: "mongodb://127.0.0.1:1/demo", MONGO_DEMO_ALLOW: ".x" }, () => {
    assert.throws(() => loadOrganizations(), /MONGO_DEMO_ALLOW/);
  });
  withEnv({ MONGO_ORGS: "demo", MONGO_DEMO_URL: "mongodb://127.0.0.1:1/demo", MONGO_DEMO_ALLOW: " , " }, () => {
    assert.throws(() => loadOrganizations(), /MONGO_DEMO_ALLOW/);
  });
});

test("existing required settings still fail", () => {
  withEnv({}, () => assert.throws(() => loadOrganizations(), /MONGO_ORGS environment variable is required/));
  withEnv({ MONGO_ORGS: " , " }, () => assert.throws(() => loadOrganizations(), /at least one organization/));
  withEnv({ MONGO_ORGS: "demo" }, () => assert.throws(() => loadOrganizations(), /requires either/));
});

test("host organization builds the URL with credentials, tls and auth source", () => {
  withEnv(
    {
      MONGO_ORGS: "acme",
      MONGO_ACME_HOST: "db.local",
      MONGO_ACME_PORT: "28017",
      MONGO_ACME_USER: "u s",
      MONGO_ACME_PASSWORD: "p@ss",
      MONGO_ACME_DATABASE: "prod",
      MONGO_ACME_TLS: "true",
      MONGO_ACME_TLS_VERIFY: "false",
    },
    () => {
      const acme = loadOrganizations().get("acme");
      assert.equal(acme.url, "mongodb://u%20s:p%40ss@db.local:28017/prod?tls=true&authSource=admin");
      assert.equal(acme.database, "prod");
      assert.equal(acme.tlsAllowInvalidCertificates, true);
    }
  );
});

test("getMaxDocs reads MONGO_MAX_DOCS with a default", () => {
  withEnv({}, () => assert.equal(getMaxDocs(), 1000));
  withEnv({ MONGO_MAX_DOCS: "5" }, () => assert.equal(getMaxDocs(), 5));
});

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

test("METRICS_FILE is parsed at startup for URL and host organizations", () => {
  withEnv(
    {
      MONGO_ORGS: "demo,acme",
      MONGO_DEMO_URL: "mongodb://127.0.0.1:1/demo",
      MONGO_DEMO_METRICS_FILE: join(FIXTURES, "metrics.valid.json"),
      MONGO_ACME_HOST: "db.local",
      MONGO_ACME_METRICS_FILE: join(FIXTURES, "metrics.valid.json"),
    },
    () => assert.throws(() => loadOrganizations(), /Metric "orders_revenue@storefront" is defined by both "demo" and "acme"/)
  );
  withEnv(
    {
      MONGO_ORGS: "demo,acme",
      MONGO_DEMO_URL: "mongodb://127.0.0.1:1/demo",
      MONGO_DEMO_METRICS_FILE: join(FIXTURES, "metrics.valid.json"),
      MONGO_ACME_HOST: "db.local",
    },
    () => {
      const orgs = loadOrganizations();
      assert.deepEqual(orgs.get("demo").metrics.map((metric) => metric.name), ["orders_revenue", "signups"]);
      assert.equal(orgs.get("acme").metrics, null);
    }
  );
  withEnv(
    { MONGO_ORGS: "acme", MONGO_ACME_HOST: "db.local", MONGO_ACME_METRICS_FILE: join(FIXTURES, "metrics.valid.json") },
    () => assert.equal(loadOrganizations().get("acme").metrics.length, 2)
  );
});

test("organization without METRICS_FILE has null metrics", () => {
  withEnv({ MONGO_ORGS: "demo", MONGO_DEMO_URL: "mongodb://127.0.0.1:1/demo" }, () => {
    assert.equal(loadOrganizations().get("demo").metrics, null);
  });
});

test("unreadable or invalid METRICS_FILE fails at startup naming the variable", () => {
  const base = { MONGO_ORGS: "demo", MONGO_DEMO_URL: "mongodb://127.0.0.1:1/demo" };
  withEnv({ ...base, MONGO_DEMO_METRICS_FILE: join(FIXTURES, "missing.json") }, () => {
    assert.throws(() => loadOrganizations(), /Cannot read MONGO_DEMO_METRICS_FILE/);
  });
  withEnv({ ...base, MONGO_DEMO_METRICS_FILE: join(FIXTURES, "metrics.broken.json") }, () => {
    assert.throws(() => loadOrganizations(), /MONGO_DEMO_METRICS_FILE is not valid JSON/);
  });
});

test("getTimezone reads MONGO_TIMEZONE with a UTC default and rejects invalid zones", () => {
  withEnv({}, () => assert.equal(getTimezone(), "UTC"));
  withEnv({ MONGO_TIMEZONE: "America/Sao_Paulo" }, () => assert.equal(getTimezone(), "America/Sao_Paulo"));
  withEnv({ MONGO_TIMEZONE: "Nowhere/Land" }, () => assert.throws(() => getTimezone(), /MONGO_TIMEZONE/));
});

test("an invalid MONGO_TIMEZONE is fatal only when some organization has a metrics file", () => {
  const withMetrics = new Map([["a", { metrics: [{}] }], ["b", { metrics: null }]]);
  const withoutMetrics = new Map([["a", { metrics: null }], ["b", {}]]);
  withEnv({ MONGO_TIMEZONE: "Nowhere/Land" }, () => {
    assert.throws(() => getTimezone(withMetrics), /MONGO_TIMEZONE "Nowhere\/Land"/);
    assert.equal(getTimezone(withoutMetrics), "UTC");
    assert.equal(getTimezone(new Map()), "UTC");
    assert.throws(() => getTimezone(), /MONGO_TIMEZONE/);
  });
  withEnv({ MONGO_TIMEZONE: "America/Sao_Paulo" }, () => {
    assert.equal(getTimezone(withMetrics), "America/Sao_Paulo");
  });
});

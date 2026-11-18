import { test } from "node:test";
import assert from "node:assert/strict";
import { loadOrganizations } from "../src/config.js";
import { withEnv, SUB_A, SUB_B } from "./helpers.js";

const SP_ENV = {
  AZURE_ORGS: "acme",
  AZURE_ACME_TENANT_ID: "tenant-1",
  AZURE_ACME_CLIENT_ID: "client-1",
  AZURE_ACME_CLIENT_SECRET: "secret-1",
  AZURE_ACME_SUBSCRIPTION_ID: SUB_A,
};

test("AZURE_ORGS is required", () => {
  withEnv({}, () => {
    assert.throws(() => loadOrganizations(), /AZURE_ORGS environment variable is required/);
  });
});

test("AZURE_ORGS must contain at least one identifier", () => {
  withEnv({ AZURE_ORGS: " , " }, () => {
    assert.throws(() => loadOrganizations(), /at least one organization identifier/);
  });
});

test("unset AUTH keeps service principal behaviour", () => {
  withEnv({ ...SP_ENV, AZURE_ACME_LABEL: "Acme Corp" }, () => {
    const org = loadOrganizations().get("acme");
    assert.equal(org.authMode, "sp");
    assert.equal(org.tenantId, "tenant-1");
    assert.equal(org.clientId, "client-1");
    assert.equal(org.clientSecret, "secret-1");
    assert.equal(org.subscriptionId, SUB_A);
    assert.equal(org.label, "Acme Corp");
    assert.deepEqual(org.subscriptionIds, [SUB_A]);
  });
});

test("explicit AUTH=sp behaves like the default", () => {
  withEnv({ ...SP_ENV, AZURE_ACME_AUTH_MODE: "SP" }, () => {
    assert.equal(loadOrganizations().get("acme").authMode, "sp");
  });
});

test("sp mode keeps the original validation error", () => {
  const { AZURE_ACME_CLIENT_SECRET, ...incomplete } = SP_ENV;
  withEnv(incomplete, () => {
    assert.throws(
      () => loadOrganizations(),
      /Organization "acme" requires AZURE_ACME_TENANT_ID, AZURE_ACME_CLIENT_ID, AZURE_ACME_CLIENT_SECRET, and AZURE_ACME_SUBSCRIPTION_ID/
    );
  });
});

test("cli mode only requires the subscription id", () => {
  withEnv({ AZURE_ORGS: "acme", AZURE_ACME_AUTH_MODE: "cli", AZURE_ACME_SUBSCRIPTION_ID: SUB_A }, () => {
    const org = loadOrganizations().get("acme");
    assert.equal(org.authMode, "cli");
    assert.equal(org.tenantId, undefined);
    assert.equal(org.subscriptionId, SUB_A);
    assert.equal(org.label, "acme");
  });
});

test("cli mode passes the optional tenant id through", () => {
  withEnv(
    { AZURE_ORGS: "acme", AZURE_ACME_AUTH_MODE: "cli", AZURE_ACME_SUBSCRIPTION_ID: SUB_A, AZURE_ACME_TENANT_ID: "tenant-9" },
    () => {
      assert.equal(loadOrganizations().get("acme").tenantId, "tenant-9");
    }
  );
});

test("cli mode without subscription id fails", () => {
  withEnv({ AZURE_ORGS: "acme", AZURE_ACME_AUTH_MODE: "cli" }, () => {
    assert.throws(() => loadOrganizations(), /Organization "acme" with AZURE_ACME_AUTH_MODE=cli requires AZURE_ACME_SUBSCRIPTION_ID/);
  });
});

test("unknown AUTH value fails", () => {
  withEnv({ ...SP_ENV, AZURE_ACME_AUTH_MODE: "magic" }, () => {
    assert.throws(() => loadOrganizations(), /invalid AZURE_ACME_AUTH_MODE "magic"/);
  });
});

test("SUBSCRIPTION_IDS adds extra subscriptions without duplicating the main one", () => {
  withEnv(
    {
      AZURE_ORGS: "acme",
      AZURE_ACME_AUTH_MODE: "cli",
      AZURE_ACME_SUBSCRIPTION_ID: SUB_A,
      AZURE_ACME_SUBSCRIPTION_IDS: ` ${SUB_B} , ${SUB_A},, `,
    },
    () => {
      const org = loadOrganizations().get("acme");
      assert.equal(org.subscriptionId, SUB_A);
      assert.deepEqual(org.subscriptionIds, [SUB_A, SUB_B]);
    }
  );
});

test("several orgs can mix credential modes", () => {
  withEnv(
    {
      ...SP_ENV,
      AZURE_ORGS: "acme,globex",
      AZURE_GLOBEX_AUTH_MODE: "cli",
      AZURE_GLOBEX_SUBSCRIPTION_ID: SUB_B,
    },
    () => {
      const orgs = loadOrganizations();
      assert.equal(orgs.get("acme").authMode, "sp");
      assert.equal(orgs.get("globex").authMode, "cli");
    }
  );
});

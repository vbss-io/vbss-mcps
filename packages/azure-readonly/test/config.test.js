import { test } from "node:test";
import assert from "node:assert/strict";
import { loadOrganizations, loadSettings } from "../src/config.js";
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

test("new feature variables are off by default and never required", () => {
  withEnv(SP_ENV, () => {
    const org = loadOrganizations().get("acme");
    assert.equal(org.credit, null);
    assert.deepEqual(org.keyVaults, []);
    assert.deepEqual(org.aiResources, []);
    assert.deepEqual(org.vms, []);
  });
});

test("credit, vaults, AI resources and VMs are parsed per org", () => {
  const vmId = `/subscriptions/${SUB_A}/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/vm1`;
  withEnv(
    {
      ...SP_ENV,
      AZURE_ACME_CREDIT_START: "2026-08-01",
      AZURE_ACME_CREDIT_END: "2026-11-29",
      AZURE_ACME_CREDIT_INITIAL: "1000.5",
      AZURE_ACME_CREDIT_CURRENCY: "brl",
      AZURE_ACME_KEYVAULTS: "kv-one, kv-two,kv-one",
      AZURE_ACME_AI_RESOURCES: "aif-main,aif-main",
      AZURE_ACME_VMS: `vm-a,${vmId}`,
    },
    () => {
      const org = loadOrganizations().get("acme");
      assert.deepEqual(org.credit, { start: "2026-08-01", end: "2026-11-29", initial: 1000.5, currency: "BRL" });
      assert.deepEqual(org.keyVaults, ["kv-one", "kv-two"]);
      assert.deepEqual(org.aiResources, ["aif-main"]);
      assert.deepEqual(org.vms, ["vm-a", vmId]);
    }
  );
  withEnv({ ...SP_ENV, AZURE_ACME_CREDIT_END: "2026-11-29" }, () => {
    assert.deepEqual(loadOrganizations().get("acme").credit, { start: null, end: "2026-11-29", initial: null, currency: null });
  });
  withEnv({ ...SP_ENV, AZURE_ACME_CREDIT_START: " ", AZURE_ACME_CREDIT_INITIAL: " ", AZURE_ACME_CREDIT_CURRENCY: " " }, () => {
    assert.equal(loadOrganizations().get("acme").credit, null);
  });
});

test("invalid credit configuration fails fast naming the variable", () => {
  const cases = [
    [{ AZURE_ACME_CREDIT_END: "29/11/2026" }, /AZURE_ACME_CREDIT_END must be a valid date/],
    [{ AZURE_ACME_CREDIT_END: "2026-02-31" }, /AZURE_ACME_CREDIT_END must be a valid date/],
    [{ AZURE_ACME_CREDIT_END: "2026-13-45" }, /AZURE_ACME_CREDIT_END must be a valid date/],
    [{ AZURE_ACME_CREDIT_START: "nope" }, /AZURE_ACME_CREDIT_START must be a valid date/],
    [{ AZURE_ACME_CREDIT_START: "2026-08-01", AZURE_ACME_CREDIT_INITIAL: "abc" }, /AZURE_ACME_CREDIT_INITIAL must be a positive number/],
    [{ AZURE_ACME_CREDIT_START: "2026-08-01", AZURE_ACME_CREDIT_INITIAL: "-5" }, /AZURE_ACME_CREDIT_INITIAL must be a positive number/],
    [{ AZURE_ACME_CREDIT_END: "2026-11-29", AZURE_ACME_CREDIT_INITIAL: "5" }, /AZURE_ACME_CREDIT_INITIAL requires AZURE_ACME_CREDIT_START/],
    [{ AZURE_ACME_CREDIT_END: "2026-11-29", AZURE_ACME_CREDIT_CURRENCY: "REAL" }, /AZURE_ACME_CREDIT_CURRENCY must be a 3-letter/],
    [{ AZURE_ACME_CREDIT_START: "2026-11-30", AZURE_ACME_CREDIT_END: "2026-11-29" }, /AZURE_ACME_CREDIT_END must not be before/],
    [{ AZURE_ACME_KEYVAULTS: "ok-vault,bad name!" }, /AZURE_ACME_KEYVAULTS contains an invalid Key Vault name/],
    [{ AZURE_ACME_VMS: "bad name!" }, /AZURE_ACME_VMS contains an invalid entry/],
    [{ AZURE_ACME_AI_RESOURCES: "/not/a/resource/id" }, /AZURE_ACME_AI_RESOURCES contains an invalid entry/],
  ];
  for (const [extra, pattern] of cases) {
    withEnv({ ...SP_ENV, ...extra }, () => {
      assert.throws(() => loadOrganizations(), pattern);
    });
  }
});

test("loadSettings defaults the cost tag to project and parses the exclude pattern", () => {
  const defaults = loadSettings({});
  assert.equal(defaults.costTag, "project");
  assert.equal(defaults.costTagExplicit, false);
  assert.equal(defaults.keyVaultExclude, null);
  assert.equal(typeof defaults.pacing.sleep, "function");
  assert.equal(loadSettings({ AZURE_COST_TAG: "project" }).costTagExplicit, true);
  assert.equal(loadSettings({ AZURE_COST_TAG: " " }).costTagExplicit, false);
  assert.equal(loadSettings({ AZURE_COST_TAG: " team " }).costTag, "team");
  assert.equal(loadSettings({ AZURE_COST_TAG: "  " }).costTag, null);
  const settings = loadSettings({ AZURE_KEYVAULT_EXCLUDE: "^tmp-" });
  assert.equal(settings.keyVaultExclude.test("TMP-token"), true);
  assert.equal(loadSettings({ AZURE_KEYVAULT_EXCLUDE: " " }).keyVaultExclude, null);
  assert.throws(() => loadSettings({ AZURE_KEYVAULT_EXCLUDE: "(" }), /AZURE_KEYVAULT_EXCLUDE is not a valid regular expression/);
  assert.throws(() => loadSettings({ AZURE_COST_TAG: "x".repeat(65) }), /AZURE_COST_TAG must be a tag key/);
  withEnv({ AZURE_COST_TAG: "env-tag" }, () => {
    assert.equal(loadSettings().costTag, "env-tag");
  });
});

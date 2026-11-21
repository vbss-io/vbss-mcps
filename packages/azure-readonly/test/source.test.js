import { test } from "node:test";
import assert from "node:assert/strict";
import { registerSourceTools } from "../src/source-tools.js";
import { collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import { NEUTRAL_SETTINGS } from "../src/config.js";
import { badRequest, fastSettings, cliOrg, costResult, makeFakeServer, makeManager, parseText, SUB_A, SUB_B } from "./helpers.js";

const NOW = new Date("2026-11-18T12:00:00Z");
const COLUMNS = ["PreTaxCost", "CostUSD", "Cost", "CostInBillingCurrency", "BillingMonth", "ServiceName", "Currency"];

function row(cost, month, service, currency = "BRL") {
  return [cost, cost / 5, cost, cost, `${month}-01T00:00:00`, service, currency];
}

test("source_health marks a failing cost query as a problem without failing ok", async () => {
  const { manager } = makeManager([cliOrg("acme", [SUB_A, SUB_B])], {
    usage: async (_org, scope) => {
      if (scope.endsWith(SUB_B)) {
        throw Object.assign(new Error("Forbidden for this offer"), { code: "Forbidden", statusCode: 403 });
      }
      return costResult(["PreTaxCost"], [[1]]);
    },
  });
  const health = await collectSourceHealth(manager, NOW);
  assert.equal(health.contractVersion, 1);
  assert.equal(health.ok, true);
  assert.equal(health.checkedAt, "2026-11-18T12:00:00.000Z");
  assert.deepEqual(health.credential, { state: "valid", expiresAt: null });
  assert.deepEqual(health.coverage, { from: null, to: null });
  assert.equal(health.latestDataAt, null);
  assert.equal(health.details[`acme.${SUB_A}.costQueryOk`], true);
  assert.equal(health.details[`acme.${SUB_B}.costQueryOk`], false);
  assert.equal(health.details[`acme.${SUB_B}.costErrorCode`], "Forbidden");
  assert.equal(health.details[`acme.${SUB_B}.costError`], "permission denied (cost management)");
  assert.equal(health.details[`acme.${SUB_A}.quotaId`], "Sponsored_2016-01-01");
  assert.equal(health.details[`acme.${SUB_A}.state`], "Enabled");
  assert.equal(health.details[`acme.${SUB_A}.displayName`], "(invalid name)");
  assert.equal(health.details["acme.authMode"], "cli");
  assert.equal(health.details.subscriptionCount, 2);
  assert.equal(health.problems.length, 1);
  assert.match(health.problems[0], /acme\/2222.*cost query failed \(Forbidden\): permission denied \(cost management\)/);
  assert.doesNotMatch(health.problems[0], /for this offer/);
  for (const value of Object.values(health.details)) {
    assert.ok(["string", "number", "boolean"].includes(typeof value) || value === null);
  }
});

test("source_health reports authentication failure as ok false and skips the cost query", async () => {
  const { manager, calls } = makeManager([cliOrg("acme", [SUB_A])], {
    get: async () => {
      throw new Error("Please run 'az login' to set up an account.");
    },
    usage: async () => costResult(["PreTaxCost"], []),
  });
  const health = await collectSourceHealth(manager, NOW);
  assert.equal(health.ok, false);
  assert.equal(health.credential.state, "expired");
  assert.equal(calls.usage.length, 0);
  assert.equal(health.details[`acme.${SUB_A}.authOk`], false);
  assert.equal(health.details[`acme.${SUB_A}.costQueryOk`], false);
  assert.match(health.problems[0], /authentication failed/);
});

test("source_health credential state is unknown for non-expiry auth errors", async () => {
  const { manager } = makeManager([cliOrg("acme", [SUB_A])], {
    get: async () => {
      throw "network down";
    },
    usage: async () => costResult([], []),
  });
  const health = await collectSourceHealth(manager, NOW);
  assert.equal(health.ok, false);
  assert.equal(health.credential.state, "unknown");
  assert.match(health.problems[0], /authentication failed: network error/);
});

test("source_health handles a missing subscription policy and sp orgs", async () => {
  const { manager } = makeManager(
    [{ key: "old", label: "old", subscriptionId: SUB_A, subscriptionIds: [SUB_A] }],
    {
      get: async () => ({ displayName: null, state: "Enabled" }),
      usage: async () => costResult([], []),
    }
  );
  const health = await collectSourceHealth(manager, NOW);
  assert.equal(health.details["old.authMode"], "sp");
  assert.equal(health.details[`old.${SUB_A}.quotaId`], null);
  assert.equal(health.details[`old.${SUB_A}.displayName`], null);
});

test("source_health covers every org and subscription", async () => {
  const { manager, calls } = makeManager(
    [cliOrg("acme", [SUB_A]), cliOrg("globex", [SUB_B, SUB_A])],
    { usage: async () => costResult(["PreTaxCost"], []) }
  );
  const health = await collectSourceHealth(manager, NOW);
  assert.equal(calls.get.length, 3);
  assert.equal(health.details.subscriptionCount, 3);
  assert.equal(health.ok, true);
});

test("source_snapshot marks the unfinished month partial and the rest complete", async () => {
  const { manager, calls } = makeManager([cliOrg("acme", [SUB_A])], {
    usage: async () =>
      costResult(COLUMNS, [
        row(100, "2026-09", "Storage"),
        row(120, "2026-10", "Storage"),
        row(30, "2026-11", "Storage"),
        row(10, "2026-10", "Bandwidth"),
      ]),
  });
  const snapshot = await collectSourceSnapshot(manager, { from: "2026-09-01", to: "2026-11-18" }, NOW, fastSettings(NEUTRAL_SETTINGS));
  assert.equal(snapshot.contractVersion, 1);
  assert.equal(snapshot.rawRef, null);
  assert.equal(snapshot.generatedAt, "2026-11-18T12:00:00.000Z");
  assert.equal(snapshot.period.from, "2026-09-01T00:00:00.000Z");
  assert.equal(calls.usage[0].definition.dataset.granularity, "Monthly");
  assert.deepEqual(calls.usage[0].definition.dataset.grouping, [{ name: "ServiceName", type: "Dimension" }]);
  assert.equal(calls.usage[0].definition.type, "ActualCost");
  const services = snapshot.series.filter((s) => s.metric === "cost").map((s) => s.dimensions.service);
  assert.deepEqual(services, ["Bandwidth", "Storage"]);
  const storage = snapshot.series.find((s) => s.dimensions.service === "Storage");
  assert.equal(storage.metric, "cost");
  assert.equal(storage.unit, "BRL");
  assert.deepEqual(storage.dimensions, { organization: "acme", subscriptionId: SUB_A, service: "Storage" });
  assert.deepEqual(storage.points, [
    { from: "2026-09-01", to: "2026-09-30", value: 100, completeness: "complete" },
    { from: "2026-10-01", to: "2026-10-31", value: 120, completeness: "complete" },
    { from: "2026-11-01", to: "2026-11-18", value: 30, completeness: "partial" },
  ]);
  const bandwidth = snapshot.series.find((s) => s.dimensions.service === "Bandwidth");
  assert.deepEqual(
    bandwidth.points.map((p) => [p.value, p.completeness]),
    [[null, "unknown"], [10, "complete"], [null, "unknown"]]
  );
});

test("source_snapshot never reports missing data as zero", async () => {
  const { manager } = makeManager([cliOrg("acme", [SUB_A, SUB_B])], {
    usage: async (_org, scope) => {
      if (scope.endsWith(SUB_B)) return costResult(COLUMNS, []);
      return costResult(COLUMNS, [row(5, "2026-10", "Storage")]);
    },
  });
  const snapshot = await collectSourceSnapshot(manager, { from: "2026-10-01", to: "2026-11-30" }, NOW, fastSettings(NEUTRAL_SETTINGS));
  const empty = snapshot.series.find((s) => s.dimensions.subscriptionId === SUB_B);
  assert.equal(empty.dimensions.service, "*");
  assert.equal(empty.unit, "unknown");
  assert.deepEqual(empty.points.map((p) => [p.value, p.completeness]), [[null, "unknown"], [null, "unknown"]]);
  assert.ok(snapshot.notes.some((n) => n.includes(`acme/${SUB_B}: no cost rows`)));
  const storage = snapshot.series.find((s) => s.dimensions.service === "Storage");
  assert.equal(storage.points[1].value, null);
  assert.equal(storage.points[1].completeness, "unknown");
  assert.equal(storage.points[1].to, "2026-11-30");
});

test("source_snapshot turns a failing subscription into a null series and a note", async () => {
  const { manager } = makeManager([cliOrg("acme", [SUB_A, SUB_B])], {
    usage: async (_org, scope) => {
      if (scope.endsWith(SUB_A)) throw Object.assign(new Error("denied"), { code: "AuthorizationFailed", statusCode: 403 });
      return costResult(COLUMNS, [row(8, "2026-10", "Storage")]);
    },
  });
  const snapshot = await collectSourceSnapshot(manager, { from: "2026-10-01", to: "2026-10-31" }, NOW, fastSettings(NEUTRAL_SETTINGS));
  const failed = snapshot.series.find((s) => s.dimensions.subscriptionId === SUB_A);
  assert.equal(failed.points[0].value, null);
  assert.equal(failed.points[0].completeness, "unknown");
  assert.ok(snapshot.notes.some((n) => n.includes("cost query failed (AuthorizationFailed): permission denied (cost management)")));
});

test("source_snapshot notes the PreTaxCost fallback and accepts UsageDate, Date months and CostUSD only", async () => {
  let call = 0;
  const { manager } = makeManager([cliOrg("acme", [SUB_A])], {
    usage: async () => {
      call += 1;
      if (call === 1) throw badRequest("Invalid column CostUSD");
      return costResult(
        ["PreTaxCost", "UsageDate", "ServiceName"],
        [[4, 20261003, "Storage"], [1, 20261015, "Storage"], [2, null, "Ignored"], [null, 20261015, "NoCost"]]
      );
    },
  });
  const snapshot = await collectSourceSnapshot(manager, { from: "2026-10-01", to: "2026-10-31" }, NOW, fastSettings(NEUTRAL_SETTINGS));
  assert.ok(snapshot.notes.some((n) => n.includes("used PreTaxCost only")));
  const storage = snapshot.series.find((s) => s.dimensions.service === "Storage");
  assert.equal(storage.points[0].value, 5);
  assert.equal(storage.unit, "unknown");

  const usd = makeManager([cliOrg("acme", [SUB_A])], {
    usage: async () => ({
      columns: [{ name: "CostUSD" }, { name: "BillingMonth" }],
      rows: [[7, new Date("2026-10-01T00:00:00Z")]],
    }),
  });
  const second = await collectSourceSnapshot(usd.manager, { from: "2026-10-01", to: "2026-10-31" }, NOW, fastSettings(NEUTRAL_SETTINGS));
  assert.equal(second.series[0].unit, "USD");
  assert.equal(second.series[0].dimensions.service, "unknown");
  assert.equal(second.series[0].points[0].value, 7);
});

test("source_snapshot revision is stable for the same rows and changes with them", async () => {
  const build = (cost) =>
    makeManager([cliOrg("acme", [SUB_A])], {
      usage: async () => costResult(COLUMNS, [row(cost, "2026-10", "Storage")]),
    }).manager;
  const range = { from: "2026-10-01", to: "2026-10-31" };
  const a = await collectSourceSnapshot(build(10), range, NOW, fastSettings(NEUTRAL_SETTINGS));
  const b = await collectSourceSnapshot(build(10), range, new Date("2026-11-19T00:00:00Z"));
  const c = await collectSourceSnapshot(build(11), range, NOW, fastSettings(NEUTRAL_SETTINGS));
  assert.match(a.revision, /^[0-9a-f]{64}$/);
  assert.equal(a.revision, b.revision);
  assert.notEqual(a.revision, c.revision);
});

test("source_snapshot spans a year boundary", async () => {
  const { manager } = makeManager([cliOrg("acme", [SUB_A])], {
    usage: async () => costResult(COLUMNS, [row(1, "2026-12", "Storage"), row(2, "2027-01", "Storage")]),
  });
  const snapshot = await collectSourceSnapshot(manager, { from: "2026-12-15", to: "2027-01-10" }, NOW, fastSettings(NEUTRAL_SETTINGS));
  assert.deepEqual(snapshot.series[0].points, [
    { from: "2026-12-15", to: "2026-12-31", value: 1, completeness: "partial" },
    { from: "2027-01-01", to: "2027-01-10", value: 2, completeness: "partial" },
  ]);
});

test("source tools return the contract JSON through the registered handlers", async () => {
  const { manager } = makeManager([cliOrg("acme", [SUB_A])], {
    usage: async () => costResult(COLUMNS, [row(9, "2026-10", "Storage")]),
  });
  const server = makeFakeServer();
  registerSourceTools(server, manager, { now: () => NOW });
  const health = parseText(await server.call("source_health"));
  assert.equal(health.contractVersion, 1);
  assert.equal(health.ok, true);
  const snapshot = parseText(await server.call("source_snapshot", { from: "2026-10-01", to: "2026-10-31" }));
  assert.equal(snapshot.contractVersion, 1);
  assert.equal(snapshot.series.filter((s) => s.metric === "cost").length, 1);
  const invalid = await server.call("source_snapshot", { from: "x", to: "y" });
  assert.equal(invalid.isError, true);
  assert.match(invalid.content[0].text, /Invalid date range/);
});

test("source tools surface unexpected failures as tool errors", async () => {
  const { manager } = makeManager([cliOrg("acme", [SUB_A])], { usage: async () => costResult([], []) });
  manager.getOrganizations = () => {
    throw new Error("config exploded");
  };
  const server = makeFakeServer();
  registerSourceTools(server, manager);
  const health = await server.call("source_health");
  assert.equal(health.isError, true);
  assert.equal(health.content[0].text, "Error: azure error");
});

test("source_health reports a missing Azure CLI as unknown, not expired", async () => {
  const { manager } = makeManager([cliOrg("acme", [SUB_A])], {
    get: async () => {
      throw new Error("Azure CLI could not be found. Please visit https://aka.ms/azure-cli for installation instructions and then, once installed, authenticate to your Azure account using 'az login'.");
    },
    usage: async () => costResult([], []),
  });
  const health = await collectSourceHealth(manager, NOW);
  assert.equal(health.ok, false);
  assert.equal(health.credential.state, "unknown");
  assert.ok(health.problems.includes(`acme/${SUB_A}: Azure CLI not found on PATH`));
});

test("source_health keeps expired for AADSTS codes and a real expired login", async () => {
  for (const message of ["AADSTS70043: The refresh token has expired", "Interactive authentication is needed. Please run: az login"]) {
    const { manager } = makeManager([cliOrg("acme", [SUB_A])], {
      get: async () => {
        throw new Error(message);
      },
      usage: async () => costResult([], []),
    });
    const health = await collectSourceHealth(manager, NOW);
    assert.equal(health.credential.state, "expired", message);
  }
});

test("source_snapshot falls back through the currency chain and ends in unknown for empty currencies", async () => {
  const { manager } = makeManager([cliOrg("acme", [SUB_A])], {
    usage: async () =>
      costResult(
        ["PreTaxCost", "BillingMonth", "ServiceName", "Currency", "BillingCurrency"],
        [
          [1, "2026-10-01T00:00:00", "Empty", "", ""],
          [2, "2026-10-01T00:00:00", "Blank", "  ", "BRL"],
          [3, "2026-10-01T00:00:00", "Missing", null, null],
        ]
      ),
  });
  const snapshot = await collectSourceSnapshot(manager, { from: "2026-10-01", to: "2026-10-31" }, NOW, fastSettings(NEUTRAL_SETTINGS));
  const unit = (service) => snapshot.series.find((s) => s.dimensions.service === service).unit;
  assert.equal(unit("Empty"), "unknown");
  assert.equal(unit("Blank"), "BRL");
  assert.equal(unit("Missing"), "unknown");
});

test("source_snapshot marks a month partial while the calendar month is open or data may still lag", async () => {
  const build = () =>
    makeManager([cliOrg("acme", [SUB_A])], {
      usage: async () => costResult(COLUMNS, [row(1, "2026-10", "Storage"), row(2, "2026-11", "Storage")]),
    }).manager;
  const completeness = async (range, now) => {
    const snapshot = await collectSourceSnapshot(build(), range, now);
    return snapshot.series[0].points.map((p) => p.completeness);
  };
  assert.deepEqual(await completeness({ from: "2026-11-01", to: "2026-11-10" }, NOW), ["partial"]);
  assert.deepEqual(await completeness({ from: "2026-10-01", to: "2026-10-31" }, new Date("2026-11-02T12:00:00Z")), ["partial"]);
  assert.deepEqual(await completeness({ from: "2026-10-01", to: "2026-10-31" }, new Date("2026-11-03T12:00:00Z")), ["partial"]);
  assert.deepEqual(await completeness({ from: "2026-10-01", to: "2026-10-31" }, new Date("2026-11-04T12:00:00Z")), ["complete"]);
  assert.deepEqual(await completeness({ from: "2026-10-01", to: "2026-10-20" }, NOW), ["complete"]);
});

test("source_snapshot follows nextLink and notes truncation at the page cap", async () => {
  const NEXT = `https://management.azure.com/subscriptions/${SUB_A}/providers/Microsoft.CostManagement/query?$skiptoken=t`;
  const build = (pages) =>
    makeManager([cliOrg("acme", [SUB_A])], {
      usage: async () => ({
        columns: COLUMNS.map((name) => ({ name })),
        rows: [row(1, "2026-10", "Storage")],
        nextLink: NEXT,
      }),
      next: async (_url, _options, n) => ({
        status: "200",
        body: {
          properties: {
            columns: COLUMNS.map((name) => ({ name })),
            rows: [row(1, "2026-10", `Svc${n}`)],
            nextLink: n + 1 < pages ? NEXT : undefined,
          },
        },
      }),
    });
  const complete = build(3);
  const snapshot = await collectSourceSnapshot(complete.manager, { from: "2026-10-01", to: "2026-10-31" }, NOW, fastSettings(NEUTRAL_SETTINGS));
  assert.equal(complete.calls.next.length, 2);
  assert.deepEqual(snapshot.series.map((s) => s.dimensions.service), ["Storage", "Svc1", "Svc2"]);
  assert.equal(snapshot.notes.some((n) => n.includes("truncated")), false);

  const endless = build(1000);
  const capped = await collectSourceSnapshot(endless.manager, { from: "2026-10-01", to: "2026-10-31" }, NOW, fastSettings(NEUTRAL_SETTINGS));
  assert.equal(endless.calls.next.length, 19);
  assert.ok(capped.notes.some((n) => n.includes(`acme/${SUB_A}: cost results truncated after 20 pages`)));
});

test("source_snapshot notes an unfollowable nextLink without suggesting a narrower period", async () => {
  const { manager, calls } = makeManager([cliOrg("acme", [SUB_A])], {
    usage: async () => ({
      columns: COLUMNS.map((name) => ({ name })),
      rows: [row(1, "2026-10", "Storage")],
      nextLink: `https://management.azure.com/subscriptions/${SUB_A}/providers/Microsoft.Compute/virtualMachines/vm/powerOff`,
    }),
    next: async () => {
      throw new Error("must not be called");
    },
  });
  const snapshot = await collectSourceSnapshot(manager, { from: "2026-10-01", to: "2026-10-31" }, NOW, fastSettings(NEUTRAL_SETTINGS));
  assert.equal(calls.next.length, 0);
  const note = snapshot.notes.find((n) => n.startsWith(`acme/${SUB_A}: cost results incomplete`));
  assert.ok(note);
  assert.doesNotMatch(note, /truncated after|narrow/i);
});

test("source_health keeps a throttled cost query out of problems", async () => {
  const { manager } = makeManager([cliOrg("acme", [SUB_A])], {
    usage: async () => {
      throw Object.assign(new Error("Too many requests. Please retry."), { code: "429", statusCode: 429 });
    },
  });
  const health = await collectSourceHealth(manager, NOW, fastSettings(NEUTRAL_SETTINGS));
  assert.equal(health.ok, true);
  assert.deepEqual(health.problems, []);
  assert.equal(health.details[`acme.${SUB_A}.costQueryOk`], false);
  assert.equal(health.details[`acme.${SUB_A}.costError`], "throttled");
});

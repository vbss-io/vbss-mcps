import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchDeployments, fetchProject, publicDeployment } from "../src/vercel.js";
import { deployment, deploymentsPage, json, makeContext, projectBody } from "./helpers.js";

test("fetchProject returns id, name, framework and ISO dates, tolerating missing fields", async () => {
  const full = makeContext(() => json(projectBody("web-app")));
  assert.deepEqual(await fetchProject(full.client, "web-app"), {
    id: "prj_web-app",
    name: "web-app",
    framework: "nextjs",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-11-10T00:00:00.000Z",
  });
  assert.equal(full.calls[0].path, "/v9/projects/web-app");
  const sparse = makeContext(() => json({}));
  assert.deepEqual(await fetchProject(sparse.client, "x"), { id: null, name: null, framework: null, createdAt: null, updatedAt: null });
  const none = makeContext(() => json(null, { status: 200 }));
  await assert.rejects(fetchProject(none.client, "x"), /not valid JSON/);
});

test("fetchProject encodes the key in the path", async () => {
  const ctx = makeContext(() => json(projectBody("a")));
  await fetchProject(ctx.client, "we b");
  assert.equal(ctx.calls[0].path, "/v9/projects/we%20b");
});

test("fetchDeployments follows the until cursor across pages and sends the filters", async () => {
  const pages = [
    deploymentsPage([deployment("2026-11-17T00:00:00Z"), deployment("2026-11-16T00:00:00Z")], 1700000002000),
    deploymentsPage([deployment("2026-11-15T00:00:00Z")], 1700000001000),
    deploymentsPage([deployment("2026-11-14T00:00:00Z", "ERROR")], null),
  ];
  const { client, calls } = makeContext((_call, n) => pages[n - 1]);
  const result = await fetchDeployments(client, "prj_1", { since: 1000, until: 9000 });
  assert.equal(calls.length, 3);
  assert.equal(calls[0].query.projectId, "prj_1");
  assert.equal(calls[0].query.since, "1000");
  assert.equal(calls[0].query.until, "9000");
  assert.equal(calls[1].query.until, "1700000002000");
  assert.equal(calls[2].query.until, "1700000001000");
  assert.equal(result.deployments.length, 4);
  assert.equal(result.truncated, false);
  assert.equal(result.pages, 3);
  assert.equal(result.deployments[3].state, "ERROR");
});

test("fetchDeployments omits unset filters and uses the page size as limit", async () => {
  const { client, calls } = makeContext(() => deploymentsPage([]));
  await fetchDeployments(client, "prj_1");
  assert.equal("since" in calls[0].query, false);
  assert.equal("until" in calls[0].query, false);
  assert.equal(calls[0].query.limit, "100");
});

test("fetchDeployments stops at the limit and reports that more exist", async () => {
  const { client, calls } = makeContext(() =>
    deploymentsPage([deployment("2026-11-17T00:00:00Z"), deployment("2026-11-16T00:00:00Z")], 5000)
  );
  const result = await fetchDeployments(client, "prj_1", { limit: 2 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].query.limit, "2");
  assert.equal(result.deployments.length, 2);
  assert.equal(result.truncated, true);
});

test("fetchDeployments slices when the API returns more items than requested", async () => {
  const { client } = makeContext(() =>
    deploymentsPage([deployment("2026-11-17T00:00:00Z"), deployment("2026-11-16T00:00:00Z"), deployment("2026-11-15T00:00:00Z")])
  );
  const result = await fetchDeployments(client, "prj_1", { limit: 2 });
  assert.equal(result.deployments.length, 2);
  assert.equal(result.truncated, true);
});

test("fetchDeployments caps the number of pages and reports truncation", async () => {
  const { client, calls } = makeContext((_call, n) => deploymentsPage([deployment("2026-11-17T00:00:00Z")], 9000 - n));
  const result = await fetchDeployments(client, "prj_1", { maxPages: 3 });
  assert.equal(calls.length, 3);
  assert.equal(result.truncated, true);
  assert.equal(result.pages, 3);
});

test("fetchDeployments stops on a cursor that does not advance and on empty pages with a cursor", async () => {
  const stuck = makeContext(() => deploymentsPage([deployment("2026-11-17T00:00:00Z")], 9000));
  const first = await fetchDeployments(stuck.client, "prj_1", { until: 9000 });
  assert.equal(stuck.calls.length, 1);
  assert.equal(first.truncated, true);
  const empty = makeContext(() => deploymentsPage([], 8000));
  const second = await fetchDeployments(empty.client, "prj_1");
  assert.equal(empty.calls.length, 1);
  assert.equal(second.truncated, true);
});

test("fetchDeployments normalizes fields and skips entries without a creation time", async () => {
  const { client } = makeContext(() =>
    json({
      deployments: [
        { uid: "d1", name: "n", url: "u1", createdAt: 1700000000000, readyState: "READY" },
        { id: "d2", created: 1700000100000, state: "ERROR", target: "preview" },
        { uid: "d3", created: "yesterday" },
        { created: 1700000200000 },
      ],
    })
  );
  const result = await fetchDeployments(client, "prj_1");
  assert.equal(result.skipped, 1);
  assert.deepEqual(
    result.deployments.map((item) => [item.id, item.state, item.target, item.url]),
    [
      ["d1", "READY", null, "u1"],
      ["d2", "ERROR", "preview", null],
      [null, null, null, null],
    ]
  );
  assert.equal(result.deployments[0].createdAt, "2023-11-14T22:13:20.000Z");
  assert.deepEqual(publicDeployment(result.deployments[1]), {
    id: "d2",
    url: null,
    state: "ERROR",
    target: "preview",
    createdAt: "2023-11-14T22:15:00.000Z",
  });
});

test("fetchDeployments rejects a page without a deployments array instead of treating it as empty", async () => {
  for (const body of [{}, { deployments: null }, { deployments: "abc" }, { deployments: { a: 1 } }, { items: [] }, [], { deployments: [], pagination: { next: "soon" } }]) {
    const { client } = makeContext(() => json(body));
    await assert.rejects(fetchDeployments(client, "prj_1"), /unrecognized response shape \(deployments\)/, JSON.stringify(body));
  }
  const empty = makeContext(() => json({ deployments: [] }));
  assert.deepEqual((await fetchDeployments(empty.client, "prj_1")).deployments, []);
});

test("fetchProject refuses dot segments and keeps lookalikes encoded", async () => {
  const ctx = makeContext(() => json(projectBody("a")));
  for (const key of ["..", ".", ""]) {
    await assert.rejects(fetchProject(ctx.client, key), /Invalid path segment/);
  }
  await fetchProject(ctx.client, "a/../b");
  assert.equal(ctx.calls.length, 1);
  assert.equal(ctx.calls[0].path, "/v9/projects/a%2F..%2Fb");
});

test("fetchDeployments de-duplicates by uid when a stuck cursor repeats the same page", async () => {
  const same = deployment("2026-11-17T00:00:00Z");
  const other = deployment("2026-11-16T00:00:00Z");
  const pages = [deploymentsPage([same, other], 5000), deploymentsPage([same, other], 4000), deploymentsPage([same], null)];
  const ctx = makeContext((_call, n) => pages[n - 1]);
  const result = await fetchDeployments(ctx.client, "prj_1");
  assert.equal(ctx.calls.length, 3);
  assert.deepEqual(result.deployments.map((item) => item.id), [same.uid, other.uid]);
  assert.equal(result.truncated, false);
});

test("fetchDeployments dedupe does not drop entries without an id", async () => {
  const bare = { name: "x", created: Date.parse("2026-11-17T00:00:00Z") };
  const ctx = makeContext(() => deploymentsPage([bare, bare]));
  const result = await fetchDeployments(ctx.client, "prj_1");
  assert.equal(result.deployments.length, 2);
});

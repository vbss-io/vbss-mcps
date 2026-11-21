import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDurationSeconds, deploymentsApiVersion, failedDeployment, fetchDeployments } from "../src/vercel.js";
import { builtDeployment, deployment, deploymentsPage, makeContext, vercelFail } from "./helpers.js";

test("fetchDeployments uses the documented v7 listing and remembers it", async () => {
  const ctx = makeContext(() => deploymentsPage([deployment("2026-11-17T00:00:00Z")]));
  assert.equal(deploymentsApiVersion(ctx.client), null);
  await fetchDeployments(ctx.client, "prj_a", { limit: 5 });
  await fetchDeployments(ctx.client, "prj_a", { limit: 5, state: "ERROR" });
  assert.deepEqual(ctx.calls.map((call) => call.path), ["/v7/deployments", "/v7/deployments"]);
  assert.equal(ctx.calls[1].query.state, "ERROR");
  assert.equal("state" in ctx.calls[0].query, false);
  assert.equal(deploymentsApiVersion(ctx.client), "v7");
});

test("fetchDeployments falls back to v6 when v7 is refused, keeps v6 afterwards and never retries v7", async () => {
  for (const status of [400, 404, 410]) {
    const ctx = makeContext((call) =>
      call.path === "/v7/deployments" ? vercelFail(status, "gone", { code: "not_found" }) : deploymentsPage([deployment("2026-11-17T00:00:00Z")])
    );
    const first = await fetchDeployments(ctx.client, "prj_a", { limit: 5 });
    assert.equal(first.deployments.length, 1);
    await fetchDeployments(ctx.client, "prj_a", { limit: 5 });
    assert.deepEqual(ctx.calls.map((call) => call.path), ["/v7/deployments", "/v6/deployments", "/v6/deployments"]);
    assert.equal(deploymentsApiVersion(ctx.client), "v6");
  }
});

test("fetchDeployments does not fall back on other errors, and a failing v6 fallback surfaces", async () => {
  const limited = makeContext(() => vercelFail(403, "nope"));
  await assert.rejects(fetchDeployments(limited.client, "prj_a", { limit: 5 }), /HTTP 403/);
  assert.equal(limited.calls.length, 1);
  assert.equal(deploymentsApiVersion(limited.client), null);
  const both = makeContext(() => vercelFail(404, "gone", { code: "not_found" }));
  await assert.rejects(fetchDeployments(both.client, "prj_a", { limit: 5 }), /HTTP 404/);
  assert.equal(both.calls.length, 2);
  assert.equal(deploymentsApiVersion(both.client), null);
  const later = makeContext((call, n) =>
    n === 1 ? deploymentsPage([deployment("2026-11-17T00:00:00Z")]) : vercelFail(404, "gone", { code: "not_found" })
  );
  await fetchDeployments(later.client, "prj_a", { limit: 5 });
  await assert.rejects(fetchDeployments(later.client, "prj_a", { limit: 5 }), /HTTP 404/);
  assert.equal(later.calls.length, 2);
});

test("deployments carry build timing, a sanitized error code and the out-of-memory flag", async () => {
  const ctx = makeContext(() =>
    deploymentsPage([
      builtDeployment("2026-11-17T10:00:00Z", { seconds: 90 }),
      builtDeployment("2026-11-16T10:00:00Z", { state: "ERROR", errorCode: "BUILD_FAILED", oom: true }),
      builtDeployment("2026-11-15T10:00:00Z", { state: "ERROR", errorCode: "bad code <script>" }),
      builtDeployment("2026-11-14T10:00:00Z", { seconds: 5, extra: { buildingAt: "n/a" } }),
    ])
  );
  const { deployments } = await fetchDeployments(ctx.client, "prj_a", { limit: 10 });
  assert.equal(buildDurationSeconds(deployments[0]), 90);
  assert.equal(deployments[1].errorCode, "BUILD_FAILED");
  assert.equal(deployments[1].oom, true);
  assert.equal(buildDurationSeconds(deployments[1]), null);
  assert.equal(deployments[2].errorCode, null);
  assert.equal(deployments[2].oom, false);
  assert.equal(buildDurationSeconds(deployments[3]), null);
  assert.equal(buildDurationSeconds({ state: "READY", buildingMs: 5000, readyMs: 1000 }), null);
});

test("failedDeployment exposes only the whitelisted fields and drops creator, git metadata and messages", async () => {
  const ctx = makeContext(() =>
    deploymentsPage([
      builtDeployment("2026-11-16T10:00:00Z", {
        state: "ERROR",
        errorCode: "BUILD_FAILED",
        extra: {
          errorMessage: "secret path /home/dev/.env leaked",
          creator: { email: "dev@example.test", githubLogin: "dev" },
          meta: { githubCommitMessage: "fix: private thing", githubCommitAuthorName: "Dev Person" },
          attribution: { gitUser: { login: "dev" } },
        },
      }),
    ])
  );
  const { deployments } = await fetchDeployments(ctx.client, "prj_a", { limit: 10 });
  const output = failedDeployment(deployments[0]);
  assert.deepEqual(Object.keys(output).sort(), ["buildDurationSeconds", "createdAt", "errorCode", "id", "outOfMemory", "target", "url"]);
  const text = JSON.stringify(output);
  for (const forbidden of ["dev@example.test", "githubLogin", "private thing", "Dev Person", ".env", "errorMessage"]) {
    assert.ok(!text.includes(forbidden), forbidden);
  }
});

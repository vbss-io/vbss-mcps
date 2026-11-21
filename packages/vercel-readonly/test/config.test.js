import { test } from "node:test";
import assert from "node:assert/strict";
import { FEATURES, loadConfig, parseFeatures, parseProjects, parseWindowMonths } from "../src/config.js";

test("parseProjects reads key:project pairs, ids and names, and trims spaces", () => {
  assert.deepEqual(parseProjects(" web-app:alpha , prj_abc123:beta.site "), [
    { key: "web-app", project: "alpha" },
    { key: "prj_abc123", project: "beta.site" },
  ]);
});

test("parseProjects rejects empty, malformed and duplicate entries", () => {
  assert.throws(() => parseProjects(undefined), /VERCEL_PROJECTS is required/);
  assert.throws(() => parseProjects(" , "), /VERCEL_PROJECTS is required/);
  assert.throws(() => parseProjects("web-app"), /expected projectIdOrName:project/);
  assert.throws(() => parseProjects("web-app:"), /expected projectIdOrName:project/);
  assert.throws(() => parseProjects("we b:alpha"), /expected projectIdOrName:project/);
  assert.throws(() => parseProjects("web-app:al/pha"), /expected projectIdOrName:project/);
  for (const entry of ["..:x", ".:x", "web-app:..", "web-app:.", "a/b:x", "%2e%2e:x"]) {
    assert.throws(() => parseProjects(entry), /expected projectIdOrName:project/, entry);
  }
  assert.deepEqual(parseProjects("a.b:c..d, ..a:x"), [{ key: "a.b", project: "c..d" }, { key: "..a", project: "x" }]);
  assert.throws(() => parseProjects("web-app:alpha,web-app:beta"), /Duplicate project "web-app"/);
});

test("loadConfig requires the token and projects and reads the optional team", () => {
  assert.throws(() => loadConfig({ VERCEL_PROJECTS: "a:b" }), /VERCEL_TOKEN/);
  assert.throws(() => loadConfig({ VERCEL_TOKEN: "tok" }), /VERCEL_PROJECTS/);
  assert.throws(() => loadConfig({ VERCEL_TOKEN: "tok", VERCEL_PROJECTS: "a:b", VERCEL_TEAM_ID: "bad id/" }), /VERCEL_TEAM_ID/);
  assert.deepEqual(loadConfig({ VERCEL_TOKEN: " tok ", VERCEL_PROJECTS: "a:b" }), {
    token: "tok",
    teamId: null,
    projects: [{ key: "a", project: "b" }],
    features: new Set(FEATURES),
    webAnalyticsWindowMonths: null,
  });
  assert.equal(loadConfig({ VERCEL_TOKEN: "tok", VERCEL_PROJECTS: "a:b", VERCEL_TEAM_ID: "team_1" }).teamId, "team_1");
});

test("loadConfig reads process.env by default", () => {
  const saved = { token: process.env.VERCEL_TOKEN, projects: process.env.VERCEL_PROJECTS };
  process.env.VERCEL_TOKEN = "envtoken";
  process.env.VERCEL_PROJECTS = "x:y";
  try {
    assert.equal(loadConfig().token, "envtoken");
  } finally {
    if (saved.token === undefined) delete process.env.VERCEL_TOKEN;
    else process.env.VERCEL_TOKEN = saved.token;
    if (saved.projects === undefined) delete process.env.VERCEL_PROJECTS;
    else process.env.VERCEL_PROJECTS = saved.projects;
  }
});

test("parseFeatures defaults to every feature, accepts a subset or none and rejects unknown names", () => {
  assert.deepEqual([...parseFeatures(undefined)], FEATURES);
  assert.deepEqual([...parseFeatures("  ")], FEATURES);
  assert.deepEqual([...parseFeatures("billing, Domains")], ["billing", "domains"]);
  assert.equal(parseFeatures("none").size, 0);
  assert.throws(() => parseFeatures("billing,logs"), /Invalid VERCEL_FEATURES entry "logs"/);
});

test("parseWindowMonths is optional and bounded", () => {
  assert.equal(parseWindowMonths(undefined), null);
  assert.equal(parseWindowMonths(" 12 "), 12);
  for (const value of ["0", "37", "1.5", "abc"]) assert.throws(() => parseWindowMonths(value), /between 1 and 36/);
  const config = loadConfig({ VERCEL_TOKEN: "tok", VERCEL_PROJECTS: "a:b", VERCEL_FEATURES: "billing", VERCEL_WEB_ANALYTICS_WINDOW_MONTHS: "24" });
  assert.deepEqual([...config.features], ["billing"]);
  assert.equal(config.webAnalyticsWindowMonths, 24);
});

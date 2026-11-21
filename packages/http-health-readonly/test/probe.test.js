import assert from "node:assert/strict";
import test from "node:test";
import { classifyError, createProbe, MAX_BODY_BYTES, MAX_REDIRECTS } from "../src/probe.js";
import { makeClock, makeRequest, makeTarget, validToFor } from "./helpers.js";

function setup(route, clock = makeClock()) {
  const fake = makeRequest((call, count) => route(call, count, clock));
  return { ...fake, clock, probe: createProbe({ request: fake.request, clock: clock.now }) };
}

const cert = (clock, days) => ({ valid_to: validToFor(clock.now(), days) });

test("a matching response is ok with latency and TLS days to expiry", async () => {
  const start = makeClock().now();
  const { probe, calls } = setup((call, count, c) => {
    c.advance(120);
    return { status: 200, cert: { valid_to: validToFor(start, 30) } };
  });
  const result = await probe(makeTarget(), { timeoutMs: 1000 });
  assert.deepEqual(result, {
    status: 200,
    latencyMs: 120,
    ok: true,
    errorClass: null,
    tlsExpiresAt: new Date(Date.parse(validToFor(start, 30))).toISOString(),
    tlsDaysToExpiry: 30,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.method, "GET");
  assert.equal(calls[0].options.agent, false);
  const headerNames = Object.keys(calls[0].options.headers).map((name) => name.toLowerCase());
  assert.deepEqual(headerNames.filter((name) => ["cookie", "authorization", "proxy-authorization"].includes(name)), []);
  assert.equal(calls[0].responseDestroyed, true);
});

test("a status mismatch is an http_<status> failure that still reports latency and TLS", async () => {
  const { probe } = setup((call, count, c) => ({ status: 503, cert: cert(c, 10) }));
  const result = await probe(makeTarget(), { timeoutMs: 1000 });
  assert.equal(result.ok, false);
  assert.equal(result.status, 503);
  assert.equal(result.errorClass, "http_503");
  assert.equal(result.tlsDaysToExpiry, 10);
});

test("a configured non-200 expectStatus is accepted without following the redirect", async () => {
  const { probe, calls } = setup(() => ({ status: 301, headers: { location: "https://other.example.test/" } }));
  const result = await probe(makeTarget({ expectStatus: 301 }), { timeoutMs: 1000 });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
});

test("same-host https redirects are followed with no cookies or auth", async () => {
  const { probe, calls } = setup((call, count) =>
    count === 1 ? { status: 302, headers: { location: "/final" } } : { status: 200 }
  );
  const result = await probe(makeTarget(), { timeoutMs: 1000 });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url.pathname, "/final");
  assert.ok(!("cookie" in calls[1].options.headers));
});

test("a redirect to another host, scheme, port or with credentials is recorded and not followed", async () => {
  const locations = ["https://evil.example.test/", "http://api.example.test/", "https://api.example.test:8443/", "https://user:pw@api.example.test/", "http://[bad"];
  for (const location of locations) {
    const { probe, calls } = setup(() => ({ status: 302, headers: { location } }));
    const result = await probe(makeTarget(), { timeoutMs: 1000 });
    assert.equal(result.ok, false, location);
    assert.equal(result.status, 302);
    assert.equal(result.errorClass, "redirect_other_host", location);
    assert.equal(calls.length, 1);
  }
});

test("a redirect chain longer than the limit is a redirect_loop", async () => {
  const { probe, calls } = setup(() => ({ status: 302, headers: { location: "/again" } }));
  const result = await probe(makeTarget(), { timeoutMs: 1000 });
  assert.equal(result.errorClass, "redirect_loop");
  assert.equal(calls.length, MAX_REDIRECTS + 1);
});

test("a redirect without Location is reported as its http status", async () => {
  const { probe } = setup(() => ({ status: 302 }));
  assert.equal((await probe(makeTarget(), { timeoutMs: 1000 })).errorClass, "http_302");
});

test("the body regex decides ok and reads at most 64 KB", async () => {
  const target = makeTarget({ bodyRegex: /"status":\s*"ok"/, bodyRegexSource: '"status":\\s*"ok"' });
  const good = setup(() => ({ status: 200, chunks: ['{"status":', ' "ok"}'] }));
  assert.equal((await good.probe(target, { timeoutMs: 1000 })).ok, true);

  const bad = setup(() => ({ status: 200, chunks: ['{"status":"down"}'] }));
  const failed = await bad.probe(target, { timeoutMs: 1000 });
  assert.equal(failed.ok, false);
  assert.equal(failed.errorClass, "body_mismatch");
  assert.equal(failed.status, 200);

  const big = setup(() => ({ status: 200, chunks: ["x".repeat(MAX_BODY_BYTES), '{"status":"ok"}'] }));
  const truncated = await big.probe(target, { timeoutMs: 1000 });
  assert.equal(truncated.errorClass, "body_mismatch");
  assert.equal(big.calls[0].responseDestroyed, true);

  const edge = setup(() => ({ status: 200, chunks: ["y".repeat(MAX_BODY_BYTES - 10), "needle", "z".repeat(100)] }));
  assert.equal((await edge.probe(makeTarget({ bodyRegex: /needle/, bodyRegexSource: "needle" }), { timeoutMs: 1000 })).ok, true);
});

test("a body is not read when there is no regex", async () => {
  const { probe, calls } = setup(() => ({ status: 200, chunks: ["ignored"] }));
  await probe(makeTarget(), { timeoutMs: 1000 });
  assert.equal(calls[0].responseDestroyed, true);
});

test("a connection reset while reading the body is a connect failure", async () => {
  const { probe } = setup(() => ({ status: 200, chunks: [], resError: "ECONNRESET" }));
  const result = await probe(makeTarget({ bodyRegex: /x/, bodyRegexSource: "x" }), { timeoutMs: 1000 });
  assert.equal(result.errorClass, "connect");
  assert.equal(result.status, null);
  assert.equal(result.latencyMs, null);
});

test("network errors are classified without leaking the error text", async () => {
  const cases = {
    ENOTFOUND: "dns",
    EAI_AGAIN: "dns",
    ECONNREFUSED: "connect",
    EHOSTUNREACH: "connect",
    CERT_HAS_EXPIRED: "tls",
    DEPTH_ZERO_SELF_SIGNED_CERT: "tls",
    ERR_TLS_CERT_ALTNAME_INVALID: "tls",
    EPROTO: "tls",
    ETIMEDOUT: "timeout",
  };
  for (const [code, expected] of Object.entries(cases)) {
    const { probe } = setup(() => ({ error: code }));
    const result = await probe(makeTarget(), { timeoutMs: 1000 });
    assert.equal(result.errorClass, expected, code);
    assert.equal(result.ok, false);
    assert.equal(JSON.stringify(result).includes("network failure detail"), false);
  }
  assert.equal(classifyError(undefined), "connect");
  assert.equal(classifyError({ code: 42 }), "connect");
});

test("a request that never answers times out and is destroyed", async () => {
  const { probe, calls } = setup(() => ({ hang: true }));
  const result = await probe(makeTarget(), { timeoutMs: 30 });
  assert.equal(result.errorClass, "timeout");
  assert.equal(result.ok, false);
  assert.equal(calls[0].destroyed, true);
});

test("the timeout is shared across redirect hops", async () => {
  const { probe, calls } = setup((call, count, c) => {
    c.advance(600);
    return { status: 302, headers: { location: "/next" } };
  });
  const result = await probe(makeTarget(), { timeoutMs: 500 });
  assert.equal(result.errorClass, "timeout");
  assert.equal(calls.length, 1);
});

test("TLS data is null when the socket gives no usable certificate", async () => {
  for (const plan of [{ noSocket: true }, { certThrows: true }, { cert: {} }, { cert: { valid_to: "not a date" } }]) {
    const { probe } = setup(() => ({ status: 200, ...plan }));
    const result = await probe(makeTarget(), { timeoutMs: 1000 });
    assert.equal(result.ok, true);
    assert.equal(result.tlsDaysToExpiry, null);
    assert.equal(result.tlsExpiresAt, null);
  }
});

test("the default clock and the default https transport are wired", async () => {
  const fake = makeRequest(() => ({ status: 200 }));
  const result = await createProbe({ request: fake.request })(makeTarget(), { timeoutMs: 1000 });
  assert.equal(result.ok, true);
  assert.equal(typeof createProbe(), "function");
});

test("a certificate with 12 hours left reports the exact expiry instant and 0 floored days", async () => {
  const start = makeClock().now();
  const validTo = new Date(start + 12 * 3600000).toUTCString();
  const { probe } = setup(() => ({ status: 200, cert: { valid_to: validTo } }));
  const result = await probe(makeTarget(), { timeoutMs: 1000 });
  assert.equal(result.ok, true);
  assert.equal(result.tlsDaysToExpiry, 0);
  assert.equal(result.tlsExpiresAt, new Date(start + 12 * 3600000).toISOString());
});

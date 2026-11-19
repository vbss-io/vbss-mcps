import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildAssertion, createTokenProvider, loadServiceAccount, TOKEN_URL, JWT_BEARER_GRANT } from "../src/google-auth.js";
import { SCOPE } from "../src/config.js";
import { createEnv, jsonResponse, serviceAccountText, TEST_EMAIL, TEST_KEYS, TEST_TOKEN } from "./helpers.js";

function decodePart(part) {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
}

test("loadServiceAccount requires a path", () => {
  assert.throws(() => loadServiceAccount(""), /GOOGLE_APPLICATION_CREDENTIALS is required/);
});

test("loadServiceAccount reports an unreadable file by code without the path contents", () => {
  const readFile = () => {
    throw Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
  };
  assert.throws(() => loadServiceAccount("/x/key.json", { readFile }), /Cannot read the service account file at \/x\/key.json \(ENOENT\)/);
  assert.throws(() => loadServiceAccount("/x/key.json", { readFile: () => { throw new Error("boom"); } }), /\(read error\)/);
});

test("loadServiceAccount never echoes file content when the JSON is invalid", () => {
  const secretLooking = "-----BEGIN PRIVATE KEY-----MIIEvQIBADANBgkqhkiG9w0B";
  assert.throws(
    () => loadServiceAccount("/x/key.json", { readFile: () => secretLooking }),
    (error) => /not valid JSON/.test(error.message) && !error.message.includes("MIIEvQ")
  );
});

test("loadServiceAccount validates type, email and PEM key", () => {
  const read = (text) => ({ readFile: () => text });
  assert.throws(() => loadServiceAccount("/k", read("null")), /not a service account key/);
  assert.throws(() => loadServiceAccount("/k", read(JSON.stringify({ type: "authorized_user" }))), /not a service account key/);
  assert.throws(() => loadServiceAccount("/k", read(serviceAccountText({ client_email: "nope" }))), /no valid client_email/);
  assert.throws(() => loadServiceAccount("/k", read(serviceAccountText({ private_key: "plain" }))), /no PEM private_key/);
  const account = loadServiceAccount("/k", read(serviceAccountText()));
  assert.deepEqual(Object.keys(account).sort(), ["client_email", "private_key"]);
  assert.equal(account.client_email, TEST_EMAIL);
});

test("loadServiceAccount reads a real file by default", () => {
  const dir = mkdtempSync(join(tmpdir(), "gsc-auth-"));
  try {
    const path = join(dir, "sa.json");
    writeFileSync(path, serviceAccountText());
    assert.equal(loadServiceAccount(path).client_email, TEST_EMAIL);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createTokenProvider rejects a PEM header with an unusable key", () => {
  assert.throws(
    () =>
      createTokenProvider({
        credentialsPath: "/k",
        scope: SCOPE,
        fetchImpl: async () => jsonResponse(200, {}),
        readFile: () => serviceAccountText({ private_key: "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n" }),
      }),
    (error) => /not a valid PEM private key/.test(error.message) && !error.message.includes("AAAA")
  );
});

test("the JWT assertion is well formed, RS256 signed and carries the read-only scope", async () => {
  const env = createEnv();
  const token = await env.auth.getToken();
  assert.equal(token, TEST_TOKEN);
  assert.equal(env.tokenCalls.length, 1);
  const call = env.tokenCalls[0];
  assert.equal(call.url, "https://oauth2.googleapis.com/token");
  assert.equal(call.init.method, "POST");
  assert.equal(call.init.headers["content-type"], "application/x-www-form-urlencoded");
  assert.equal(call.body.get("grant_type"), JWT_BEARER_GRANT);
  const assertion = call.body.get("assertion");
  const parts = assertion.split(".");
  assert.equal(parts.length, 3);
  for (const part of parts) assert.match(part, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(decodePart(parts[0]), { alg: "RS256", typ: "JWT" });
  const claims = decodePart(parts[1]);
  const issuedAt = Math.floor(env.clock.time.getTime() / 1000);
  assert.deepEqual(claims, {
    iss: TEST_EMAIL,
    scope: "https://www.googleapis.com/auth/webmasters.readonly",
    aud: TOKEN_URL,
    iat: issuedAt,
    exp: issuedAt + 3600,
  });
  const valid = verify(
    "RSA-SHA256",
    Buffer.from(`${parts[0]}.${parts[1]}`),
    createPublicKey(TEST_KEYS.publicKey),
    Buffer.from(parts[2], "base64url")
  );
  assert.equal(valid, true);
  const tampered = verify(
    "RSA-SHA256",
    Buffer.from(`${parts[0]}.${parts[1]}x`),
    createPublicKey(TEST_KEYS.publicKey),
    Buffer.from(parts[2], "base64url")
  );
  assert.equal(tampered, false);
});

test("buildAssertion is deterministic for the same input", () => {
  const input = { email: TEST_EMAIL, key: TEST_KEYS.privateKey, scope: SCOPE, issuedAt: 1000 };
  assert.equal(buildAssertion(input), buildAssertion(input));
  assert.notEqual(buildAssertion(input), buildAssertion({ ...input, issuedAt: 1001 }));
});

test("the token is cached until shortly before expiry and then refreshed", async () => {
  const env = createEnv({
    token: async (n) => ({ access_token: `ya29.token-number-${n}`, expires_in: 3600 }),
  });
  assert.equal(await env.auth.getToken(), "ya29.token-number-1");
  env.clock.time = new Date(env.clock.time.getTime() + 3000 * 1000);
  assert.equal(await env.auth.getToken(), "ya29.token-number-1");
  assert.equal(env.tokenCalls.length, 1);
  env.clock.time = new Date(env.clock.time.getTime() + 541 * 1000);
  assert.equal(await env.auth.getToken(), "ya29.token-number-2");
  assert.equal(env.tokenCalls.length, 2);
});

test("concurrent callers share one token exchange and invalidate forces another", async () => {
  const env = createEnv();
  const [a, b, c] = await Promise.all([env.auth.getToken(), env.auth.getToken(), env.auth.getToken()]);
  assert.equal(a, b);
  assert.equal(b, c);
  assert.equal(env.tokenCalls.length, 1);
  env.auth.invalidate();
  await env.auth.getToken();
  assert.equal(env.tokenCalls.length, 2);
});

test("a missing expires_in falls back to one hour", async () => {
  const env = createEnv({ token: async () => ({ access_token: TEST_TOKEN }) });
  await env.auth.getToken();
  env.clock.time = new Date(env.clock.time.getTime() + 3000 * 1000);
  await env.auth.getToken();
  assert.equal(env.tokenCalls.length, 1);
});

test("a token exchange error exposes the OAuth code and never the key, assertion or token", async () => {
  let leaked;
  const env = createEnv({
    token: async (_n, init) => {
      leaked = new URLSearchParams(init.body).get("assertion");
      return jsonResponse(400, {
        error: "invalid_grant",
        error_description: `Invalid JWT Signature for ${leaked} using ${TEST_KEYS.privateKey}`,
      });
    },
  });
  await assert.rejects(env.auth.getToken(), (error) => {
    assert.equal(error.name, "GoogleAuthError");
    assert.equal(error.code, "invalid_grant");
    assert.equal(error.status, 400);
    assert.match(error.message, /Token exchange failed \(HTTP 400, invalid_grant\)/);
    assert.ok(!error.message.includes(leaked));
    assert.ok(!error.message.includes("PRIVATE KEY"));
    assert.ok(!error.message.includes(TEST_KEYS.privateKey.split("\n")[1]));
    return true;
  });
});

test("an error body without OAuth fields still produces a safe message", async () => {
  const env = createEnv({ token: async () => jsonResponse(403, "not json") });
  await assert.rejects(env.auth.getToken(), /Token exchange failed \(HTTP 403\)$/);
});

test("a response without access_token is rejected", async () => {
  const env = createEnv({ token: async () => ({ expires_in: 10 }) });
  await assert.rejects(env.auth.getToken(), /no access_token/);
});

test("a network failure on the token endpoint is wrapped and redacted", async () => {
  const provider = createTokenProvider({
    credentialsPath: "/k",
    scope: SCOPE,
    fetchImpl: async () => {
      throw new Error(`socket hang up near ${TEST_KEYS.privateKey}`);
    },
    readFile: () => serviceAccountText(),
  });
  await assert.rejects(provider.getToken(), (error) => {
    assert.match(error.message, /Token exchange request failed: socket hang up/);
    assert.ok(!error.message.includes("PRIVATE KEY"));
    return true;
  });
});

test("token exchange retries a 503 and honours Retry-After", async () => {
  const env = createEnv({
    token: async (n) =>
      n === 1 ? jsonResponse(503, { error: "backend_error" }, { "retry-after": "2" }) : { access_token: TEST_TOKEN, expires_in: 3600 },
  });
  assert.equal(await env.auth.getToken(), TEST_TOKEN);
  assert.equal(env.tokenCalls.length, 2);
  assert.deepEqual(env.sleeps, [2000]);
});

test("redact removes the current token and the private key from arbitrary text", async () => {
  const env = createEnv();
  await env.auth.getToken();
  const text = env.auth.redact(`failed with ${TEST_TOKEN} and ${TEST_KEYS.privateKey}`);
  assert.ok(!text.includes(TEST_TOKEN));
  assert.ok(!text.includes("PRIVATE KEY"));
});

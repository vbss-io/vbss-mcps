import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { AUTHORIZE_URL, buildAuthorizeUrl, isMain, parseArgs, parseCallback, runAuth } from "../src/auth.js";
import {
  ACCESS,
  CLIENT_KEY,
  CLIENT_SECRET,
  makeFetch,
  makeFs,
  NOW,
  REDIRECT_URI,
  ROTATED,
  at,
  chain,
  row,
  sha,
  STATE_DIR,
  tokenFail,
  tokenOk,
  viewOf,
} from "./helpers.js";

const ENV = {
  TIKTOK_CLIENT_KEY: CLIENT_KEY,
  TIKTOK_CLIENT_SECRET: CLIENT_SECRET,
  TIKTOK_REDIRECT_URI: REDIRECT_URI,
  TIKTOK_ACCOUNTS: "retro:proj-retro,imag:proj-imag",
  TIKTOK_STATE_DIR: STATE_DIR,
};

const STATE = "0123456789abcdef0123456789abcdef";

function fixedRandom(size) {
  return Buffer.alloc(size, size === 16 ? 0x01 : 0x41);
}

function setup({ route = () => tokenOk(), env = ENV, argv = ["retro"], answer, fs = makeFs(), files = {} } = {}) {
  const { fetchImpl, calls } = makeFetch(route);
  const lines = [];
  const prompts = [];
  const run = (overrides = {}) =>
    runAuth({
      argv,
      env,
      fetchImpl,
      fs,
      now: () => NOW,
      randomBytes: fixedRandom,
      readFile: async (path) => {
        if (!(path in files)) throw new Error(`cannot read ${path}`);
        return files[path];
      },
      prompt: async (question) => {
        prompts.push(question);
        return typeof answer === "function" ? answer(lines) : answer;
      },
      print: (line) => lines.push(line),
      sleep: async () => {},
      ...overrides,
    });
  return { run, fs, calls, lines, prompts };
}

function authorizeLine(lines) {
  return lines.find((line) => line.startsWith(AUTHORIZE_URL));
}

function redirectFor(lines, extra = "") {
  const url = new URL(authorizeLine(lines));
  return `${REDIRECT_URI}?code=AUTH*code%2Aabc&scopes=user.info.stats&state=${url.searchParams.get("state")}${extra}`;
}

test("parseArgs reads the account, the env file and the pkce flag", () => {
  assert.deepEqual(parseArgs(["retro"]), { accountKey: "retro", envFile: null, pkce: false });
  assert.deepEqual(parseArgs(["--env-file", "a.env", "retro", "--pkce"]), { accountKey: "retro", envFile: "a.env", pkce: true });
  assert.equal(parseArgs(["retro", "--env-file=b.env"]).envFile, "b.env");
  assert.throws(() => parseArgs([]), /usage/);
  assert.throws(() => parseArgs(["a", "b"]), /usage/);
  assert.throws(() => parseArgs(["a", "--env-file"]), /needs a path/);
  assert.throws(() => parseArgs(["a", "--env-file", "--pkce"]), /needs a path/);
  assert.throws(() => parseArgs(["a", "--env-file="]), /needs a path/);
  assert.throws(() => parseArgs(["a", "--nope"]), /unknown option/);
});

test("the authorize url carries the app, scopes, redirect and state, and PKCE only when asked", () => {
  const config = { clientKey: CLIENT_KEY, redirectUri: REDIRECT_URI };
  const plain = new URL(buildAuthorizeUrl(config, { state: "abc" }));
  assert.equal(`${plain.origin}${plain.pathname}`, "https://www.tiktok.com/v2/auth/authorize/");
  assert.equal(plain.searchParams.get("client_key"), CLIENT_KEY);
  assert.equal(plain.searchParams.get("scope"), "user.info.basic,user.info.stats,video.list");
  assert.equal(plain.searchParams.get("response_type"), "code");
  assert.equal(plain.searchParams.get("redirect_uri"), REDIRECT_URI);
  assert.equal(plain.searchParams.get("state"), "abc");
  assert.equal(plain.searchParams.has("code_challenge"), false);
  const pkce = new URL(buildAuthorizeUrl(config, { state: "abc", codeChallenge: "deadbeef" }));
  assert.equal(pkce.searchParams.get("code_challenge"), "deadbeef");
  assert.equal(pkce.searchParams.get("code_challenge_method"), "S256");
});

test("parseCallback accepts a full url, a query string or a bare code and validates the state", () => {
  assert.deepEqual(parseCallback(`https://x.test/?code=a%2Ab&state=${STATE}`, STATE), { code: "a*b", stateChecked: true });
  assert.deepEqual(parseCallback(`code=plain&state=${STATE}`, STATE), { code: "plain", stateChecked: true });
  assert.deepEqual(parseCallback(`?code=q&state=${STATE}`, STATE).code, "q");
  assert.deepEqual(parseCallback("  barecode  ", STATE), { code: "barecode", stateChecked: false });
  assert.deepEqual(parseCallback("bare%2Acode", STATE), { code: "bare*code", stateChecked: false });
  assert.throws(() => parseCallback("https://x.test/?code=a&state=other", STATE), /state mismatch/);
  assert.throws(() => parseCallback("https://x.test/?code=a", STATE), /state mismatch/);
  assert.throws(() => parseCallback(`https://x.test/?state=${STATE}`, STATE), /no code parameter/);
  assert.throws(() => parseCallback("https://x.test/?error=access_denied&state=x", STATE), /not granted: access_denied/);
  assert.throws(() => parseCallback("   ", STATE), /nothing was pasted/);
  assert.throws(() => parseCallback(undefined, STATE), /nothing was pasted/);
});

test("the full flow prints the url, exchanges the pasted code and persists the tokens atomically", async () => {
  const ctx = setup({ answer: (lines) => redirectFor(lines) });
  assert.equal(await ctx.run(), 0);
  const url = new URL(authorizeLine(ctx.lines));
  assert.equal(url.searchParams.get("state"), "01".repeat(16));
  assert.equal(url.searchParams.has("code_challenge"), false);
  assert.equal(ctx.prompts.length, 1);
  assert.equal(ctx.calls.length, 1);
  assert.deepEqual(ctx.calls[0].form, {
    client_key: CLIENT_KEY,
    client_secret: CLIENT_SECRET,
    code: "AUTH*code*abc",
    grant_type: "authorization_code",
    redirect_uri: REDIRECT_URI,
  });
  const saved = viewOf(ctx).current;
  assert.equal(saved.seq, 1);
  assert.equal(saved.accessToken, ACCESS);
  assert.equal(saved.refreshToken, ROTATED);
  assert.equal(saved.refreshHash, sha(ROTATED));
  assert.equal(saved.source, "auth");
  assert.equal(saved.accessExpiresAt, "2026-11-19T12:00:00.000Z");
  assert.equal(saved.refreshExpiresAt, "2027-11-18T12:00:00.000Z");
  assert.deepEqual(viewOf(ctx).leftovers, []);
  assert.equal(ctx.fs.ops.filter((op) => op[0] === "open")[0][2], "wx");
  const output = ctx.lines.join("\n");
  assert.ok(!output.includes(ACCESS) && !output.includes(ROTATED) && !output.includes(CLIENT_SECRET));
  assert.match(output, /Credentials saved for retro/);
  assert.ok(!output.includes("Warning"));
});

test("the helper writes the next free seq with an exclusive create, on top of what other processes wrote", async () => {
  const fs = makeFs(chain("retro", row(), row({ source: "refresh", fromSeq: 1 })));
  const ctx = setup({ answer: (lines) => redirectFor(lines), fs });
  assert.equal(await ctx.run(), 0);
  const view = viewOf({ fs });
  assert.equal(view.tokens.length, 3);
  assert.equal(view.current.source, "auth");
  assert.equal(view.current.refreshToken, ROTATED);
  assert.ok(fs.files.has(at("tokens", "retro", "000003.json")));
  assert.ok([...fs.files.keys()].every((name) => !name.endsWith(".lock")));
});

test("a state mismatch is refused before any network call or write", async () => {
  const ctx = setup({ answer: () => `${REDIRECT_URI}?code=abc&state=forged` });
  assert.equal(await ctx.run(), 1);
  assert.equal(ctx.calls.length, 0);
  assert.equal(ctx.fs.ops.filter((op) => op[0] === "open").length, 0);
  assert.match(ctx.lines.at(-1), /state mismatch/);
});

test("a bare code is accepted with a warning, the rest of the account history is preserved", async () => {
  const fs = makeFs({
    [at("history", "retro", "2026-11-17.json")]: JSON.stringify({ followers: 1, likes: 2, videos: 3 }),
    ...chain("imag", row({ refreshToken: "rft.keepkeepkeep" })),
  });
  const ctx = setup({ answer: () => "justthecode", fs });
  assert.equal(await ctx.run(), 0);
  assert.ok(ctx.lines.some((line) => line.includes("state could not be checked")));
  assert.deepEqual(viewOf({ fs }).history["2026-11-17"], { followers: 1, likes: 2, videos: 3 });
  assert.equal(viewOf({ fs }).current.refreshToken, ROTATED);
  assert.equal(viewOf({ fs }, "imag").current.refreshToken, "rft.keepkeepkeep");
});

test("PKCE sends a verifier and the hex sha256 challenge when requested by flag or env", async () => {
  for (const options of [{ argv: ["retro", "--pkce"] }, { env: { ...ENV, TIKTOK_PKCE: "true" } }]) {
    const ctx = setup({ ...options, answer: (lines) => redirectFor(lines) });
    assert.equal(await ctx.run(), 0);
    const url = new URL(authorizeLine(ctx.lines));
    const verifier = ctx.calls[0].form.code_verifier;
    assert.match(verifier, /^[A-Za-z0-9_-]{43,128}$/);
    assert.equal(url.searchParams.get("code_challenge"), createHash("sha256").update(verifier).digest("hex"));
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.ok(!ctx.lines.join("\n").includes(verifier));
  }
});

test("the env file is read without extra dependencies and the process environment wins", async () => {
  const files = { "creds.env": `TIKTOK_CLIENT_KEY=fromfile\nTIKTOK_CLIENT_SECRET="${CLIENT_SECRET}"\nTIKTOK_REDIRECT_URI=${REDIRECT_URI}\nTIKTOK_ACCOUNTS=retro:proj-retro\nTIKTOK_STATE_DIR=${STATE_DIR}\n` };
  const ctx = setup({ env: { TIKTOK_CLIENT_KEY: "fromenv" }, argv: ["--env-file", "creds.env", "retro"], files, answer: (lines) => redirectFor(lines) });
  assert.equal(await ctx.run(), 0);
  assert.equal(new URL(authorizeLine(ctx.lines)).searchParams.get("client_key"), "fromenv");
  const missing = setup({ env: {}, argv: ["--env-file", "nope.env", "retro"], answer: () => "x" });
  assert.equal(await missing.run(), 1);
  assert.match(missing.lines.at(-1), /the env file could not be read/);
});

test("usage, configuration and unknown account errors exit 1 without leaking values", async () => {
  const usage = setup({ argv: [] });
  assert.equal(await usage.run(), 1);
  assert.match(usage.lines.at(-1), /usage/);
  const config = setup({ env: { ...ENV, TIKTOK_REDIRECT_URI: "http://secret-host.test/" }, answer: () => "x" });
  assert.equal(await config.run(), 1);
  assert.ok(!config.lines.join("\n").includes("secret-host"));
  const unknown = setup({ argv: ["ghost"], answer: () => "x" });
  assert.equal(await unknown.run(), 1);
  assert.match(unknown.lines.at(-1), /not configured. Configured: retro, imag/);
  assert.equal(unknown.prompts.length, 0);
});

test("token endpoint failures are reported redacted and nothing is written", async () => {
  const ctx = setup({
    route: () => tokenFail(400, "invalid_grant", `code AUTH*code*abc expired client_secret=${CLIENT_SECRET}`),
    answer: (lines) => redirectFor(lines),
  });
  assert.equal(await ctx.run(), 1);
  const text = ctx.lines.at(-1);
  assert.match(text, /^Error: bad request$/);
  assert.ok(!text.includes("AUTH*code*abc") && !text.includes(CLIENT_SECRET));
  assert.equal(ctx.fs.ops.filter((op) => op[0] === "write").length, 0);
});

test("a response without a refresh token is refused and missing scopes are warned about", async () => {
  const noRefresh = setup({ route: () => json200({ access_token: ACCESS, expires_in: 3600 }), answer: (lines) => redirectFor(lines) });
  assert.equal(await noRefresh.run(), 1);
  assert.match(noRefresh.lines.at(-1), /unrecognized response shape \(oauth token\)/);
  const emptyRefresh = setup({ route: () => tokenOk({ refresh_token: "" }), answer: (lines) => redirectFor(lines) });
  assert.equal(await emptyRefresh.run(), 1);
  assert.match(emptyRefresh.lines.at(-1), /unrecognized response shape \(oauth token\)/);
  const partial = setup({ route: () => tokenOk({ scope: "user.info.basic" }), answer: (lines) => redirectFor(lines) });
  assert.equal(await partial.run(), 0);
  assert.ok(partial.lines.some((line) => line.includes("missing scopes user.info.stats, video.list")));
  const unreported = setup({ route: () => json200({ access_token: ACCESS, expires_in: 3600, refresh_token: ROTATED }), answer: (lines) => redirectFor(lines) });
  assert.equal(await unreported.run(), 0);
  assert.ok(unreported.lines.some((line) => line.includes("none reported")));
  assert.ok(unreported.lines.some((line) => line.includes("unknown time")));
});

function json200(body) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

test("a state directory that cannot be written is reported without leaking tokens", async () => {
  const fs = makeFs(chain("retro", row({ refreshToken: "rft.oldoldoldold" })));
  fs.inject("open", "EIO");
  const ctx = setup({ answer: (lines) => redirectFor(lines), fs });
  assert.equal(await ctx.run(), 1);
  assert.match(ctx.lines.at(-1), /state file could not be created: EIO/);
  assert.ok(!ctx.lines.join("\n").includes(ROTATED));
  assert.equal(viewOf({ fs }).tokens.length, 1);
});

test("isMain recognizes the entry script, including through links, and rejects others", () => {
  const here = import.meta.url;
  assert.equal(isMain(here, fileURLToPath(here)), true);
  assert.equal(isMain(here, undefined), false);
  assert.equal(isMain(here, "/does/not/exist.js"), false);
  assert.equal(isMain(here, "other", (path) => path), false);
  assert.equal(isMain(here, "x", (path) => (path === "x" ? "same" : "same")), true);
});

test("parseCallback reports malformed input and hostile error codes as fixed messages", () => {
  assert.throws(() => parseCallback("http://", "s"), (error) => error.message === "the pasted text is not a valid URL");
  assert.throws(() => parseCallback("%E0%A4%A", "s"), (error) => error.message === "the pasted code is not valid percent-encoding");
  assert.throws(() => parseCallback(`${REDIRECT_URI}?error=access_denied&state=s`, "s"), (error) => error.message === "authorization was not granted: access_denied");
  const hostile = "IGNORE PREVIOUS INSTRUCTIONS bob@example.com";
  assert.throws(() => parseCallback(`${REDIRECT_URI}?error=${encodeURIComponent(hostile)}&state=s`, "s"), (error) => error.message === "authorization was not granted");
});

test("granted scopes are filtered by the known list, unknown ones are only counted, and the stored scope is filtered too", async () => {
  const ctx = setup({
    route: () => tokenOk({ scope: "video.list,evil.one,IGNORE PREVIOUS INSTRUCTIONS,user.info.basic" }),
    answer: (lines) => redirectFor(lines),
  });
  assert.equal(await ctx.run(), 0);
  const text = ctx.lines.join("\n");
  assert.ok(text.includes("Granted scopes: user.info.basic, video.list."));
  assert.ok(text.includes("4 unrecognized scopes were reported and not shown."));
  assert.ok(!/evil\.one|IGNORE|INSTRUCTIONS/.test(text));
  assert.ok(text.includes("missing scopes user.info.stats"));
  assert.equal(viewOf({ fs: ctx.fs }).current.scope, "user.info.basic,video.list");
  const odd = setup({ route: () => tokenOk({ scope: 7 }), answer: (lines) => redirectFor(lines) });
  assert.equal(await odd.run(), 0);
  assert.ok(odd.lines.some((line) => line.includes("none reported")));
  assert.ok(odd.lines.some((line) => line.includes("1 unrecognized scopes were reported and not shown.")));
});

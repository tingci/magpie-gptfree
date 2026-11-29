import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
  CODEX_CALLBACK_PORT,
  CODEX_CLIENT_ID,
  CODEX_REDIRECT_URI,
  buildCodexAuthorizeUrl,
  extractIdentityFromTokens,
  generatePkcePair,
  openExternalUrl,
  parseCallbackInput,
} from "../lib/web-oauth.mjs";

function makeJwt(claims) {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${header}.${payload}.sig`;
}

test("PKCE pair is S256-shaped and unique per call", () => {
  const a = generatePkcePair();
  const b = generatePkcePair();
  assert.equal(a.verifier.length, 64);
  assert.equal(a.challenge.length, 43);
  assert.notEqual(a.verifier, b.verifier);
  assert.notEqual(a.challenge, b.challenge);
  // S256 challenge is base64url of a sha256 digest: no padding, url-safe only.
  assert.match(a.challenge, /^[A-Za-z0-9_-]+$/);
});

test("authorize URL targets the Codex client with PKCE and the loopback callback", () => {
  const { challenge } = generatePkcePair();
  const url = new URL(buildCodexAuthorizeUrl({ state: "state-1", codeChallenge: challenge }));
  assert.equal(url.origin, "https://auth.openai.com");
  assert.equal(url.pathname, "/oauth/authorize");
  assert.equal(url.searchParams.get("client_id"), CODEX_CLIENT_ID);
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("code_challenge"), challenge);
  assert.equal(url.searchParams.get("state"), "state-1");
  assert.equal(url.searchParams.get("redirect_uri"), CODEX_REDIRECT_URI);
  assert.equal(CODEX_REDIRECT_URI, `http://localhost:${CODEX_CALLBACK_PORT}/auth/callback`);
  // offline_access is what makes the token refreshable.
  assert.match(String(url.searchParams.get("scope")), /offline_access/);
});

test("callback parsing accepts a full URL, a query string and a bare code", () => {
  const full = parseCallbackInput(
    `http://localhost:${CODEX_CALLBACK_PORT}/auth/callback?code=THE_CODE&state=st`, "st");
  assert.deepEqual(full, { ok: true, code: "THE_CODE" });

  const query = parseCallbackInput("code=THE_CODE&state=st", "st");
  assert.deepEqual(query, { ok: true, code: "THE_CODE" });

  const bare = parseCallbackInput("bareAuthorizationCode", "");
  assert.deepEqual(bare, { ok: true, code: "bareAuthorizationCode" });
});

test("callback parsing rejects state mismatch, upstream errors and empty input", () => {
  const mismatch = parseCallbackInput(
    `http://localhost:${CODEX_CALLBACK_PORT}/auth/callback?code=C&state=other`, "expected");
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.error, /state/);

  const denied = parseCallbackInput(
    `http://localhost:${CODEX_CALLBACK_PORT}/auth/callback?error=access_denied&error_description=nope`, "");
  assert.equal(denied.ok, false);
  assert.match(denied.error, /授权被拒绝/);

  const empty = parseCallbackInput("   ", "");
  assert.equal(empty.ok, false);

  const noCode = parseCallbackInput(
    `http://localhost:${CODEX_CALLBACK_PORT}/auth/callback?state=st`, "st");
  assert.equal(noCode.ok, false);
  assert.match(noCode.error, /code/);
});

test("identity extraction reads email, plan and account id from either token", () => {
  const idToken = makeJwt({ email: "Owner@Example.COM " });
  const accessToken = makeJwt({
    "https://api.openai.com/auth": {
      chatgpt_plan_type: "plus",
      chatgpt_account_id: "acct_9",
    },
  });
  const who = extractIdentityFromTokens({ idToken, accessToken });
  assert.equal(who.email, "owner@example.com");
  assert.equal(who.planType, "plus");
  assert.equal(who.accountId, "acct_9");

  // Missing/garbage tokens degrade to empties instead of throwing.
  assert.deepEqual(extractIdentityFromTokens({}), { email: "", planType: null, accountId: "" });
  assert.deepEqual(
    extractIdentityFromTokens({ idToken: "not-a-jwt", accessToken: "also-bad" }),
    { email: "", planType: null, accountId: "" },
  );
});

test("openExternalUrl refuses anything that is not the official OpenAI auth page", () => {
  const spawned = [];
  const spawner = (cmd, args) => { spawned.push({ cmd, args }); return { unref() {} }; };
  const good = buildCodexAuthorizeUrl({ state: "s", codeChallenge: "c" });

  assert.equal(openExternalUrl(good, { platform: "win32", spawner }), true);
  assert.equal(spawned.length, 1);
  assert.match(spawned[0].cmd, /rundll32/);

  // A phishing lookalike, plain http, and a different scheme must all throw.
  assert.throws(() => openExternalUrl("https://evil.example/auth.openai.com", { spawner }), /官方/);
  assert.throws(() => openExternalUrl("http://auth.openai.com/oauth/authorize?x=1", { spawner }), /官方/);
  assert.throws(() => openExternalUrl("file:///C:/Windows/System32/calc.exe", { spawner }), /无效|官方/);
  assert.throws(() => openExternalUrl("", { spawner }), /无效/);
  assert.equal(spawned.length, 1, "nothing new was spawned for the rejected URLs");
});

import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
  REFRESH_AHEAD_SECONDS,
  RefreshError,
  clientIdForToken,
  decodeTokenClaims,
  refreshAccessToken,
  runRefreshWorker,
  shouldRefreshAhead,
  tokenSecondsLeft,
} from "../lib/token-refresh.mjs";

function makeJwt(claims) {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${header}.${payload}.sig`;
}

test("token claims decode and expose remaining life", () => {
  const now = 1_800_000_000_000;
  const token = makeJwt({ exp: Math.floor(now / 1000) + 3600, client_id: "app_Test12345" });
  assert.equal(decodeTokenClaims(token).client_id, "app_Test12345");
  assert.equal(tokenSecondsLeft(token, now), 3600);
  // Garbage and tokenless input degrade to "unknown", never throw.
  assert.equal(tokenSecondsLeft("nonsense", now), null);
  assert.equal(tokenSecondsLeft("", now), null);
  assert.deepEqual(decodeTokenClaims("a.b"), {});
});

test("the refresh client id comes from the token, not a constant", () => {
  // Platform and Codex tokens use different OAuth clients; using the wrong one
  // makes the exchange fail, so the value must travel with the token.
  const platform = makeJwt({ client_id: "app_2SKx67EdpoN0G6j64rFvigXD" });
  assert.equal(clientIdForToken(platform), "app_2SKx67EdpoN0G6j64rFvigXD");
  const codex = makeJwt({ client_id: "app_EMoamEEZ73f0CkXaXp7hrann" });
  assert.equal(clientIdForToken(codex), "app_EMoamEEZ73f0CkXaXp7hrann");
  // No usable claim -> the Platform default.
  assert.equal(clientIdForToken(makeJwt({})), "app_2SKx67EdpoN0G6j64rFvigXD");
  assert.equal(clientIdForToken("garbage"), "app_2SKx67EdpoN0G6j64rFvigXD");
});

test("ahead-of-time refresh only fires when there is a token and less than a day left", () => {
  const now = 1_800_000_000_000;
  const soon = makeJwt({ exp: Math.floor(now / 1000) + 600 });
  const far = makeJwt({ exp: Math.floor(now / 1000) + REFRESH_AHEAD_SECONDS + 3600 });

  assert.equal(shouldRefreshAhead({ accessToken: soon, refreshToken: "rt_1" }, now), true);
  assert.equal(shouldRefreshAhead({ accessToken: far, refreshToken: "rt_1" }, now), false);
  // Without a refresh token there is nothing to refresh *with*.
  assert.equal(shouldRefreshAhead({ accessToken: soon, refreshToken: "" }, now), false);
  assert.equal(shouldRefreshAhead({ accessToken: soon }, now), false);
  // An unreadable expiry is not a reason to refresh.
  assert.equal(shouldRefreshAhead({ accessToken: "garbage", refreshToken: "rt_1" }, now), false);
});

test("refreshAccessToken refuses to run without a refresh token", async () => {
  await assert.rejects(
    refreshAccessToken({ refreshToken: "" }),
    (err) => err instanceof RefreshError && err.permanent === true,
  );
  await assert.rejects(
    refreshAccessToken({}),
    (err) => err instanceof RefreshError && err.permanent === true,
  );
});

test("refreshAccessToken passes the token-derived client id to the worker", async () => {
  const access = makeJwt({ client_id: "app_Custom1234" });
  let seen = null;
  const result = await refreshAccessToken({
    refreshToken: "rt_abc",
    accessToken: access,
    proxy: "http://127.0.0.1:7890",
    worker: async (payload) => {
      seen = payload;
      return { access: "new-access", refresh: "rt_new" };
    },
  });
  assert.equal(seen.client_id, "app_Custom1234");
  assert.equal(seen.refresh_token, "rt_abc");
  assert.equal(seen.proxy, "http://127.0.0.1:7890");
  assert.equal(result.access, "new-access");
});

test("a worker error is surfaced as a RefreshError, not a raw throw", async () => {
  await assert.rejects(
    refreshAccessToken({
      refreshToken: "rt_abc",
      worker: async () => { throw new RefreshError("刷新令牌被拒绝（403） unsupported_country_region_territory"); },
    }),
    (err) => err instanceof RefreshError && /unsupported_country_region_territory/.test(err.message),
  );
});

test("runRefreshWorker surfaces spawn failure instead of hanging", async () => {
  // A broken interpreter must reject, so renewAccount can fall back to the
  // password login rather than leaving the caller waiting.
  await assert.rejects(
    runRefreshWorker(
      { refresh_token: "rt", client_id: "app_x" },
      { python: async () => "definitely-not-a-python-binary-xyz" },
    ),
    (err) => err instanceof RefreshError,
  );
});

test("runRefreshWorker honours an already-aborted signal", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    runRefreshWorker(
      { refresh_token: "rt", client_id: "app_x" },
      { python: async () => "python", signal: controller.signal },
    ),
    (err) => err.name === "AbortError",
  );
});

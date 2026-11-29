import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
  CODEX_BASE,
  poolFetch,
} from "../lib/codex-pool.mjs";
import { executeWebImageGeneration } from "../lib/chatgpt-web-image.mjs";
import { createDefaultSettings, normalizeSettings } from "../lib/pool-settings.mjs";
import {
  createInMemoryStatsStore,
  recordQuotaCheck,
} from "../lib/pool-stats.mjs";

function makeJwt(claims) {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${header}.${payload}.sig`;
}

const PLATFORM_CLAIMS = {
  exp: Math.floor(Date.now() / 1000) + 3600,
  client_id: "app_2SKx67EdpoN0G6j64rFvigXD",
};

function account(email) {
  return {
    email,
    password: "p",
    totp: "JBSWY3DPEHPK3PXP",
    // The email travels in the claims so two accounts are genuinely distinct
    // tokens, not one token reused (which would make identity checks meaningless).
    accessToken: makeJwt({ ...PLATFORM_CLAIMS, email }),
  };
}

function okImage() {
  return {
    ok: true,
    created: 1,
    data: [{ b64_json: Buffer.from("x".repeat(64)).toString("base64"), media_type: "image/png" }],
  };
}

async function requestImage(accounts, { store, workers, settings, extra = {} } = {}) {
  return poolFetch(`${CODEX_BASE}/images/generations`, {
    method: "POST",
    body: JSON.stringify({ model: "gpt-image-2", prompt: "a dot", n: 1, size: "1024x1024" }),
  }, {
    read: async () => accounts,
    ...(store ? { statsStore: store } : { statsFile: null }),
    settingsReader: async () => settings || createDefaultSettings(),
    runWorker: workers,
    ...extra,
  });
}

test("an account with zero known quota is skipped instead of burning the poll timeout", async () => {
  // Measured against the live service: an empty account takes ~166 s to time out
  // (no error, no image) while a funded one succeeds in ~28 s. Trying the empty
  // one first turned a 28 s request into a 3-minute one.
  const empty = account("empty@example.com");
  const funded = account("funded@example.com");
  const store = createInMemoryStatsStore();
  await recordQuotaCheck({ email: empty.email, quota: 0, hasImageLimit: true }, { statsStore: store });
  await recordQuotaCheck({ email: funded.email, quota: 10, hasImageLimit: true }, { statsStore: store });

  const tried = [];
  const res = await requestImage([empty, funded], {
    store,
    workers: async (payload) => {
      tried.push(payload.access_token);
      return okImage();
    },
  });

  assert.equal(res.status, 200);
  assert.equal(tried.length, 1, "only one account was attempted");
  assert.equal(tried[0], funded.accessToken, "the funded account was used, not the empty one");
});

test("when every account is out of quota the answer is immediate and explicit", async () => {
  const a = account("z1@example.com");
  const b = account("z2@example.com");
  const store = createInMemoryStatsStore();
  await recordQuotaCheck({ email: a.email, quota: 0, hasImageLimit: true }, { statsStore: store });
  await recordQuotaCheck({ email: b.email, quota: 0, hasImageLimit: true }, { statsStore: store });

  let workerCalls = 0;
  const started = Date.now();
  const res = await requestImage([a, b], {
    store,
    workers: async () => { workerCalls++; return okImage(); },
  });

  assert.equal(res.status, 429);
  const body = await res.json();
  assert.equal(body.error.code, "pool_quota_exhausted");
  assert.equal(workerCalls, 0, "no worker was spawned for dead accounts");
  assert.ok(Date.now() - started < 5000, "the answer did not wait for a poll timeout");
});

test("a poll timeout does not retry the same account, and the next one is tried", async () => {
  // A timed-out account yields no image and no error; retrying it just pays the
  // same multi-minute wait again. The rotation must move on and mark it used up
  // for the rest of the request.
  const a = account("slow@example.com");
  const b = account("fast@example.com");
  // Distinguish accounts by identity, not by token: two Platform tokens for the
  // same client can look alike apart from their signature.
  const calls = [];

  const res = await requestImage([a, b], {
    workers: async (payload) => {
      const who = payload.token === undefined ? undefined : payload.token;
      calls.push(who);
      if (payload.access_token === a.accessToken) {
        return { ok: false, error_code: "timeout", error: "worker timed out" };
      }
      return okImage();
    },
  });

  // One timeout on A, then B answers: the request succeeds.
  assert.equal(res.status, 200, "the healthy account still answered");
  assert.equal(calls.length, 2, "A was tried once and B once");
});

test("a request where every account times out fails with a clear status", async () => {
  const a = account("t1@example.com");
  const b = account("t2@example.com");
  let calls = 0;
  const res = await requestImage([a, b], {
    workers: async () => {
      calls++;
      return { ok: false, error_code: "timeout", error: "worker timed out" };
    },
  });
  assert.equal(res.status, 503);
  // Each account is attempted once; a timeout must not be retried in place.
  assert.equal(calls, 2, "each account was attempted exactly once");
});

test("account concurrency defaults to one and is clamped to a sane range", () => {
  const defaults = createDefaultSettings();
  assert.equal(defaults.rotation.accountConcurrency, 1, "free accounts must not be hit in parallel by default");
  assert.equal(normalizeSettings({ rotation: { accountConcurrency: 0 } }).rotation.accountConcurrency, 1);
  assert.equal(normalizeSettings({ rotation: { accountConcurrency: 99 } }).rotation.accountConcurrency, 4);
  assert.equal(normalizeSettings({ rotation: { accountConcurrency: "2" } }).rotation.accountConcurrency, 2);
  assert.equal(normalizeSettings({ rotation: { accountConcurrency: "junk" } }).rotation.accountConcurrency, 1);
});

test("quota-unknown accounts are still tried rather than assumed dead", async () => {
  // No stats at all: we know nothing, so guessing "dead" would break the pool.
  const a = account("unknown@example.com");
  const tried = [];
  const res = await requestImage([a], {
    workers: async () => { tried.push(1); return okImage(); },
  });
  assert.equal(res.status, 200);
  assert.equal(tried.length, 1);
});

test("a local worker failure is blamed on us, not on the account", async () => {
  // A worker that cannot start says nothing about the account. Marking the slot
  // as failing would degrade a healthy account and misdirect the next debugging
  // session, so this must surface as internal_error with no account blamed.
  const a = account("innocent@example.com");
  const events = [];
  let thrown = null;
  try {
    await executeWebImageGeneration({
      accounts: [a],
      request: { model: "gpt-image-2", prompt: "a dot", n: 1, size: "1024x1024" },
      runWorker: async () => { throw new Error("python interpreter not found"); },
      onAccountResult: (evt) => events.push({
        hasAccount: Boolean(evt.account),
        code: evt.errorCode,
        local: evt.localFailure === true,
      }),
    });
  } catch (err) {
    thrown = err;
  }

  assert.ok(thrown, "the failure surfaced as an error");
  assert.equal(thrown.status, 500, "a local malfunction is a server error, not a pool error");
  assert.equal(thrown.code, "internal_error");
  assert.match(thrown.message, /本机运行失败/);
  assert.ok(events.length >= 1);
  assert.equal(events[0].code, "internal_error");
  assert.equal(events[0].local, true);
  assert.equal(events[0].hasAccount, false, "no account was blamed");
});

test("a local failure does not get reported as quota exhaustion", async () => {
  const a = account("x@example.com");
  let thrown = null;
  try {
    await executeWebImageGeneration({
      accounts: [a],
      request: { model: "gpt-image-2", prompt: "a dot", n: 1, size: "1024x1024" },
      runWorker: async () => { throw new Error("spawn failed"); },
    });
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown);
  assert.notEqual(thrown.status, 429, "our own failure must not look like an empty pool");
  assert.equal(thrown.code, "internal_error");
});

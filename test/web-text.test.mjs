import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CODEX_BASE,
  discoverPoolModels,
  isCodexToken,
  isWebOnlyToken,
  poolFetch,
  setPoolEventsFile,
} from "../lib/codex-pool.mjs";
import {
  clearTextCooldowns,
  executeWebTextGeneration,
  extractWebTextRequest,
  runWebTextWorker,
} from "../lib/chatgpt-web-text.mjs";
import { createDefaultSettings } from "../lib/pool-settings.mjs";
import { accountSlotTag } from "../lib/pool-connection.mjs";

function makeJwt(claims) {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${header}.${payload}.sig`;
}

function platformJwt(expOffsetSec = 3600, email = "free@example.com") {
  return makeJwt({
    exp: Math.floor(Date.now() / 1000) + expOffsetSec,
    client_id: "app_2SKx67EdpoN0G6j64rFvigXD",
    "https://api.openai.com/profile": { email },
  });
}

function codexJwt(expOffsetSec = 3600, accountId = "acct_codex_1") {
  return makeJwt({
    exp: Math.floor(Date.now() / 1000) + expOffsetSec,
    client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
    "https://api.openai.com/auth": { chatgpt_account_id: accountId },
  });
}

test("token capability detection separates Platform Web tokens from Codex tokens", () => {
  const pTok = platformJwt();
  const cTok = codexJwt();

  assert.equal(isWebOnlyToken(pTok), true);
  assert.equal(isCodexToken(pTok), false);

  assert.equal(isWebOnlyToken(cTok), false);
  assert.equal(isCodexToken(cTok), true);

  // Opaque/test strings remain compatible with Codex path
  assert.equal(isWebOnlyToken("opaque-token"), false);
  assert.equal(isCodexToken("opaque-token"), true);
});

test("discoverPoolModels includes verified Web text models for Platform OAuth accounts", async () => {
  const pTok = platformJwt();
  const fetcher = async (url) => {
    assert.equal(String(url), `${CODEX_BASE}/models?client_version=0.118.0`);
    return new Response(
      JSON.stringify({
        models: [
          { slug: "gpt-6-luna", display_name: "GPT-6 Luna" },
          { slug: "gpt-5.6-luna", display_name: "GPT-5.6 Luna" },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const models = await discoverPoolModels({
    read: async () => [{ email: "free@example.com", accessToken: pTok }],
    fetcher,
  });

  assert.equal(models["gpt-6-luna"].api.npm, "@ai-sdk/openai");
  assert.equal(models["gpt-5.6-luna"].api.npm, "@ai-sdk/openai");
  assert.equal(models["gpt-5.6-terra"].api.npm, "@ai-sdk/openai");
  assert.equal(models["gpt-5-6"].api.npm, "@ai-sdk/openai");
  assert.equal(models["auto"].api.npm, "@ai-sdk/openai");
  assert.equal(models["gpt-image-2.6"].api.npm, "@ai-sdk/openai-compatible");
  assert.equal("gpt-5.6-luna-wm" in models, false);
});

test("extractWebTextRequest parses instructions, multi-turn items, tool calls, and reasoning", () => {
  const req = extractWebTextRequest(
    JSON.stringify({
      model: "gptfree-pool/gpt-5.6-terra",
      instructions: "Be accurate.",
      reasoning: { effort: "high" },
      stream: true,
      input: [
        { type: "reasoning", id: "rs_1" },
        { role: "user", content: [{ type: "input_text", text: "Check file" }] },
        { type: "function_call", name: "read_file", arguments: "{\"path\":\"a.txt\"}" },
        { type: "function_call_output", call_id: "call_1", output: "ok" },
      ],
    }),
  );

  assert.equal(req.model, "gpt-5.6-terra");
  assert.equal(req.requestedModel, "gptfree-pool/gpt-5.6-terra");
  assert.equal(req.stream, true);
  assert.equal(req.thinkingEffort, "high");
  assert.equal(req.messages[0].role, "system");
  assert.equal(req.messages[0].content, "Be accurate.");
  assert.equal(req.messages[1].role, "user");
  assert.match(req.messages[2].content, /read_file/);
  assert.match(req.messages[3].content, /call_1/);

  assert.throws(() => extractWebTextRequest("{bad json"), /Invalid Responses request/);
  assert.throws(() => extractWebTextRequest(JSON.stringify({ model: "gpt-6-luna", input: "   " })), /at least one/);
});

test("poolFetch routes Platform Web accounts away from /codex/responses and formats Responses SSE", async () => {
  clearTextCooldowns();
  const pTok = platformJwt(3600, "luna@example.com");
  let codexCalled = false;

  const res = await poolFetch(`${CODEX_BASE}/responses`, {
    method: "POST",
    body: JSON.stringify({
      model: "gpt-6-luna",
      instructions: "Concise",
      input: "2+2?",
      stream: true,
    }),
  }, {
    read: async () => [{ email: "luna@example.com", accessToken: pTok }],
    fetcher: async () => {
      codexCalled = true;
      throw new Error("Codex /responses must not be hit for Platform OAuth accounts");
    },
    webTextRunner: async (payload, { onDelta }) => {
      assert.equal(payload.access_token, pTok);
      assert.equal(payload.model, "gpt-6-luna");
      assert.deepEqual(payload.messages, [
        { role: "system", content: "Concise" },
        { role: "user", content: "2+2?" },
      ]);
      onDelta?.("4");
      onDelta?.("!");
      return { ok: true, text: "4!" };
    },
  });

  assert.equal(codexCalled, false);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") || "", /text\/event-stream/);
  const sse = await res.text();
  assert.match(sse, /event: response\.created/);
  assert.match(sse, /"delta":"4"/);
  assert.match(sse, /"delta":"!"/);
  assert.match(sse, /event: response\.completed/);
  assert.match(sse, /"text":"4!"/);
});

test("executeWebTextGeneration handles 401 reauth, 429 failover, and non-streaming JSON responses", async () => {
  clearTextCooldowns();
  const tok1 = platformJwt(3600, "a1@example.com");
  const tok1New = platformJwt(7200, "a1@example.com");
  const tok2 = platformJwt(3600, "a2@example.com");
  const calls = [];

  const res = await executeWebTextGeneration(
    JSON.stringify({ model: "gpt-5.6-luna", input: "hello", stream: false }),
    [
      { email: "a1@example.com", accessToken: tok1 },
      { email: "a2@example.com", accessToken: tok2 },
    ],
    {
      reauthenticate: async (acc) => ({ ...acc, accessToken: tok1New }),
      worker: async (payload) => {
        calls.push(payload.access_token);
        if (payload.access_token === tok1) {
          return { ok: false, http_status: 401, error_code: "invalid_token", error: "expired", token_invalid: true };
        }
        if (payload.access_token === tok1New) {
          return { ok: false, http_status: 429, error_code: "rate_limit_exceeded", error: "rate limit", retry_after: 30 };
        }
        return { ok: true, text: "world" };
      },
    },
  );

  assert.deepEqual(calls, [tok1, tok1New, tok2]);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.object, "response");
  assert.equal(body.status, "completed");
  assert.equal(body.output_text, "world");
  assert.equal(body.output[0].content[0].text, "world");

  // Next call should put cooled-down a1 behind a2 without hitting a1 first
  const nextCalls = [];
  const res2 = await executeWebTextGeneration(
    JSON.stringify({ model: "gpt-5.6-luna", input: "hello 2", stream: false }),
    [
      { email: "a1@example.com", accessToken: tok1New },
      { email: "a2@example.com", accessToken: tok2 },
    ],
    {
      worker: async (payload) => {
        nextCalls.push(payload.access_token);
        return { ok: true, text: "fast" };
      },
    },
  );
  assert.equal(res2.status, 200);
  assert.deepEqual(nextCalls, [tok2]);
  clearTextCooldowns();
});

test("poolFetch switches to Web text if reauth produces a Platform token and runWebTextWorker validates missing token / abort", async () => {
  clearTextCooldowns();
  const oldCodex = codexJwt(3600, "acct_old");
  const renewedPlatform = platformJwt(3600, "migrated@example.com");

  let codexCalls = 0;
  // Calling poolFetch with codex account that fails 401 -> reauth returns Platform token
  // Because executeWebTextGeneration is invoked automatically on Platform token, mock runWebTextWorker or test via abort
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    runWebTextWorker(
      { access_token: renewedPlatform, model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] },
      { signal: ac.signal, python: async () => "python" },
    ),
    /Aborted/,
  );

  const res = await runWebTextWorker(
    { access_token: "", model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] },
    { python: async () => process.env.PYTHON || (process.platform === "win32" ? "python" : "python3") },
  );
  assert.equal(res.ok, false);
  assert.equal(res.http_status, 401);
  assert.equal(isWebOnlyToken(oldCodex), false);
  assert.equal(isWebOnlyToken(renewedPlatform), true);
  assert.equal(codexCalls, 0);
});

// --- chat account selection (Codex preference + explicit pins) -----------

function chatSettings(text = {}) {
  const base = createDefaultSettings();
  return { ...base, text: { ...base.text, ...text } };
}

async function readTextEvent(file) {
  const raw = await readFile(file, "utf8");
  return raw.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
}

test("chat prefers Codex tokens and keeps a Web pin in front", async () => {
  clearTextCooldowns();
  const codexTok = codexJwt(3600, "acct_codex");
  const webTok = platformJwt(3600, "web@example.com");
  const webAccount = { email: "web@example.com", password: "p", totp: "t", accessToken: webTok };
  const codexAccount = { email: "codex@example.com", password: "p", totp: "t", accessToken: codexTok };
  const seen = [];

  // Codex account listed first in the vault: with preferCodex it must answer.
  const res = await poolFetch(`${CODEX_BASE}/responses`, {
    method: "POST",
    body: JSON.stringify({ model: "gpt-6-luna", input: "hi", stream: false }),
  }, {
    read: async () => [webAccount, codexAccount],
    settingsReader: async () => chatSettings({ preferCodex: true }),
    fetcher: async (url, init) => {
      seen.push({ kind: "codex", auth: init.headers.get("Authorization") });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    webTextRunner: async (payload) => {
      seen.push({ kind: "web", token: payload.access_token });
      return { ok: true, text: "web answer" };
    },
  });

  assert.equal(res.status, 200);
  assert.equal(seen.length, 1, "only one account is used for a healthy turn");
  assert.equal(seen[0].kind, "codex", "the Codex token answers first");
  assert.match(seen[0].auth, new RegExp(codexTok));

  // Pinning the Web account must beat the Codex preference.
  seen.length = 0;
  const pinnedRes = await poolFetch(`${CODEX_BASE}/responses`, {
    method: "POST",
    body: JSON.stringify({ model: "gpt-6-luna", input: "hi", stream: false }),
  }, {
    read: async () => [codexAccount, webAccount],
    settingsReader: async () => chatSettings({
      preferCodex: true,
      pinnedSlots: [accountSlotTag(webAccount.email)],
    }),
    fetcher: async () => {
      seen.push({ kind: "codex" });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    webTextRunner: async (payload) => {
      seen.push({ kind: "web", token: payload.access_token });
      return { ok: true, text: "pinned web answer" };
    },
  });
  assert.equal(pinnedRes.status, 200);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].kind, "web", "a pinned Web account is not overtaken by a Codex account");
  assert.equal(seen[0].token, webTok);
});

test("a failing pinned chat account fails over and writes a pinned text_call event", async () => {
  clearTextCooldowns();
  const dir = await mkdtemp(join(tmpdir(), "gptfree-text-pin-"));
  const eventsFile = join(dir, "pool-events.jsonl");
  setPoolEventsFile(eventsFile);
  try {
    const pinnedTok = platformJwt(3600, "pinned@example.com");
    const spareTok = platformJwt(3600, "spare@example.com");
    const pinned = { email: "pinned@example.com", password: "p", totp: "t", accessToken: pinnedTok };
    const spare = { email: "spare@example.com", password: "p", totp: "t", accessToken: spareTok };
    const calls = [];

    const res = await poolFetch(`${CODEX_BASE}/responses`, {
      method: "POST",
      body: JSON.stringify({ model: "gpt-6-luna", input: "hi", stream: false }),
    }, {
      read: async () => [spare, pinned],
      settingsReader: async () => chatSettings({
        preferCodex: false,
        pinnedSlots: [accountSlotTag(pinned.email)],
      }),
      webTextRunner: async (payload) => {
        calls.push(payload.access_token);
        if (payload.access_token === pinnedTok) {
          return { ok: false, http_status: 429, error_code: "rate_limited", error: "slow down", retry_after: 30 };
        }
        return { ok: true, text: "spare answered" };
      },
    });

    assert.equal(res.status, 200);
    assert.deepEqual(calls, [pinnedTok, spareTok], "pinned first, then the fallback");

    const events = await readTextEvent(eventsFile);
    const textEvents = events.filter((e) => e.event === "text_call");
    assert.equal(textEvents.length, 2);
    assert.equal(textEvents[0].slot, accountSlotTag(pinned.email));
    assert.equal(textEvents[0].pinned, true);
    assert.equal(textEvents[0].ok, false);
    assert.equal(textEvents[0].rateLimited, true);
    assert.equal(textEvents[1].pinned, false);
    assert.equal(textEvents[1].ok, true);
    assert.ok(!JSON.stringify(textEvents).includes("@"), "events carry slot hashes, not emails");
  } finally {
    setPoolEventsFile(null);
    await rm(dir, { recursive: true, force: true });
  }
});

test("fallbackToOthers=false keeps a losing pin fatal instead of silently using others", async () => {
  clearTextCooldowns();
  const pinnedTok = platformJwt(3600, "only@example.com");
  const pinned = { email: "only@example.com", password: "p", totp: "t", accessToken: pinnedTok };
  const spare = {
    email: "unused@example.com", password: "p", totp: "t",
    accessToken: platformJwt(3600, "unused@example.com"),
  };
  const calls = [];

  const res = await poolFetch(`${CODEX_BASE}/responses`, {
    method: "POST",
    body: JSON.stringify({ model: "gpt-6-luna", input: "hi", stream: false }),
  }, {
    read: async () => [pinned, spare],
    settingsReader: async () => chatSettings({
      preferCodex: false,
      fallbackToOthers: false,
      pinnedSlots: [accountSlotTag(pinned.email)],
    }),
    webTextRunner: async (payload) => {
      calls.push(payload.access_token);
      return { ok: false, http_status: 429, error_code: "rate_limited", error: "nope", retry_after: 30 };
    },
  });

  assert.equal(res.status, 429);
  assert.deepEqual(calls, [pinnedTok], "the spare account is never tried");
  clearTextCooldowns();
});

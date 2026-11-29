import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ROTATION_STRATEGIES,
  createDefaultSettings,
  mergeSettings,
  normalizeSettings,
  readSettings,
  writeSettings,
} from "../lib/pool-settings.mjs";
import { runQuotaSweep, startQuotaSweep } from "../lib/quota-sweep.mjs";
import {
  accountQuotaCertainty,
  createInMemoryStatsStore,
  isAccountRateLimited,
  readPoolStats,
  recordImageCall,
  recordQuotaCheck,
} from "../lib/pool-stats.mjs";
import { accountSlotTag } from "../lib/pool-connection.mjs";
import { orderTextAccountsForTest, rotateAccountsForTest } from "../lib/codex-pool.mjs";
import { createGuiService } from "../lib/gui-service.mjs";

/** A JWT that looks like a Codex-capable token (has chatgpt_account_id). */
function codexToken() {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    exp: Math.floor(Date.now() / 1000) + 3600,
    client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
    "https://api.openai.com/auth": { chatgpt_account_id: "acct_1" },
  })).toString("base64url");
  return `${header}.${payload}.sig`;
}

/** A JWT that only works through the ChatGPT Web conversation API. */
function webToken() {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    exp: Math.floor(Date.now() / 1000) + 3600,
    client_id: "app_2SKx67EdpoN0G6j64rFvigXD",
    "https://api.openai.com/profile": { email: "web@example.com" },
  })).toString("base64url");
  return `${header}.${payload}.sig`;
}

async function tempDir(tag) {
  return mkdtemp(join(tmpdir(), `gptfree-${tag}-`));
}

// --- settings ------------------------------------------------------------

test("settings defaults are valid and cover every rotation strategy", () => {
  const defaults = createDefaultSettings();
  assert.ok(ROTATION_STRATEGIES.includes(defaults.rotation.strategy));
  assert.equal(defaults.sweep.enabled, true);
  assert.ok(defaults.sweep.intervalMinutes > 0);
  // Round-tripping the defaults must not change them.
  assert.deepEqual(normalizeSettings(defaults), defaults);
  assert.deepEqual(normalizeSettings(undefined), defaults);
  assert.deepEqual(normalizeSettings("garbage"), defaults);
});

test("settings reject an unknown strategy and clamp out-of-range numbers", () => {
  const bad = normalizeSettings({
    rotation: { strategy: "random-evil", skipRateLimited: "yes" },
    sweep: { intervalMinutes: -5, staleAfterMinutes: 999999 },
  });
  assert.equal(bad.rotation.strategy, "preferred");
  assert.equal(bad.rotation.skipRateLimited, true);
  assert.equal(bad.sweep.intervalMinutes, 0);
  assert.equal(bad.sweep.staleAfterMinutes, 24 * 60);
});

test("settings persist across a restart and never store credentials", async () => {
  const dir = await tempDir("settings");
  const file = join(dir, "pool-settings.json");
  try {
    assert.equal((await readSettings({ file })).rotation.strategy, "preferred");
    await writeSettings(mergeSettings(null, {
      rotation: { strategy: "quotaFirst", respectPreferredSlot: false },
      sweep: { intervalMinutes: 45 },
    }), { file });

    const reread = await readSettings({ file });
    assert.equal(reread.rotation.strategy, "quotaFirst");
    assert.equal(reread.rotation.respectPreferredSlot, false);
    assert.equal(reread.sweep.intervalMinutes, 45);

    const raw = await readFile(file, "utf8");
    assert.ok(!raw.includes("@"), "settings must not contain emails");
    assert.ok(!raw.includes("eyJ"), "settings must not contain tokens");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a corrupt settings file falls back to defaults instead of throwing", async () => {
  const dir = await tempDir("settings-bad");
  const file = join(dir, "pool-settings.json");
  try {
    await writeFile(file, "{ not json", "utf8");
    const settings = await readSettings({ file });
    assert.equal(settings.rotation.strategy, "preferred");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// --- scheduled sweep -----------------------------------------------------

test("quota sweep skips recently checked accounts and reports per-account results", async () => {
  const nowMs = Date.now();
  const rows = [
    { email: "fresh@example.com", quotaCheckedAt: new Date(nowMs - 60_000).toISOString() },
    { email: "stale@example.com", quotaCheckedAt: new Date(nowMs - 5 * 3600_000).toISOString() },
    { email: "never@example.com", quotaCheckedAt: null },
  ];
  const probed = [];
  const summary = await runQuotaSweep({
    poolRead: async () => rows,
    nowMs,
    staleAfterMinutes: 120,
    statsRead: async () => ({ accounts: {} }),
    probe: async (row) => {
      probed.push(row.email);
      return { ok: true, imageQuota: 12, rateLimited: false };
    },
    record: async () => {},
  });

  assert.deepEqual(probed.sort(), ["never@example.com", "stale@example.com"]);
  assert.equal(summary.checked, 2);
  assert.equal(summary.skipped, 1);
  assert.equal(summary.ok, 2);
});

test("quota sweep reads the real check time from pool-stats, not the vault row", async () => {
  // The vault row never carries `quotaCheckedAt`; only pool-stats does. Reading
  // it off the row made `skipped` permanently 0 and re-probed the whole pool on
  // every sweep. A recently checked account must be skipped from stats alone.
  const nowMs = Date.now();
  const rows = [{ email: "recent@example.com" }, { email: "old@example.com" }];
  const stats = {
    accounts: {
      [accountSlotTag("recent@example.com")]: {
        quotaCheckedAt: new Date(nowMs - 2 * 60_000).toISOString(),
      },
      [accountSlotTag("old@example.com")]: {
        quotaCheckedAt: new Date(nowMs - 9 * 3600_000).toISOString(),
      },
    },
  };
  const probed = [];
  const summary = await runQuotaSweep({
    poolRead: async () => rows,
    nowMs,
    staleAfterMinutes: 120,
    statsRead: async () => stats,
    probe: async (row) => { probed.push(row.email); return { ok: true, imageQuota: 4 }; },
    record: async () => {},
  });
  assert.deepEqual(probed, ["old@example.com"]);
  assert.equal(summary.skipped, 1);
  assert.equal(summary.checked, 1);
});

test("quota sweep counts rate-limited accounts and survives one failing probe", async () => {
  const rows = [{ email: "a@example.com" }, { email: "b@example.com" }, { email: "c@example.com" }];
  const summary = await runQuotaSweep({
    poolRead: async () => rows,
    statsRead: async () => ({ accounts: {} }),
    probe: async (row) => {
      if (row.email === "a@example.com") return { ok: true, imageQuota: 0, rateLimited: true };
      if (row.email === "b@example.com") throw new Error("network down");
      return { ok: true, imageQuota: 5, rateLimited: false };
    },
    record: async () => {},
  });
  assert.equal(summary.checked, 3);
  assert.equal(summary.rateLimited, 1);
  assert.equal(summary.failed, 1);
  assert.equal(summary.ok, 1);
});

test("quota sweep aborts while an import is running", async () => {
  let probed = 0;
  const summary = await runQuotaSweep({
    poolRead: async () => [{ email: "a@example.com" }],
    isBusy: () => true,
    pauseDuringImport: true,
    statsRead: async () => ({ accounts: {} }),
    probe: async () => { probed++; return { ok: true }; },
    record: async () => {},
  });
  assert.equal(probed, 0);
  assert.equal(summary.aborted, true);
});

test("a sweep also respects a mid-run abort signal", async () => {
  const controller = new AbortController();
  const seen = [];
  const summary = await runQuotaSweep({
    poolRead: async () => [
      { email: "a@example.com" }, { email: "b@example.com" }, { email: "c@example.com" },
    ],
    signal: controller.signal,
    statsRead: async () => ({ accounts: {} }),
    probe: async (row) => {
      seen.push(row.email);
      controller.abort();
      return { ok: true, imageQuota: 3 };
    },
    record: async () => {},
  });
  assert.equal(seen.length, 1);
  assert.equal(summary.aborted, true);
});

test("the sweep timer runs, records an event, and stops cleanly", async () => {
  const timers = [];
  const events = [];
  const controller = startQuotaSweep({
    readSettings: async () => ({
      rotation: {},
      sweep: { enabled: true, intervalMinutes: 30, staleAfterMinutes: 60, pauseDuringImport: true },
    }),
    poolRead: async () => [{ email: "a@example.com" }],
    probe: async () => ({ ok: true, imageQuota: 9, rateLimited: false }),
    record: async (entry) => { events.push(entry); },
    // The sweep now reads the real `quotaCheckedAt` out of pool-stats; an
    // injected reader keeps it away from the owner's file on this machine.
    statsRead: async () => ({ accounts: {} }),
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; },
    clearTimer: () => {},
    initialDelayMs: 0,
  });
  try {
    // The kickoff timer fires the first pass.
    await timers[0].fn();
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(events.some((e) => e.event === "quota_sweep_done"));
    // A follow-up timer was scheduled for the configured interval.
    assert.ok(timers.some((t) => t.ms === 30 * 60 * 1000));
  } finally {
    controller.stop();
  }
});

test("runNow refuses to start a second pass while one is already running", async () => {
  const timers = [];
  let probes = 0;
  let releaseProbe;
  const gate = new Promise((resolve) => { releaseProbe = resolve; });
  const sweep = startQuotaSweep({
    readSettings: async () => ({
      rotation: {},
      sweep: { enabled: true, intervalMinutes: 30, staleAfterMinutes: 60, pauseDuringImport: true },
    }),
    poolRead: async () => [{ email: "a@example.com" }],
    probe: async () => { probes++; await gate; return { ok: true, imageQuota: 3 }; },
    record: async () => {},
    statsRead: async () => ({ accounts: {} }),
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; },
    clearTimer: () => {},
    initialDelayMs: 0,
  });
  try {
    const first = sweep.runNow();
    // Wait until the probe is actually in flight, then ask for a second pass.
    while (probes === 0) await new Promise((r) => setImmediate(r));
    assert.equal(sweep.isRunning(), true, "an in-flight manual run reports as running");
    const second = await sweep.runNow();
    assert.equal(second.aborted, true, "the concurrent call is refused");

    releaseProbe();
    const summary = await first;
    assert.equal(summary.checked, 1);
    assert.equal(sweep.isRunning(), false, "the running flag is cleared afterwards");
  } finally {
    sweep.stop();
  }
});

test("rescheduling does not stack timers on top of each other", async () => {
  // Two passes that both reschedule must leave exactly ONE live timer behind.
  // Before the fix, `runNow` + `tick` each created a timer and neither cleared
  // the other, so the pool got swept twice per interval.
  const live = new Set();
  let nextId = 1;
  const sweep = startQuotaSweep({
    readSettings: async () => ({
      rotation: {},
      sweep: { enabled: true, intervalMinutes: 30, staleAfterMinutes: 60, pauseDuringImport: true },
    }),
    poolRead: async () => [{ email: "a@example.com" }],
    probe: async () => ({ ok: true, imageQuota: 3 }),
    record: async () => {},
    statsRead: async () => ({ accounts: {} }),
    setTimer: (fn, ms) => {
      const t = { id: nextId++, fn, ms };
      live.add(t);
      return t;
    },
    clearTimer: (t) => { if (t) live.delete(t); },
    initialDelayMs: 0,
  });
  try {
    // Run two passes back to back, as "click 立即巡检一次" twice would.
    await sweep.runNow();
    await sweep.runNow();
    // Exactly one interval timer may remain pending.
    const pendingInterval = [...live].filter((t) => t.ms === 30 * 60 * 1000);
    assert.equal(pendingInterval.length, 1, "only one interval timer survives repeated runs");
  } finally {
    sweep.stop();
  }
});

// --- rotation ordering ---------------------------------------------------

test("quotaFirst puts accounts with more remaining quota first", () => {
  const accounts = [
    { email: "low@example.com" },
    { email: "high@example.com" },
    { email: "unknown@example.com" },
  ];
  const stats = {
    accounts: {
      [accountSlotTag("low@example.com")]: { imageQuota: 1, limitedUntil: null },
      [accountSlotTag("high@example.com")]: { imageQuota: 25, limitedUntil: null },
    },
  };
  const ordered = rotateAccountsForTest(accounts, stats, {
    strategy: "quotaFirst",
    skipRateLimited: true,
    preferredSlot: "",
    respectPreferredSlot: true,
  });
  assert.equal(ordered[0].email, "high@example.com");
  assert.equal(ordered[ordered.length - 1].email, "unknown@example.com");
});

test("a rate-limited account is pushed to the back under every strategy", () => {
  const future = new Date(Date.now() + 3600_000).toISOString();
  const stats = {
    accounts: {
      [accountSlotTag("dead@example.com")]: { imageQuota: 0, limitedUntil: future },
      [accountSlotTag("alive@example.com")]: { imageQuota: 5, limitedUntil: null },
    },
  };
  for (const strategy of ["preferred", "roundRobin", "quotaFirst"]) {
    const ordered = rotateAccountsForTest(
      [{ email: "dead@example.com" }, { email: "alive@example.com" }],
      stats,
      { strategy, skipRateLimited: true, preferredSlot: "", respectPreferredSlot: true },
    );
    assert.equal(ordered[ordered.length - 1].email, "dead@example.com", strategy);
  }
});

test("skipRateLimited=false keeps the parked account in place", () => {
  const future = new Date(Date.now() + 3600_000).toISOString();
  const stats = {
    accounts: { [accountSlotTag("b@example.com")]: { imageQuota: 0, limitedUntil: future } },
  };
  const ordered = rotateAccountsForTest(
    [{ email: "a@example.com" }, { email: "b@example.com" }],
    stats,
    { strategy: "preferred", skipRateLimited: false, preferredSlot: "", respectPreferredSlot: true },
  );
  assert.equal(ordered.length, 2);
});

test("each strategy is now genuinely distinct", () => {
  const mk = (email, quota) => ({ email, accessToken: codexToken(), quota });
  const accounts = [mk("a@example.com", 1), mk("b@example.com", 9), mk("c@example.com", 5)];
  const stats = {
    accounts: Object.fromEntries(accounts.map((x) =>
      [accountSlotTag(x.email), { imageQuota: x.quota, limitedUntil: null }])),
  };
  const pinnedTo = accountSlotTag("a@example.com");

  const preferred = rotateAccountsForTest(accounts, stats, {
    strategy: "preferred", skipRateLimited: true, preferredSlot: pinnedTo, respectPreferredSlot: true,
  });
  assert.equal(preferred[0].email, "a@example.com", "preferred honours the Magpie pin");

  const roundRobin = rotateAccountsForTest(accounts, stats, {
    strategy: "roundRobin", skipRateLimited: true, preferredSlot: pinnedTo, respectPreferredSlot: true,
  });
  assert.notEqual(roundRobin[0].email, "a@example.com", "roundRobin ignores the Magpie pin");

  const quotaFirst = rotateAccountsForTest(accounts, stats, {
    strategy: "quotaFirst", skipRateLimited: true, preferredSlot: "", respectPreferredSlot: true,
  });
  assert.equal(quotaFirst[0].email, "b@example.com", "quotaFirst leads with the biggest quota");
});

test("roundRobin actually rotates the whole pool over successive calls", () => {
  const accounts = ["a", "b", "c"].map((name) => ({
    email: `${name}@example.com`, accessToken: codexToken(),
  }));
  const heads = [];
  for (let i = 0; i < 6; i++) {
    const ordered = rotateAccountsForTest(accounts, null, {
      strategy: "roundRobin", skipRateLimited: true, preferredSlot: "", respectPreferredSlot: true,
    });
    heads.push(ordered[0].email);
  }
  assert.equal(new Set(heads).size, 3, "every account eventually leads");
});

test("a two-account pool advances the cursor instead of freezing the tail", () => {
  const a = { email: "a@example.com", accessToken: codexToken() };
  const b = { email: "b@example.com", accessToken: codexToken() };
  const pinnedTo = accountSlotTag(a.email);
  const heads = [];
  for (let i = 0; i < 4; i++) {
    const ordered = rotateAccountsForTest([a, b], null, {
      strategy: "preferred", skipRateLimited: true, preferredSlot: pinnedTo, respectPreferredSlot: true,
    });
    heads.push(ordered.map((x) => x.email).join(","));
  }
  // The pin leads, but the cursor keeps moving so the shared queue cannot drift.
  assert.ok(heads.every((h) => h.startsWith("a@example.com,")));
});

// --- rotation ordering through the GUI service ---------------------------

/** Same shape as gui.test.mjs's harness: fetch the page, reuse its capability. */
async function openService(options = {}) {
  const service = createGuiService({ port: 0, ...options });
  const address = await service.listen();
  const base = "http://127.0.0.1:" + address.port + "/";
  const entry = await fetch(base + "ui");
  const html = await entry.text();
  const token = html.match(/meta name="gptfree-session" content="([0-9a-f]{64})"/)?.[1];
  assert.ok(token, "page capability issued");
  const api = async (route, body) => {
    const headers = { Origin: "null", "X-GPTFree-Session": token };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(base + "api/" + route, {
      method: body === undefined ? "GET" : "POST",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await response.json();
    assert.equal(response.status, 200, JSON.stringify(json));
    return json;
  };
  return { service, api, close: () => service.close() };
}

test("GUI settings endpoint saves the strategy and reports sweep status", async () => {
  const dir = await tempDir("gui-settings");
  const harness = await openService({
    poolRead: async () => [],
    statsStore: createInMemoryStatsStore(),
    sessionFile: false,
    settingsFile: join(dir, "pool-settings.json"),
    eventsFile: join(dir, "pool-events.jsonl"),
    startSweep: null,
  });
  try {
    const saved = await harness.api("settings", {
      rotation: { strategy: "quotaFirst", skipRateLimited: true },
      sweep: { intervalMinutes: 15 },
    });
    assert.equal(saved.settings.rotation.strategy, "quotaFirst");
    assert.equal(saved.settings.sweep.intervalMinutes, 15);
    assert.ok(Array.isArray(saved.strategies));
    assert.ok(saved.strategies.some((s) => s.id === "quotaFirst"));

    const readBack = await harness.api("settings");
    assert.equal(readBack.settings.rotation.strategy, "quotaFirst");
  } finally {
    await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("GUI logs endpoint returns newest-last events and honours the limit", async () => {
  const dir = await tempDir("gui-logs");
  const eventsFile = join(dir, "pool-events.jsonl");
  const lines = Array.from({ length: 12 }, (_, i) =>
    JSON.stringify({ t: new Date().toISOString(), event: "image_call", slot: `s${i}`, ok: i % 2 === 0 }));
  await writeFile(eventsFile, lines.join("\n") + "\n", "utf8");

  const harness = await openService({
    poolRead: async () => [],
    statsStore: createInMemoryStatsStore(),
    sessionFile: false,
    settingsFile: join(dir, "pool-settings.json"),
    eventsFile,
    startSweep: null,
  });
  try {
    const data = await harness.api("logs?limit=5");
    assert.equal(data.events.length, 5);
    assert.equal(data.events[4].slot, "s11");
    assert.ok(!JSON.stringify(data).includes("@"));
  } finally {
    await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("GUI logs endpoint tolerates a missing log file", async () => {
  const dir = await tempDir("gui-logs-missing");
  const harness = await openService({
    poolRead: async () => [],
    statsStore: createInMemoryStatsStore(),
    sessionFile: false,
    settingsFile: join(dir, "pool-settings.json"),
    eventsFile: join(dir, "does-not-exist.jsonl"),
    startSweep: null,
  });
  try {
    const data = await harness.api("logs");
    assert.deepEqual(data.events, []);
  } finally {
    await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("GUI sweep endpoint runs one pass over the pool", async () => {
  const dir = await tempDir("gui-sweep");
  let probed = 0;
  const harness = await openService({
    poolRead: async () => [{ email: "a@example.com", accessToken: "", password: "p", totp: "t" }],
    statsStore: createInMemoryStatsStore(),
    sessionFile: false,
    settingsFile: join(dir, "pool-settings.json"),
    eventsFile: join(dir, "pool-events.jsonl"),
    probeQuota: async () => { probed++; return { ok: true, imageQuota: 7, rateLimited: false }; },
    startSweep: ({ probe, record }) => ({
      isRunning: () => false,
      stop() {},
      runNow: () => runQuotaSweep({
        poolRead: async () => [{ email: "a@example.com" }],
        probe,
        record,
      }),
    }),
  });
  try {
    const summary = await harness.api("sweep/run", {});
    assert.equal(summary.checked, 1);
    assert.equal(probed, 1);
  } finally {
    await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// --- chat (text) pinning -------------------------------------------------

test("chat settings default to no pin and prefer Codex accounts", () => {
  const defaults = createDefaultSettings();
  assert.deepEqual(defaults.text.pinnedSlots, []);
  assert.equal(defaults.text.fallbackToOthers, true);
  assert.equal(defaults.text.preferCodex, true);
  assert.deepEqual(normalizeSettings(defaults), defaults);
});

test("chat pins accept only slot hashes, never an email", () => {
  const good = accountSlotTag("someone@example.com");
  const parsed = normalizeSettings({
    text: {
      pinnedSlots: [good, "someone@example.com", "sZZ", 123, good, ""],
    },
  });
  assert.deepEqual(parsed.text.pinnedSlots, [good]);
  // A hand-edited singular key still works instead of being dropped.
  assert.deepEqual(normalizeSettings({ text: { pinnedSlot: good } }).text.pinnedSlots, [good]);
});

test("saving chat settings preserves the image rotation block and vice versa", () => {
  const current = mergeSettings(null, {
    rotation: { strategy: "quotaFirst", skipRateLimited: false },
    sweep: { intervalMinutes: 45 },
  });
  const afterText = mergeSettings(current, { text: { pinnedSlots: [accountSlotTag("a@example.com")] } });
  assert.equal(afterText.rotation.strategy, "quotaFirst");
  assert.equal(afterText.rotation.skipRateLimited, false);
  assert.equal(afterText.sweep.intervalMinutes, 45);
  const afterRotation = mergeSettings(afterText, { rotation: { strategy: "roundRobin" } });
  assert.equal(afterRotation.text.pinnedSlots.length, 1);
});

test("orderTextAccounts puts pinned slots first, then prefers Codex tokens", () => {
  const a = { email: "a@example.com", accessToken: codexToken() };
  const b = { email: "b@example.com", accessToken: webToken() };
  const c = { email: "c@example.com", accessToken: codexToken() };
  const d = { email: "d@example.com", accessToken: webToken() };
  const ordered = orderTextAccountsForTest([b, a, d, c], {
    pinnedSlots: [accountSlotTag(d.email)],
    preferCodex: true,
    fallbackToOthers: true,
  });
  assert.equal(ordered[0], d, "the pinned Web account still leads");
  // Codex before Web among the rest, relative order kept.
  assert.deepEqual(ordered.slice(1), [a, c, b]);

  const codexFirst = orderTextAccountsForTest([b, a, d, c], { preferCodex: true });
  assert.deepEqual(codexFirst, [a, c, b, d]);
  const noPreference = orderTextAccountsForTest([b, a, d, c], { preferCodex: false });
  assert.deepEqual(noPreference, [b, a, d, c]);
});

test("a stale chat pin degrades to the normal queue instead of failing", () => {
  const a = { email: "a@example.com", accessToken: codexToken() };
  const b = { email: "b@example.com", accessToken: webToken() };
  const ordered = orderTextAccountsForTest([a, b], {
    pinnedSlots: [accountSlotTag("deleted@example.com")],
    fallbackToOthers: true,
  });
  assert.deepEqual(ordered, [a, b]);
});

test("a pinned set with fallback off only offers the pinned accounts", () => {
  const a = { email: "a@example.com", accessToken: codexToken() };
  const b = { email: "b@example.com", accessToken: codexToken() };
  const pinned = accountSlotTag(b.email);
  const ordered = orderTextAccountsForTest([a, b], {
    pinnedSlots: [pinned],
    fallbackToOthers: false,
  });
  assert.deepEqual(ordered.map((x) => x.email), [b.email]);
});

test("chat pins never feed the image rotation and image quota never parks chat", () => {
  // The two orderings are independent: a chat pin must not reorder images, and
  // an exhausted image quota must not push a chattable account to the back.
  const a = { email: "a@example.com", accessToken: codexToken() };
  const b = { email: "b@example.com", accessToken: codexToken() };
  const stats = {
    accounts: { [accountSlotTag(a.email)]: { imageQuota: 0, limitedUntil: null } },
  };
  const imageOrder = rotateAccountsForTest([a, b], stats, {
    strategy: "roundRobin", skipRateLimited: true,
    preferredSlot: accountSlotTag(b.email), respectPreferredSlot: true,
  });
  assert.equal(imageOrder[imageOrder.length - 1].email, a.email, "no quota => parked for images");

  const chatOrder = orderTextAccountsForTest([a, b], { pinnedSlots: [accountSlotTag(a.email)] });
  assert.equal(chatOrder[0].email, a.email, "a quota-dead account can still chat first");
});

// --- chat settings through the GUI service -------------------------------

test("GUI settings endpoint returns chat accounts without leaking emails", async () => {
  const dir = await tempDir("gui-text");
  const slot = accountSlotTag("chat@example.com");
  const harness = await openService({
    poolRead: async () => [
      { email: "chat@example.com", accessToken: codexToken(), password: "p", totp: "t" },
    ],
    statsStore: createInMemoryStatsStore(),
    sessionFile: false,
    settingsFile: join(dir, "pool-settings.json"),
    eventsFile: join(dir, "pool-events.jsonl"),
    startSweep: null,
  });
  try {
    const saved = await harness.api("settings", {
      text: { pinnedSlots: [slot], fallbackToOthers: false, preferCodex: true },
    });
    assert.deepEqual(saved.settings.text.pinnedSlots, [slot]);
    assert.equal(saved.settings.text.fallbackToOthers, false);
    assert.ok(Array.isArray(saved.accounts));
    assert.equal(saved.accounts[0].slotTag, slot);
    assert.equal(saved.accounts[0].pinned, true);
    // The label is the plugin's usual masked form (local part starred). The raw
    // address must never appear, and the settings file itself stores slot hashes.
    assert.ok(!JSON.stringify(saved).includes("chat@example.com"), "no raw email in the payload");
    assert.ok(!JSON.stringify(saved.settings).includes("@"), "settings block holds no address");
    const onDisk = await readFile(join(dir, "pool-settings.json"), "utf8");
    assert.ok(!onDisk.includes("@"), "the settings file stores slot hashes only");
    assert.ok(onDisk.includes(slot));

    const readBack = await harness.api("settings");
    assert.deepEqual(readBack.settings.text.pinnedSlots, [slot]);
  } finally {
    await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("saving settings invalidates the codex-pool settings cache", async () => {
  const dir = await tempDir("gui-invalidate");
  let invalidated = 0;
  const harness = await openService({
    poolRead: async () => [],
    statsStore: createInMemoryStatsStore(),
    sessionFile: false,
    settingsFile: join(dir, "pool-settings.json"),
    eventsFile: join(dir, "pool-events.jsonl"),
    startSweep: null,
    invalidateRotationCache: () => { invalidated++; },
  });
  try {
    await harness.api("settings", { rotation: { strategy: "preferred" } });
    assert.equal(invalidated, 1, "a save drops the cache so it applies immediately");
  } finally {
    await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// --- browser OAuth sign-in through the GUI service -----------------------

function stubOAuthFlow({ url = "https://auth.openai.com/oauth/authorize?client_id=stub", state = "waiting" } = {}) {
  const flow = {
    cancelCalls: 0,
    submitCalls: [],
    url,
    status: () => ({
      state, url, callbackListening: true,
      accountLabel: "", slotTag: "", planType: null,
    }),
    submitCallback: async (raw) => {
      flow.submitCalls.push(raw);
      return { state: "done", accountLabel: "oauth@example.com", slotTag: accountSlotTag("oauth@example.com") };
    },
    cancel: () => { flow.cancelCalls++; },
    wait: async () => ({ state: "done", accountLabel: "oauth@example.com" }),
  };
  return flow;
}

test("GUI OAuth endpoints drive one flow at a time and refuse a stray callback", async () => {
  const dir = await tempDir("gui-oauth");
  const flows = [];
  const harness = await openService({
    poolRead: async () => [],
    statsStore: createInMemoryStatsStore(),
    sessionFile: false,
    settingsFile: join(dir, "pool-settings.json"),
    eventsFile: join(dir, "pool-events.jsonl"),
    startSweep: null,
    poolWrite: async () => ({}),
    oauthStart: async () => {
      const flow = stubOAuthFlow();
      flows.push(flow);
      return flow;
    },
  });
  try {
    // No flow yet: callback is refused rather than silently accepted.
    await assert.rejects(
      harness.api("oauth/callback", { callbackUrl: "http://localhost:1455/auth/callback?code=x" }),
      /没有等待回调/,
    );

    const started = await harness.api("oauth/start", {});
    assert.equal(started.active, true);
    assert.equal(started.state, "waiting");
    assert.match(started.url, /^https:\/\/auth\.openai\.com/);

    const status = await harness.api("oauth/status");
    assert.equal(status.active, true);

    // Starting again must cancel the previous flow, not leak a second listener.
    const second = await harness.api("oauth/start", {});
    assert.equal(second.active, true);
    assert.equal(flows[0].cancelCalls, 1, "the first flow was cancelled");

    const done = await harness.api("oauth/callback", { callbackUrl: "http://x/cb?code=abc" });
    assert.equal(done.state, "done");
    assert.equal(flows[1].submitCalls.length, 1);

    // After completion there is no active flow again.
    const after = await harness.api("oauth/status");
    assert.equal(after.active, false);

    const canceled = await harness.api("oauth/cancel", {});
    assert.equal(canceled.state, "canceled");
  } finally {
    await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("closing the GUI service cancels a live OAuth flow", async () => {
  const dir = await tempDir("gui-oauth-close");
  const flow = stubOAuthFlow();
  const harness = await openService({
    poolRead: async () => [],
    statsStore: createInMemoryStatsStore(),
    sessionFile: false,
    settingsFile: join(dir, "pool-settings.json"),
    eventsFile: join(dir, "pool-events.jsonl"),
    startSweep: null,
    poolWrite: async () => ({}),
    oauthStart: async () => flow,
  });
  try {
    await harness.api("oauth/start", {});
    assert.equal(flow.cancelCalls, 0);
  } finally {
    await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
  // Leaving the 1455 callback listener alive would block the next sign-in.
  assert.equal(flow.cancelCalls, 1, "close() released the callback listener");
});

// --- quota certainty and self-healing ------------------------------------

test("a local decrement to zero flags the quota uncertain instead of parking the account", async () => {
  // Draining our own counter only means the display value is stale. Parking on
  // that alone is how a healthy account gets stuck at the back of the queue.
  const store = createInMemoryStatsStore();
  const email = "drain@example.com";
  await recordQuotaCheck({ email, quota: 1, hasImageLimit: true }, { statsStore: store });
  await recordImageCall({ email, success: true, count: 1 }, { statsStore: store });

  const stats = await readPoolStats({ statsStore: store });
  const entry = stats.accounts[accountSlotTag(email)];
  assert.equal(entry.imageQuota, 0);
  assert.ok(entry.quotaUncertainAt, "the zero is marked uncertain");
  assert.equal(entry.limitedUntil, null, "no cooldown is invented");
  assert.equal(isAccountRateLimited(email, stats), false,
    "an uncertain zero is not a confirmed exhaustion");
  assert.equal(accountQuotaCertainty(entry), "uncertain");
});

test("an upstream 429 is confirmed and does park the account", async () => {
  const store = createInMemoryStatsStore();
  const email = "limited@example.com";
  await recordQuotaCheck({ email, quota: 5, hasImageLimit: true }, { statsStore: store });
  await recordImageCall({ email, success: false, rateLimited: true, retryAfter: 600 }, { statsStore: store });

  const stats = await readPoolStats({ statsStore: store });
  const entry = stats.accounts[accountSlotTag(email)];
  assert.equal(entry.imageQuota, 0);
  assert.ok(entry.limitedUntil, "the upstream reset time is kept");
  assert.equal(entry.quotaUncertainAt, null, "a hard signal clears the uncertainty");
  assert.equal(isAccountRateLimited(email, stats), true);
  assert.equal(accountQuotaCertainty(entry), "confirmed");
});

test("a successful generation heals an account that was parked by mistake", async () => {
  // The self-healing path: a mocked/estimated limit must not last forever.
  const store = createInMemoryStatsStore();
  const email = "heal@example.com";
  await recordQuotaCheck({ email, quota: 3, hasImageLimit: true }, { statsStore: store });
  await recordImageCall({ email, success: false, rateLimited: true, retryAfter: 3600 }, { statsStore: store });

  let stats = await readPoolStats({ statsStore: store });
  assert.equal(isAccountRateLimited(email, stats), true, "parked after the 429");

  // It still gets used (as the last resort) and succeeds.
  await recordImageCall({ email, success: true, count: 1 }, { statsStore: store });
  stats = await readPoolStats({ statsStore: store });
  assert.equal(isAccountRateLimited(email, stats), false, "the cooldown was cleared by the success");
  assert.equal(stats.accounts[accountSlotTag(email)].limitedUntil, null);
});

test("an account whose quota never drained stays available", async () => {
  const store = createInMemoryStatsStore();
  const email = "healthy@example.com";
  await recordQuotaCheck({ email, quota: 9, hasImageLimit: true }, { statsStore: store });
  const stats = await readPoolStats({ statsStore: store });
  assert.equal(isAccountRateLimited(email, stats), false);
  assert.equal(accountQuotaCertainty(stats.accounts[accountSlotTag(email)]), "known");
});

test("an unknown quota is neither trusted nor parked", async () => {
  const store = createInMemoryStatsStore();
  const stats = await readPoolStats({ statsStore: store });
  assert.equal(isAccountRateLimited("never@example.com", stats), false);
  assert.equal(accountQuotaCertainty(null), "unknown");
});

// --- helpers -------------------------------------------------------------

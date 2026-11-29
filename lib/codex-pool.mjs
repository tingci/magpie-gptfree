/**
 * Standalone temporary access-token pool for ChatGPT's Codex backend.
 * This does NOT modify Magpie's native Codex accounts, and does not
 * pretend that access-only tokens have a refresh token.
 *
 * An access token is only admitted after OpenAI's own /codex/models endpoint
 * returns a non-empty model list. JWT exp is just a preflight hint.
 */
import { accessTokenState } from "./credentials.mjs";
import { POOL_SLOT_TAG_RE, accountSlotTag } from "./pool-connection.mjs";
import { listPool, poolDir, upsertPool } from "./pool-vault.mjs";
import { readSettings } from "./pool-settings.mjs";
import { refreshAccessToken, shouldRefreshAhead } from "./token-refresh.mjs";
import { appendFile, rename, stat } from "node:fs/promises";
import { join } from "node:path";
import { loginHTTPAccount } from "./dsh-http-auth.mjs";
import {
  buildWebTextModelCatalog,
  executeWebTextGeneration,
} from "./chatgpt-web-text.mjs";
import {
  ImageHttpError,
  buildImageModelCatalog,
  checkWebImageQuota,
  executeWebImageGeneration,
  isImageModelId,
  parseImageRequest,
} from "./chatgpt-web-image.mjs";
import {
  defaultStatsFile,
  isAccountRateLimited,
  readPoolStats,
  recordImageCall,
  recordQuotaCheck,
  sanitizeStatsMessage,
} from "./pool-stats.mjs";
export const CODEX_BASE = "https://chatgpt.com/backend-api/codex";
export const CODEX_VERSION = "0.164.0";
const MODEL_URL = CODEX_BASE + "/models?client_version=" + encodeURIComponent(CODEX_VERSION);
const MODEL_ID = /^[a-zA-Z0-9._:-]{1,128}$/;
const modelPrompts = new Map();
const pendingAuth = new Map();
let nextIndexImage = 0;
let nextIndexText = 0;
// Cursor objects handed to `orderAccountsForSlot` so an image request can never
// shift the chat queue (they used to share one module-level counter).
const imageCursor = { get next() { return nextIndexImage; }, set next(v) { nextIndexImage = v; } };
const textCursor = { get next() { return nextIndexText; }, set next(v) { nextIndexText = v; } };
let authQueue = Promise.resolve();

const EVENTS_FILE = "pool-events.jsonl";
const MAX_EVENTS_BYTES = 2 * 1024 * 1024;
let eventsFileOverride;
let eventQueue = Promise.resolve();
let cachedSettings = null;
let cachedSettingsAt = 0;
const SETTINGS_CACHE_MS = 5000;

/**
 * Drop the settings cache so a GUI save takes effect on the very next request
 * instead of after the 5 s TTL. Wired from `index.mjs` into the GUI service.
 */
export function invalidateSettingsCache() {
  cachedSettings = null;
  cachedSettingsAt = 0;
}

/**
 * Read the settings, cached briefly so a burst of requests does not re-read the
 * file for every call. Fails open to upstream's original behaviour if the file
 * is unreadable.
 *
 * `reader` is injectable so tests never read the owner's real
 * `~/.magpie-gptfree/pool-settings.json` — an injected reader bypasses the
 * cache entirely, because a per-test reader must not be shadowed by a value
 * cached for a different one.
 */
async function resolveSettings(reader = readSettings) {
  const cacheable = reader === readSettings;
  const nowMs = Date.now();
  if (cacheable && cachedSettings && nowMs - cachedSettingsAt < SETTINGS_CACHE_MS) return cachedSettings;
  let settings;
  try { settings = await reader(); }
  catch {
    settings = {
      rotation: { strategy: "preferred", skipRateLimited: true, respectPreferredSlot: true },
      text: { pinnedSlots: [], fallbackToOthers: true, preferCodex: true },
    };
  }
  if (cacheable) {
    cachedSettings = settings;
    cachedSettingsAt = nowMs;
  }
  return settings;
}

/** Backwards-compatible alias: the old name only ever resolved rotation. */
async function resolveRotationSettings(reader = readSettings) {
  const settings = await resolveSettings(reader);
  return settings.rotation;
}

/**
 * Append one JSON line to `poolDir()/pool-events.jsonl`. The file is rotated
 * (old copy kept as `.1`) once it passes 2 MiB.
 *
 * It records slot tags and error codes only — never emails, tokens or URLs —
 * and every failure is swallowed, because logging must not break a request.
 *
 * Disabled under `node --test` unless a test points `setPoolEventsFile()` at a
 * temp file, so the suite never pollutes the real diagnostic log.
 */
function logPoolEvent(entry) {
  if (eventsFileOverride === undefined && process.env.NODE_TEST_CONTEXT) return Promise.resolve();
  const line = JSON.stringify({ t: new Date().toISOString(), ...entry }) + "\n";
  eventQueue = eventQueue.then(async () => {
    const file = eventsFileOverride !== undefined
      ? eventsFileOverride
      : join(poolDir(), EVENTS_FILE);
    if (!file) return;
    try {
      let size = 0;
      try { size = (await stat(file)).size; } catch {}
      if (size > MAX_EVENTS_BYTES) {
        await rename(file, file + ".1").catch(() => {});
      }
      await appendFile(file, line, { mode: 0o600 });
    } catch {
      // A log that cannot be written must never fail the image request.
    }
  }, () => {});
  return eventQueue;
}

export function setPoolEventsFile(file) {
  eventsFileOverride = file === null ? null : file;
}

function accessClaims(token) {
  try {
    const payload = String(token).split(".")[1];
    if (!payload || payload.length > 65536) return {};
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch { return {}; }
}

function getAccountID(token) {
  const c = accessClaims(token);
  return c?.["https://api.openai.com/auth"]?.chatgpt_account_id ||
    c?.chatgpt_account_id || "";
}

export function isWebOnlyToken(token) {
  const claims = accessClaims(token);
  if (!claims) return false;
  if (getAccountID(token)) return false;
  return String(claims.client_id || "") === "app_2SKx67EdpoN0G6j64rFvigXD"
    || Boolean(claims["https://api.openai.com/auth"] || claims["https://api.openai.com/profile"]);
}

export function isCodexToken(token) {
  return !isWebOnlyToken(token);
}

function upstreamHeaders(token, accountID, streaming) {
  const h = new Headers({
    Authorization: "Bearer " + token,
    originator: "magpie_gptfree",
    "User-Agent": `MagpieGPTFree/${CODEX_VERSION}`,
    version: CODEX_VERSION,
    "OpenAI-Beta": "responses=experimental",
    Accept: streaming ? "text/event-stream" : "application/json",
  });
  if (accountID) h.set("chatgpt-account-id", accountID);
  if (streaming) h.set("Content-Type", "application/json");
  return h;
}

export function parseCodexCatalog(payload) {
  if (!Array.isArray(payload?.models)) throw new Error("Codex models response is invalid");
  const models = {};
  for (const item of payload.models.slice(0, 256)) {
    const id = item?.slug;
    if (typeof id !== "string" || !MODEL_ID.test(id) ||
        (item.visibility && item.visibility !== "list")) continue;
    const title = typeof item.display_name === "string" ? item.display_name : id;
    const prompt = item?.model_messages?.instructions_template || item?.base_instructions;
    if (typeof prompt === "string" && prompt.length <= 150000) modelPrompts.set(id, prompt);
    models[id] = {
      id, name: title,
      api: { id, url: CODEX_BASE, npm: "@ai-sdk/openai" },
      provider: { npm: "@ai-sdk/openai" },
      tool_call: true,
      limit: { context: Number(item.context_window) || 200000, output: 32000 },
    };
  }
  if (!Object.keys(models).length) throw new Error("Codex did not provide usable models");
  return models;
}

export async function verifyAccessToken(token, { fetcher = fetch, signal, expectedEmail = "" } = {}) {
  if (accessTokenState(token).state !== "unexpired_unverified")
    return { accepted: false, reason: "expired_or_unverified" };
  const claims = accessClaims(token);
  const who = String(claims.email || "").trim().toLowerCase();
  if (who && expectedEmail && who !== expectedEmail.trim().toLowerCase())
    return { accepted: false, reason: "identity_mismatch" };
  const h = upstreamHeaders(token, getAccountID(token), false);
  let response;
  try {
    response = await fetcher(MODEL_URL, {
      headers: h, method: "GET", redirect: "error",
      signal: signal || AbortSignal.timeout(15000),
    });
  } catch {
    return { accepted: false, reason: "network_error" };
  }
  if (!response.ok) return { accepted: false, reason: "status_" + response.status };
  try {
    const models = parseCodexCatalog(await response.json());
    return { accepted: true, models };
  } catch {
    return { accepted: false, reason: "invalid_catalog" };
  }
}

export function prepareCodexBody(raw) {
  let b;
  try { b = typeof raw === "string" ? JSON.parse(raw) : structuredClone(raw); }
  catch { throw new Error("Cannot decode Responses request body"); }
  if (!b || typeof b !== "object" || Array.isArray(b))
    throw new Error("Responses request body is not an object");
  for (const key of [
    "max_output_tokens", "max_completion_tokens", "temperature", "top_p",
    "previous_response_id", "user", "safety_identifier", "prompt_cache_options",
  ]) delete b[key];
  if (!["priority", "ultrafast"].includes(b.service_tier)) delete b.service_tier;
  if (typeof b.input === "string")
    b.input = [{ type: "message", role: "user", content: [{ type: "input_text", text: b.input }] }];
  if (!Array.isArray(b.input)) b.input = [];
  b.input = b.input.filter((item) => item?.type !== "item_reference").map((item) => {
    if (!item || typeof item !== "object") return item;
    const copy = { ...item };
    delete copy.id;
    if (["message", "reasoning"].includes(copy.type)) delete copy.status;
    if (copy.role === "system") copy.role = "developer";
    return copy;
  });
  const own = typeof b.instructions === "string" ? b.instructions.trim() : "";
  const standard = modelPrompts.get(b.model);
  if (standard && own && standard !== own) {
    b.input.unshift({
      type: "message", role: "developer",
      content: [{ type: "input_text", text: own }],
    });
    b.instructions = standard;
  } else if (standard) b.instructions = standard;
  b.store = false;
  b.stream = true;
  b.tool_choice = "auto";
  if (b.parallel_tool_calls === undefined) b.parallel_tool_calls = true;
  if (!b.text) b.text = { verbosity: "medium" };
  if (b.reasoning?.effort === "ultra") b.reasoning.effort = "max";
  if (b.reasoning?.effort !== "none") {
    if (b.reasoning && !b.reasoning.summary) b.reasoning.summary = "auto";
    if (!Array.isArray(b.include)) b.include = [];
    if (!b.include.includes("reasoning.encrypted_content"))
      b.include.push("reasoning.encrypted_content");
  }
  return JSON.stringify(b);
}

/**
 * Renew an account's access token.
 *
 * Order matters: try the stored refresh token first, and only fall back to the
 * password + TOTP login when there is no refresh token or upstream has revoked
 * it. The password path is what costs an MFA round trip, and for accounts whose
 * 2FA was changed by a third party it fails outright (`mfa_verify_failed_403`),
 * so it must stay the last resort rather than the default.
 */
export async function renewAccount(account, {
  authenticate = loginHTTPAccount, verify = verifyAccessToken, save = upsertPool, proxy = "",
  refresh = refreshAccessToken,
} = {}) {
  const prior = pendingAuth.get(account.email);
  if (prior) return prior;
  // Serialize renewals: both paths touch the same per-account credentials and a
  // surge of parallel refreshes would race on the vault file.
  const task = authQueue.then(async () => {
    const refreshed = await tryRefresh(account, { refresh, proxy });
    if (refreshed) {
      const record = {
        ...account,
        accessToken: refreshed.access,
        refreshToken: refreshed.refresh,
        ...(refreshed.fromRefresh ? { refreshedAt: new Date().toISOString() } : {}),
      };
      await save(record);
      return record;
    }
    // No refresh token, or upstream rejected it: the password login is the only
    // way left. This is the path that can hit MFA.
    const { tokens } = await authenticate(account, proxy ? { proxy } : undefined);
    const verified = await verify(tokens.access, { expectedEmail: account.email });
    if (!verified.accepted)
      throw new Error("HTTP 登录返回的 Platform Token 不能用于当前 Magpie 模型接口");
    const record = {
      ...account,
      accessToken: tokens.access,
      // Keep the refresh token the password login handed back; without it the
      // next expiry would need MFA again.
      ...(tokens.refresh ? { refreshToken: tokens.refresh } : {}),
      refreshedAt: new Date().toISOString(),
    };
    await save(record);
    return record;
  });
  authQueue = task.catch(() => {});
  pendingAuth.set(account.email, task);
  try { return await task; }
  finally { pendingAuth.delete(account.email); }
}

/**
 * Best-effort silent refresh. Returns null when there is nothing to try, so the
 * caller can fall through to the password login.
 *
 * Note what is deliberately NOT done here: a refreshed Platform token is not run
 * through `verifyAccessToken`. That verifier asks the Codex `/models` endpoint,
 * and a Platform (Web-only) token legitimately fails it — yet the pool uses
 * exactly those tokens to answer chat through the Web conversation API. Treating
 * that rejection as "unusable" sent every refresh straight into the password +
 * MFA path, which is the very thing this function exists to avoid. The token is
 * validated by its own claims instead, and a genuinely dead one still falls
 * through to the login because upstream refuses to refresh it at all.
 */
async function tryRefresh(account, { refresh, proxy }) {
  if (!account?.refreshToken || typeof refresh !== "function") return null;
  let tokens;
  try {
    tokens = await refresh({
      refreshToken: account.refreshToken,
      accessToken: account.accessToken,
      proxy,
    });
  } catch {
    // A permanent rejection (invalid_grant / session terminated) is a signal to
    // re-login, not an error to surface: returning null does exactly that.
    return null;
  }
  if (!tokens?.access) return null;
  // Local claim check only: unexpired and belonging to the same account.
  if (accessTokenState(tokens.access).state !== "unexpired_unverified") return null;
  const claimed = String(accessClaims(tokens.access).email || "").trim().toLowerCase();
  if (claimed && account.email && claimed !== String(account.email).trim().toLowerCase()) return null;
  return { access: tokens.access, refresh: tokens.refresh || account.refreshToken, fromRefresh: true };
}

async function candidate(account, { reauthenticate = renewAccount } = {}) {
  if (accessTokenState(account.accessToken).state === "unexpired_unverified")
    return account;
  return reauthenticate(account);
}

function orderAccountsForSlot(accounts, preferredSlot = "", rotate = false, options = {}) {
  if (!Array.isArray(accounts) || !accounts.length) return [];
  const { respectPreferredSlot = true, cursor = null } = options;
  // A shared cursor would let one image request shift the chat queue (and the
  // other way round), so callers pass the cursor they own.
  const takeCursor = () => {
    if (!cursor) return nextIndexImage++ % 1_000_000;
    const value = cursor.next++ % 1_000_000;
    return value;
  };
  if (respectPreferredSlot && typeof preferredSlot === "string" && preferredSlot) {
    const hit = accounts.findIndex((a) => typeof a?.email === "string" && accountSlotTag(a.email) === preferredSlot);
    if (hit >= 0) {
      const primary = accounts[hit];
      const others = accounts.filter((_, i) => i !== hit);
      // `> 0`, not `> 1`: with exactly two accounts the tail used to be left
      // untouched AND the cursor never advanced, which desynchronised the
      // shared cursor from every other caller.
      if (rotate && others.length > 0) {
        const start = takeCursor() % others.length;
        return [primary, ...others.slice(start), ...others.slice(0, start)];
      }
      return [primary, ...others];
    }
  }
  if (!rotate) return accounts.slice();
  const start = takeCursor() % accounts.length;
  return [...accounts.slice(start), ...accounts.slice(0, start)];
}

/**
 * Reorder the pool according to the configured IMAGE rotation strategy.
 *
 * This is image-generation only: `/responses` (chat) never calls it and never
 * reads `pool-settings.json`'s `rotation` block. Chat has its own ordering in
 * `orderTextAccounts`, because chat does not consume image quota and therefore
 * must not be parked by `imageQuota` reaching 0.
 *
 * `preferred`  the Magpie-selected account leads (when allowed), the rest rotate.
 * `roundRobin` ignores the Magpie pin and rotates the whole pool every call.
 * `quotaFirst` accounts with the most remaining quota go first.
 *
 * Rate-limited accounts are always pushed to the back, in every strategy, so a
 * dead account can never lead the queue again.
 */
export function rotateAccountsForTest(accounts, stats, options = {}) {
  return applyRotationStrategy(accounts, stats, options);
}

function applyRotationStrategy(accounts, stats, options = {}) {
  const {
    strategy = "preferred",
    skipRateLimited = true,
    preferredSlot = "",
    respectPreferredSlot = true,
  } = options;
  if (!Array.isArray(accounts) || accounts.length < 2) return accounts.slice();

  const quotaOf = (account) => {
    const tag = typeof account?.email === "string" ? accountSlotTag(account.email) : "";
    const entry = tag ? stats?.accounts?.[tag] : null;
    const quota = entry?.imageQuota;
    // Unknown quota sorts after any known-positive value but before zero, so a
    // never-checked account does not outrank a confirmed-healthy one.
    return typeof quota === "number" && Number.isFinite(quota) ? quota : -1;
  };
  const isLimited = (account) =>
    Boolean(stats) && typeof account?.email === "string" && isAccountRateLimited(account.email, stats);
  const findPreferred = () => (respectPreferredSlot && preferredSlot
    ? accounts.find((a) => typeof a?.email === "string" && accountSlotTag(a.email) === preferredSlot) || null
    : null);

  let ordered;
  if (strategy === "roundRobin") {
    // Pure rotation: the Magpie pin is deliberately ignored, otherwise the
    // account selected in Magpie would lead every single request.
    ordered = orderAccountsForSlot(accounts, "", true, { cursor: imageCursor });
  } else if (strategy === "quotaFirst") {
    ordered = [...accounts].sort((a, b) => quotaOf(b) - quotaOf(a));
    const preferred = findPreferred();
    if (preferred && !isLimited(preferred)) {
      ordered = [preferred, ...ordered.filter((a) => a !== preferred)];
    }
  } else {
    // "preferred": the Magpie-selected account leads, the tail rotates.
    ordered = orderAccountsForSlot(accounts, preferredSlot, true, {
      respectPreferredSlot,
      cursor: imageCursor,
    });
  }

  if (!skipRateLimited || !stats) return ordered;
  const available = [];
  const parked = [];
  for (const account of ordered) (isLimited(account) ? parked : available).push(account);
  return [...available, ...parked];
}

/**
 * The chat (`/responses`) queue. Kept separate from `applyRotationStrategy` on
 * purpose:
 *
 * - it never reads pool-stats, because a chat turn does not consume image quota
 *   and parking a perfectly chattable account on `imageQuota === 0` is wrong;
 * - it honours the owner's chat pins;
 * - it prefers Codex-capable tokens, which can use tools and a 200k window,
 *   over Platform/Web tokens that are limited to the Web conversation API.
 */
export function orderTextAccountsForTest(accounts, options = {}) {
  return orderTextAccounts(accounts, options);
}

function orderTextAccounts(accounts, options = {}) {
  const {
    pinnedSlots = [],
    fallbackToOthers = true,
    preferCodex = true,
  } = options;
  const list = Array.isArray(accounts) ? accounts : [];
  if (!list.length) return [];

  const pins = Array.isArray(pinnedSlots)
    ? pinnedSlots.filter((slot) => typeof slot === "string" && POOL_SLOT_TAG_RE.test(slot))
    : [];
  const pinned = [];
  if (pins.length) {
    for (const pin of pins) {
      const hit = list.find((a) => typeof a?.email === "string" && accountSlotTag(a.email) === pin);
      if (hit && !pinned.includes(hit)) pinned.push(hit);
    }
  }

  // A pin that no longer resolves (account deleted, or the address changed and
  // therefore the slot hash changed) degrades to the normal queue instead of
  // failing the request.
  if (pinned.length && !fallbackToOthers) {
    return preferCodex
      ? [...pinned.filter((a) => !isWebOnlyToken(a.accessToken)), ...pinned.filter((a) => isWebOnlyToken(a.accessToken))]
      : pinned;
  }

  const rest = list.filter((a) => !pinned.includes(a));
  const ordered = [...pinned, ...rest];
  if (!preferCodex) return ordered;
  // Stable partition: Codex-capable tokens keep their relative order, then the
  // Platform/Web tokens keep theirs. Pins are not re-ordered by this.
  const codex = ordered.filter((a) => !isWebOnlyToken(a?.accessToken));
  const web = ordered.filter((a) => isWebOnlyToken(a?.accessToken));
  const pinnedSet = new Set(pinned);
  const head = ordered.filter((a) => pinnedSet.has(a));
  const tail = [...codex.filter((a) => !pinnedSet.has(a)), ...web.filter((a) => !pinnedSet.has(a))];
  return [...head, ...tail];
}

function mergeDiscoveredModels(models, token) {
  return {
    ...(isWebOnlyToken(token) ? buildWebTextModelCatalog(CODEX_BASE) : {}),
    ...(models || {}),
    ...buildImageModelCatalog(CODEX_BASE),
  };
}

export async function discoverPoolModels({
  read = listPool, fetcher = fetch, reauthenticate = renewAccount, preferredSlot = "",
} = {}) {
  const accounts = orderAccountsForSlot(await read(), preferredSlot, false);
  if (!accounts.length) return {};
  let fallbackWebOnly = false;
  for (const account of accounts) {
    if (accessTokenState(account.accessToken).state !== "unexpired_unverified")
      continue;
    const probe = await verifyAccessToken(account.accessToken, { fetcher });
    if (probe.accepted) return mergeDiscoveredModels(probe.models, account.accessToken);
    if (isWebOnlyToken(account.accessToken) && probe.status !== 401) {
      fallbackWebOnly = true;
    }
  }
  for (const account of accounts) {
    try {
      if (reauthenticate === renewAccount) {
        let models = null;
        let acceptedToken = "";
        await renewAccount(account, {
          verify: async (token, opts) => {
            const res = await verifyAccessToken(token, { ...opts, fetcher });
            if (res.accepted) {
              models = res.models;
              acceptedToken = token;
            }
            return res;
          },
        });
        if (models) return mergeDiscoveredModels(models, acceptedToken);
      } else {
        const renewed = await reauthenticate(account);
        if (renewed?.accessToken) {
          const probe = await verifyAccessToken(renewed.accessToken, { fetcher });
          if (probe.accepted) return mergeDiscoveredModels(probe.models, renewed.accessToken);
          if (isWebOnlyToken(renewed.accessToken) && probe.status !== 401) {
            fallbackWebOnly = true;
          }
        }
      }
    } catch {
      // Try the next pooled account before giving up on discovery.
    }
  }
  if (fallbackWebOnly) {
    return { ...buildWebTextModelCatalog(CODEX_BASE), ...buildImageModelCatalog(CODEX_BASE) };
  }
  return {};
}

function friendlyRefreshReason(err) {
  const message = String(err?.message || "");
  const known = /DSH HTTP|Platform Token|没有返回可用|未找到可用 Python|HTTP 登录|认证后端|不能用于当前 Magpie/.test(message);
  return known ? sanitizeStatsMessage(message, 180) :
    "检测或刷新授权失败；请检查账号、TOTP、网络或代理";
}

function friendlyQuotaError(res) {
  const status = Number(res?.http_status || 502);
  const code = String(res?.error_code || "");
  if (status === 401 || code === "unauthorized") {
    return "网页鉴权 401（Token 无 chatgpt.com 网页权限或已失效）";
  }
  if (status === 403 || code === "forbidden") {
    return "Cloudflare / 网页端拒绝访问 (403)，请尝试配置或更换代理";
  }
  if (status === 504 || code === "worker_timeout" || code === "timeout") {
    return "查询生图额度超时，请检查网络或 HTTP(S) 代理";
  }
  if (code === "dependencies_missing" || code === "worker_start_failed") {
    return "Python 生图 Worker 环境不可用";
  }
  return sanitizeStatsMessage(res?.error) || "查询生图额度失败，请检查网络或代理";
}

export async function probeAccountImageQuota(account, {
  proxy = "",
  timezoneOffsetMin = -480,
  runWorker,
  reauthenticate = renewAccount,
  statsFile,
  statsStore,
  signal,
} = {}) {
  const targetStats = {
    ...(statsFile !== undefined ? { statsFile } : {}),
    ...(statsStore !== undefined ? { statsStore } : {}),
  };
  if (!account || typeof account.email !== "string" || !account.email.includes("@")) {
    return {
      ok: false,
      imageQuota: null,
      restoreAt: null,
      hasImageLimit: null,
      planType: null,
      rateLimited: false,
      error: "账号记录无效",
      httpStatus: 400,
      errorCode: "invalid_account",
      renewed: false,
      account,
    };
  }

  let current = account;
  let renewed = false;
  if (accessTokenState(current?.accessToken).state !== "unexpired_unverified") {
    if (typeof reauthenticate === "function") {
      try {
        current = await reauthenticate(current, { proxy });
        renewed = true;
      } catch (err) {
        const msg = friendlyRefreshReason(err);
        await recordQuotaCheck({ email: account.email, error: msg }, targetStats);
        return {
          ok: false,
          imageQuota: null,
          restoreAt: null,
          hasImageLimit: null,
          planType: null,
          rateLimited: false,
          error: msg,
          httpStatus: 401,
          errorCode: "unauthorized",
          renewed: false,
          account,
        };
      }
    } else {
      const msg = "Token 已过期或缺失，需要重新授权";
      await recordQuotaCheck({ email: account.email, error: msg }, targetStats);
      return {
        ok: false,
        imageQuota: null,
        restoreAt: null,
        hasImageLimit: null,
        planType: null,
        rateLimited: false,
        error: msg,
        httpStatus: 401,
        errorCode: "unauthorized",
        renewed: false,
        account,
      };
    }
  }

  let res = await checkWebImageQuota({
    accessToken: current.accessToken,
    proxy,
    timezoneOffsetMin,
    signal,
    ...(runWorker ? { runWorker } : {}),
  });

  if (res?.ok !== true && Number(res?.http_status) === 401 && typeof reauthenticate === "function") {
    try {
      const updated = await reauthenticate(current, { proxy });
      if (updated?.accessToken) {
        current = updated;
        renewed = true;
        res = await checkWebImageQuota({
          accessToken: current.accessToken,
          proxy,
          timezoneOffsetMin,
          signal,
          ...(runWorker ? { runWorker } : {}),
        });
      }
    } catch (err) {
      const msg = friendlyRefreshReason(err);
      await recordQuotaCheck({ email: account.email, error: msg }, targetStats);
      return {
        ok: false,
        imageQuota: null,
        restoreAt: null,
        hasImageLimit: null,
        planType: null,
        rateLimited: false,
        error: msg,
        httpStatus: 401,
        errorCode: "unauthorized",
        renewed,
        account: current,
      };
    }
  }

  if (res?.ok === true) {
    const imageQuota = Math.max(0, Math.trunc(Number(res.quota ?? 0) || 0));
    const restoreAt = res.restore_at || null;
    const hasImageLimit = typeof res.has_image_limit === "boolean" ? res.has_image_limit : null;
    const planType = res.plan_type || null;
    await recordQuotaCheck({
      email: account.email,
      quota: imageQuota,
      restoreAt,
      hasImageLimit,
      planType,
    }, targetStats);
    return {
      ok: true,
      imageQuota,
      restoreAt,
      hasImageLimit,
      planType,
      rateLimited: imageQuota === 0,
      error: null,
      httpStatus: 200,
      errorCode: "",
      renewed,
      account: current,
    };
  }

  if (Number(res?.http_status) === 429 || res?.error_code === "rate_limited") {
    const updatedStats = await recordQuotaCheck({
      email: account.email,
      rateLimited: true,
      retryAfter: res?.retry_after ?? null,
      restoreAt: res?.restore_at ?? null,
    }, targetStats);
    const slotRec = updatedStats?.accounts?.[accountSlotTag(account.email)];
    return {
      ok: true,
      imageQuota: 0,
      restoreAt: slotRec?.limitedUntil || slotRec?.restoreAt || res?.restore_at || null,
      hasImageLimit: true,
      planType: slotRec?.planType || null,
      rateLimited: true,
      error: null,
      httpStatus: 429,
      errorCode: "rate_limited",
      renewed,
      account: current,
    };
  }

  const errMsg = friendlyQuotaError(res);
  await recordQuotaCheck({ email: account.email, error: errMsg }, targetStats);
  return {
    ok: false,
    imageQuota: null,
    restoreAt: null,
    hasImageLimit: null,
    planType: null,
    rateLimited: false,
    error: errMsg,
    httpStatus: Number(res?.http_status || 502),
    errorCode: String(res?.error_code || "quota_check_failed"),
    renewed,
    account: current,
  };
}

export async function refreshPoolAccount(account, {
  fetcher = fetch, verify = verifyAccessToken, reauthenticate = renewAccount,
  proxy = "", forceRenew = false,
  includeQuota = false, quotaOnly = false, timezoneOffsetMin = -480,
  runWorker, statsFile, statsStore, signal,
} = {}) {
  if (!account || typeof account.email !== "string")
    return { ok: false, status: "failed", renewed: false, reason: "账号记录无效" };

  if (!includeQuota && !quotaOnly) {
    try {
      if (!forceRenew && accessTokenState(account.accessToken).state === "unexpired_unverified") {
        const probe = await verify(account.accessToken, { fetcher, expectedEmail: account.email });
        if (probe.accepted) {
          return {
            ok: true,
            status: "valid",
            renewed: false,
            tokenState: "unexpired_unverified",
            modelCount: Object.keys(probe.models || {}).length,
          };
        }
      }
      const updated = await reauthenticate(account, { proxy });
      return {
        ok: true,
        status: "renewed",
        renewed: true,
        tokenState: accessTokenState(updated?.accessToken || "").state,
      };
    } catch (err) {
      return { ok: false, status: "failed", renewed: false, reason: friendlyRefreshReason(err) };
    }
  }

  const resolvedStats = (statsFile !== undefined || statsStore !== undefined)
    ? {
        ...(statsFile !== undefined ? { statsFile } : {}),
        ...(statsStore !== undefined ? { statsStore } : {}),
      }
    : (verify === verifyAccessToken && reauthenticate === renewAccount
      ? { statsFile: defaultStatsFile() }
      : { statsFile: null });

  if (quotaOnly) {
    let targetAccount = account;
    let forcedRenew = false;
    try {
      if (forceRenew && typeof reauthenticate === "function") {
        targetAccount = await reauthenticate(account, { proxy });
        forcedRenew = true;
      }
      const quotaProbe = await probeAccountImageQuota(targetAccount, {
        proxy,
        timezoneOffsetMin,
        runWorker,
        reauthenticate,
        ...resolvedStats,
        signal,
      });
      const wasRenewed = forcedRenew || quotaProbe.renewed;
      const tokenState = accessTokenState(quotaProbe.account?.accessToken || targetAccount?.accessToken || "").state;
      if (quotaProbe.ok) {
        return {
          ok: true,
          status: wasRenewed ? "renewed" : "valid",
          renewed: wasRenewed,
          tokenState,
          quotaOk: true,
          imageQuota: quotaProbe.imageQuota,
          quotaResetAt: quotaProbe.restoreAt,
          hasImageLimit: quotaProbe.hasImageLimit,
          planType: quotaProbe.planType,
          quotaError: null,
        };
      }
      return {
        ok: false,
        status: "failed",
        renewed: wasRenewed,
        tokenState,
        reason: quotaProbe.error || "生图额度查询失败",
        quotaOk: false,
        imageQuota: null,
        quotaResetAt: null,
        hasImageLimit: null,
        planType: null,
        quotaError: quotaProbe.error || "生图额度查询失败",
      };
    } catch (err) {
      return {
        ok: false,
        status: "failed",
        renewed: false,
        reason: friendlyRefreshReason(err),
        quotaOk: false,
        quotaError: friendlyRefreshReason(err),
      };
    }
  }

  let baseResult;
  let currentAccount = account;
  try {
    let acceptedLive = false;
    if (!forceRenew && accessTokenState(account.accessToken).state === "unexpired_unverified") {
      const probe = await verify(account.accessToken, { fetcher, expectedEmail: account.email });
      if (probe.accepted) {
        acceptedLive = true;
        baseResult = {
          ok: true,
          status: "valid",
          renewed: false,
          tokenState: "unexpired_unverified",
          modelCount: Object.keys(probe.models || {}).length,
        };
      }
    }
    if (!acceptedLive) {
      currentAccount = await reauthenticate(account, { proxy });
      baseResult = {
        ok: true,
        status: "renewed",
        renewed: true,
        tokenState: accessTokenState(currentAccount?.accessToken || "").state,
      };
    }
  } catch (err) {
    return { ok: false, status: "failed", renewed: false, reason: friendlyRefreshReason(err) };
  }

  const quotaProbe = await probeAccountImageQuota(currentAccount, {
    proxy,
    timezoneOffsetMin,
    runWorker,
    reauthenticate,
    ...resolvedStats,
    signal,
  });
  return {
    ...baseResult,
    renewed: Boolean(baseResult.renewed || quotaProbe.renewed),
    status: quotaProbe.renewed ? "renewed" : baseResult.status,
    tokenState: accessTokenState(quotaProbe.account?.accessToken || currentAccount?.accessToken || "").state,
    quotaOk: quotaProbe.ok,
    imageQuota: quotaProbe.imageQuota,
    quotaResetAt: quotaProbe.restoreAt,
    hasImageLimit: quotaProbe.hasImageLimit,
    planType: quotaProbe.planType,
    quotaError: quotaProbe.error || null,
  };
}

function jsonResponse(payload, status = 200, extraHeaders) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...(extraHeaders || {}) },
  });
}

function handleChatProbe(rawBody) {
  let model = "";
  try {
    const text = rawBody instanceof Uint8Array ? Buffer.from(rawBody).toString("utf8") :
      rawBody instanceof ArrayBuffer ? Buffer.from(rawBody).toString("utf8") :
      String(rawBody || "");
    const parsed = text ? JSON.parse(text) : {};
    model = String(parsed?.model || "").trim();
  } catch {}
  if (isImageModelId(model)) {
    return jsonResponse({
      error: {
        message: "This image model does not support /v1/chat/completions; use /v1/images/generations or /v1/images/edits instead.",
        type: "invalid_request_error",
      },
    }, 400);
  }
  return jsonResponse({
    error: {
      message: "Codex models on this provider require /v1/responses instead of /v1/chat/completions.",
      type: "invalid_request_error",
    },
  }, 400);
}

export async function poolFetch(input, init, {
  read = listPool, fetcher = fetch, reauthenticate = renewAccount, preferredSlot = "",
  runWorker, webTextRunner, proxy = "", statsFile, statsStore,
  /**
   * Settings source. Defaults to the owner's real `pool-settings.json`; tests
   * inject their own so a developer's local rotation strategy can never decide
   * what a unit test asserts.
   */
  settingsReader = readSettings,
} = {}) {
  let dest;
  try { dest = new URL(String(input)); }
  catch { throw new Error("Invalid Magpie request URL"); }
  if (dest.origin !== "https://chatgpt.com" || dest.username || dest.password || dest.hash)
    throw new Error("GPTFree plugin only forwards Codex /responses and /images endpoints");

  if (dest.pathname === "/backend-api/codex/chat/completions") {
    return handleChatProbe(init?.body);
  }

  if (dest.pathname === "/backend-api/codex/images/generations" ||
      dest.pathname === "/backend-api/codex/images/edits") {
    let parsedReq;
    try {
      parsedReq = await parseImageRequest(dest.pathname, init?.body, init?.headers);
    } catch (err) {
      if (err instanceof ImageHttpError) {
        return jsonResponse({
          error: {
            message: err.message,
            type: "invalid_request_error",
            ...(err.code ? { code: err.code } : {}),
          },
        }, err.status);
      }
      return jsonResponse({ error: { message: "Invalid image request", type: "invalid_request_error" } }, 400);
    }

    const accounts = await read();
    if (!accounts.length) {
      return jsonResponse({ error: { message: "GPTFree pool is empty; import accounts first" } }, 503);
    }

    const resolvedStats = (statsFile !== undefined || statsStore !== undefined)
      ? {
          ...(statsFile !== undefined ? { statsFile } : {}),
          ...(statsStore !== undefined ? { statsStore } : {}),
        }
      : (read === listPool ? { statsFile: defaultStatsFile() } : { statsFile: null });

    const stats = await readPoolStats(resolvedStats).catch(() => null);
    const rotation = await resolveRotationSettings(settingsReader);
    const ordered = applyRotationStrategy(accounts, stats, {
      ...rotation,
      preferredSlot,
    });
    const rateLimitedAccounts = stats
      ? ordered.filter((acc) => isAccountRateLimited(acc.email, stats))
      : [];

    // Pass the known quota down so the generator can skip an account that is
    // already empty. A zero-quota account does not error: it accepts the
    // request and never answers, so the worker polls to its ~150 s cap. Skipping
    // it up front is the difference between ~28 s and ~166 s for the caller.
    const accountsWithQuota = ordered.map((acc) => {
      const tag = typeof acc?.email === "string" ? accountSlotTag(acc.email) : "";
      const entry = tag ? stats?.accounts?.[tag] : null;
      const quota = entry?.imageQuota;
      const exhausted = Boolean(entry) && isAccountRateLimited(acc.email, stats);
      return {
        ...acc,
        ...(typeof quota === "number" ? { imageQuota: exhausted ? 0 : quota } : {}),
      };
    });

    try {
      const result = await executeWebImageGeneration({
        accounts: accountsWithQuota,
        request: parsedReq,
        signal: init?.signal,
        reauthenticate,
        accountConcurrency: Number(rotation.accountConcurrency) || 1,
        ...(runWorker ? { runWorker } : {}),
        proxy,
        onAccountResult: async (evt) => {
          // One structured line per account attempt, so a future "which account
          // and why" question is answerable from the plugin's own log instead
          // of being reverse-engineered from Magpie's usage ledger.
          await logPoolEvent({
            event: "image_call",
            slot: accountSlotTag(evt.account?.email || ""),
            ok: evt.success === true,
            status: evt.httpStatus ?? null,
            code: evt.errorCode || "",
            rateLimited: evt.rateLimited === true,
            retryAfter: evt.retryAfter ?? null,
            pooled: rateLimitedAccounts.length,
            tried: ordered.length - rateLimitedAccounts.length,
            // A local failure (worker would not start, IPC broke) has no account
            // to blame; recording it would mark a healthy slot as failing.
            ...(evt.localFailure === true ? { local: true } : {}),
          });
          // Do not touch an account's counters for our own malfunction.
          if (evt.localFailure === true || !evt.account) return;
          if (!resolvedStats.statsStore && !resolvedStats.statsFile) return;
          return recordImageCall({
            email: evt.account?.email,
            success: evt.success === true,
            count: evt.count || 1,
            rateLimited: evt.rateLimited === true,
            retryAfter: evt.retryAfter ?? null,
            error: evt.errorCode || "",
          }, resolvedStats);
        },
      });
      return jsonResponse(result, 200);
    } catch (err) {
      if (err?.name === "AbortError") throw err;
      if (err instanceof ImageHttpError) {
        return jsonResponse({
          error: {
            message: err.message,
            type: err.status === 400 ? "invalid_request_error"
              : (err.status === 429 ? "rate_limit_error" : "server_error"),
            ...(err.code ? { code: err.code } : {}),
          },
        }, err.status, err.retryAfter ? { "retry-after": String(err.retryAfter) } : undefined);
      }
      return jsonResponse({ error: { message: "Image generation failed", type: "server_error" } }, 503);
    }
  }

  if (dest.pathname !== "/backend-api/codex/responses")
    throw new Error("GPTFree plugin only forwards Codex /responses and /images endpoints");
  let rawParsed;
  try {
    rawParsed = JSON.parse(String(init?.body || "{}"));
    if (!rawParsed || typeof rawParsed !== "object" || Array.isArray(rawParsed)) {
      throw new Error("invalid body");
    }
  } catch {
    return new Response('{"error":{"message":"Invalid Responses request"}}', {
      status: 400, headers: { "content-type": "application/json" },
    });
  }
  const accounts = await read();
  if (!accounts.length) return new Response('{"error":{"message":"GPTFree pool is empty; import accounts first"}}', {
    status: 503, headers: { "content-type": "application/json" },
  });
  // Chat ordering is its own thing: it reads the `text` settings block (pins,
  // Codex preference) and never the image `rotation` block or image quota.
  const settings = await resolveSettings(settingsReader).catch(() => null);
  const textSettings = settings?.text || {};
  const chatBase = orderAccountsForSlot(accounts, preferredSlot, true, { cursor: textCursor });
  const ordered = orderTextAccounts(chatBase, textSettings);
  const pinnedSet = new Set(
    (Array.isArray(textSettings.pinnedSlots) ? textSettings.pinnedSlots : [])
      .filter((slot) => POOL_SLOT_TAG_RE.test(String(slot || "")))
      .map((slot) => String(slot)),
  );
  const isPinned = (account) =>
    pinnedSet.size > 0 && typeof account?.email === "string" && pinnedSet.has(accountSlotTag(account.email));

  const reportTextResult = (evt) => logPoolEvent({
    event: "text_call",
    slot: typeof evt?.account?.email === "string" ? accountSlotTag(evt.account.email) : "",
    ok: evt?.success === true,
    status: evt?.httpStatus ?? null,
    code: evt?.errorCode || "",
    rateLimited: evt?.rateLimited === true,
    retryAfter: evt?.retryAfter ?? null,
    pinned: isPinned(evt?.account),
    tried: ordered.length,
  });

  // The pinned head decides which pipeline answers. A Web/Platform token can
  // only use the Web conversation API, so a Codex account sitting later in the
  // queue must not jump ahead of an explicit chat pin.
  const head = ordered[0];
  const pinnedHeadIsWeb = isPinned(head) && isWebOnlyToken(head?.accessToken);

  const webTextAccounts = ordered.filter((a) => isWebOnlyToken(a?.accessToken));
  const runWebText = (list) => executeWebTextGeneration(
    init?.body,
    list,
    {
      reauthenticate,
      signal: init?.signal,
      proxy,
      ...(typeof webTextRunner === "function" ? { worker: webTextRunner } : {}),
      onAccountResult: reportTextResult,
    },
  );

  // A pinned Web head wins over a Codex account further down the queue.
  if (pinnedHeadIsWeb) return runWebText(ordered);

  const codexAccounts = ordered.filter((a) => !isWebOnlyToken(a?.accessToken));
  if (!codexAccounts.length) return runWebText(ordered);

  let body;
  try { body = prepareCodexBody(init?.body); }
  catch { return new Response('{"error":{"message":"Invalid Responses request"}}', { status: 400, headers: { "content-type": "application/json" } }); }

  for (let idx = 0; idx < codexAccounts.length; idx++) {
    const original = codexAccounts[idx];
    let account;
    try { account = await candidate(original, { reauthenticate }); }
    catch {
      await reportTextResult({ account: original, success: false, httpStatus: 401, errorCode: "reauth_failed" });
      continue;
    }
    if (isWebOnlyToken(account.accessToken)) {
      return runWebText([account, ...codexAccounts.slice(idx + 1), ...webTextAccounts]);
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const headers = upstreamHeaders(account.accessToken, getAccountID(account.accessToken), true);
      const key = rawParsed?.prompt_cache_key;
      if (typeof key === "string" && key.length < 256) {
        headers.set("session-id", key);
        headers.set("thread-id", key);
      }
      let r;
      try {
        r = await fetcher(CODEX_BASE + "/responses", {
          method: "POST", body, headers, redirect: "error", signal: init?.signal,
        });
      } catch { break; }
      if (r.ok) {
        await reportTextResult({ account, success: true, httpStatus: 200 });
        return r;
      }
      if (r.status === 401 && attempt === 0) {
        try {
          account = await reauthenticate(account);
          if (isWebOnlyToken(account.accessToken)) {
            return runWebText([account, ...codexAccounts.slice(idx + 1), ...webTextAccounts]);
          }
          continue;
        }
        catch { break; }
      }
      await reportTextResult({
        account,
        success: false,
        httpStatus: r.status,
        errorCode: `http_${r.status}`,
        rateLimited: r.status === 429,
      });
      if (![401, 429, 500, 502, 503, 504].includes(r.status)) return r;
      break;
    }
  }
  if (webTextAccounts.length) return runWebText(webTextAccounts);
  return new Response('{"error":{"message":"所有 GPT号池 账号均不可用；请检查后台 HTTP 登录、目标模型授权及账号权限。"}}', {
    status: 503, headers: { "content-type": "application/json" },
  });
}

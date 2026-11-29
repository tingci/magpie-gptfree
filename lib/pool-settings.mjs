/**
 * Local non-secret settings for the GPT号池 pool.
 *
 * Stores the image rotation strategy, the chat (text) pinning policy and the
 * scheduled quota-check schedule in `poolDir()/pool-settings.json` (0600).
 * Nothing here is a credential: no email, password, TOTP seed, token or proxy
 * URL ever reaches this file — a chat pin is a slot hash, never an address.
 */
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { POOL_SLOT_TAG_RE } from "./pool-connection.mjs";
import { poolDir } from "./pool-vault.mjs";

const SETTINGS_FILE = "pool-settings.json";
const FORMAT_VERSION = 1;

/** Rotation strategies, in the order the GUI offers them. */
export const ROTATION_STRATEGIES = Object.freeze(["preferred", "roundRobin", "quotaFirst"]);

const MIN_SWEEP_MINUTES = 5;
const MAX_SWEEP_MINUTES = 24 * 60;

/** Cap on how many pinned chat slots may be configured. */
export const MAX_TEXT_PINNED_SLOTS = 12;

export function createDefaultSettings() {
  return {
    version: FORMAT_VERSION,
    rotation: {
      // --- IMAGE GENERATION ONLY (`/images/*`). Chat never reads this block. ---
      // "preferred" keeps the Magpie-selected account first, the rest follow.
      // "roundRobin" ignores the Magpie pin and rotates the whole pool.
      // "quotaFirst" prefers accounts with the most remaining image quota.
      strategy: "preferred",
      // Skip accounts whose quota is 0 or whose cool-down is still running.
      // This is what stops a dead account from leading every request.
      skipRateLimited: true,
      // Honour Magpie's per-account "preferred" pin (only `preferred` uses it).
      respectPreferredSlot: true,
      // How many images one account may generate at the same time. Free
      // accounts answer a second parallel request with a rate limit, so 1 is
      // the safe default; raise it only for paid accounts.
      accountConcurrency: 1,
    },
    text: {
      // --- CHAT ONLY (`/responses`). Image generation never reads this block. ---
      // Slot hashes the owner pinned for chat. Empty = no pin: chat follows
      // Magpie's selected account, then rotates. Stored as "s<10 hex>".
      pinnedSlots: [],
      // Pinned accounts first, then every other account, so a dead pin does not
      // take chat down with it. Off = only the pinned accounts are ever tried.
      fallbackToOthers: true,
      // Try Codex-capable tokens before Web/Platform tokens. A Codex token can
      // use tools and a 200k window; a Platform token is limited to the Web
      // conversation API (no tools, 128k).
      preferCodex: true,
    },
    sweep: {
      // Background re-check of each account's remaining image quota.
      enabled: true,
      // 0 means "only when the plugin host starts".
      intervalMinutes: 30,
      // Accounts checked this recently are left alone by a sweep.
      staleAfterMinutes: 120,
      // Do not sweep while an import/edit batch is running.
      pauseDuringImport: true,
    },
  };
}

export function defaultSettingsFile() {
  return join(poolDir(), SETTINGS_FILE);
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const t = Math.trunc(n);
  if (t < min) return min;
  if (t > max) return max;
  return t;
}

function cleanStrategy(value, fallback) {
  const raw = typeof value === "string" ? value.trim() : "";
  return ROTATION_STRATEGIES.includes(raw) ? raw : fallback;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** A settings-safe slot tag, or "" when the value is not one. */
export function cleanSlotTag(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  return POOL_SLOT_TAG_RE.test(raw) ? raw : "";
}

/**
 * Coerce the pinned-chat list: only valid slot tags, de-duplicated, capped, and
 * order preserved (the GUI shows them in the owner's order).
 */
function cleanPinnedSlots(value) {
  const source = Array.isArray(value) ? value : (typeof value === "string" ? [value] : []);
  const out = [];
  for (const item of source) {
    const slot = cleanSlotTag(item);
    if (slot && !out.includes(slot)) out.push(slot);
    if (out.length >= MAX_TEXT_PINNED_SLOTS) break;
  }
  return out;
}

/** Coerce whatever is on disk into a valid settings object. Never throws. */
export function normalizeSettings(parsed) {
  const base = createDefaultSettings();
  if (!isPlainObject(parsed)) return base;

  const rotation = isPlainObject(parsed.rotation) ? parsed.rotation : {};
  const text = isPlainObject(parsed.text) ? parsed.text : {};
  const sweep = isPlainObject(parsed.sweep) ? parsed.sweep : {};

  base.rotation.strategy = cleanStrategy(rotation.strategy, base.rotation.strategy);
  base.rotation.skipRateLimited =
    typeof rotation.skipRateLimited === "boolean" ? rotation.skipRateLimited : base.rotation.skipRateLimited;
  base.rotation.respectPreferredSlot =
    typeof rotation.respectPreferredSlot === "boolean"
      ? rotation.respectPreferredSlot
      : base.rotation.respectPreferredSlot;
  base.rotation.accountConcurrency = clampInt(
    rotation.accountConcurrency, 1, 4, base.rotation.accountConcurrency);

  // `pinnedSlot` (singular) is accepted for forward/backward tolerance so an
  // older or hand-edited file still pins something instead of being dropped.
  base.text.pinnedSlots = cleanPinnedSlots(
    Array.isArray(text.pinnedSlots) ? text.pinnedSlots : text.pinnedSlot);
  base.text.fallbackToOthers =
    typeof text.fallbackToOthers === "boolean" ? text.fallbackToOthers : base.text.fallbackToOthers;
  base.text.preferCodex =
    typeof text.preferCodex === "boolean" ? text.preferCodex : base.text.preferCodex;

  base.sweep.enabled = typeof sweep.enabled === "boolean" ? sweep.enabled : base.sweep.enabled;
  base.sweep.intervalMinutes = clampInt(
    sweep.intervalMinutes, 0, MAX_SWEEP_MINUTES, base.sweep.intervalMinutes);
  base.sweep.staleAfterMinutes = clampInt(
    sweep.staleAfterMinutes, MIN_SWEEP_MINUTES, MAX_SWEEP_MINUTES, base.sweep.staleAfterMinutes);
  base.sweep.pauseDuringImport =
    typeof sweep.pauseDuringImport === "boolean" ? sweep.pauseDuringImport : base.sweep.pauseDuringImport;
  return base;
}

/**
 * Merge a partial update into current settings, re-normalizing so an invalid
 * value falls back instead of corrupting the file.
 */
export function mergeSettings(current, patch) {
  const base = normalizeSettings(current);
  if (!isPlainObject(patch)) return base;
  const section = (key) => (isPlainObject(patch[key]) ? patch[key] : {});
  const merged = {
    rotation: { ...base.rotation, ...section("rotation") },
    text: { ...base.text, ...section("text") },
    sweep: { ...base.sweep, ...section("sweep") },
  };
  return normalizeSettings(merged);
}

let pending = Promise.resolve();
function exclusive(work) {
  const run = pending.then(work, work);
  pending = run.catch(() => {});
  return run;
}

export async function readSettings({ file = undefined } = {}) {
  const target = file === false ? null : file !== undefined ? file : defaultSettingsFile();
  if (!target) return createDefaultSettings();
  return exclusive(async () => {
    try {
      const raw = await readFile(target, "utf8");
      return normalizeSettings(JSON.parse(raw));
    } catch {
      return createDefaultSettings();
    }
  });
}

export async function writeSettings(next, { file = undefined } = {}) {
  const target = file === false ? null : file !== undefined ? file : defaultSettingsFile();
  const normalized = normalizeSettings(next);
  if (!target) return normalized;
  return exclusive(async () => {
    const dir = dirname(target);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(normalized, null, 2), { mode: 0o600, flag: "wx" });
      await rename(tmp, target);
    } finally {
      await rm(tmp, { force: true }).catch(() => {});
    }
    return normalized;
  });
}

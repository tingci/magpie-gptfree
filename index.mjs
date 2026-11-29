/**
 * Standalone Magpie GUI and token-pool providers (GPT号池).
 * GUI entry runs in the plugin-host and serves its own sandboxed page.
 * Primary import & management live in the left-sidebar page (GPT号池).
 */
import { CODEX_BASE, discoverPoolModels, invalidateSettingsCache, poolFetch } from "./lib/codex-pool.mjs";
import { GUI_PORT, startGuiServer } from "./lib/gui-service.mjs";
import { createPoolConnector, POOL_MARKER, POOL_PROVIDER } from "./lib/pool-connection.mjs";
import { nativeImportMethod, webOAuthMethod } from "./lib/provider-native-signin.mjs";

let sharedClient = null;
let sharedConnector = null;
let sharedActiveKey = null;

function ensurePoolConnector(ctx) {
  if (typeof ctx?.magpie?.account === "function") {
    sharedActiveKey = () => String(ctx.magpie.account(POOL_PROVIDER) || "");
  }
  if (typeof ctx?.client?.auth?.set === "function" &&
      typeof ctx?.client?.auth?.remove === "function") {
    if (!sharedConnector || sharedClient !== ctx.client) {
      sharedClient = ctx.client;
      sharedConnector = createPoolConnector(ctx.client, {
        getActiveKey: () => (sharedActiveKey ? sharedActiveKey() : ""),
      });
    }
  }
  return sharedConnector;
}

function slotFromAuth(auth) {
  const slot = auth?.metadata?.poolSlot;
  return typeof slot === "string" && /^s[0-9a-f]{6,16}$/i.test(slot) ? slot : "";
}

export const GPTFreeGuiPlugin = async (ctx, options) => {
  const raw = options?.port ?? GUI_PORT;
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535)
    throw new Error("GPT号池 GUI: invalid service port");
  const connection = ensurePoolConnector(ctx) || createPoolConnector(ctx.client);
  try {
    await startGuiServer({
      port,
      onPoolChange: () => connection.sync(),
      invalidateSettingsCache,
    });
  } catch (error) {
    // The GUI port is normally held by the previous host, which is still
    // shutting down: a host restart overlaps the two for a moment. The
    // pool's provider side does not need the GUI service, so the plugin
    // keeps loading and its models hook stays registered. Letting this
    // throw failed the whole plugin load, which left the provider with no
    // endpoint at all ("GPT号池 has no endpoint configured") until the
    // port was freed by hand.
    const message = "GPT号池 GUI service could not start (" +
      String(error?.message || error) + "); the pool provider stays available, " +
      "the sidebar page is unavailable until the port is free";
    try {
      await ctx?.client?.app?.log?.({
        body: { service: "gptfree", level: "warn", message },
      });
    } catch {
      // A log that cannot be written must not stop the plugin from loading.
    }
  }
  // Restore Magpie's per-account local-pool slots automatically after
  // restarting. A corrupt vault must not make the GUI inaccessible.
  try {
    await connection.sync();
  } catch {
    await ctx.client.app.log({
      body: { service: "gptfree", level: "warn",
        message: "Could not restore local account-pool state; inspect GUI pool storage" },
    }).catch(() => {});
  }
  return {};
};

/**
 * Separate, multi-account access-token pool mode.
 * Every admitted vault account is synchronized to its own Magpie Providers
 * account row, allowing individual selection, preferred routing, and failover.
 */
export const GPTFreePoolPlugin = async (ctx = {}) => {
  const connector = ensurePoolConnector(ctx);
  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider[POOL_PROVIDER] ??= {
        name: "GPT号池",
        npm: "@ai-sdk/openai",
        api: CODEX_BASE,
        models: {},
      };
    },
    auth: {
      provider: POOL_PROVIDER,
      maxConcurrency: 2,
      // Two ways in, because they fail in different places:
      //
      // 1. webOAuthMethod — a real browser sign-in. This is the only path that
      //    works for accounts whose 2FA state was changed by a third party and
      //    now answer `mfa_verify_failed_403` to automated password+TOTP login.
      //    It also yields a Codex token (tools, larger context) rather than a
      //    Platform-only token.
      // 2. nativeImportMethod — the TXT batch import with password+TOTP, which
      //    stays the fastest way to fill a pool with many cheap accounts.
      //
      // Multi-account management stays enabled so every pooled account gets its
      // own toggleable row in Magpie Providers.
      methods: [
        webOAuthMethod({
          syncPool: () => sharedConnector?.sync(),
          claimSlotKey: (slot, key) => sharedConnector?.claimKey(slot, key),
          activeKey: () => (sharedActiveKey ? sharedActiveKey() : ""),
        }),
        nativeImportMethod({
          ...(connector ? { server: () => startGuiServer({ port: GUI_PORT, onPoolChange: () => sharedConnector?.sync() }) } : {}),
          syncPool: () => sharedConnector?.sync(),
          claimSlotKey: (slot, key) => sharedConnector?.claimKey(slot, key),
          activeKey: () => (sharedActiveKey ? sharedActiveKey() : ""),
        }),
      ],
      async loader(getAuth) {
        const auth = await getAuth();
        if (auth?.type !== "api") return {};
        const preferredSlot = slotFromAuth(auth);
        return {
          baseURL: CODEX_BASE,
          apiKey: POOL_MARKER,
          fetch: (input, init) => poolFetch(input, init, { preferredSlot }),
        };
      },
    },
    provider: {
      id: POOL_PROVIDER,
      async models(_provider, { auth } = {}) {
        if (auth?.type !== "api") return {};
        return discoverPoolModels({ preferredSlot: slotFromAuth(auth) });
      },
    },
  };
};

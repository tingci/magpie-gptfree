/**
 * Silent OAuth token renewal.
 *
 * Why this exists: renewing by re-running the password + TOTP login meant every
 * single expiry (or 401) went through MFA again. Accounts whose 2FA state was
 * touched by a third party answer that with `mfa_verify_failed_403`, so the
 * automated path turned a one-time admission into a per-expiry gamble. The
 * password login already hands back a refresh token; using it costs nothing and
 * keeps MFA to the single moment an account is first admitted.
 *
 * Two things were verified against the live service before writing this:
 *
 * 1. The refresh endpoint is `https://auth.openai.com/api/accounts/oauth/token`
 *    with a JSON body — the same endpoint and shape the code exchange uses. The
 *    standard `oauth/token` form post is not what this flow accepts.
 * 2. A plain Node `fetch` from this host is refused with
 *    `unsupported_country_region_territory` (403). The exchange only succeeds
 *    through the same proxy tunnel the login already uses, so the refresh is
 *    delegated to the Python worker rather than reimplemented here. Node cannot
 *    do this itself without adding a dependency, and this plugin has none.
 */
import { spawn } from "node:child_process";

import { workerPython } from "./dsh-http-auth.mjs";
import { sanitizeStatsMessage } from "./pool-stats.mjs";

const TOKEN_PATH = "https://auth.openai.com/api/accounts/oauth/token";
const AUTH0_CLIENT = "eyJuYW1lIjoiYXV0aC1zcGEtanMiLCJ2ZXJzaW9uIjoiMS4yMS4wIn0";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36";
const REFRESH_TIMEOUT_MS = 45 * 1000;

/** Refresh when less than this much life is left, so a busy day cannot lapse. */
export const REFRESH_AHEAD_SECONDS = 24 * 60 * 60;

const PLATFORM_CLIENT_ID = "app_2SKx67EdpoN0G6j64rFvigXD";

export function decodeTokenClaims(token) {
  try {
    const parts = String(token || "").split(".");
    if (parts.length !== 3 || !parts[1] || parts[1].length > 65536) return {};
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return {};
  }
}

/** Seconds of life left, or null when the token carries no readable `exp`. */
export function tokenSecondsLeft(token, nowMs = Date.now()) {
  const claims = decodeTokenClaims(token);
  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp)) return null;
  return Math.floor(claims.exp - nowMs / 1000);
}

/**
 * The client id must come from the token itself: Platform tokens use one OAuth
 * client and Codex tokens another, and refreshing with the wrong one fails.
 */
export function clientIdForToken(token) {
  const fromClaims = decodeTokenClaims(token).client_id;
  if (typeof fromClaims === "string" && /^app_[A-Za-z0-9]{8,64}$/.test(fromClaims)) return fromClaims;
  return PLATFORM_CLIENT_ID;
}

/** True when this account should be refreshed now rather than on failure. */
export function shouldRefreshAhead(account, nowMs = Date.now()) {
  if (!account?.refreshToken) return false;
  const left = tokenSecondsLeft(account.accessToken, nowMs);
  if (left === null) return false;
  return left < REFRESH_AHEAD_SECONDS;
}

export class RefreshError extends Error {
  constructor(message, { permanent = false, status = 0 } = {}) {
    super(message);
    this.name = "RefreshError";
    this.permanent = permanent;
    this.status = status;
  }
}

/**
 * Run the exchange inside the pooled Python environment, which is the only
 * place with `curl_cffi` and the proxy configuration that gets past the region
 * check. Input travels on stdin, never as an argv argument or log line.
 */
export function runRefreshWorker(payload, {
  python = workerPython,
  signal,
  timeout = REFRESH_TIMEOUT_MS,
} = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error("Aborted");
      err.name = "AbortError";
      reject(err);
      return;
    }
    python().then((command) => {
      const script = `
import sys, json
from curl_cffi import requests

def resolve_proxy(custom):
    # Same order as auth_worker.resolve_proxy: explicit, env, then a local probe.
    # The exchange is refused outright (403 unsupported_country_region_territory)
    # without a usable tunnel, so this must match the login path exactly.
    if custom and str(custom).strip():
        return str(custom).strip()
    import os
    for key in ("HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "all_proxy"):
        val = os.environ.get(key, "").strip()
        if val:
            return val
    import socket
    for port in (7890, 7897, 10809, 10808):
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.15):
                return f"http://127.0.0.1:{port}"
        except OSError:
            continue
    return ""

try:
    raw = sys.stdin.read(65536)
    data = json.loads(raw)
    rt = data.get("refresh_token") or ""
    client_id = data.get("client_id") or ""
    proxy = resolve_proxy(data.get("proxy") or "")
    if not rt or not client_id:
        print(json.dumps({"ok": False, "error": "missing_input"}))
        raise SystemExit(0)
    kwargs = {"impersonate": "chrome110", "verify": False}
    if proxy:
        kwargs["proxy"] = proxy
    s = requests.Session(**kwargs)
    r = s.post(${JSON.stringify(TOKEN_PATH)},
        headers={"accept": "*/*", "auth0-client": ${JSON.stringify(AUTH0_CLIENT)},
                 "content-type": "application/json", "origin": "https://platform.openai.com",
                 "referer": "https://platform.openai.com/", "user-agent": ${JSON.stringify(USER_AGENT)}},
        json={"client_id": client_id, "grant_type": "refresh_token", "refresh_token": rt},
        timeout=40)
    body = r.text[:4000]
    try:
        parsed = json.loads(body) if body else {}
    except Exception:
        parsed = {}
    if r.status_code != 200:
        err = parsed.get("error") if isinstance(parsed, dict) else None
        code = ""
        if isinstance(err, dict):
            code = str(err.get("code") or err.get("type") or "")
        elif isinstance(err, str):
            code = err
        print(json.dumps({"ok": False, "http_status": r.status_code, "error_code": code,
                          "used_proxy": bool(proxy)}))
        raise SystemExit(0)
    print(json.dumps({
        "ok": True,
        "access_token": str(parsed.get("access_token") or ""),
        "refresh_token": str(parsed.get("refresh_token") or ""),
        "expires_in": parsed.get("expires_in"),
        "used_proxy": bool(proxy),
    }))
except SystemExit:
    raise
except Exception as exc:
    print(json.dumps({"ok": False, "error": str(exc)[:160]}))
`;
      const child = spawn(command, ["-c", script], {
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
        env: {
          ...process.env,
          PYTHONDONTWRITEBYTECODE: "1",
          PYTHONUNBUFFERED: "1",
          PYTHONIOENCODING: "utf-8",
          PYTHONUTF8: "1",
        },
      });

      let stdout = "";
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        fn(value);
      };
      const onAbort = () => {
        try { child.kill(); } catch {}
        const err = new Error("Aborted");
        err.name = "AbortError";
        finish(reject, err);
      };
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        finish(reject, new RefreshError("刷新令牌超时", { status: 504 }));
      }, timeout);
      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString("utf-8");
        if (stdout.length > 64 * 1024) { try { child.kill(); } catch {} }
      });
      child.stderr.on("data", () => {});
      child.on("error", (err) => finish(reject, new RefreshError(
        sanitizeStatsMessage(err.message) || "刷新进程无法启动", { status: 502 })));
      child.on("close", () => {
        const line = stdout.trim().split("\n").filter(Boolean).pop();
        if (!line) {
          finish(reject, new RefreshError("刷新进程没有返回结果", { status: 502 }));
          return;
        }
        let parsed;
        try { parsed = JSON.parse(line); }
        catch { finish(reject, new RefreshError("刷新返回了无法解析的数据", { status: 502 })); return; }
        if (parsed?.ok !== true) {
          const code = String(parsed?.error_code || parsed?.error || "");
          // A dead refresh token means only a fresh login helps; anything else
          // (region block, network) is worth retrying later.
          const permanent = /invalid_grant|app_session_terminated|invalid_token|token_expired/i.test(code);
          finish(reject, new RefreshError(
            `刷新令牌被拒绝${parsed?.http_status ? `（${parsed.http_status}）` : ""}${code ? ` ${code}` : ""}`,
            { permanent, status: Number(parsed?.http_status) || 0 },
          ));
          return;
        }
        const access = String(parsed.access_token || "").trim();
        if (!access) {
          finish(reject, new RefreshError("刷新响应里没有 access_token", { status: 502 }));
          return;
        }
        finish(resolve, {
          access,
          // Rotation is optional; keep what we had when upstream sends none.
          refresh: String(parsed.refresh_token || "").trim() || payload.refreshToken,
          expiresIn: Number(parsed.expires_in) || null,
        });
      });
      child.stdin.on("error", () => {});
      child.stdin.end(JSON.stringify(payload), "utf-8");
    }, (err) => {
      reject(new RefreshError(
        sanitizeStatsMessage(err?.message) || "刷新运行环境不可用", { status: 502 }));
    });
  });
}

export async function refreshAccessToken({
  refreshToken,
  accessToken = "",
  clientId = "",
  proxy = "",
  worker = runRefreshWorker,
  signal,
} = {}) {
  if (typeof refreshToken !== "string" || !refreshToken) {
    throw new RefreshError("没有可用的 refresh_token", { permanent: true });
  }
  return worker({
    refresh_token: refreshToken,
    client_id: clientId || clientIdForToken(accessToken),
    proxy,
  }, { signal });
}

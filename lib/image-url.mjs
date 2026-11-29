/**
 * Fetching reference images from a caller-supplied URL.
 *
 * This is the one place the plugin makes an outbound request to an address a
 * caller chose, so it is written defensively:
 *
 * - only http/https, no embedded credentials, no fragment;
 * - DNS is resolved first and the resolved addresses are checked against the
 *   private / loopback / link-local / reserved ranges — a hostname is not enough,
 *   because `evil.example` can point at 127.0.0.1;
 * - the connection is then pinned to the address that was just vetted, so a
 *   second DNS answer cannot swap in a private target between check and use
 *   (DNS rebinding);
 * - redirects are followed by hand, at most 3 hops, with every hop re-checked;
 * - the body is read with a hard byte ceiling and a timeout, so a hostile or
 *   merely huge response cannot exhaust memory.
 *
 * `pinAddress` is injectable so tests never depend on real DNS.
 */
import { lookup as dnsLookup } from "node:dns";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";

export const MAX_URL_BYTES = 10 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const DEFAULT_TIMEOUT_MS = 20 * 1000;

export class UrlFetchError extends Error {
  constructor(message, code = "invalid_image") {
    super(message);
    this.name = "UrlFetchError";
    this.code = code;
  }
}

/** Ranges that must never be reachable through a caller-supplied URL. */
function isBlockedAddress(address) {
  const kind = isIP(address);
  if (kind === 4) {
    const parts = address.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0) return true;                                   // "this" network
    if (a === 10) return true;                                  // private
    if (a === 127) return true;                                 // loopback
    if (a === 169 && b === 254) return true;                    // link-local (cloud metadata)
    if (a === 172 && b >= 16 && b <= 31) return true;           // private
    if (a === 192 && b === 168) return true;                    // private
    if (a === 100 && b >= 64 && b <= 127) return true;          // CGNAT
    if (a === 192 && b === 0) return true;                      // IETF protocol assignments
    if (a === 198 && (b === 18 || b === 19)) return true;       // benchmarking
    if (a >= 224) return true;                                  // multicast + reserved + broadcast
    return false;
  }
  if (kind === 6) {
    const lower = address.toLowerCase();
    if (lower === "::" || lower === "::1") return true;
    if (lower.startsWith("fe80")) return true;                  // link-local
    if (lower.startsWith("fc") || lower.startsWith("fd")) return true; // unique local
    // IPv4-mapped: ::ffff:127.0.0.1 and friends
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped) return isBlockedAddress(mapped[1]);
    if (lower.startsWith("::ffff:")) return true;
    if (lower.startsWith("ff")) return true;                    // multicast
    return false;
  }
  return true; // not an address at all
}

function validateUrl(raw) {
  let url;
  try {
    url = new URL(String(raw || "").trim());
  } catch {
    throw new UrlFetchError("参考图 URL 格式不正确", "invalid_image");
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new UrlFetchError("参考图 URL 只允许 http/https", "invalid_image");
  }
  if (url.username || url.password) {
    throw new UrlFetchError("参考图 URL 不允许携带账号密码", "invalid_image");
  }
  if (!url.hostname) throw new UrlFetchError("参考图 URL 缺少主机名", "invalid_image");
  return url;
}

function defaultResolve(hostname) {
  return new Promise((resolve, reject) => {
    dnsLookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
      if (err) reject(err);
      else resolve(addresses || []);
    });
  });
}

async function resolveVetted(url, resolve) {
  // A literal IP needs no DNS, but still gets the same range check.
  if (isIP(url.hostname)) {
    if (isBlockedAddress(url.hostname)) {
      throw new UrlFetchError("参考图 URL 指向内网或保留地址，已拒绝", "invalid_image");
    }
    return { address: url.hostname, family: isIP(url.hostname) };
  }
  let addresses;
  try {
    addresses = await resolve(url.hostname);
  } catch {
    throw new UrlFetchError("无法解析参考图 URL 的主机名", "invalid_image");
  }
  if (!Array.isArray(addresses) || !addresses.length) {
    throw new UrlFetchError("参考图 URL 的主机名没有可用地址", "invalid_image");
  }
  for (const entry of addresses) {
    if (isBlockedAddress(entry.address)) {
      throw new UrlFetchError("参考图 URL 解析到内网或保留地址，已拒绝", "invalid_image");
    }
  }
  return addresses[0];
}

function requestOnce(url, pinned, { timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === "https:";
    const options = {
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: "GET",
      headers: {
        accept: "image/*,*/*;q=0.8",
        "user-agent": "magpie-gptfree/image-ref",
        host: url.host,
      },
      // Pin the connection to the address that was vetted, so a second DNS
      // answer cannot redirect us at a private target.
      lookup: (_host, _opts, cb) => cb(null, pinned.address, pinned.family),
      timeout: timeoutMs,
    };
    const req = (isHttps ? httpsRequest : httpRequest)(options, (res) => {
      resolve({ req, res });
    });
    req.on("timeout", () => {
      req.destroy(new UrlFetchError("下载参考图超时", "invalid_image"));
    });
    req.on("error", (err) => {
      reject(err instanceof UrlFetchError ? err
        : new UrlFetchError(`下载参考图失败：${String(err?.message || err).slice(0, 120)}`, "invalid_image"));
    });
    if (signal) {
      const onAbort = () => req.destroy(new UrlFetchError("已取消下载参考图", "invalid_image"));
      signal.addEventListener("abort", onAbort, { once: true });
      req.on("close", () => signal.removeEventListener("abort", onAbort));
    }
    req.end();
  });
}

function readBodyLimited(res, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    res.on("data", (chunk) => {
      total += chunk.length;
      if (total > limit) {
        res.destroy();
        reject(new UrlFetchError("参考图超过大小上限", "invalid_image"));
        return;
      }
      chunks.push(chunk);
    });
    res.on("end", () => resolve(Buffer.concat(chunks)));
    res.on("error", () => reject(new UrlFetchError("读取参考图内容失败", "invalid_image")));
  });
}

/**
 * Download a reference image, enforcing every guard above.
 * Returns `{ data, mimeType }`. Never follows more than MAX_REDIRECTS hops.
 */
export async function fetchImageFromUrl(raw, {
  resolve = defaultResolve,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBytes = MAX_URL_BYTES,
  signal,
} = {}) {
  let url = validateUrl(raw);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const pinned = await resolveVetted(url, resolve);
    const { req, res } = await requestOnce(url, pinned, { timeoutMs, signal });
    const status = Number(res.statusCode) || 0;

    if ([301, 302, 303, 307, 308].includes(status)) {
      const location = res.headers?.location;
      res.resume();
      req.destroy();
      if (!location) throw new UrlFetchError("参考图 URL 重定向缺少目标地址", "invalid_image");
      if (hop === MAX_REDIRECTS) throw new UrlFetchError("参考图 URL 重定向次数过多", "invalid_image");
      // Re-validate every hop: a redirect is just another caller-supplied URL.
      url = validateUrl(new URL(location, url).toString());
      continue;
    }

    if (status < 200 || status >= 300) {
      res.resume();
      req.destroy();
      throw new UrlFetchError(`下载参考图失败：上游返回 ${status}`, "invalid_image");
    }

    const givenLength = Number(res.headers?.["content-length"]);
    if (Number.isFinite(givenLength) && givenLength > maxBytes) {
      res.destroy();
      req.destroy();
      throw new UrlFetchError("参考图超过大小上限", "invalid_image");
    }

    let data;
    try {
      data = await readBodyLimited(res, maxBytes);
    } finally {
      try { req.destroy(); } catch {}
    }
    if (!data.length) throw new UrlFetchError("参考图内容为空", "invalid_image");
    const mimeType = String(res.headers?.["content-type"] || "").split(";")[0].trim().toLowerCase();
    return { data, mimeType };
  }

  throw new UrlFetchError("参考图 URL 重定向次数过多", "invalid_image");
}

export const __internal = { isBlockedAddress, validateUrl };

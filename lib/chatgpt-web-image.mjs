/**
 * ChatGPT Web `picture_v2` image generation & editing adapter for Magpie GPTFree.
 *
 * Exposes `gpt-image-2` under Magpie's `@ai-sdk/openai-compatible` plugin model schema
 * (required by host.js / draw.go / TestModels) while keeping Codex text models on
 * `@ai-sdk/openai` (/responses). Dispatches isolated Python worker processes using
 * pooled ChatGPT access tokens with 401 reauthentication and multi-account failover.
 */
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fetchImageFromUrl } from "./image-url.mjs";
import { accessTokenState } from "./credentials.mjs";
import { workerPython } from "./dsh-http-auth.mjs";

const PYDIR = join(dirname(fileURLToPath(import.meta.url)), "../python");
export const IMAGE_WORKER = join(PYDIR, "image_worker.py");
export const IMAGE_MODEL_ID = "gpt-image-2";

/**
 * Image models supported through the ChatGPT Web `picture_v2` pipeline.
 * The 2.6 family is the newer generation also used for animated GIF output,
 * mirroring https://github.com/yang0/chatgpt2api-dsh.
 */
export const IMAGE_MODEL_IDS = Object.freeze([
  "gpt-image-2",
  "gpt-image-2.6",
  "gpt-image-2.6-flare",
  "gpt-image-2.6-sunburst",
]);

const IMAGE_MODEL_NAMES = {
  "gpt-image-2": "GPT Image 2",
  "gpt-image-2.6": "GPT Image 2.6",
  "gpt-image-2.6-flare": "GPT Image 2.6 Flare",
  "gpt-image-2.6-sunburst": "GPT Image 2.6 Sunburst",
};

const GIF_CAPABLE_MODELS = new Set([
  "gpt-image-2.6",
  "gpt-image-2.6-flare",
  "gpt-image-2.6-sunburst",
]);

const MAX_STDOUT_BYTES = 64 * 1024 * 1024;
const MAX_STDERR_BYTES = 256 * 1024;
const MAX_INPUT_FILES = 10;
const MAX_INPUT_FILE_BYTES = 10 * 1024 * 1024;
const ALLOWED_FORMATS = new Set(["", "auto", "png", "webp", "jpeg", "jpg", "gif"]);

/**
 * 400 codes that describe the request itself rather than one account's ability
 * to serve it.
 */

/**
 * Belt-and-braces for the Free-plan image cap. The python worker already maps
 * it to 429, but if an older/other worker still surfaces it as a 400 body we
 * must not let it masquerade as a content-policy rejection (which the pool
 * treats as fatal) nor keep hitting the same dead account.
 */
const QUOTA_EXHAUSTED_RE =
  /图像生成请求上限|图像生成上限|图片生成请求上限|已达到\s*free\s*套餐|额度(?:已)?(?:用完|耗尽)|image generation limit|reached your image/i;
const RESET_AFTER_RE = /(\d+)\s*(天|小时|分钟|秒)\s*后重置/;
const RESET_UNIT_SECONDS = { 天: 86400, 小时: 3600, 分钟: 60, 秒: 1 };

function looksLikeQuotaExhausted(message) {
  return QUOTA_EXHAUSTED_RE.test(String(message || ""));
}

function parseResetAfterSeconds(message) {
  const match = RESET_AFTER_RE.exec(String(message || ""));
  if (!match) return null;
  const seconds = Number(match[1]) * (RESET_UNIT_SECONDS[match[2]] || 0);
  return seconds > 0 ? seconds : null;
}

/** Human-readable wait, e.g. "约 2 小时" — used in the quota-exhausted notice. */
function formatWait(seconds) {
  const secs = Math.max(1, Math.trunc(Number(seconds) || 0));
  if (secs >= 86400) return `${Math.round(secs / 86400)} 天`;
  if (secs >= 3600) return `${Math.round(secs / 3600)} 小时`;
  if (secs >= 60) return `${Math.round(secs / 60)} 分钟`;
  return `${secs} 秒`;
}

export class ImageHttpError extends Error {
  constructor(status, message, code = "") {
    super(message);
    this.name = "ImageHttpError";
    this.status = status;
    this.code = code;
  }
}

function abortError(message = "Image generation aborted") {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

export function normalizeImageModelId(modelId) {
  const raw = String(modelId || "").trim();
  if (!raw) return IMAGE_MODEL_ID;
  const lower = raw.toLowerCase();
  const hit = IMAGE_MODEL_IDS.find((id) => id === lower);
  if (hit) return hit;
  // Accept plan-prefixed aliases such as `plus-gpt-image-2.6`.
  const suffix = IMAGE_MODEL_IDS.find((id) => lower.endsWith("-" + id));
  return suffix || "";
}

export function isImageModelId(modelId) {
  // An explicitly empty model is not an image model (it defaults to a text model
  // request in the caller); only real ids or plan-prefixed aliases match.
  if (!String(modelId || "").trim()) return false;
  return normalizeImageModelId(modelId) !== "";
}

export function supportsGifOutput(modelId) {
  return GIF_CAPABLE_MODELS.has(normalizeImageModelId(modelId));
}

export function buildImageModelCatalog(baseURL = "https://chatgpt.com/backend-api/codex") {
  const catalog = {};
  for (const id of IMAGE_MODEL_IDS) {
    const gif = GIF_CAPABLE_MODELS.has(id);
    catalog[id] = {
      id,
      name: IMAGE_MODEL_NAMES[id],
      api: {
        id,
        url: baseURL,
        npm: "@ai-sdk/openai-compatible",
      },
      provider: {
        npm: "@ai-sdk/openai-compatible",
      },
      attachment: true,
      tool_call: false,
      temperature: false,
      limit: { context: 32000, output: 4096 },
      capabilities: {
        temperature: false,
        reasoning: false,
        attachment: true,
        toolcall: false,
        input: { text: true, image: true, audio: false, video: false, pdf: false },
        output: { text: false, image: true, audio: false, video: false, pdf: false },
        ...(gif ? { animated: true } : {}),
      },
    };
  }
  return catalog;
}

function headerValue(headers, targetName) {
  if (!headers) return "";
  const needle = targetName.toLowerCase();
  if (typeof headers.get === "function") {
    return String(headers.get(targetName) || headers.get(needle) || "").trim();
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (Array.isArray(pair) && String(pair[0] || "").toLowerCase() === needle) {
        return String(pair[1] || "").trim();
      }
    }
    return "";
  }
  if (typeof headers === "object") {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === needle) return String(v || "").trim();
    }
  }
  return "";
}

function parseN(raw) {
  if (raw === undefined || raw === null || raw === "") return 1;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 4) {
    throw new ImageHttpError(400, "n must be an integer between 1 and 4", "invalid_request");
  }
  return n;
}

function normalizeOutputFormat(raw) {
  const fmt = String(raw || "").trim().toLowerCase();
  if (!ALLOWED_FORMATS.has(fmt)) {
    throw new ImageHttpError(400, "Unsupported image output_format", "invalid_request");
  }
  return fmt;
}

function parseFrameCount(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 2 || n > 120) {
    throw new ImageHttpError(400, "frame_count must be an integer between 2 and 120", "invalid_request");
  }
  return n;
}

function parseFrameDuration(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 20 || n > 5000) {
    throw new ImageHttpError(400, "frame_duration_ms must be between 20 and 5000", "invalid_request");
  }
  return Math.trunc(n);
}

async function extractFormBlobs(form, keys) {
  const items = [];
  for (const key of keys) {
    for (const entry of form.getAll(key)) {
      if (!entry) continue;
      if (typeof entry !== "string" && typeof entry.arrayBuffer === "function") {
        const size = Number(entry.size || 0);
        if (size <= 0) {
          throw new ImageHttpError(400, `Uploaded file in "${key}" is empty`, "invalid_image");
        }
        if (size > MAX_INPUT_FILE_BYTES) {
          throw new ImageHttpError(400, `Uploaded file in "${key}" exceeds 10MB limit`, "invalid_image");
        }
        const buf = Buffer.from(await entry.arrayBuffer());
        if (!buf.length) {
          throw new ImageHttpError(400, `Uploaded file in "${key}" is empty`, "invalid_image");
        }
        items.push({
          b64: buf.toString("base64"),
          mime_type: String(entry.type || "").trim().toLowerCase(),
          filename: String(entry.name || "image.png").trim() || "image.png",
        });
      }
    }
  }
  return items;
}

function decodeJsonImageItem(entry, index) {
  let raw = "";
  let filename = `image_${index}.png`;
  let mimeType = "";
  if (typeof entry === "string") {
    raw = entry.trim();
  } else if (entry && typeof entry === "object") {
    filename = String(entry.filename || entry.file_name || filename).trim() || filename;
    mimeType = String(entry.mime_type || entry.mimeType || "").trim().toLowerCase();
    const candidate = entry.b64_json || entry.base64 || entry.image_url || entry.url;
    if (candidate && typeof candidate === "object") {
      raw = String(candidate.url || candidate.image_url || "").trim();
      mimeType = mimeType || String(candidate.mime_type || candidate.mimeType || "").trim().toLowerCase();
    } else if (typeof candidate === "string") {
      raw = candidate.trim();
    }
  } else {
    throw new ImageHttpError(400, "image entry must be a base64 string or object", "invalid_image");
  }

  if (!raw) throw new ImageHttpError(400, "image entry must include image data", "invalid_image");
  if (/^https?:\/\//i.test(raw)) {
    // A remote reference is fetched later by an async pass (see
    // `resolveRemoteImageEntries`); the fetch belongs there so it can enforce
    // address vetting, redirect bounds and a byte ceiling.
    return { remoteUrl: raw, mime_type: mimeType, filename };
  }

  const dataUrl = /^data:([^;]+);base64,([\s\S]*)$/i.exec(raw);
  let b64 = raw;
  if (dataUrl) {
    mimeType = mimeType || dataUrl[1].trim().toLowerCase();
    b64 = dataUrl[2].trim();
  }
  if (!b64) throw new ImageHttpError(400, "image file is empty", "invalid_image");

  let decoded;
  try {
    decoded = Buffer.from(b64, "base64");
  } catch {
    throw new ImageHttpError(400, "Invalid base64 image payload", "invalid_image");
  }
  if (!decoded.length) throw new ImageHttpError(400, "image file is empty", "invalid_image");
  if (decoded.length > MAX_INPUT_FILE_BYTES) {
    throw new ImageHttpError(400, "image file exceeds 10MB limit", "invalid_image");
  }
  return { b64: decoded.toString("base64"), mime_type: mimeType, filename };
}

function normalizeJsonImageList(rawValue, fieldName) {
  if (rawValue === undefined || rawValue === null) return [];
  const list = Array.isArray(rawValue) ? rawValue : [rawValue];
  if (list.length > MAX_INPUT_FILES) {
    throw new ImageHttpError(400, `${fieldName} supports at most ${MAX_INPUT_FILES} files`, "invalid_request");
  }
  return list.map((item, idx) => decodeJsonImageItem(item, idx + 1));
}

function parseJsonBody(rawBody) {
  if (rawBody && typeof rawBody === "object" && !(rawBody instanceof Uint8Array) && !ArrayBuffer.isView(rawBody) && !(rawBody instanceof ArrayBuffer)) {
    return rawBody;
  }
  const text = rawBody instanceof Uint8Array ? Buffer.from(rawBody).toString("utf8") :
    rawBody instanceof ArrayBuffer ? Buffer.from(rawBody).toString("utf8") :
    String(rawBody || "");
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ImageHttpError(400, "Invalid JSON image request body", "invalid_request");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ImageHttpError(400, "Image request body must be a JSON object", "invalid_request");
  }
  return parsed;
}

/**
 * Resolve any `{ remoteUrl }` reference entries by downloading them.
 *
 * Kept separate from parsing because it is the only async, network-touching step
 * of request preparation, and it must apply the SSRF guards in `image-url.mjs`
 * before a single byte reaches the upstream upload path.
 */
async function resolveRemoteImageEntries(list, { fetcher = fetchImageFromUrl, signal } = {}) {
  if (!Array.isArray(list) || !list.length) return list;
  const out = [];
  for (const item of list) {
    if (!item?.remoteUrl) { out.push(item); continue; }
    let fetched;
    try {
      fetched = await fetcher(item.remoteUrl, { signal });
    } catch (err) {
      throw new ImageHttpError(
        400,
        String(err?.message || "参考图下载失败").slice(0, 160),
        err?.code || "invalid_image",
      );
    }
    if (!fetched?.data?.length) {
      throw new ImageHttpError(400, "参考图内容为空", "invalid_image");
    }
    if (fetched.data.length > MAX_INPUT_FILE_BYTES) {
      throw new ImageHttpError(400, "参考图超过 10MB 上限", "invalid_image");
    }
    const mime = String(fetched.mimeType || item.mime_type || "").toLowerCase();
    if (mime && !mime.startsWith("image/")) {
      throw new ImageHttpError(400, "参考图 URL 返回的不是图片", "invalid_image");
    }
    out.push({
      b64: Buffer.from(fetched.data).toString("base64"),
      mime_type: mime || item.mime_type || "image/png",
      filename: item.filename,
    });
  }
  return out;
}

export async function parseImageRequest(pathname, rawBody, headers) {
  const isEdit = pathname.endsWith("/images/edits");
  const contentType = headerValue(headers, "content-type");

  if (isEdit && (rawBody instanceof FormData || /^multipart\/form-data\b/i.test(contentType))) {
    let form;
    if (rawBody instanceof FormData) {
      form = rawBody;
    } else {
      try {
        form = await new Response(rawBody, { headers: { "content-type": contentType } }).formData();
      } catch {
        throw new ImageHttpError(400, "Cannot parse multipart/form-data image edit request", "invalid_request");
      }
    }
    const textField = (k) => {
      const v = form.get(k);
      return typeof v === "string" ? v.trim() : "";
    };
    const prompt = textField("prompt");
    if (!prompt) throw new ImageHttpError(400, "prompt is required", "invalid_request");
    const requestedModel = textField("model");
    const model = normalizeImageModelId(requestedModel);
    if (!model) {
      throw new ImageHttpError(400, `Unsupported image model: ${requestedModel}`, "model_not_found");
    }
    const outputFormat = normalizeOutputFormat(textField("output_format"));
    if (outputFormat === "gif" && !supportsGifOutput(model)) {
      throw new ImageHttpError(400, "GIF 动图需要 gpt-image-2.6 系列模型", "invalid_request");
    }
    const images = await extractFormBlobs(form, ["image", "image[]"]);
    const markupImages = await extractFormBlobs(form, ["markup", "markup[]"]);
    const masks = await extractFormBlobs(form, ["mask", "mask[]"]);
    const combinedImages = [...images, ...markupImages];
    if (!combinedImages.length) {
      throw new ImageHttpError(400, "image file is required", "invalid_image");
    }
    if (combinedImages.length > MAX_INPUT_FILES) {
      throw new ImageHttpError(400, `images supports at most ${MAX_INPUT_FILES} files`, "invalid_request");
    }
    if (masks.length > MAX_INPUT_FILES) {
      throw new ImageHttpError(400, `masks supports at most ${MAX_INPUT_FILES} files`, "invalid_request");
    }
    return {
      model,
      prompt,
      n: parseN(textField("n")),
      size: textField("size"),
      quality: textField("quality") || "auto",
      background: textField("background") || "auto",
      output_format: outputFormat,
      frame_count: parseFrameCount(textField("frame_count")),
      frame_duration_ms: parseFrameDuration(textField("frame_duration_ms")),
      images: combinedImages,
      masks,
    };
  }

  const b = parseJsonBody(rawBody);
  const prompt = String(b.prompt || "").trim();
  if (!prompt) throw new ImageHttpError(400, "prompt is required", "invalid_request");
  const requestedModel = String(b.model || IMAGE_MODEL_ID).trim();
  const model = normalizeImageModelId(requestedModel);
  if (!model) {
    throw new ImageHttpError(400, `Unsupported image model: ${requestedModel}`, "model_not_found");
  }
  const outputFormat = normalizeOutputFormat(b.output_format);
  if (outputFormat === "gif" && !supportsGifOutput(model)) {
    throw new ImageHttpError(400, "GIF 动图需要 gpt-image-2.6 系列模型", "invalid_request");
  }

  let images = [];
  let masks = [];
  if (isEdit) {
    images = normalizeJsonImageList(b.images !== undefined ? b.images : b.image, "images");
    const markupImages = normalizeJsonImageList(b.markup, "markup");
    images = [...images, ...markupImages];
    if (!images.length) {
      throw new ImageHttpError(400, "image is required for edits", "invalid_image");
    }
    if (images.length > MAX_INPUT_FILES) {
      throw new ImageHttpError(400, `images supports at most ${MAX_INPUT_FILES} files`, "invalid_request");
    }
    masks = normalizeJsonImageList(b.masks !== undefined ? b.masks : b.mask, "mask");
  }

  // Remote references are downloaded here, after shape validation, so a bad URL
  // fails as a request error instead of halfway through an upload.
  images = await resolveRemoteImageEntries(images);
  masks = await resolveRemoteImageEntries(masks);

  return {
    model,
    prompt,
    n: parseN(b.n),
    size: String(b.size || "").trim(),
    quality: String(b.quality || "auto").trim() || "auto",
    background: String(b.background || "auto").trim() || "auto",
    output_format: outputFormat,
    frame_count: parseFrameCount(b.frame_count),
    frame_duration_ms: parseFrameDuration(b.frame_duration_ms),
    images,
    masks,
  };
}

export async function runWebImageWorker(payload, {
  python = workerPython,
  signal,
  timeout = 240_000,
  workerPath = IMAGE_WORKER,
} = {}) {
  if (signal?.aborted) throw abortError();
  const command = await python();
  const serialized = JSON.stringify(payload);

  return new Promise((resolve, reject) => {
    const child = spawn(command, [workerPath], {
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

    const stdoutChunks = [];
    let stdoutBytes = 0;
    let stderr = "";
    let ended = false;
    let aborted = false;

    const cleanup = () => {
      clearTimeout(timer);
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const finish = (err, output) => {
      if (ended) return;
      ended = true;
      cleanup();
      if (err) reject(err);
      else resolve(output);
    };

    const onAbort = () => {
      aborted = true;
      try { child.kill(); } catch {}
      finish(abortError());
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(null, {
        ok: false,
        http_status: 504,
        error_code: "worker_timeout",
        error: "Image generation worker timed out",
      });
    }, timeout);
    timer.unref?.();

    child.once("error", () => {
      finish(null, {
        ok: false,
        http_status: 502,
        error_code: "worker_start_failed",
        error: "Python image worker could not start",
      });
    });

    child.stdout.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdoutBytes += buf.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        try { child.kill(); } catch {}
        finish(null, {
          ok: false,
          http_status: 502,
          error_code: "output_too_large",
          error: "Image worker output exceeded maximum size",
        });
        return;
      }
      stdoutChunks.push(buf);
    });

    child.stderr.on("data", (chunk) => {
      if (stderr.length < MAX_STDERR_BYTES) {
        stderr += String(chunk).slice(0, MAX_STDERR_BYTES - stderr.length);
      }
    });

    child.once("close", (code) => {
      if (ended) return;
      if (aborted) {
        finish(abortError());
        return;
      }
      const text = Buffer.concat(stdoutChunks).toString("utf8").trim();
      if (text) {
        try {
          finish(null, JSON.parse(text));
          return;
        } catch {}
      }
      finish(null, {
        ok: false,
        http_status: 502,
        error_code: code === 0 ? "invalid_worker_output" : "worker_crashed",
        error: "Image generation worker did not return valid JSON",
      });
    });

    child.stdin.on("error", () => {});
    child.stdin.end(serialized);
  });
}

function estimateUsage(request, dataItems) {
  const promptTokens = Math.max(1, Math.ceil(String(request.prompt || "").length / 4));
  const imageInputTokens = (request.images?.length || 0) * 512;
  const outputTokens = Math.max(1, dataItems.length) * 1024;
  return {
    input_tokens: promptTokens + imageInputTokens,
    output_tokens: outputTokens,
  };
}

/**
 * Query an account's recent conversation/image history via the same Bearer-token
 * backend-api the image worker uses. No browser cookies required.
 *
 * Returns { ok, conversations:[{id,title,update_time,prompt,image_count,image_urls}], total, image_count }
 * or an error payload shaped like ImageHttpError's worker response.
 */
export async function queryWebImageHistory({
  accessToken,
  proxy = "",
  limit = 20,
  includeImages = true,
  signal,
  runWorker = runWebImageWorker,
} = {}) {
  if (!accessToken || typeof accessToken !== "string") {
    return { ok: false, http_status: 401, error_code: "unauthorized", error: "Missing access_token" };
  }
  const n = Number(limit);
  const safeLimit = Number.isInteger(n) && n >= 1 && n <= 100 ? n : 20;
  return runWorker(
    {
      action: "list_history",
      access_token: accessToken,
      proxy: proxy || "",
      limit: safeLimit,
      include_images: Boolean(includeImages),
    },
    { signal, timeout: 90_000 },
  );
}

/**
 * Download one history image through the worker using the account's Bearer token.
 * The token never reaches the browser; only base64 image bytes come back.
 * URL is strictly validated to chatgpt.com hosts inside the worker.
 */
export async function downloadWebImage({
  accessToken,
  url,
  proxy = "",
  signal,
  runWorker = runWebImageWorker,
} = {}) {
  if (!accessToken || typeof accessToken !== "string")
    return { ok: false, http_status: 401, error_code: "unauthorized", error: "Missing access_token" };
  if (typeof url !== "string" || !url.trim())
    return { ok: false, http_status: 400, error_code: "invalid_request", error: "Missing image url" };
  return runWorker(
    {
      action: "download_image",
      access_token: accessToken,
      url: url.trim(),
      proxy: proxy || "",
    },
    { signal, timeout: 150_000 },
  );
}

export async function checkWebImageQuota({
  accessToken,
  proxy = "",
  timezoneOffsetMin = -480,
  signal,
  runWorker = runWebImageWorker,
} = {}) {
  if (!accessToken || typeof accessToken !== "string") {
    return {
      ok: false,
      http_status: 401,
      error_code: "unauthorized",
      error: "Missing access_token",
    };
  }
  return runWorker(
    {
      action: "check_image_quota",
      access_token: accessToken,
      proxy: proxy || "",
      timezone_offset_min: timezoneOffsetMin,
    },
    { signal, timeout: 45_000 },
  );
}

/**
 * Per-account concurrency accounting for one request.
 *
 * An account that has run out of image quota does not answer with an error: the
 * request is accepted, nothing comes back, and the worker polls until its 150 s
 * cap. Measured: a zero-quota account takes 166 s to fail, a funded one 28 s to
 * succeed. So an exhausted account must be skipped *before* it is tried, and an
 * account must not be handed to several parallel images at once.
 *
 * `accounts` may carry `imageQuota` (the caller's last known value). A known
 * zero is skipped outright; an unknown value is still tried, because not every
 * caller can supply quota and guessing is worse than trying.
 */
function createSlotLimiter(accounts, { accountConcurrency = 1 } = {}) {
  const limit = Math.max(1, Math.trunc(Number(accountConcurrency) || 1));
  const inflight = new Array(accounts.length).fill(0);
  const exhausted = new Array(accounts.length).fill(false);

  const isExhausted = (idx) => exhausted[idx] === true;
  const hasCapacity = (idx) => !isExhausted(idx) && inflight[idx] < limit;
  const acquire = (idx) => { inflight[idx] += 1; };
  const release = (idx) => { inflight[idx] = Math.max(0, inflight[idx] - 1); };
  const markExhausted = (idx) => { exhausted[idx] = true; };
  const anyUsable = () => accounts.some((_, idx) => !isExhausted(idx));

  for (let idx = 0; idx < accounts.length; idx++) {
    const quota = accounts[idx]?.imageQuota;
    if (typeof quota === "number" && Number.isFinite(quota) && quota <= 0) {
      // Known to be empty: trying it only burns 2.5 minutes.
      exhausted[idx] = true;
    }
  }

  return { limit, isExhausted, hasCapacity, acquire, release, markExhausted, anyUsable, inflight };
}

export async function executeWebImageGeneration({
  accounts,
  request,
  signal,
  reauthenticate,
  runWorker = runWebImageWorker,
  proxy = "",
  workerOptions = {},
  maxTotalMs = 240_000,
  maxSlowFailovers = 3,
  onAccountResult = null,
  /** Parallel images allowed per single account (default 1). */
  accountConcurrency = 1,
} = {}) {
  if (!Array.isArray(accounts) || !accounts.length) {
    throw new ImageHttpError(503, "GPTFree pool is empty; import accounts first", "pool_empty");
  }
  if (signal?.aborted) throw abortError();

  async function reportResult(payload) {
    if (typeof onAccountResult !== "function") return;
    try {
      await onAccountResult(payload);
    } catch {}
  }

  const startedAt = Date.now();
  const poolAccounts = accounts.map((a) => ({ ...a }));
  const limiter = createSlotLimiter(poolAccounts, { accountConcurrency });
  const inflightReauth = new Map();

  async function reauthSlot(acctIdx, attemptedToken) {
    const current = poolAccounts[acctIdx];
    if (current?.accessToken && attemptedToken && current.accessToken !== attemptedToken &&
        accessTokenState(current.accessToken).state === "unexpired_unverified") {
      return current;
    }
    const key = current?.email || String(acctIdx);
    if (!inflightReauth.has(key)) {
      const p = Promise.resolve()
        .then(() => reauthenticate(current))
        .then((updated) => {
          if (updated?.accessToken) {
            poolAccounts[acctIdx] = updated;
          }
          return updated;
        })
        .finally(() => {
          inflightReauth.delete(key);
        });
      inflightReauth.set(key, p);
    }
    return inflightReauth.get(key);
  }

  async function generateSingle(startOffset, taskSignal) {
    let lastError = null;
    let slowFailures = 0;
    // Track *why* accounts failed so the final status can tell the caller
    // whether the pool is genuinely out of quota (429: wait for the reset) or
    // merely had no usable account right now (503: retry later / add accounts).
    // Collapsing both into 503 made a quota-exhausted pool look like a
    // transient fault, so callers retried pointlessly for hours.
    let sawQuotaExhausted = false;
    let sawOtherFailure = false;
    let earliestResetSec = null;
    for (let offset = 0; offset < poolAccounts.length; offset++) {
      if (taskSignal?.aborted) throw abortError();
      if (offset > 0 && (Date.now() - startedAt >= maxTotalMs || slowFailures >= maxSlowFailovers)) {
        break;
      }
      const acctIdx = (startOffset + offset) % poolAccounts.length;
      // A known-empty account burns ~2.5 min before it fails, and an account
      // already serving another image is what drives a free account into 429.
      // Skip either and move on instead of waiting for them.
      if (limiter.isExhausted(acctIdx) || !limiter.hasCapacity(acctIdx)) continue;
      let account = poolAccounts[acctIdx];
      if (accessTokenState(account.accessToken).state !== "unexpired_unverified") {
        try {
          account = await reauthSlot(acctIdx, account.accessToken);
        } catch (err) {
          if (err?.name === "AbortError" || taskSignal?.aborted) throw abortError();
          lastError = new ImageHttpError(401, String(err?.message || "Account reauthentication failed").slice(0, 180), "unauthorized");
          await reportResult({
            account,
            success: false,
            httpStatus: 401,
            errorCode: "unauthorized",
            rateLimited: false,
            retryAfter: null,
          });
          continue;
        }
      }

      for (let attempt = 0; attempt < 2; attempt++) {
        if (taskSignal?.aborted) throw abortError();
        const attemptStart = Date.now();
        const tokenUsed = account.accessToken;
        let res;
        limiter.acquire(acctIdx);
        try {
          res = await runWorker(
            {
              action: "generate_image",
              access_token: tokenUsed,
              prompt: request.prompt,
              model: request.model,
              model_id: request.model,
              size: request.size || "",
              quality: request.quality || "auto",
              output_format: request.output_format || "",
              background: request.background || "auto",
              frame_count: request.frame_count,
              frame_duration_ms: request.frame_duration_ms,
              images: request.images || [],
              masks: request.masks || [],
              proxy: proxy || "",
              ...workerOptions,
            },
            { signal: taskSignal },
          );
        } catch (err) {
          limiter.release(acctIdx);
          if (err?.name === "AbortError" || taskSignal?.aborted) throw abortError();
          // A thrown error here means *our* side failed (the worker could not be
          // spawned, the interpreter is missing, IPC broke). Blaming the account
          // for that poisons its health record and sends the next investigation
          // in the wrong direction, so it is localised and attributed to nobody.
          const localMessage = String(err?.message || "Image worker invocation failed").slice(0, 180);
          lastError = new ImageHttpError(502, localMessage, "internal_error");
          await reportResult({
            account: null,
            success: false,
            httpStatus: 502,
            errorCode: "internal_error",
            rateLimited: false,
            retryAfter: null,
            localFailure: true,
          });
          if (Date.now() - attemptStart >= 10_000) slowFailures++;
          break;
        }
        limiter.release(acctIdx);

        if (res?.ok === true && Array.isArray(res.data) && res.data.length) {
          await reportResult({
            account,
            success: true,
            count: 1,
            httpStatus: 200,
          });
          return res;
        }

        const status = Number(res?.http_status || 502);
        const message = String(res?.error || "Upstream image generation failed").slice(0, 240);
        const code = String(res?.error_code || "upstream_error");

        // A zero-quota account does not error out: it accepts the request and
        // never answers, so the worker polls to its cap (~150 s). Treat that
        // timeout as an exhausted slot and skip the account for the rest of
        // this request, otherwise every image pays the same 2.5 minutes.
        if (code === "timeout" || code === "worker_timeout" || code === "stream_timeout") {
          limiter.markExhausted(acctIdx);
          lastError = new ImageHttpError(504, message, code);
          await reportResult({
            account,
            success: false,
            httpStatus: 504,
            errorCode: code,
            rateLimited: false,
            retryAfter: null,
          });
          if (Date.now() - attemptStart >= 10_000) slowFailures++;
          break;
        }

        if (status === 400) {
          // A quota cap disguised as a 400 is a rate condition: hand it to the
          // pool as 429 so this account is parked and the next one is tried.
          if (looksLikeQuotaExhausted(message)) {
            const retryAfter = parseResetAfterSeconds(message);
            limiter.markExhausted(acctIdx);
            await reportResult({
              account,
              success: false,
              httpStatus: 429,
              errorCode: "rate_limited",
              rateLimited: true,
              retryAfter,
            });
            lastError = new ImageHttpError(429, message, "rate_limited");
            break;
          }
          await reportResult({
            account,
            success: false,
            httpStatus: 400,
            errorCode: code || "invalid_request",
            rateLimited: false,
            retryAfter: null,
          });
          throw new ImageHttpError(400, message, code || "invalid_request");
        }

        if (status === 401 && attempt === 0) {
          try {
            account = await reauthSlot(acctIdx, tokenUsed);
            continue;
          } catch (err) {
            if (err?.name === "AbortError" || taskSignal?.aborted) throw abortError();
            lastError = new ImageHttpError(401, String(err?.message || message).slice(0, 180), "unauthorized");
            await reportResult({
              account,
              success: false,
              httpStatus: 401,
              errorCode: "unauthorized",
              rateLimited: false,
              retryAfter: null,
            });
            break;
          }
        }

        lastError = new ImageHttpError(status, message, code);
        const isQuota = status === 429 || code === "rate_limited";
        // `internal_error` is our own failure: it must not be counted as an
        // upstream verdict, because that would both hide a real quota state and
        // make "no account usable" look like the pool's fault.
        const isLocal = code === "internal_error";
        if (isQuota) {
          sawQuotaExhausted = true;
          // Out of quota for now: do not spend the rest of this request on it.
          limiter.markExhausted(acctIdx);
          const retry = Number(res?.retry_after);
          if (Number.isFinite(retry) && retry > 0) {
            earliestResetSec = earliestResetSec === null ? Math.ceil(retry) : Math.min(earliestResetSec, Math.ceil(retry));
          }
        } else if (isLocal) {
          // Do not attribute our own failure to the account.
        } else {
          sawOtherFailure = true;
        }
        await reportResult({
          // A local failure has no account to blame; reporting the account would
          // record a fail against a perfectly good slot.
          account: isLocal ? null : account,
          success: false,
          httpStatus: status,
          errorCode: code,
          rateLimited: isQuota,
          retryAfter: res?.retry_after ?? null,
          ...(isLocal ? { localFailure: true } : {}),
        });
        if (![401, 403, 429, 500, 502, 503, 504].includes(status)) {
          throw lastError;
        }
        if ([500, 502, 504].includes(status) && (Date.now() - attemptStart >= 10_000)) {
          slowFailures++;
        }
        break;
      }
    }

    if (lastError && lastError.status === 400) throw lastError;
    // Our own machinery broke (worker could not start, IPC failed). Say that
    // plainly: it is not the pool's fault and retrying the same way will fail
    // the same way, so the message must point at the local environment.
    if (lastError?.code === "internal_error") {
      throw new ImageHttpError(
        500,
        `生图组件在本机运行失败：${lastError.message}`,
        "internal_error",
      );
    }
    // Every known account was skipped because it had no quota left. Say so
    // immediately instead of reporting a generic failure after a long wait.
    if (!lastError && !limiter.anyUsable()) {
      throw new ImageHttpError(
        429,
        "号池里的账号生图额度都已用完，请等待额度恢复或补充帐号",
        "pool_quota_exhausted",
      );
    }
    // Quota exhaustion is a terminal answer: every account said it is out, and
    // none failed for another reason. Report 429 so the caller waits instead of
    // hammering a pool that has nothing left.
    if (sawQuotaExhausted && !sawOtherFailure) {
      const waitSec = earliestResetSec === null ? null : earliestResetSec;
      const detail = lastError?.message ? `（最近原因：${lastError.message}）` : "";
      const err = new ImageHttpError(
        429,
        waitSec !== null
          ? `号池里的账号生图额度都已用完，约 ${formatWait(waitSec)} 后恢复${detail}`
          : `号池里的账号生图额度都已用完，请稍后再试或补充帐号${detail}`,
        "pool_quota_exhausted",
      );
      if (waitSec !== null) err.retryAfter = waitSec;
      throw err;
    }
    throw new ImageHttpError(
      503,
      lastError?.message ? `所有 GPTFree 账号生图失败（最近原因：${lastError.message}）` :
        "所有 GPTFree 账号均不可用于当前生图请求；请检查账号状态、额度或网络代理。",
      lastError?.code || "pool_exhausted",
    );
  }

  const count = Math.max(1, Math.min(4, Number(request.n || 1)));
  if (count === 1) {
    const single = await generateSingle(0, signal);
    const data = single.data.slice(0, 1);
    return {
      created: Number(single.created) || Math.floor(Date.now() / 1000),
      data,
      usage: estimateUsage(request, data),
    };
  }

  const groupAbort = new AbortController();
  const forwardAbort = () => groupAbort.abort();
  signal?.addEventListener("abort", forwardAbort, { once: true });

  try {
    // Start each image on a different account, but let the limiter decide when
    // an account is already busy: with `accountConcurrency === 1` two images
    // never share one account, which is what used to trip free-account rate
    // limits and drain a slot's quota in a single request.
    const offsets = Array.from({ length: count }, (_, idx) => ({ start: idx % poolAccounts.length }));
    const settled = await Promise.all(
      offsets.map(({ start }) => generateSingle(start, groupAbort.signal)),
    );
    const data = [];
    for (const item of settled) {
      if (Array.isArray(item?.data) && item.data.length) {
        data.push(item.data[0]);
      }
    }
    const finalData = data.slice(0, count);
    if (!finalData.length) {
      throw new ImageHttpError(502, "No images were returned by upstream", "no_image_generated");
    }
    return {
      created: Number(settled[0]?.created) || Math.floor(Date.now() / 1000),
      data: finalData,
      usage: estimateUsage(request, finalData),
    };
  } catch (err) {
    groupAbort.abort();
    throw err;
  } finally {
    signal?.removeEventListener("abort", forwardAbort);
  }
}

#!/usr/bin/env node
/**
 * 查询号池账号的历史生图/聊天记录（通过 ChatGPT backend-api，Bearer token 鉴权）。
 *
 * 用法：
 *   node bin/history.mjs --list                       列出号池账号（仅打码邮箱 + 槽位号）
 *   node bin/history.mjs --email user@example.com     查询指定账号
 *   node bin/history.mjs --index 1                    按槽位号查询
 *   node bin/history.mjs --all                        查询全部账号
 *   node bin/history.mjs --email X --limit 30         指定返回会话数（1-100，默认 20）
 *   node bin/history.mjs --email X --no-images        只列会话元数据，不解析图片链接
 *   node bin/history.mjs --email X --json             输出原始 JSON
 *
 * 可选：
 *   --proxy http://127.0.0.1:7890                     可信 HTTP(S) 代理
 *   --home <dir>                                     指定号池目录（默认 ~/.magpie-gptfree）
 *
 * 注意：access token 只在本机内存中使用，不打印、不写日志。
 */
import { listPool } from "../lib/pool-vault.mjs";
import { queryWebImageHistory } from "../lib/chatgpt-web-image.mjs";
import { safeAccountName } from "../lib/credentials.mjs";

const args = process.argv.slice(2);
const get = (key) => { const i = args.indexOf(key); return i >= 0 ? args[i + 1] : ""; };
const has = (flag) => args.includes(flag);

const showHelp = () => {
  console.log(`GPT号池 · 历史记录查询（Bearer token 调 chatgpt.com/backend-api）

用法：
  node bin/history.mjs --list                  列出号池账号（打码邮箱 + 槽位号）
  node bin/history.mjs --email user@x.com      查询指定账号的历史记录
  node bin/history.mjs --index 1               按槽位号查询（见 --list）
  node bin/history.mjs --all                   查询全部账号
  node bin/history.mjs --email X --limit 30    返回会话数（默认 20，上限 100）
  node bin/history.mjs --email X --no-images   只列会话元数据
  node bin/history.mjs --email X --json        输出原始 JSON

其他：
  --proxy http://127.0.0.1:7890                可信 HTTP(S) 代理
  --home <dir>                                 号池目录
  --help                                       本帮助

凭证只在本地读取与使用，不打印 token、不上传。
`);
};

if (has("--help") || has("-h")) { showHelp(); process.exit(0); }

const home = get("--home") || undefined;
const proxy = get("--proxy") || "";
const limitRaw = get("--limit");
const limit = limitRaw ? Number(limitRaw) : 20;
const includeImages = !has("--no-images");
const asJson = has("--json");

function fmtTime(v) {
  if (v === undefined || v === null || v === "") return "-";
  // Upstream may return an ISO-8601 string or a unix timestamp (s / ms).
  const parsed = typeof v === "string" ? Date.parse(v) : Number(v);
  if (!Number.isFinite(parsed)) return String(v);
  const ms = parsed < 1e12 ? parsed * 1000 : parsed;
  try { return new Date(ms).toLocaleString("zh-CN", { hour12: false }); }
  catch { return String(v); }
}

try {
  const pool = await listPool(home ? { root: home } : {});
  if (!pool.length) {
    console.log("号池为空；请先导入账号。");
    process.exit(0);
  }

  const indexed = pool.map((a, i) => ({ ...a, _index: i + 1 }));
  if (has("--list")) {
    console.log("槽位  账号（打码）          类型        有Token  有Refresh");
    for (const a of indexed) {
      console.log(
        String(a._index).padEnd(6) +
        safeAccountName(a.email).padEnd(22) +
        String(a.kind || a.authType || "-").padEnd(12) +
        String(a.accessToken ? "是" : "否").padEnd(9) +
        String(a.refreshToken ? "是" : "否"),
      );
    }
    process.exit(0);
  }

  const emailArg = get("--email").trim().toLowerCase();
  const indexArg = Number(get("--index"));
  let targets;
  if (has("--all")) {
    targets = indexed;
  } else if (emailArg) {
    targets = indexed.filter((a) => a.email === emailArg);
    if (!targets.length) {
      console.error(`号池中未找到账号：${safeAccountName(emailArg)}。用 --list 查看可用账号。`);
      process.exit(2);
    }
  } else if (indexArg >= 1 && indexArg <= indexed.length) {
    targets = [indexed[indexArg - 1]];
  } else {
    showHelp();
    console.error("请指定 --email / --index / --all / --list 之一。");
    process.exit(2);
  }

  let anyFailed = false;
  for (const acct of targets) {
    if (!acct.accessToken) {
      anyFailed = true;
      console.error(`[${safeAccountName(acct.email)}] 无 access token，跳过（可能导入未完成或已失效）。`);
      continue;
    }
    const res = await queryWebImageHistory({
      accessToken: acct.accessToken,
      proxy,
      limit,
      includeImages,
    });
    if (asJson) {
      console.log(JSON.stringify({ account: safeAccountName(acct.email), result: res }, null, 2));
    } else if (!res?.ok) {
      anyFailed = true;
      console.error(`[${safeAccountName(acct.email)}] 查询失败：${res?.error || "未知原因"}（${res?.error_code || res?.http_status || "-"}）`);
    } else {
      const convs = Array.isArray(res.conversations) ? res.conversations : [];
      const withImages = convs.filter((c) => Number(c.image_count) > 0);
      console.log(`\n=== ${safeAccountName(acct.email)} ===`);
      console.log(`最近会话 ${res.total ?? convs.length} 条，其中含图片 ${withImages.length} 条，图片链接合计 ${res.image_count ?? 0} 个。`);
      for (const c of convs) {
        const imgs = Number(c.image_count) > 0 ? ` [图:${c.image_count}]` : "";
        const prompt = c.prompt ? String(c.prompt).replace(/\s+/g, " ").slice(0, 80) : "";
        console.log(`  - ${fmtTime(c.update_time)}  ${c.title || "(无标题)"}${imgs}${prompt ? "\n      提示词: " + prompt : ""}`);
        if (Array.isArray(c.image_urls) && c.image_urls.length) {
          for (const url of c.image_urls.slice(0, 5)) console.log(`      图片: ${url}`);
          if (c.image_urls.length > 5) console.log(`      ...另有 ${c.image_urls.length - 5} 个链接`);
        }
      }
    }
  }
  if (anyFailed) process.exitCode = 1;
} catch (err) {
  console.error(String(err?.message || "查询失败"));
  process.exitCode = 2;
}

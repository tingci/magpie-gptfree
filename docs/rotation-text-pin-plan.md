# 轮转策略实现面梳理 + `text.pinnedSlots` 改造清单

> **状态：已实现（0.7.0，分支 `fix/pool-rotation-solid`）。**
> 本文保留为「改造前的现状分析 + 设计依据」，行号指向改造前的 `4093c32`。
> 落地后的字段与本文最初设想有一处差异：`text.pinnedSlot`（单个）改成了
> `text.pinnedSlots`（数组，最多 12 个），`fallbackOnFailure` 改名为
> `fallbackToOthers`，并新增 `text.preferCodex`。通俗版说明见
> [what-changed-0.7.0.md](./what-changed-0.7.0.md)。
>
> 基准提交：`origin/fix/image-quota-rotation` = **`4093c32`**（不是 `main`）。
> 文中形如 `4093c32:lib/codex-pool.mjs:305` 的行号取自该提交的文件快照；`main` 上不存在这些文件。
> 本机核对：`~/.config/magpie/plugins/node_modules/magpie-gptfree` 的内容与 `4093c32` 逐字节一致（换行符之外），
> `~/.magpie-gptfree/pool-settings.json` 里 `strategy` 确为 `roundRobin`。以下结论都在这个真实构建上验证过。

---

## 0. 一句话结论

- 轮转策略**只接管 `/images/*`**；`/responses`（聊天）走的是另一段代码，策略卡片对它**零影响**。
- 三张策略卡片在代码层面**只有两种行为**：`quotaFirst` 与「非 quotaFirst」（`preferred` 和 `roundRobin` 走同一条路径）。
- 定时额度巡检**每次都全量扫一遍号池**（`skipped` 恒为 0），因为读错了数据源——你本机 380 条日志正好是这个症状。
- `text.pinnedSlot` 是独立的一条窄路径，**不需要改动生图排序逻辑**，但会触及 8 个文件（4 个后端、1 个 provider 入口、2 个前端、1 处正则导出）。

---

## 1. 先厘清一个容易踩空的事实：工作树 ≠ 你跑的东西

| 对象 | 内容 |
| --- | --- |
| 本仓库工作树 `HEAD` | `main@5e34cde`，**没有**策略/巡检/日志代码 |
| 你实际安装运行的插件 | `~/.config/magpie/plugins/node_modules/magpie-gptfree`，= `4093c32` |
| 差距 | `main` 是分支的祖先，分支 = `main` + 10 个提交 |
| 结论 | `git diff --stat main 4093c32` 有 17 个文件、1922 行增量；**在 `main` 上改轮转代码是无效改动** |

所以所有施工前必须先切到实现分支（或建 worktree）：

```powershell
git worktree add ../magpie-gptfree-rotation origin/fix/image-quota-rotation
# 或
git switch --track origin/fix/image-quota-rotation
```

> 顺带一提：`main` 可以被分支 fast-forward（`main` 是分支祖先，分支上没有落后于 `main` 的提交）。

---

## 2. 分支实现面全景：10 个提交、17 个文件

分支相对 `main` 共 10 个提交（7 个功能提交 + `ca0817e` 和 `646c4b3` 两个合并提交 + `4093c32` 测试收尾）。

### 2.1 逐提交

| 提交 | 主题 | 触碰文件 | 与本清单的关系 |
| --- | --- | --- | --- |
| `e9a1469` | GUI 端口被占用不再拖垮插件加载 | `index.mjs`、`package.json`、`test/provider-entry.test.mjs` | 与轮转无关，属稳定性修复 |
| `185e14f` | GUI 页面能力（session）跨宿主重启存活 | `lib/gui-service.mjs`、`test/gui.test.mjs` | 与轮转无关，但**改了 `createGuiService` 的选项表**，新增能力要接在这张表上 |
| `71b52b6` | 页面侧自愈重连替代「会话过期」死局 | `gui/app.js` | 同上 |
| `5ab9b99` | 格式 | `gui/app.js` | — |
| `8e849f9` | 免费号图片上限按 429 上报，而非误判为内容违规 | `python/image_worker.py`、`python/test_image_worker.py` | **先决条件**：没有它，额度耗尽的号会被当成 content policy 直接终止整次请求 |
| `1663508` | 限流账号给冷却期并 429 故障转移 | `lib/chatgpt-web-image.mjs`、`lib/pool-stats.mjs` | **先决条件**：让「额度为 0」变成可排序的 `limitedUntil` |
| `8ac0448` | 可配置轮转策略 + 定时额度巡检 | `gui/app.js`、`gui/dashboard.html`、`gui/style.css`、`lib/codex-pool.mjs`、`lib/gui-service.mjs`、`lib/pool-settings.mjs`(新)、`lib/quota-sweep.mjs`(新)、`test/policy.test.mjs`(新) | **主体** |
| `4093c32` | 配额转移/冷却/事件日志的测试 | `package.json`、`test/image.test.mjs` | 测试补全 |

### 2.2 文件级职责表

| 文件 | 状态 | 职责（改造时的定位） |
| --- | --- | --- |
| `lib/pool-settings.mjs` | 新增 143 行 | 唯一设置源：`ROTATION_STRATEGIES`、`createDefaultSettings`、`normalizeSettings`、`mergeSettings`、`readSettings`/`writeSettings`（0600 原子写）。**`text.*` 就加在这** |
| `lib/quota-sweep.mjs` | 新增 215 行 | `runQuotaSweep`（单趟）、`startQuotaSweep`（定时器 + `runNow` + `stop`）、`recordEvent`（JSONL 追加 + 2 MiB 轮转） |
| `lib/codex-pool.mjs` | +162 | `resolveRotationSettings`（5 s 缓存）、`logPoolEvent`、`applyRotationStrategy`、`rotateAccountsForTest`、`/images/*` 接线 |
| `lib/gui-service.mjs` | +213 | `STRATEGY_LABELS`、`/api/settings`(GET/POST)、`/api/sweep/run`、`/api/logs`、`startSweeper`/`stopSweeper` |
| `lib/chatgpt-web-image.mjs` | +42 | 400 里夹带的额度上限改判 429；`generateSingle` 的 `startOffset` 偏移 |
| `lib/pool-stats.mjs` | +30 | `DEFAULT_RATE_LIMIT_COOLDOWN_SEC`(1 h)、`MAX_COOLDOWN_SEC`(7 d)、`cooldownSeconds`、保留 `quotaError` 作为停机原因 |
| `gui/dashboard.html` | +62 | 第 4 个 tab `data-tab="policy"` 与 `#policyPanel` |
| `gui/app.js` | +206 | `renderStrategyCards`、`savePolicy`、`runSweepNow`、`renderLogs`、`loadLogs`、自愈重连 |
| `gui/style.css` | +27 | `.strategy-card`、`.log-view` 等 |
| `index.mjs` | +22 | 端口冲突不再是致命错误 |

### 2.3 数据产物（全部在 `MAGPIE_GPTFREE_HOME`，默认 `~/.magpie-gptfree`）

| 文件 | 权限 | 内容 | 是否含凭证 |
| --- | --- | --- | --- |
| `pool-settings.json` | 0600 | `version` / `rotation{strategy,skipRateLimited,respectPreferredSlot}` / `sweep{enabled,intervalMinutes,staleAfterMinutes,pauseDuringImport}` | 否（有测试断言不含 `@` 与 `eyJ`） |
| `pool-events.jsonl` | 0600 | 每行一个事件：`quota_sweep` / `quota_sweep_done` / `image_call`（含 `slot` 哈希、`status`、`code`、`retryAfter`、`tried`） | 否 |
| `pool-stats.json` | 0600 | 按 slot 哈希：`imageQuota`、`limitedUntil`、`restoreAt`、`quotaCheckedAt`、`successCalls`… | 否 |
| `pool.enc.json` + `master.key` | 0600 | AES-256-GCM 加密的账号凭证 | 是（唯一） |

---

## 3. 关键代码路径：生图与文字为什么互不相干

```
Magpie 请求
├── /backend-api/codex/images/generations|edits        → 读 settings.rotation
│   └─ applyRotationStrategy(accounts, stats, {strategy, skipRateLimited, respectPreferredSlot, preferredSlot})
│      ├─ orderAccountsForSlot(..., rotate=true)        循环游标 nextIndex++（模块级单例）
│      ├─ quotaFirst → 按 imageQuota 稳定降序，再把未限流的 preferred 提前
│      └─ skipRateLimited → 把 isAccountRateLimited() 的号整体挪到队尾
│   └─ executeWebImageGeneration({accounts: ordered})   从 ordered[0] 开始试，逐个故障转移
│
└── /backend-api/codex/responses                        ← 完全不读 settings
    └─ orderAccountsForSlot(accounts, preferredSlot, true)   ← 唯一排序，无策略
       ├─ webTextAccounts = ordered.filter(isWebOnlyToken)
       ├─ codexAccounts   = ordered.filter(!isWebOnlyToken)
       ├─ 若 codexAccounts 非空 → 先逐个试 Codex /responses（可能全部失败）
       └─ 否则 / 全部失败 → executeWebTextGeneration(...)
          └─ orderWebTextAccounts()：仅按进程内 429 冷却分三档（fresh / stale / cooled）
```

**这张图就是对你原问题的代码级答案**：文字那一侧没有 `applyRotationStrategy`、没有 `pool-settings.json`、没有 `imageQuota`，只有 `preferredSlot` + 一个进程内冷却表。

---

## 4. 已确认缺陷清单（按修复优先级）

每条都标注了「证据」，其中 D3、D4 有本机真实数据佐证（D3 由 `pool-settings.json` 的实际取值 + 勾选状态推出，D4 由 380 条巡检日志坐实）。

### D1（P0）策略卡片对聊天零影响

- 位置：`4093c32:lib/codex-pool.mjs:918`
- 现状：`/responses` 只有 `orderAccountsForSlot(accounts, preferredSlot, true)`。
- 后果：用户在 GUI 里选「均匀轮转 / 额度优先」只改变画图，聊天永远是「Magpie 首选号在前 + 尾巴轮转」。
- 这正是 `text.pinnedSlot` 要补的洞：不是"再加一个策略"，而是把文字侧的排序第一次变成显式的。

### D2（P0）`preferred` 与 `roundRobin` 在代码上是同一条路径

- 位置：`4093c32:lib/codex-pool.mjs:305-346`
- `applyRotationStrategy` 里 `base = orderAccountsForSlot(accounts, preferredSlot, /*rotate=*/true, …)`，
  之后**只有 `quotaFirst` 分支会重排**；`preferred` 与 `roundRobin` 都直接 `ordered = base`。
- 后果：三张卡片实际只有两种行为。UI 的 `STRATEGY_LABELS.preferred.detail`「其余按轮转跟随」与 `roundRobin.detail`「每次请求从不同账号开始」描述的是同一份代码。

### D3（P0）勾了「尊重首选」之后，「均匀轮转」名不副实

- 位置：`4093c32:lib/codex-pool.mjs:274-285`
- 命中 `preferredSlot` 时返回 `[primary, ...others 旋转]`：**头永远钉死**，只有尾巴转。
- Magpie 在 `index.mjs` 的 loader 里总会把当前选中的账号行作为 `preferredSlot` 传进来，
  而你截图里两个复选框都是勾上的 → 实际效果是「固定头 + 转尾巴」。
- 复现方法（也是回归测试写法）：两个号，`preferredSlot` 指向 A，连续 3 次调用，`ordered[0]` 恒为 A。

### D4（P1）定时巡检永远全量，`staleAfterMinutes` 形同虚设

- 位置：`4093c32:lib/quota-sweep.mjs:76`
  `const lastMs = row.quotaCheckedAt ? Date.parse(row.quotaCheckedAt) : NaN;`
- `row` 来自 `poolRead()` = `listPool()`，而 `lib/pool-vault.mjs:109-115` 写入的字段只有
  `{email, password, totp, accessToken, updatedAt}` —— **从来不含 `quotaCheckedAt`**。
  真正被 `recordQuotaCheck` 更新的 `quotaCheckedAt` 在 `pool-stats.json` 里（`4093c32:lib/pool-stats.mjs:216/233/248`）。
- 证据：`~/.magpie-gptfree/pool-events.jsonl` 里共 380 条 `quota_sweep_done`，**`skipped` 为 0 的比例是 380/380**，
  且每条 `checked` 恒等于 `accounts`（随着导号，`accounts` 从 10 涨到 20：`10/10` 出现 257 次、`20/20` 出现 110 次）。
  也就是从第一天到现在，从来没有一个账号被"跳过刚检测过"过。
- 后果：每 30 分钟对 20 个号各打一次 `/backend-api/conversation/init`。这既是上游风控暴露面，也是纯浪费。
- 为什么测试没抓到：`4093c32:test/policy.test.mjs:87-90` 把 `quotaCheckedAt` 直接塞进了假 `rows`，绕开了真实数据源。

### D5（P1）`invalidateRotationCache` 从未接线，保存策略最多滞后 5 秒

- 位置：`4093c32:lib/gui-service.mjs:148`（选项默认 `null`）、`:675`（`invalidateRotationCache?.()`）；
  `4093c32:lib/gui-service.mjs:887` 的 `startGuiServer({ port, onPoolChange })` **不透传**该选项；
  `index.mjs:43` 也不传。
- 全仓库只有 `cachedRotation = null` 的**声明**（`codex-pool.mjs:49`），从来没有被重新赋值。
- 后果：POST `/api/settings` 的注释声称「下一次生图请求即按新策略」，实际最多滞后 `ROTATION_CACHE_MS = 5000`。
  当前可接受，但做 `text.pinnedSlot` 时**必须一并修好**，否则"钉哪个号"要点保存后等 5 秒才生效，体验上像没生效。

### D6（P2）`nextIndex` 是进程内单例，且图文共用

- 位置：`4093c32:lib/codex-pool.mjs:42`（`let nextIndex = 0`），被 `/images/*` 与 `/responses` 共用。
- 后果：① 一次画图会推进下一次聊天的起始相位；② 进程重启归零 → 重启后第一个请求总是从池首开始；③ 池子增删账号后同一游标值指向不同账号。它不是持久化公平队列，只是近似。

### D7（P2）两号池时尾巴不轮转、游标不推进

- 位置：`4093c32:lib/codex-pool.mjs:279` `if (rotate && others.length > 1)`
- `others.length === 1`（总共 2 个号且命中首选）时直接 `return [primary, ...others]`，既不打乱也**不执行 `nextIndex++`**。
- 对 2 个号而言打乱无意义，但「不推进游标」会让共享游标与其它路径错相位；`others.length === 0`（单号池）同理。

### D8（P2）文字路径没有事件日志

- `logPoolEvent` 只在 `/images/*` 的 `onAccountResult` 里被调用（`4093c32:lib/codex-pool.mjs:859`）；
  `executeWebTextGeneration`（`lib/chatgpt-web-text.mjs`）**没有 `onAccountResult` 钩子**。
- 后果：「运行日志」页永远看不到「这次聊天用的是哪个号」，而这恰恰是 `text.pinnedSlot` 生效与否的唯一可见证据。

### D9（设计正确，但必须显式写明）

- 文字路径**故意不读** `pool-stats.json` 的 `imageQuota`：聊天不消耗生图额度。
- 风险：后续若"顺手统一排序"，会把 `imageQuota=0` 的好号误伤成停机。这条必须写进注释与测试。

---

## 5. 改造清单 A：`text.pinnedSlot`（把「文字钉号」做成显式开关）

### 5.1 字段定义（`lib/pool-settings.mjs`）

```jsonc
{
  "version": 1,
  "rotation": { "strategy": "roundRobin", "skipRateLimited": true, "respectPreferredSlot": true },
  "sweep":    { "enabled": true, "intervalMinutes": 30, "staleAfterMinutes": 120, "pauseDuringImport": true },
  "text": {
    "pinnedSlot": "",          // "" = 不固定（沿用现有 preferredSlot + 尾巴轮转）；否则 "s<10hex>"
    "fallbackOnFailure": true  // true = 固定号失败/冷却时回落到其它号；false = 硬固定，失败即报错
  }
}
```

| 字段 | 类型 | 默认 | 归一化规则 | 语义 |
| --- | --- | --- | --- | --- |
| `text.pinnedSlot` | string | `""` | 必须匹配 `/^s[0-9a-f]{10}$/`，否则回落 `""` | 只影响 `/responses`；存 **slot 哈希**，绝不存邮箱 |
| `text.fallbackOnFailure` | boolean | `true` | 非布尔回落默认 | `false` 时 `executeWebTextGeneration` 只拿到 1 个账号，失败直接返回 |

要点：

- **存 slot tag 不存邮箱**，与 `pool-stats` / `pool-connection` 的脱敏约定一致（`pool-settings.json` 里出现 `@` 会被现有测试断言打掉）。
- 该正则目前在 `lib/pool-connection.mjs:25` 是模块私有的 `SLOT_TAG_RE`。**建议导出为 `POOL_SLOT_TAG_RE` 单一来源**，而不是在 `pool-settings.mjs` 里再抄一份。
- `mergeSettings` 需要新增第三段合并，否则 `POST /api/settings` 会把 `text` 丢掉：

```js
const merged = {
  rotation: { ...base.rotation, ...(patch.rotation ?? {}) },
  sweep:    { ...base.sweep,    ...(patch.sweep ?? {}) },
  text:     { ...base.text,     ...(patch.text ?? {}) },
};
```

### 5.2 读取：把 5 s 缓存改成整体缓存 + 可失效（顺带修 D5）

`4093c32:lib/codex-pool.mjs:58-69` 现在只缓存 `settings.rotation`。改成：

```js
let cachedSettings = null, cachedSettingsAt = 0;
const SETTINGS_CACHE_MS = 5000;

export function invalidateSettingsCache() { cachedSettings = null; cachedSettingsAt = 0; }

async function resolveSettings() {
  const now = Date.now();
  if (cachedSettings && now - cachedSettingsAt < SETTINGS_CACHE_MS) return cachedSettings;
  let settings;
  try { settings = await readSettings(); }
  catch { settings = { rotation: { strategy: "preferred", skipRateLimited: true, respectPreferredSlot: true },
                       text: { pinnedSlot: "", fallbackOnFailure: true } }; }
  cachedSettings = settings; cachedSettingsAt = now;
  return cachedSettings;
}
```

并把 `invalidateSettingsCache` 从 `index.mjs` 经 `startGuiServer` 透传到 `createGuiService({ invalidateRotationCache })`——
**这一处是 D5 的闭环**，`startGuiServer` 的签名要加参数（`4093c32:lib/gui-service.mjs:887`）。

### 5.3 排序：新增一个**只给文字用**的纯函数

```js
/**
 * Pure: 文字侧的账号排序。刻意不接收 stats —— 聊天不消耗生图额度，
 * 用 imageQuota 排序会把额度耗尽但仍可正常对话的号误伤成停机。
 */
export function orderTextAccountsForTest(accounts, options = {}) {
  return orderTextAccounts(accounts, options);
}

function orderTextAccounts(accounts, { pinnedSlot = "", fallbackOnFailure = true } = {}) {
  const list = Array.isArray(accounts) ? accounts : [];
  if (!pinnedSlot) return list;
  const hit = list.findIndex((a) => typeof a?.email === "string" && accountSlotTag(a.email) === pinnedSlot);
  if (hit < 0) return list;                       // 号被删/换邮箱：静默降级为原顺序
  const pinned = list[hit];
  const rest = list.filter((_, i) => i !== hit);
  return fallbackOnFailure ? [pinned, ...rest] : [pinned];
}
```

- `rest` **保留调用方传入的旋转顺序**，所以固定号挂了之后，故障转移仍然是摊开的。
- 命不中必须降级、不抛错——这是「号会被换」的现实决定的（见 D6 与 §6）。

### 5.4 接线：`/responses` 分支（`4093c32:lib/codex-pool.mjs:914-936`）

```js
const settings = await resolveSettings();
const text = settings.text || {};
const base = orderAccountsForSlot(accounts, preferredSlot, true);
const ordered = orderTextAccounts(base, text);

// 关键：固定号是 Web 普号时，不能被排在后面的 Codex 号抢在前头
const head = ordered[0];
const pinnedIsWeb = Boolean(text.pinnedSlot) && head && isWebOnlyToken(head.accessToken);
```

- `pinnedIsWeb === true` → 跳过「先试所有 Codex 号」的老逻辑，直接
  `executeWebTextGeneration(init.body, ordered, { ... , onAccountResult })`。
  否则 `4093c32:lib/codex-pool.mjs:929` 的 `codexAccounts` 过滤会让固定失效（**这是最容易被漏掉的一步**）。
- 固定号是 Codex token → 现有 `for (idx…)` 循环天然从 `ordered[0]` 开始，无需改动。

### 5.5 失败语义

| 场景 | `fallbackOnFailure: true` | `false` |
| --- | --- | --- |
| 固定号 401 | 重登一次；仍失败则换下一个号 | 返回 401 |
| 固定号 429 | 记入 `textCooldownUntil`（默认 60 s），本次换下一个号 | 返回 429（带 `retry-after`） |
| 固定号在冷却窗口内 | 直接被 `orderWebTextAccounts` 排到 cooled 档，本次用其它号 | 同上但无其它号可用 → 429 |
| 固定号已从号池删除 | `findIndex` = -1 → 静默降级为原顺序 | 同左（不报「配置错误」） |

> 注意：`executeWebTextGeneration` 里 **流式已开始后再失败不会换号**（`4093c32:lib/chatgpt-web-text.mjs:760`
> 的分支只推一个 SSE error）。所以「固定号 + 流式中途 429」= 用户看到一条错误，不会自动续到别的号。这条要写进 GUI 提示。

### 5.6 事件日志（补齐 D8）

给 `executeWebTextGeneration` 加上与图片对称的钩子：

```js
// lib/chatgpt-web-text.mjs
export async function executeWebTextGeneration(rawBody, accounts, {
  reauthenticate, signal, worker = runWebTextWorker, proxy = "",
  maxSlowFailovers = MAX_SLOW_FAILOVERS, maxTotalMs = MAX_TOTAL_PROBE_MS,
  pinnedSlot = "",                 // 新增：仅用于给事件打标记，不参与排序
  onAccountResult = null,          // 新增
} = {}) { … }
```

挂钩点（`4093c32:lib/chatgpt-web-text.mjs`）：

| 落点 | 时机 | 上报内容 |
| --- | --- | --- |
| `:861` `outcome.kind === "response"` 前 | 成功 | `{ account, ok: true, httpStatus: 200 }` |
| `:756` `errStatus` 分支（`streamStarted === false`） | 可重试/致命失败 | `{ account, ok: false, httpStatus: errStatus, errorCode: errCode, rateLimited: errStatus === 429, retryAfter }` |
| `:890` `status === 429` 之后 | 记入冷却时 | 同上，`rateLimited: true`（与上表合一即可，避免重复） |
| `:842` / `:878` 重登失败 | 授权失败 | `{ account, ok: false, httpStatus: 401, errorCode: "reauth_failed" }` |

`pinned` 字段由 `pinnedSlot` 与 `accountSlotTag(account.email)` 比较得出，不要靠调用方猜。

`poolFetch` 侧写一行 `{ event: "text_call", slot, ok, status, code, pinned }`。
注意 `logPoolEvent` 在 `NODE_TEST_CONTEXT` 下默认静默（`4093c32:lib/codex-pool.mjs:82`），
测试要用 `setPoolEventsFile(tmp)` 打开，写法照抄 `4093c32:test/image.test.mjs:413-414`。

`gui/app.js` 的 `renderLogs`（`4093c32:gui/app.js:905`）里把前缀从
`event.event === "image_call" ? "生图" : "巡检"` 扩成三态 `生图 / 文字 / 巡检`，
并在 `describeEvent`（`:873`）里对 `pinned === true` 追加一个「钉」标记。

### 5.7 API（`lib/gui-service.mjs`）

- `GET /api/settings`（`4093c32:lib/gui-service.mjs:661`）：把 `accounts` 一并返回，供下拉框渲染：

```js
const snap = await buildAccountsSnapshot();
return json(res, 200, {
  settings, strategies: …, sweep: sweepStatus(),
  accounts: snap.accounts.map(({ slotTag, slotLabel, imageQuota, tokenState }) =>
    ({ slotTag, slotLabel, imageQuota, tokenState })),   // 只回脱敏字段，不回 email
});
```

- `POST /api/settings`（`:669`）：`mergeSettings` 已按段合并，只需确认 `text` 段进入合并；保存后调用 `invalidateRotationCache()`（接上 5.2 后就是 `invalidateSettingsCache`）。
- **校验**：`pinnedSlot` 只做正则校验，**不校验"该 slot 当前是否在池中"**——号可能正在被导入，拒绝会让保存变得脆弱。

### 5.8 GUI 位置（`gui/dashboard.html`：`#policyPanel` 内，`4093c32:gui/dashboard.html:194`）

插在「轮转策略」与「定时额度巡检」之间，作为独立第三块，避免与生图策略混读：

```html
<div class="section-head with-top">
  <h2>文字对话账号</h2>
</div>
<p class="muted tiny">
  只影响 /responses（聊天）。生图仍按上面的轮转策略调度，两者互不干扰。
  留空＝跟随 Magpie 的首选账号；选中某个号＝聊天固定用它。
</p>
<div class="policy-grid">
  <label class="proxy-label" for="textPinnedSlot">
    <span>固定账号</span>
    <select id="textPinnedSlot">
      <option value="">不固定（跟随首选 / 轮转）</option>
      <!-- 由 /api/settings 的 accounts 渲染：value=slotTag, text=slotLabel -->
    </select>
  </label>
</div>
<label class="inline-check"><input type="checkbox" id="textFallback">
  <span>固定账号失败或冷却时，自动回落到其它账号</span></label>
<p id="textPinHint" class="muted tiny"></p>
```

`gui/app.js` 改动点：

| 函数 | 改动 |
| --- | --- |
| `applyPolicyToForm`（`:786`） | 填充 `select` 选项、设 `$("textPinnedSlot").value`、设 `textFallback.checked`（默认勾上）；`textPinHint` 写「当前固定：<slotLabel>」或「未固定」 |
| `savePolicy`（`:811`） | body 增加 `text: { pinnedSlot: $("textPinnedSlot").value, fallbackOnFailure: $("textFallback").checked }` |
| `renderLogs`（`:905`）/ `describeEvent`（`:873`） | 三态前缀 + 「钉」标记 |
| `setup`（`:938`） | 若下拉框支持即时保存：`$("textPinnedSlot")?.addEventListener("change", savePolicy)` |

样式沿用现成的 `.policy-grid` / `.proxy-label` / `.inline-check`，`gui/style.css` 基本不用动（若下拉框外观需要统一，给 `.log-limit` 那条规则加个共用类名即可）。

### 5.9 测试清单（放在 `test/policy.test.mjs` 与 `test/web-text.test.mjs`）

设置层：

1. `createDefaultSettings().text` 为 `{ pinnedSlot: "", fallbackOnFailure: true }`，且 `normalizeSettings(defaults)` 幂等。
2. 非法 `pinnedSlot`（`"alice@example.com"`、`"sZZ"`、`123`）一律回落 `""`。
3. `mergeSettings(current, { text: { pinnedSlot: X } })` 保留未提及的 `rotation` / `sweep`。
4. 写盘后断言文件不含 `@` 与 `eyJ`（沿用现有断言）。

排序层：

5. 命中固定号 → `ordered[0]` 是它；未命中的 rest 保持入参相对顺序。
6. `fallbackOnFailure: false` → 返回长度 1。
7. `pinnedSlot` 指向不存在的号 → 与不固定时完全一致（降级）。
8. **回归**：同一份 accounts + stats 下，`rotateAccountsForTest(..., {strategy:"roundRobin"})` 的结果不因 `text.pinnedSlot` 改变。

接线层（mock `webTextRunner` / `fetcher`，与 `test/web-text.test.mjs` 现有写法一致）：

9. 固定号是 Web 普号、池里还有一个 Codex 号 → **Codex 的 `fetcher` 一次都不被调用**，worker 收到的 `access_token` 是固定号的。
10. 固定号 429 → 用到第二个号，且事件里出现 `{ event: "text_call", pinned: true, status: 429 }`。
11. `fallbackOnFailure: false` + 固定号 429 → 返回 429，且 worker 只被调用 1 次。
12. 生图路径在同一份设置下仍然轮转（用 `test/image.test.mjs` 里 `preferredSlot` 那套断言风格）。

### 5.10 施工顺序

1. `pool-connection.mjs` 导出 `POOL_SLOT_TAG_RE`；`pool-settings.mjs` 加 `text` 段 + 测试（1–4）。
2. `codex-pool.mjs`：`resolveSettings` / `invalidateSettingsCache` 替换 `resolveRotationSettings`；`orderTextAccounts` + 测试（5–8）。
3. `codex-pool.mjs` `/responses` 接线（含 5.4 的 `pinnedIsWeb` 短路）+ 测试（9–12）。
4. `chatgpt-web-text.mjs` 加 `onAccountResult`；`codex-pool.mjs` 写 `text_call` 事件。
5. `gui-service.mjs`：`/api/settings` 带回 `accounts`、透传 `invalidateSettingsCache`；`startGuiServer` 加参数。
6. `gui/dashboard.html` + `gui/app.js` + 少量 CSS。
7. `npm test`、`npm run check`、`python -m unittest discover -s python -p "test_*.py" -v` 全绿（基线 102 条不回归）。
8. 人工验证：在 GUI 里把聊天钉到某号 → 发一句话 → 「运行日志」出现 `text_call` 且 `pinned: true`；
   同时画一张图 → 日志出现 `image_call`，且被用的 **不是** 那个钉住的号（证明两条路径真的隔离）。

---

## 6. 改造清单 B：顺手要修的四条

| 编号 | 文件:行（`4093c32`） | 现状 | 建议改法 | 优先级 |
| --- | --- | --- | --- | --- |
| D4 | `lib/quota-sweep.mjs:76` | 从 vault 行读 `quotaCheckedAt`，恒为 `undefined` → 永远全量 | `runQuotaSweep` 增加 `statsRead = readPoolStats` 依赖，用 `stats.accounts[accountSlotTag(row.email)].quotaCheckedAt` 与 `row.quotaCheckedAt` 取较新者；`startQuotaSweep` 透传。同时改测试：让假数据走 stats 而非 `rows` | **P1** |
| D5 | `lib/gui-service.mjs:887`、`index.mjs:43` | `invalidateRotationCache` 无人接线 | `startGuiServer({ port, onPoolChange, invalidateSettingsCache })` → `createGuiService({ invalidateRotationCache })`；`index.mjs` 从 `codex-pool.mjs` 导入后传入 | **P1**（`text.pinnedSlot` 的前置） |
| D7 | `lib/codex-pool.mjs:279` | `others.length > 1`，两号池不推进游标 | 改成 `others.length > 0`；并给 `nextIndex` 加取模以防火长跑（`nextIndex = (nextIndex + 1) % 1e9`） | P2 |
| D6 | `lib/codex-pool.mjs:42` | 图文共用一个游标、重启归零 | 拆成 `nextIndexImage` / `nextIndexText`，由 `orderAccountsForSlot` 的 `cursor` 参数选择；重启归零可以接受（不值得为此落盘），但要在文档里写明 | P2 |

D2 / D3 属于**产品语义**问题，不是一行代码能修的，建议单独决策后再动：

- 方案 ①（最小改动）：把 `roundRobin` 单独实现成「忽略 `respectPreferredSlot`，纯整池旋转」，让三张卡片真正有三种行为；`preferred` 保持现状。
- 方案 ②（推荐）：保留三张卡片，但把「尊重首选」复选框从 `rotation` 里挪出来，只在 `strategy === "preferred"` 时显示，其余策略下一律视为 `false`，并在 `policyHint` 里明说「当前策略会忽略首选账号」。
- 无论选哪个，都要更新 `STRATEGY_LABELS` 的 `detail` 文案，避免继续承诺代码没做的事。

---

## 7. 风险与兼容

| 风险 | 影响 | 处置 |
| --- | --- | --- |
| 老 `pool-settings.json` 没有 `text` 段 | 归一化会自动补默认值 | 无需迁移脚本；`normalizeSettings` 已容错 |
| 固定号被删除/换邮箱 | slot 哈希变，pin 失效 | 设计上就是静默降级，不报错（5.3） |
| 固定号是唯一可用号且 429 | 聊天直接失败 | `fallbackOnFailure` 默认 `true`；GUI 明示流式中途不换号 |
| 文字钉号后单号扛全部对话 | 该号对话上限消耗更快 | 与生图额度互不影响（D9）；有 60 s 冷却 + 回落 |
| 改 `startGuiServer` 签名 | `index.mjs:43` 与 `:100` 两处调用 | 新增参数给默认值，向后兼容；`test/provider-entry.test.mjs` 已有端口冲突用例可复用 |
| 改 `executeWebTextGeneration` 签名 | `test/web-text.test.mjs` 多处直接调用 | 新参数可选，默认 `null`，现有用例不动 |

---

## 8. 现有测试基线（本机实测）

在 `4093c32` 快照上执行 `node --test test/*.test.mjs`：**102 passed / 0 failed**（Node v24.14.1，约 1.1 s）。

这意味着上述改动必须保持 102 全绿，并为清单 A（12 条）、清单 B（4 条）新增用例。建议在动代码前先跑一次留基线：

```powershell
git worktree add ../magpie-gptfree-rotation origin/fix/image-quota-rotation
cd ../magpie-gptfree-rotation
npm test          # 期望 102 pass
npm run check     # 期望无语法错误
python -m unittest discover -s python -p "test_*.py" -v
```

> 说明：`npm run check` 里的文件清单在 `4093c32` 已包含 `lib/pool-settings.mjs` 与 `lib/quota-sweep.mjs`；
> 若新增文件，记得同步改 `package.json` 的 `check` 脚本，否则新文件不参与语法检查。

---

## 9. 一页速查

```
想改什么                        → 动哪个文件
─────────────────────────────────────────────────────────────
加 text.pinnedSlot 字段          → lib/pool-settings.mjs（normalize + merge + defaults）
让它生效                         → lib/codex-pool.mjs  /responses 分支（+ pinnedIsWeb 短路）
缓存失效（D5）                   → lib/codex-pool.mjs + lib/gui-service.mjs + index.mjs
巡检读错数据源（D4）             → lib/quota-sweep.mjs
两号池游标（D7）                 → lib/codex-pool.mjs:279
文字事件日志（D8）               → lib/chatgpt-web-text.mjs + gui/app.js:905
GUI 控件                         → gui/dashboard.html #policyPanel + gui/app.js applyPolicyToForm/savePolicy
API 返回账号列表                 → lib/gui-service.mjs /api/settings GET
测试                             → test/policy.test.mjs（设置+排序）、test/web-text.test.mjs（接线）
```

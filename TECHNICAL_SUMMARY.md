# 花费 · Expenses — 技术摘要

最后更新：2026-12-11 · app `v11.05` · worker `v10.44`

## 1. 系统组成

| 部分 | 档案 | 部署在 | 说明 |
|---|---|---|---|
| 前端 PWA | `index.html`（单档）、`sw.js`、`manifest.json`、图标 | Cloudflare（`hua-zheng`，静态资源） | 所有画面与计算都在这一个档里 |
| 后端 | `worker.js`（单档、零依赖） | Cloudflare Worker `expense-mail`（Dashboard 直接贴上） | 收银行邮件、截图记账、API、cron、Web Push、**只读 MCP** |
| 资料库 | Cloudflare D1（**跟 Portfolio 共用**） | — | schema 只能加、不能改 |
| 测试 | `validation.mjs` | 本机 / CI | §A–§G + §M，全过才算数 |

D1 资料表（本 app 的）：`app_settings`、`expenses`、`merchant_rules`、`inbox`、`events`、`push_subs`、`offset_rules`。
schema 由 `ensureSchema()` 按 `app_settings.schema_version` 逐步迁移（只加不改）。

Worker 环境变量 / secret：

| 名称 | 类型 | 用途 |
|---|---|---|
| `DB` | D1 binding | 资料库 |
| `APP_TOKEN` | Secret | app 用的 `/api/*`（可读写）。没设 → 全部 503 |
| `MCP_TOKEN` | Secret（v10.44 新增） | `/mcp` 只读端点。≥32 字元。没设或太短 → `/mcp` 整个关着（503） |
| `VAPID_PUBLIC` / `VAPID_PRIVATE` / `VAPID_SUB` | Secret | Web Push |
| `GD_CLIENT_ID` / `GD_CLIENT_SECRET` | Secret | Google Drive 备份 |

## 2. 只读 MCP 端点 `/mcp`（v10.44）

让 Claude（claude.ai「自订 connector」）读记账**汇总**。程式全部在 `worker.js` 档尾「v10.44 只读 MCP 端点」那一段，
对既有代码只有一处插入：`fetch()` 第一行把 `/mcp` 分流给 `mcpHandle()`。

### 2.1 协议

- MCP **Streamable HTTP**，网址 `https://<worker>/mcp`（也接受 `/mcp/`），HTTPS 443。
- 只收 `POST`（JSON-RPC 2.0，可批次），回 `application/json`。其他 HTTP 方法一律 `405`（不提供 SSE 串流）。
- 不保留 session（每个请求独立）。notification → `202`。
- 支援的协议版本：`2025-11-25`、`2025-06-18`、`2025-03-26`（客户端要的在清单里就照它，否则回最新）。
- 方法：`initialize`、`ping`、`tools/list`、`tools/call`；其他 → `-32601`；没有的工具 → `-32602`。

### 2.2 验证

- `Authorization: Bearer <MCP_TOKEN>`。比对用常数时间的 `safeEqual`。
- `MCP_TOKEN` 跟 `APP_TOKEN` **分开**：MCP 的 key 外泄，也只能读汇总，**写不了、看不到明细、开不了 `/api`**。
- 没设 / 短于 32 字元 → `503`（整个关着）；没带或不对 → `401` + `WWW-Authenticate: Bearer`。
- 带 `Origin` 头时必须是 `claude.ai` / `claude.com` / `anthropic.com`，否则 `403`（防 DNS rebinding）。
- token 只认 header，**不认 URL query**。
- 换 key：在 Cloudflare 改 `MCP_TOKEN` → 旧的立刻失效 → 在 claude.ai 删掉 connector 再用新 key 加回去。

### 2.3 只读保证（三道）

1. `/mcp` 在 `fetch()` 第一行就分流，排在 `ensureSchema()`（会写库）之前 → 这条路径不会触发迁移。
2. MCP 区块原始码里没有任何写入关键字（INSERT/UPDATE/DELETE/…），validation 静态扫描。
3. 所有查询经过 `mcpReadOnlyDB()`：只放行「单句、`SELECT` 开头」，其他当场 throw（连 `WITH … DELETE` 也挡）。

### 2.4 只回汇总

绝不回传：商家名、收款人、参考号 / hash、卡号、`raw`、子分类、备注、事项的 note / url / 地点、任何 token。
商家名只在「分类栏是空的 / 无效」的那几行由 SQL 分组带出，交给 `mcpCatKey()` 判断分类（跟 app 一样要看商家记忆、关键字），判断完就丢。
资料在 D1 里用 `GROUP BY (SGT 日期, 类型, 抵扣, 分类, 币种[, 商家])` 聚合，不整包读出。

### 2.5 数字必须跟 app 一模一样

每个算法都是照 `index.html` 逐行搬的（注解写了出处）：

| MCP | app 出处 |
|---|---|
| 分类判断 `mcpCatKey` | `catKey`（退款抵扣 → 支出分类；收入 → 收入分类；支出 → 存的分类 → 商家记忆（app 的通用名单）→ `classifyKeyword`） |
| 换算 SGD `mcpSgd` | `sgdOf`（汇率 = `{...FX_DEF, ...app_settings.fx.rates}`，没汇率 1:1） |
| 分类名 | `normCats` / `applyCats` / `catDef`（名字消毒、查不到 →「其他」） |
| SGT 日期 | `isoDay`；SQL 版 `MCP_SGT_DAY`（带时区 → 换 SGT；没写时区的日期时间 → 当 SGT 本地，跟手机上一样） |
| 月汇总 | `updateHeader`、`buildHeroChip`、`buildCats`、`catPrevSamePeriod`、`catDeltaChip`、`budTag` |
| 预算 | `budRender`、`budDashRender`、`budCol` |
| 每天金额 | `buildCalendar`（支出格 = 支出笔，不扣退款；收入格含退款抵扣） |
| 事项 | `evExpand`、`repOccurrences`、`evShiftDays`、`evModApply`、`evOfDay`（排序也一样） |

照抄的常数（`MCP_APP_FX_DEF`、`MCP_APP_GENERIC`、`MCP_APP_CAT_DEF`、`MCP_APP_INC_DEF`、`MCP_APP_FX_APPROX`、`MCP_APP_REP_MAX`、`MCP_APP_FALLBACK`）
validation 会跟 `index.html` 逐项比对。**以后改 app 的这些算法或常数，`worker.js` 档尾要一起改。**

已知 app 行为（照搬，没有修正）：预算页把「当月所有笔」丢进分类汇总，所以**收入分类跟支出分类同一个 key**（例如两边都有 `invest`）时，
那笔收入会算进该支出分类预算的「已花」。

### 2.6 工具

所有金额 SGD、两位小数；日期一律新加坡时间（+08:00）。

**`get_month_summary(month?)`**（`YYYY-MM`，默认当月）
`total_spent`（= app 首页大数字：支出 − 退款抵扣）、`income_total`（不含退款抵扣）、`balance`、`transaction_count`（当月所有笔）、
`by_currency[]`（原币小计、折 SGD、是否约值 / 没汇率）、
`categories[]`（`key`、`name`、`amount`、`share_pct`、`count`、`vs_last_month{last_month_same_period, change_pct, app_label}`、`budget{limit, used_pct, status, remaining, app_label}`）、
`previous_month{month, total_spent, income_total}`、
`vs_last_month{label, compared_through_day, this_month_spent, last_month_spent, change_amount, change_pct, biggest_change_category, app_chip}`（= app「vs 上月同期」胶囊；app 不显示时 `app_chip` 为 null）、
`fx{rates_date, missing_rate_currencies}`。

**`get_budget_status(month?)`**
`items[]`（照分类表顺序、只列有设上限的：`limit`、`spent`、`remaining`、`used_pct`、`status` = ok / warning（≥80%）/ over（≥100%））、
`total{limit, spent, remaining, used_pct, status}`、`day_of_month`、`days_in_month`。

**`get_daily_totals(days = 7)`**（1–90，到今天为止）
`items[]{date, spent, income}`（= app 日历格子）、`total_spent`、`total_income`。

**`get_upcoming_events(days = 7)`**（1–60，从今天起）
`items[]{date, end_date, time, end_time, all_day, title, recurring, source}`，`source` = `app` / `google` / `ics`。
ICS 订阅和 Google 日历由 worker 每天同步进 `events` 表，所以 MCP 直接从 D1 读，不另外抓网址。

### 2.7 效能

每个工具 1–3 条 SELECT。本机 node:sqlite、2 万笔资料：月汇总约 40–60 ms、预算约 12 ms、90 天每日约 80 ms、事项 < 1 ms
（实际 D1 另加网络延迟）。

## 3. 部署 / 设定

1. **产生 key**：iPhone「密码」App → `+` → 密码栏位会自动给一串强密码 → 复制；做两次拼成一串（≥32 字元），存在「密码」App 里。
2. **Cloudflare**：Workers & Pages → `expense-mail` → Settings → Variables and Secrets → Add →
   Type `Secret`、Name `MCP_TOKEN`、Value 贴上 → Deploy。
3. **更新 worker**：`expense-mail` → Edit code → 全选贴上新的 `worker.js` → Deploy。
4. **自检**：Safari 打开 `https://expense-mail.zhengxian0219.workers.dev/mcp`
   → 看到 `{"error":"unauthorized"}` = 部署好了、key 也设好了；看到 `MCP_TOKEN is not set` = 第 2 步没生效。
5. **claude.ai**（网页版，iPhone 用 Safari 开也行）：Customize（设定）→ Connectors → Add custom connector →
   URL `https://expense-mail.zhengxian0219.workers.dev/mcp` → Sign-in method `API key` → Send as `Authorization: Bearer` → 贴同一串 key → Add。
   对话里用 `+` → Connectors 打开它。

## 4. 测试

```
node validation.mjs              # 全部（§A–§G + §M）
node validation.mjs --only=mcp   # 只跑 /mcp
node validation.mjs -v           # 连通过的也印出来
```

§M（/mcp）做的事：真 `worker.js` + `node:sqlite` 做的 D1 假体 + 刁钻资料（多币种、分类栏空、商家记忆、通用名、退款抵扣、
`+08:00` / `Z` / 没时区 / 只有日期 / `-05:00`、月底月初、未来日期、重复事项、ICS、Google）：
常数 = app；协议与参数检查；验证（没 token / 错 token / 对 token / 没设 / 太短 / 方法 / Origin / body 太大）；
只读（录下全部 SQL 都是 SELECT、没碰 `ensureSchema`、只读代理挡写入）；泄漏扫描（金丝雀字串 + 全部商家名）；
**真 `index.html` 在 Chromium（新加坡时区）读同一个 worker 的 `/api/*`，五个月份的首页 / 分类 / 预算、90 天日历、事项逐项对答案**；
2 万笔速度。需要 Node 22.5+（`node:sqlite`）；②（跟 app 对答案）另需 Playwright + Chromium，没有就只跳过那部分。

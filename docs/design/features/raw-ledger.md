---
title: 原始提及账本
scope: medo-radar
status: active
---

# 原始提及账本

目录：口径与入口 · 分类与优先顺序 · 时间规则 · 守恒与核对 · 限制

## 口径与入口

`GET /api/admin/raw-ledger` 是原始提及的全平台报告数据源，只读、只给管理员。实现在 `apps/api/src/analytics/raw-ledger.service.ts`，纯分类与守恒检查在 `apps/api/src/analytics/raw-ledger.logic.ts`，平台清单与返回类型在 `packages/shared/src/raw-ledger.ts`。它不调用模型、不改状态，也不把 `labels.relevant` 的数量当作原始量。

每行从 `mentions FINAL` 按实际 `platform` 汇总。`RAW_LEDGER_PLATFORMS` 固定列出当前采集与出厂信源会写入的 18 个平台（含 `feed`、`g2`、`trustpilot`、`hn`、`changelog`、`capterra`、`producthunt`），即使零条也保留零值行；数据库若还有清单外平台（例如探索路径写入的 `meta_ad`），追加在固定顺序之后并列入 `checks.extraPlatforms`，不会为了凑 18 行丢 raw。`checks.missingPlatforms` 必须为空。

`AnalyticsService.overview.by.platform` 只统计 `relevant=1` 的标签分布，零相关平台不会出现，口径是相关标签而不是 raw；原始账本单独提供，不改变该旧视图的语义。

返回结构：`asOf` 是本次统计时刻，`activeDays` 为 30；`rows` 每个平台一行，含 `raw`、`invalidUnavailable`、`invalidLink`、`expiredAtFetch`、`expiredInQueue`、`priorityZero`、`eligible`、`terminal`、`waiting`、`technicalFailure`、`pending`、`breakdown` 与展示名 `label`；`totals` 是全部平台之和；`checks` 给出平台完整性、raw 守恒、eligible 守恒和合计守恒结果。

管理员从「运行与预算」的任务页展开「按平台核对全库未结原文」时请求此报告。全库未结为待处理、等待复查与技术失败之和，与单轮增量快照、历史复核范围可能重叠。任务列表轮询不会触发全库扫描。可手动重新核对。筛选只改变平台明细，不改变全库合计或后台执行范围。

## 分类与优先顺序

每个 raw 只归入一个分类。下表从上到下是优先顺序；命中前一行后，不再计入后行。

| 顺序 | 分类 | 判定与来源 | 归入字段 |
| --- | --- | --- | --- |
| 1 | 不可用 | `unavailableSql`（原文删除、锁定、归档、转发、Reddit 原帖关闭等），与生产 `sources()` 同一表达式 | `breakdown.unavailable` → `invalidUnavailable` |
| 2 | 链接无效 | `!publicUrl(url)`；空链接记 `breakdown.missingLink`，非空但不可用记 `breakdown.malformedLink` | `invalidLink` |
| 3 | 线索/证据无效 | `candidateEvidence().match(material).reason` 为 `irrelevant` 或 `suppressed`（人工标无关、档案无效/屏蔽） | `breakdown.invalidLead` → `invalidUnavailable` |
| 4 | 缺少来源标识 | `missingSource(material)` 返回 `missingSource`（缺 `source_id` 或 `source_run`，无法归因） | `breakdown.missingSource` → `invalidUnavailable` |
| 5 | 抓取时已过期 | 按现有 `sourceMaterial` 识别出发布日期，且 `publishedAt < fetchedAt - 30 天`（入库前已经落在窗口外） | `expiredAtFetch` |
| 6 | 优先级为零 | `discoveryPriority(material) === 0`（复用同一纯函数，含预筛、明确拒联、已结束/受限等） | `priorityZero` |
| 7 | 已终态 | `buyer_decision_v2` 最新 `status` 为 `qualified`、`stop`、`stopped`、`exclude`、`excluded`、`unqualified` 或 `evidence` | `terminal` → `eligible` |
| 8 | 等待复查 | 最新 `status` 为 `wait` 或 `waiting`；已有明确 `wait` 时优先于历史拒答标记 | `waiting` → `eligible` |
| 9 | 技术失败 | 最新 `status` 为 `error`、`failed`、`failure`、`technical_failure`、`rejected`；或无终局/等待决定时存在未结的 `discovery_error` 记录；历史回退还认 `discovery_incomplete`（`step=outreach`）的 `rejected` 列表 | `technicalFailure` → `eligible` |
| 10 | 入库后排队过期 | 以上皆非，且 `fetchedAt < now - 30 天`（`sources()` 的取数窗口已过），或按当前时刻 `missingSource(material, now)` 已过期（发布时间随排队老化） | `expiredInQueue` |
| 11 | 待处理 | 通过静态筛选，尚无终局/等待/技术失败决定，仍在 30 天有效窗口内 | `pending` → `eligible` |

聚合恒等式（每行与 `totals` 均成立）：

- `raw = invalidUnavailable + invalidLink + expiredAtFetch + expiredInQueue + priorityZero + eligible`
- `invalidUnavailable = breakdown.unavailable + breakdown.invalidLead + breakdown.missingSource`
- `invalidLink = breakdown.missingLink + breakdown.malformedLink`
- `eligible = terminal + waiting + technicalFailure + pending`

因此 `waiting`、`technicalFailure`、`pending` 不会算作终态；`priorityZero` 从未进入队列，不因后来老化改记 `expiredInQueue`；已有终局或明确等待复查的记录不会因超过 30 天被改写成过期；反过来，静态入口排除（不可用、链接无效、线索无效、缺来源、抓取时已过期、优先级为零）优先于历史决定，避免同一 raw 被重复解释。

### 单条技术失败记录

`apps/api/src/leads/outreach.service.ts` 只对真正发起后失败且当轮记为 `error` 的原文写 `state` 的 `scope='discovery_error'`，`key` 是原文 origin（`platform:external_id`）。`value` 只含四个安全字段：`runId`、`stage`（`extract` 抽取或 `investigate` 深查）、`errorKind`（`classifyErr` 的安全分类，或抽取未返回可用条目时的 `invalid_output`）、`at`（ISO 时间）；不保存上游消息、响应正文、提示词或凭据。

只有实际尝试后报错的条目会写入；未选入、额度/容量暂停后留给后续的 deferred、等待时间窗的 `deadlineHeld` 与等待恢复的 `rejectionHeld` 都没有 `error` 结果，不写该记录。

成功抽取（新提取出事实，或恢复使用已有的提取事实/决定）以及在 `resolve` 得到任何终局或明确 `wait`/`evidence` 决定时，`OutreachService` 会向同一 `scope`/`key` 写入清除标记 `{cleared:true, runId, at}`，作为 `discovery_error` 的最新版本覆盖未结失败；历史行保留用于审计，不物理删除。`RawLedgerService` 读取 `state FINAL` 的这条最新记录：只有未清除且带安全 `errorKind` 的记录才把该原文标为失败；即使恢复后深查仍被时限或容量 deferred、尚无 `buyer_decision_v2` 决定，账本也按清除标记归回 `pending`，不会继续算 `technicalFailure`。同时，已有终局或 `wait`/`evidence` 决定在账本里仍优先于历史失败（兼容早期未写清除标记的记录），恢复后 `technicalFailure` 下降并归入 `terminal`/`waiting` 或 `pending`，聚合恒等式不变。

## 时间规则

- 全部时间与 `ACTIVE_DAYS = 30` 取自 `apps/api/src/leads/outreach.rules.ts`；`sourceMaterial` 与 `missingSource` 直接复用 `apps/api/src/leads/outreach.service.ts` 的导出，不另写一份日期归一化或过期判断。`missingSource` 增加可注入的 `now` 参数只为同时核对抓取时刻与当前时刻，生产调用不传时仍用当前时间。
- 发布日期缺失的现有规则：`published_at` 早于 2000 年、与 `fetched_at` 相差不足 1 秒（旧采集器常用抓取时刻占位）、或晚于 `fetched_at` 时，`sourceMaterial` 视为未核实发布日期（`publishedAt = null`）。这类记录**不**按发布日期过期，只受 `fetched_at` 的 30 天取数窗口约束；`expiredAtFetch` 不包含它们。`expiredInQueue` 同时检查 `fetched_at` 窗口和已核实的 `published_at` 过期。
- 边界与现有筛选一致：`sources()` 要求 `fetched_at >= now() - INTERVAL 30 DAY`，早于截止时刻才算入库后过期；`missingSource` 用严格小于判断 `published_at` 过期。

## 守恒与核对

管理员登录后读取接口（成员与未登录分别返回 403/401）：

```bash
curl -sS -b /tmp/radar-session.cookies http://127.0.0.1:3000/api/admin/raw-ledger \
  | jq '{asOf, activeDays, checks, totals, rows: [.rows[] | {platform, raw, eligible, terminal, pending}]}'
```

- 先看 `checks.missingPlatforms` 为 `[]`，`checks.rawConserved`、`checks.eligibleConserved`、`checks.totalsConserved` 全为 `true`。
- 逐行用 `raw` 对照 ClickHouse 的 `SELECT platform, count() AS raw FROM medo_radar.mentions FINAL GROUP BY platform ORDER BY platform`；把查询结果补上零行平台后应与 `rows[].raw` 一致（库名按环境配置替换）。
- 任何平台都可用恒等式核对：`invalidUnavailable + invalidLink + expiredAtFetch + expiredInQueue + priorityZero + eligible` 应等于该行 `raw`。`totals.raw` 必须等于所有平台 `raw` 之和。
- 自动回归在 `apps/api/test/raw-ledger.test.ts`（空库、18 平台完整性、零行平台、清单外平台、重叠优先顺序、两类过期、未带日期、447 条中 444 条终态的守恒、未结 `discovery_error` 与恢复优先级）、`apps/api/test/raw-ledger-api.test.ts`（管理员鉴权、真实 ClickHouse 分组与状态合并、合计守恒）与 `apps/api/test/outreach-error-ledger.test.ts`（extract/深查失败入库、恢复为终局/wait、deferred 不写失败记录）。

## 限制

- 账本是查询时刻的账面快照。`asOf` 之后新增或老化的 raw 需要重新读取，不从旧响应推断。
- `technicalFailure` 只记录可归因到原文的持久化证据：决定状态、未结 `discovery_error` 或历史 `discovery_incomplete.rejected`。进入持久化的前提是流程已把该原文记成当轮 `error`；进程在写失败记录前崩溃、或没有形成 error 结果的暂停/排队项仍只表现为 `pending`/`waiting`。`discovery_declined` 以提取指纹为键，不能可靠回连原文，不单独计入。
- 终局或 `wait`/`evidence` 决定在账本里始终优先于历史上的 `discovery_error`；如果一条已有终局/等待决定的原文日后因新证据重查再次技术失败，新的未结失败记录会覆盖为 `discovery_error` 最新版本供核对，但账本仍按既有决定状态计，不把该重查失败另计为 `technicalFailure`。
- `invalidLead` 依赖读取当前的 `leads` 与 `lead_evidence`（沿用生产候选的 `candidateEvidence` 门槛与 100000 条证据读取上限），人工后续改标签或档案会改变该桶；历史决定本身不会回写。
- 接口只提供数据源，不改写现有日报/联系页面里的标签统计；报表或看板读取本接口时应保留零值平台与上述聚合字段。

---
title: 社区机会帖（opportunities）
scope: medo-radar
status: active
---

# 社区机会帖（opportunities）

给运营找可以回复的求助帖：Reddit 小商家与无代码版块里，店主或自己在搭的人在找预约 / 询盘页、客户门户 / 轻管理工具，或一般的小商家建站、小应用做法。雷达只采集和判定，不自动回复、不私信；回复由运营用真实账号人工发出。与产品情报、营销各自一套信息源、预算、表和接口（`docs/design/core/architecture.md`「数据集」）。代码在 `apps/api/src/opportunities/`，枚举与纯规则在 `packages/shared/src/opportunities.ts`。

目录：数据表 · 信息源与版规口径 · 采集 · 判定 · 预算与费用 · 定时与任务 · 接口与网页 · 隐私 · 已知限制 · QA · 决策记录

## 数据表

DDL 在 `apps/api/ddl/011_opportunities.sql`，不写 `mentions` 与 `ugc_items`。

| 表 | 存什么 |
| --- | --- |
| `opp_items` | 帖子，`(platform, external_id)` 唯一，目前只有 Reddit。每次搜到都重写一行（`sampled_at` 是版本列），锁帖、归档、评论数是最近一次采样的状态；`first_seen_at` 与最先搜到它的短语 `query` 保留第一次的值。带采样时信息源上的版规口径 `reply_policy` |
| `opp_labels` | 模型判定，一条只留最新一版（`judged_at` 是版本列）：是否合格、场景、发帖人类型、行业、地区线索、是否在问工具、疑似托帖、回复切入点（中文一句）、中文概括、提示词版本；`first_judged_at` 是第一次判定的时间，重判时沿用（周报按它算进哪一期），早于这个字段的旧判定为 0、按 `judged_at` 算 |

`proposals` 同一个 DDL 加了 `dataset` 列（空串是早于它的旧提案），复盘回喂「最近提过什么」时在库里按它筛，只回喂产品情报自己的提案。

## 信息源与版规口径

源类型 `opp_search`，只能放在 `opportunities` 数据集（`StrategyService.validateSource`）。一个源是一个 Reddit 版块，参数：

- `subreddit`（必填）：版块名，不带 `r/`。同一数据集里同一版块只有一个源。
- `queries`（必填）：`|` 分隔的搜索短语。
- `reply_policy`（必填）：版规口径，随每条数据返回，不交给模型判。`can_mention_tool` 可以回复、可以提到工具（必须披露关系）；`advice_only` 只给方法和判断标准，不带链接、不点名自家产品；`no_reply` 只读，不回复。
- `must`（可选）：`|` 分隔的词，帖子里至少含一个才收。

出厂批次 `2026-12-opportunities`（`OPP_SOURCES`，`apps/api/src/strategy/defaults.ts`）：

| 版块 | 口径 | 说明 |
| --- | --- | --- |
| r/nocode、r/vibecoding | 可提工具 | 提到工具要披露关系；r/nocode 调研合格率最高（26%） |
| r/smallbusiness | 只给建议 | 2026-06 起推广性的产品提及会被删、禁止链接 |
| r/squarespace | 可提工具 | 只收嵌入、迁移、导出、第三方集成类问题（`must`）；链接到自己的网站要挂 Self-Promotion flair |
| r/smallbusinessuk、r/AusSmallBusiness、r/smallbusinesscanada | 只读 | 试采源（参数 `trial`），没实测过，先只读、按合格率决定去留 |

搜索短语是调研定的 8 个（website for my business、booking page、booking website、booking app、booking system、portal for clients、CRM、dashboard for clients），加 `app for my business`、`need a website` 两个放宽到一般建站的短语（`OPP_QUERIES`）。竞品社区（各家建站工具官方版块）和明确禁止推广的行业版块不收。

源的去留不另设复盘 Agent：信源状态按「合格且不是托帖」算有用条数（判过的算已打标），预算分配器按每条有用的花费给额度，一直没有合格帖的源会被降频、停抓（`docs/design/features/collection.md`「付费额度」）。试采源是否转正、改口径由负责人看合格率和版规决定。

## 采集

- 每个源对每个短语调一次 Glasser AnyAPI 的 `/reddit.subreddit_search`（`sort=new`，`timeframe=week`），解析 `data.posts`（`apps/api/src/opportunities/parse.ts`）。帖子 id 不合法、不属于这个版块的丢掉。
- **回看按源记**：一个源还没回看过（上线第一轮、之后新加的版块），这一轮对它的每个短语取一次 `timeframe=month` 的最新一页（不翻页，所以是「近 30 天里最新的一页」，不是 30 天全量）。这个源跑完（没有整体失败、没被花费闸门拦在半路）才记进 `state` 的 `('opp', 'backfill').done`；之后每轮只看近一周。手动 `opp_collect` 带 `{"backfill": true}` 让全部源再回看一次。回看也走同一个花费闸门。
- **本地短语过滤**：Reddit 版块内搜索按词匹配、不认短语，搜 `booking page` 会把只含 page 的帖子也带回来。标题与正文里一个场景锚点都没有的（`OPP_ANCHORS`）、没命中 `must` 的不入库，只记条数。
- 一轮里同一个帖子被多个短语搜到只入库一次。每次调用记一行 `usage`（`dataset = opportunities`、`source_id`、抓回与新入库条数）；一个源所有短语都失败才算这一轮失败。

## 判定

- 提示词 `apps/api/prompts/opp_judge_v2.md`（`PROMPT_FILES.opp_judge`，策略中心可覆盖），一批 10 条、串行、每轮最多 20 批，开中档思考（`EFFORT_MID`）。送模型的只有版块、口径、发布天数、标题（≤300 字）和正文（≤2000 字）。
- **合格**：有明确的建站 / 小应用需求、发帖人是需求方（店主、团队负责人、自己在搭的人）、不是招聘外包或卖方自荐。发帖人是卖方（`vendor`）的一律记不合格，代码兜底，不只靠模型。
- **场景**：`booking` 预约 / 询盘 / 报名，`portal` 客户门户 / CRM / 订单会员内部管理，`other_site` 一般建站或小应用。
- **回复切入点**（`reply_angle_zh`）：一句中文，只写从哪个点切入，按这条的版规口径写，不代写回复正文。
- **判定时间**按每批的写入时刻记，不用任务开始的时刻：增量接口按 (判定时间, id) 翻页，一轮里各批同一个时间时，判定进行中被拉过一次的游标会跳过之后写入、id 更小的批次。
- **疑似托帖**（`suspected_planted`）：叙事过于工整、结尾自然引出某个产品这类厂商铺垫帖。照样入库；对外接口默认不返回，网页默认显示并醒目标出（「疑似托帖，回复前核实」），可一键隐藏；首页总览的亮点不放。
- 待判：35 天内还没判过的帖子，加上 7 天内用旧提示词版本判过的帖子。返回逐条容错，一批一条都对不上时任务失败、这一轮停下。
- **评测**：黄金集 `apps/api/evals/golden/opp-judge.jsonl`（只存帖子 id、地址和期望结果；2026-12-07 定 35 条，12-08 补到 40 条）。命令与基线见 `apps/api/evals/README.md`。v1（2026-12-07）在当时 35 条上：合格的 P·R·F1 两遍分别是 1/1/1 与 0.909/1/0.952，场景准确率 0.9，托帖 2 条都检出、误报 2 条。托帖的判据有一部分是对着这 2 条写的，样本少，上线后要用真实误报补黄金集。定稿的 2 条托帖误报（泛问「大家怎么管线索」、问催款做法）黄金集里本来就是不合格帖，不影响合格帖的展示，所以当时提示词没有再收窄。2026-12-08 线上抽样核对后升到 v2（排除个人用途与开发者工作方法，托帖加比较句式线索），黄金集补到 40 条，合格精确率 0.786 → 1.0、召回 1.0 → 0.909，托帖召回 0.5 → 0.75（`apps/api/evals/README.md`「opp_judge_v2」）。

## 预算与费用

- 日预算 `opportunities_daily_usd`（出厂 0.10 美元）与月上限 `opportunities_monthly_usd`（出厂 3 美元），只看机会帖自己的花费（`usage.dataset = opportunities`，Glasser 与模型合计）。默认值在 `DEFAULT_BUDGET`。
- 闸门是按数据集通用的 `PurseService`（`apps/api/src/sources/purse.service.ts`，营销也改用它）：每次 Glasser 调用前先在进程里占 `CALL_RESERVE_USD`、每批判定占 $0.01（每次约 $0.002，一批最坏试 3 次，留了余量），再重查当天与当月的实际花费加上在途占位，到了就不放行，这一类后面的调用记成跳过。Glasser 的占位记完账就放；模型调用的占位要等任务结束把模型费写进 `usage` 之后才放（`TaskContext.releaseAfterUsage`），不然下一批会按还没记账的余额放行；这一批模型费是 0（订阅制模型）就马上放，没有要等的账，留着只会让一轮判定被自己的占位顶到日预算（2026-12-07 首轮回补判到第 8 批就停在 $0.10）。命令行任务与评测的 `--fetch` 在另一个进程里，只按已记账的花费判。
- **估算**（2026-12-07 按营销实测的 Reddit 单价约 $0.00034～0.0004 / 次）：7 个版块 × 10 个短语 = 70 次一轮，约 $0.03；每天两轮约 $0.05，一个月约 $1.5，在日 0.10、月 3 美元以内。第一次回看 30 天是同样 70 次，约 $0.03，只做一次。模型每批约 $0.002，按官方价记账。合格帖按调研估一天 1～2 条。

## 定时与任务

| 时间（UTC） | 北京时间 | 做什么 | 任务 |
| --- | --- | --- | --- |
| 07:20、14:20 | 15:20、22:20 | 采集 → 判定 | `opp_collect`、`opp_judge` |

两个时刻避开产品情报的 daily、morning、Reddit 与营销的打标高峰（共用同一个模型服务，错开不抢并发）。任务种类属于 `opportunities`（`TASK_DATASET`）。手动跑：`pnpm --filter api cli run opp_collect`（手动运行不按健康状态跳过，可带 `{"backfill": true}`）、`pnpm --filter api cli run opp_judge`。

## 接口与网页

- **对外**：`/v1/opportunities/items`（列表）、`/v1/opportunities/items/changes`（增量同步，按判定时间翻页）、`/v1/opportunities/items/reddit/{external_id}`（单条），`@Dataset('opportunities')`，Key 要有这个数据集的授权。参数与字段见 `/v1/docs`「机会帖」。
- **默认口径**：`qualified` 默认 true、`days` 默认 7（1～30）、`open` 默认 false（true 只要没锁、没归档、7 天内的）、`include_planted` 默认 false。疑似托帖不带 `include_planted=true` 时列表不返回、单条 404；增量同步不给正文，只在 `removed` 里列出它的 id（`reason: suspected_planted`；第一次判定就是托帖的也会列出，下游删一个没有的 id 无妨），重判成托帖的帖子下游据此删掉已同步的副本，游标照常前移。
- **字段白名单**：返回对象在 `OppQueryService.view` 里逐个字段列出（`OppItemView`），不返回原始 JSON、来源任务号等内部字段；有测试锁定键集合。
- **网页**：营销下的「机会帖」页（`/marketing/opportunities`，侧栏与营销页的分页标签里都有）。按场景分三栏；视图「可回复 / 全部合格 / 不合格」，默认可回复；按版块和时间筛，疑似托帖默认显示并标出，可勾「隐藏疑似托帖」；每条显示版规口径标签、回复切入点（可复制）、原文（长的先收起）和原帖链接。数据来自 `/api/opportunities/*`，与 `/v1` 同口径。首页总览的机会帖卡片入口指向这一页。

## 隐私

- 不存邮箱和电话：入库前从标题和正文里抹掉，换成「[邮箱已隐去]」「[电话已隐去]」（`scrubContacts`）。电话按 9～15 位数字认，日期时刻、IP、金额与数量区间、紧跟在订单号 / 发票号 / `#` / 货币符号后面的数字不动。只认标准写法的邮箱，「name at gmail dot com」这类变形写法不认。作者只存公开用户名。
- 帖子链接只存 `https://www.reddit.com/r/<版块>/comments/<id>/`，不带标题 slug。
- 不自动回复、不私信、不用个人账号批量操作 Reddit。

## 已知限制

- 非美国小商家版块只是试用，版规没调研过，口径一律只读。
- 托帖判据样本少，可能把正常的经验分享帖判成托帖；被判托帖的仍在库里，可以带 `include_planted=true` 复核。
- 锁帖、归档、评论数只是最近一次搜到时的状态，超过一周没再搜到的帖子不会更新。
- 回看时一个源只要不是整体失败就记成回看过：只有部分短语失败的，失败的那几个短语不再补回看。
- Glasser 调用超时或连不上时拿不到 `charge_usd`，这一次记 $0；如果服务商那边其实已经扣费，`usage` 会偏少，对账以 Glasser 后台为准（与营销同样的写法）。

## QA

<details>
<summary>谁来回复？雷达会不会自动发帖？</summary>

不会。雷达只采集和判定，回复由运营用真实账号人工发出，按每条的版规口径写；提到 MeDo 要披露关系。接口和网页里给的是切入点，不是回复正文。
</details>

<details>
<summary>版规口径是模型判的吗？</summary>

不是。口径写在信息源参数 `reply_policy` 里，按版块的版规由人定，入库时随帖子记下；模型只判合格、场景、托帖和切入点。
</details>

<details>
<summary>花费闸门怎么防止同时跑的任务超支？</summary>

每次调用前先在进程里占一份额度，再按 `usage` 里已记账的花费加在途占位判；模型调用的占位要等模型费写进 `usage` 后才放。命令行任务在另一个进程，看不见在途占位，最坏多花一两次调用的钱。
</details>

<details>
<summary>疑似托帖为什么还入库？</summary>

判托帖有误报。入库后对外接口默认不返回（带 `include_planted=true` 才返回）；网页默认显示并标出「疑似托帖，回复前核实」，由运营判断，误报可以补进黄金集改提示词；不入库就没法复核。
</details>

## 决策记录

- 2026-12-07：机会帖只读、只出线索，不自动回复、不私信；版规口径由人按版块定，写在源参数里随数据返回。
- 2026-12-07：疑似托帖照样入库。`/v1` 默认不返回，`include_planted=true` 才返回；网页默认显示并醒目标出、可一键隐藏（运营要自己判断，判错的漏掉比多看一条代价大）；总览亮点不放。
- 2026-12-07：负责人同意按「目标优先、成本受控」设机会帖预算：日 $0.10、月 $3。
- 2026-12-07：花费闸门抽成按数据集通用的 `PurseService`，营销与机会帖共用一套写法；预算各算各的。
- 2026-12-07：源的去留不另设复盘 Agent，用信源状态里每条合格帖的花费让分配器降频、停抓。

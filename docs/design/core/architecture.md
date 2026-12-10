---
title: 系统架构
scope: medo-radar
status: active
---

# 系统架构

目录：运行拓扑 · 数据集 · 管线 · 定时 · 数据表 · 模型服务 · 网络与凭据 · 成本 · 决策记录

## 运行拓扑

- **单进程**：EKS `eks-sandbox-md-001` 命名空间 `metabase` 里一个 Deployment `medo-radar`（`Recreate` 策略、单副本，因为调度器在进程内，同一时刻只能有一个实例）。它同时托管网页、网页用的 API（`/api`）、对外数据 API（`/v1`）和全部定时任务。没有 CronJob、没有 `/api/internal`，不访问公司内网。
- **数据**：ClickHouse Cloud 库 `medo_radar`。应用账号只授权这个库；`/v1/sql` 另用只读账号（`docs/design/features/open-api.md`「只读 SQL」）。
- **技术栈**：pnpm workspace；`apps/api` NestJS 11（CommonJS 构建），`apps/web` React 19 + Vite + Tailwind v4，`packages/shared` 前后端共用的枚举、API 类型、zod schema 与纯规则函数。代码布局见 `docs/design/modules/index.md`。
- **入口**：
  - 办公网 `https://radar.dev.medo.dev`：没有单独的 DNS 记录，由 Route53 的 `*.dev.medo.dev` 通配别名指向 office NLB，网页与 `/v1` 都在这里，公司网络内免登录。
  - 公网 `https://radar-api.dev.medo.dev`：单独一条 A 别名记录指向 nginx-public 的 NLB，Ingress `medo-radar-api-public` 只转发 `/v1`，一律要 Key。
  - 清单在 `deploy/kubernetes.yaml`，发版方式见 `docs/reference/operations.md`「发版」。

## 数据集

数据集是一类数据的口径：抓什么、怎么判、给谁用。定义在 `packages/shared/src/datasets.ts` 的 `DATASETS`，信息源、预算、任务、对外接口的授权都按它分开。

| 数据集 | 状态 | 原始内容表 | 说明 |
| --- | --- | --- | --- |
| `product_intel` 产品情报 | 已开放 | `mentions` | 本文其余各节讲的主要是它：采集、打标、话题、简报、周报 |
| `marketing_ugc` 营销爆款内容 | 已开放 | `ugc_items` | 各平台起量的内容、对标账号、竞品广告与每日精选，给营销选题用（`docs/design/features/marketing-ugc.md`） |
| `opportunities` 社区机会帖 | 已开放 | `opp_items` | Reddit 小商家与无代码版块里在找预约 / 询盘页、客户门户或建站做法的求助帖，给运营人工回复用（`docs/design/features/opportunities.md`） |

- **信息源**：每个源有 `dataset` 字段（`Source.dataset`），早于数据集的策略快照读取时按 `product_intel` 补上（`withDatasetDefaults`，`apps/api/src/strategy/strategy.service.ts`）。读源必须指明数据集（`StrategyService.sources(dataset, …)`）；hourly、daily、reddit 三条流水线只采 `product_intel` 的源，别的数据集的源即使启用也不会被抓进 `mentions`；营销的三类源（`ugc_search`、`ugc_creator`、`ugc_ads`）只能放在 `marketing_ugc`，由营销采集任务跑；机会帖的 `opp_search` 只能放在 `opportunities`。判断「是不是同一个源」时数据集也算在内：同一个账号在两个数据集里是两个源。
- **内容表**：`mentions`、`labels`、`topics` 这一套表只装产品情报。别的数据集开放时另建原始内容表与标签表，不往 `mentions` 里写：同一条帖子可以同时属于两个数据集，而 `mentions` 按 `(platform, external_id)` 去重、改不了排序键，共用会让后写的数据集把先写的覆盖掉；产品情报的打标、话题、简报和 `/v1` 查询也因此不用加任何过滤。营销的表见「数据表」。
- **预算**：每个数据集一份付费采集日预算，对应策略预算里的哪一项见 `DATASET_DAILY_BUDGET_KEY`；预算分配器按数据集各分各的（`docs/design/features/collection.md`「付费额度」）。出厂预算里还没有的项读出来是 0，那个数据集的付费源分不到额度。月上限也按数据集各算各的（`DATASET_MONTHLY_BUDGET_KEY`）：产品情报是 `monthly_cap_usd`，营销是 `marketing_ugc_monthly_usd`，机会帖是 `opportunities_monthly_usd`，各看各自当月的花费（`usage.dataset`，含模型费）。营销与机会帖每次花钱前都过同一个按数据集的闸门 `PurseService`（`apps/api/src/sources/purse.service.ts`）。
- **费用**：`usage.dataset` 记每笔费用花在哪个数据集上；模型费用按任务种类归属（`TASK_DATASET`，`packages/shared/src/index.ts`），试抓的采集费用记到被试源的数据集；重算信源状态、补出厂名单这类平台级任务不调模型，记空。
- **任务**：每个任务种类属于一个数据集或平台级（`TASK_DATASET`）；营销用 `ugc_*` 一组任务，机会帖用 `opp_collect`、`opp_judge`，不复用产品情报的。
- **复盘与自动停抓**：复盘 Agent、免费源自动停抓只看产品情报的源，它们的判据是按产品情报的「有用」写的；复盘回喂的历史提案也只取产品情报的（`proposals.dataset`）。营销源的收紧与扩张由营销自己的任务做（`docs/design/features/marketing-ugc.md`「对标账号」「主题词」）。
- **对外接口**：每个 `/v1` 接口标明读哪个数据集，Key 按数据集授权（`docs/design/features/open-api.md`「入口与鉴权」）；`/v1/datasets` 只列已开放的。

## 管线

采集 → 打标前收敛（链接去重、规则预筛、发布噪音）→ 打标（相关 → 有用 → 来源角色 → 信号类型 → 产品与赛道，附话题短句与原文引用）→ 归并 → 去重 → 简报与周报 → 复盘 → 质检 → 重算信源状态与额度。

- 采集：`docs/design/features/collection.md`。
- 打标、归并、去重、质检：`docs/design/features/labeling-and-topics.md`。
- 简报与周报：`docs/design/features/reports.md`。
- 复盘与策略：`docs/design/features/strategy.md`。

## 定时

调度器在 API 进程内（`apps/api/src/tasks/scheduler.service.ts`），时间都是 UTC：

| 时间 | 流水线 | 内容 |
| --- | --- | --- |
| 每小时 :07 | hourly | 采 hourly 源（自家产品的 X 提及与官号）→ 打标 → 归并 |
| 10:20、22:20 | reddit | Reddit 社区与关键词；22:20 那一轮另抓已判有用帖子的评论。入库后由下一轮 hourly 打标 |
| 16:00（北京 00:00） | daily | 采全部 daily 源（免费源、X 官号、X 关键词搜索）→ 打标 → 归并 |
| 00:30（北京 08:30） | morning | 打标 → 归并 → 话题去重 → 日报 → 近 7 天简报 → 周报（只在 UTC 周三）→ 复盘 → 质检 → 重算信源状态与额度 |

- 同一种任务同时只跑一个（`TaskBusyError`）；每轮写 `tasks` 表，token 与费用归到该任务（`apps/api/src/tasks/task-context.ts`）。网页手动触发的任务在后台跑，立即返回 `run_id`。
- 任务种类是 `TASK_KINDS`（`packages/shared/src/index.ts`），分派在 `apps/api/src/tasks/pipeline.service.ts`。
- 每次部署都会重启进程、打断正在跑的任务；进程启动时把还标着「运行中」且早于本进程的任务标为失败（「进程重启，任务被中断」），已写下的产物不动。耗时长的任务（2026-10 实测 Reddit 一轮约 20～50 分钟，重新清洗 20 分钟到两小时）要避开发版。
- 营销爆款数据集另有一组定时（04:40、19:40、每小时 :37、05:50、23:50，01:50 补跑当天没出的精选），避开产品情报 daily 与 morning 之后的打标高峰，见 `docs/design/features/marketing-ugc.md`「定时与任务」。
- 社区机会帖 07:20、14:20（北京 15:20、22:20）各采一轮并判定，见 `docs/design/features/opportunities.md`「定时与任务」。
- 进程启动时日志按 UTC 列出全部定时时刻（`describeSchedules`）。
- `MEDO_RADAR_SCHEDULER=0` 关掉调度（本地开发与测试）。

## 数据表

DDL 在 `apps/api/ddl/`，按编号递增，幂等、只增不删，服务启动时自动执行（`MEDO_RADAR_AUTO_DDL`，默认开）；`{{ENGINE}}` 在 ClickHouse Cloud 上映射成 Shared 引擎。

| 表 | 存什么 |
| --- | --- |
| `mentions` | 原始内容，`ORDER BY (platform, external_id)`，按 `published_at` 分区 |
| `labels` | 模型或规则的判断，按 `prompt_version` 区分，含 `track` |
| `label_overrides` | 管理员改过的标签，优先于 `labels` |
| `topics` / `topic_assignments` | 话题（版本行）与内容的话题归属 |
| `reports` / `reports_public` | 日报与近 7 天简报；`reports_public` 是去掉花费的视图 |
| `weekly_reports` | 周报，每次改稿多一个版本（`docs/design/features/reports.md`「周报」） |
| `strategy_versions` / `proposals` | 策略快照与提案（`docs/design/features/strategy.md`） |
| `tasks` / `llm_calls` / `usage` | 任务运行、每次模型调用、按来源与数据集的费用 |
| `source_stats` | 信源运行状态，每天重算 |
| `state` | 采集游标与各类小状态（下表） |
| `feedback` | 访客建议，IP 只存带密钥的哈希 |
| `api_keys` / `api_requests` | 对外 API 的 Key 与调用日志 |
| `ugc_items` / `ugc_snapshots` / `ugc_labels` / `creators` / `ugc_ads` / `ugc_picks` | 营销爆款数据集：原文、互动快照、营销标签、对标账号、竞品广告、每日精选（`docs/design/features/marketing-ugc.md`「数据表」） |
| `opp_items` / `opp_labels` | 社区机会帖：帖子与模型判定（`docs/design/features/opportunities.md`「数据表」） |

`state` 表的 scope：

| scope | 用途 |
| --- | --- |
| `x_cursor` | X 源抓到的最新一条推文 id；中途有页失败时不前移，下一轮重翻 |
| `page_seen` | 订阅源与页面的已见条目、ETag 与 Last-Modified |
| `reddit_comments_done` | 评论已抓过的帖子 |
| `source_mute` | 自动停抓的记录，用于 30 天冷却 |
| `merge_check` | 去重复核判过「不合」的话题对，7 天内不再复核 |
| `seed` | 出厂名单各批次在本环境补过没有 |
| `review` / `audit` | 最近一次复盘结论与质检结果 |
| `ugc_quote` / `ugc_ads` / `ugc_proposed` / `ugc_theme_mute` | 营销：引用链查过的帖子、各广告源上次查询时间、对标账号与主题词提案的冷却、自动停过的主题词 |
| `opp` | 机会帖：哪些源回看过近 30 天（`backfill` 的 `done`） |

- 规则写的标签用 `rule/` 开头的模型名（`rule/no-term` 规则预筛判无关、`rule/duplicate` 重复折叠、`rule/release-noise` 发布噪音、`rule/model-missing` 模型漏判占位），算有用率与自动停抓时不计入。
- `usage` 排序键是 `(dt, provider, source, brand, run_id)`：同一轮里多个源必须各带唯一 `run_id`，否则合并后费用偏小。
- ClickHouse 的写法约束见 `docs/reference/development.md`「ClickHouse 写法」。

## 模型服务

- Vercel AI SDK，只接一家模型服务（`apps/api/src/llm/providers.ts`），只暴露结构化输出一种调用（`apps/api/src/llm/llm.service.ts`）。
- **服务商**：企业模型平台 Databricks AI Gateway 上的 DeepSeek V4.1 Flash（模型名 `system.ai.deepseek-v4-1-flash-1017`，和 DeepSeek 官方的 `deepseek-flash` 是同一版本），OpenAI 兼容端点，按 token 计费。Key、端点、模型名在 Secret 的 `MEDO_RADAR_LLM_*`；Key 或端点没配时调用模型直接报错。**不设兜底**。
- 网关和 DeepSeek 官方接口有两处不一样，适配器在请求与返回上改过来（`gatewayFetch`，2026-12-09 实测）：网关不认 `thinking` 开关，关思考要发 `reasoning_effort: "none"`；缓存命中数放在 `prompt_tokens_details.cached_tokens`，SDK 只读官方的 `prompt_cache_hit_tokens`，不补上缓存就永远记 0、费用高估。
- 网关不认严格 `json_schema`：实际发 `json_object`，schema 注入 system，截断 JSON 有宽松解析兜底。
- **重试**：出错不换服务商，同一个模型最多试 3 次。429、5xx、连不上退避后再试；超时直接再试；schema 不合原样再来；Key 无效或没权限（401 / 402 / 403）不重试，直接报错。
- **思考档位**：在模型提供的档位里取中位，不取最高档（只有 2 档取最低档；超过 2 档取中间，偶数取偏低的那档）。DeepSeek V4.1 Flash 是 `low / high / max`，取 `high`（常量 `EFFORT_MID`，有测试禁止业务服务写死档位）。全部业务调用都用 `EFFORT_MID`：打标、营销打标、机会帖判定、归并、去重、去重复核、简报、周报、复盘、质检。只有失败补救才不思考（开思考却没正文或被截断时下一次关思考；简报、周报正文为空时关思考再生成一次）。开思考时 SDK 会丢掉 `temperature`，所以不传。
- **超时与额度**：思考时单次 600 秒、不思考 300 秒、打标 300 秒（一批 10 条开思考约 20～30 秒）。思考与正文共用输出额度，各环节的上限写在调用处（例如去重 64000、去重复核 16000；打标与营销打标每条 400、机会帖每条 300，另各留 4000 给思考）；开思考却没返回正文时自动关思考重试。
- `llm_calls` 每次调用一行（模型、档位、提示词 sha1、第几次尝试、结果、缓存命中与思考 token、耗时、SDK warning），排查模型问题先查它。

## 网络与凭据

- 集群访问不到公司内网（`*.baidu-int.com`，含 KU 与如流）。需要写 KU、推如流的分发放在开发机上，经公网 API 读雷达（`docs/design/features/reports.md`「分发」）。Monid、模型服务、HN、Product Hunt、各更新页都从集群直连。
- 集群的 ingress-nginx 开了 `use-forwarded-headers`，请求头里的 `X-Forwarded-Host` 可以伪造。所以服务端判断入口只看原始 `Host`（`apps/api/src/open-api/auth.guard.ts`），公网 Ingress 用 `upstream-vhost` 把 Host 固定成 `radar-api.dev.medo.dev`。
- 抓外部页面与订阅源时逐跳检查目标地址，指向内网、回环或元数据地址的请求直接拦掉（`apps/api/src/common/safe-fetch.ts`）。
- 凭据只在 Secret `medo-radar-runtime`（键名见 `deploy/secret.example.yaml`）。

## 成本

- **预算口径**：各项预算的默认值在 `apps/api/src/strategy/defaults.ts` 的 `DEFAULT_BUDGET`，线上以策略中心「预算」页为准；采集额度怎么分见 `docs/design/features/collection.md`「付费额度」。
- **月度闸门**：按数据集各算各的，不用全平台合计。产品情报当月（含模型费）花到 `competitor_stop_usd` 停竞品与领域的付费采集，花到 `monthly_cap_usd` 只留自家产品的采集，打标也停；复盘 Agent 的预算占用与自动加源的花费判据也按产品情报自己的花费对 `monthly_cap_usd` 算。营销花到 `marketing_ugc_monthly_usd` 停营销的采集、快照、基线与打标；机会帖花到 `opportunities_monthly_usd` 停机会帖的采集与判定。各数据集花多少都不停别的数据集。
- **日预算**：每个数据集一份（「数据集」一节）；产品情报的是 `glasser_daily_usd`，自家产品的源不占；营销的是 `marketing_ugc_daily_usd`，估算见 `docs/design/features/marketing-ugc.md`「预算与费用」；机会帖的是 `opportunities_daily_usd`，估算见 `docs/design/features/opportunities.md`「预算与费用」。
- **预算提醒**：闸门的定位是防跑飞，按正常花费的数倍设（2026-12-09 起三个数据集都是日 $5、月 $150，产品情报竞品停采线 $140）。各数据集的预算状态由 `PurseService.status()` 统一算，口径同各自的闸门：本月花到月上限的 80%（`BUDGET_WARN_RATIO`）为「快到上限」，日预算、月上限或竞品停采线到了为「已停」。管理员页面顶部按状态显示黄 / 红横幅（`/api/admin/budget-status`）；开发机每 30 分钟读 `/v1/budget`（要带 Key）单聊管理员：已停每个数据集每道闸门每天一次，快到上限每个数据集每月一次（`docs/design/features/reports.md`「分发」）。
- **采集**：X、Reddit、营销与机会帖经 Monid 按次扣费，以每次调用返回的 `cost.value` 记账。
- **模型**：按 DeepSeek 官方价记账：非峰值输入 $0.15、输出 $0.60、缓存命中的输入 $0.003（每百万 token，策略预算页的 `llm_*_per_1m`）；峰值时段（UTC 周一至周五 01:00–04:00、06:00–10:00）按调用开始时间整体 2 倍（中国法定节假日官方算非峰值，这里不区分，略高估）。思考 token 算在输出里。实际账单以企业模型平台为准。模型费计入各数据集的日预算与月上限（「月度闸门」「日预算」）。
- **量级**（2026-10 按 token 计费时实测）：打标 5249 条 $0.68、16 分钟；归并一轮 800 条约 $0.4、19 分钟；简报与复盘每次约 $0.01～0.03；重新清洗按有用内容条数算，约 1500 条时 $0.5、22 分钟，约 5900 条时要两小时左右。
- 费用在任务结束时才写入 `usage` 与 `llm_calls`：被发版或重启打断的任务，已发生的模型调用不入账，对账以服务商后台为准。
- 费用页 `/api/admin/usage` 与 `usage` 表按来源求和一致。

## 决策记录

- 2026-09-17：模型走公网的 OpenAI 兼容端点，不依赖内网 OneAPI；Agent 运行时用 Vercel AI SDK 进程内调用；CronJob 改为进程内调度器。
- 2026-09-20：思考档位按中位规则定档，不用最高档。
- 2026-10-10：打标开最低档思考在黄金集上比过，召回下降、费用约 2.4 倍，所以打标不开思考（数字见 `apps/api/evals/README.md`）。
- 2026-10-15：模型改成服务商链，不收费的中转在前、ZenMux 兜底。判「有用」中转偏严、打标慢约 4 倍，权衡后仍全部先走中转，模型费用从每天约 $0.75 降到接近 0。
- 2026-10-23：本机评测只钉主服务商，不调 ZenMux：本机和线上是同一把 ZenMux Key，本机调用会在服务商后台显示成线上在调。
- 2026-12-02：付费采集统一经 Glasser，一个账号、一把 Key、按次实收记账。
- 2026-12-04：主服务商由不收费的 OpenAI 兼容中转（gpt-6.1-sol）换成 magpie 网关上的固定组 `group/deepseek-v4-1-flash`，ZenMux 兜底不变，中转整条去掉（适配器、`MEDO_RADAR_OPENAI_*`、`@ai-sdk/openai-compatible`）。主备同一个模型，所以思考档位不再按服务商分别翻译，打标与去重的口径回到 DeepSeek 一套。网关域名是个人域名，只放 Secret 与本机文件。
- 2026-12-07：雷达按数据集组织，先占好营销爆款内容与社区需求帖两个数据集。新数据集另建原始内容表，不和产品情报共用 `mentions`：同一条帖子会同时属于两个数据集，共用一张按帖子去重的表会互相覆盖；各数据集的日预算分开，营销加源不挤占产品情报的额度。
- 2026-12-07：月上限按数据集分，避免营销挤占产品情报：`monthly_cap_usd` 改为产品情报的月上限（键名不变，线上已存的 45 继续有效），营销另设 `marketing_ugc_monthly_usd`（出厂 30）。原来全平台合计的总闸会让营销花多了把产品情报的采集和打标一起停掉。
- 2026-12-07：开放社区机会帖数据集。只读、只出线索，回复由运营人工发；版规口径由人按版块定，写在信息源参数里随数据返回；花费闸门抽成按数据集通用的 `PurseService`，营销改用它。
- 2026-12-09：模型服务换成企业模型平台（Databricks AI Gateway）上的 DeepSeek V4.1 Flash，用公司的 Key；magpie 网关与 ZenMux 都去掉（适配器、`MEDO_RADAR_MAGPIE_*`、`MEDO_RADAR_LLM_FALLBACK_MODEL`、熔断）。不设兜底，出错同一个模型重试；费用按 DeepSeek 官方价含峰值记账。以前主服务商不收费、模型费基本记 0，换过来以后模型费真实计入各数据集的预算。
- 2026-12-09：打标、营销打标、机会帖判定改开中档思考（`EFFORT_MID`），优先效果。真不思考以后在黄金集上比过：打标开 high 有用精确率 0.96（不思考 0.91～0.93）、信号准确率 0.82（0.78～0.80），召回与 F1 相近，费用约 2.4 倍、耗时约 3 倍（数字见 `apps/api/evals/README.md`）。取代 2026-10-10「打标不开思考」的结论。
- 2026-12-09：模型改为全部收费后，预算只防跑飞、效果优先：三个数据集都放大到日 $5、月 $150（竞品停采线 $140），并加超预算提醒（页面横幅 + 如流单聊管理员）。不发邮件：集群到不了公司邮箱。

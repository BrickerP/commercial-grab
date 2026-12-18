---
title: 系统架构
scope: medo-radar
status: active
---

# 系统架构

目录：运行拓扑 · 数据集 · 管线 · 定时 · 数据表 · 模型服务 · 网络与凭据 · 成本 · 决策记录

## 运行拓扑

本页以 GitHub Wizstar 分支为准。服务在办公网 Mac 上用同一个运行包跑两个进程，共用本机 ClickHouse：

| 进程 | 入口 | 做什么 |
| --- | --- | --- |
| API | `apps/api/src/main.ts` | React 网页、成员接口 `/api`、对外只读数据 API `/v1`；启动时执行 DDL。不调度、不执行任务，不调模型，不发付费请求 |
| worker | `apps/api/src/worker.ts` | 调度并执行全部任务，所有模型调用和付费的 Monid 调用都在这里；不开 HTTP 端口 |

两个进程不互相调用，只经数据库交互。网页上要跑的任务（手动运行、信源试抓、补充来源后的重新核查）由 API 写成 `tasks` 表里一条 `queued` 记录，worker 每 3 秒认领一次，沿用同一个 `run_id` 执行；排队之后任务的状态和产物只由 worker 写。worker 每 30 秒把版本、启动时刻和是否在等换版写进 `state` 表，任务页据此显示任务进程的状态。两边都会写的策略版本、提案裁决和商机事件，写之前先拿本机文件锁（`apps/api/src/common/file-lock.ts`），命令行进程也受它约束。

发版时 API 立即换到新版本；worker 收到换版信号后不再认领排队的任务，定时任务照常跑，手上没有任务时退出，由 launchd 按新版本拉起，在跑的任务不被打断。所以换版期间新 API 和旧 worker 会同时运行：库结构只加不删（根 `CLAUDE.md`「硬边界」），旧 worker 不认识的任务种类留在排队中，等新版本执行。拆分的原因、代价和要多个 worker 时的条件见 `docs/design/core/api-worker-split-prd.md`。

网页 `/api` 的成员身份与对外只读数据 API `/v1` 的密钥授权分开。程序只在允许的范围内通过 Monid 和公开页面查证材料。云端编译与本机部署是独立操作，本机的进程、目录与发版回滚见 `docs/reference/operations.md`「本机部署」「本机发版与回滚」。

原 MeDo 云端实例使用 EKS 与 ClickHouse Cloud。集群入口、原有公共报告分发和云端变更规程仅对对应服务有效。两个实例不共用业务数据或部署权限。

## 数据集

`packages/shared/src/datasets.ts` 定义数据集，以及各自的日预算和月上限。

| 数据集 | 用途 | 对外范围 |
| --- | --- | --- |
| `product_intel` | 公开产品与行业材料、打标、话题、竞品广告和产品信号 | 沿用已有对外数据契约 |
| `leads` | 从公开业务信号到主体证据、项目资格、联系与人工跟进 | 档案和项目限授权成员可见 |
| `product_suggestions` | 产品建议、能力对比与人工评审 | 内部使用，不设独立抓取入口 |

- 采集写入 `mentions`。同一原文可以命中多条检索路径，保留首次出处与各次命中位置。产品相关性、行业归类与商机资格各自有判据。常规竞品广告 `ugc_ads` 归属产品情报，写入 `ads`。商机路径的广告检索按自己的采集合同记录来源。
- 费用根据实际任务和数据集写入 `usage.dataset`，见 `packages/shared/src/index.ts` 的 `TASK_DATASET`。平台维护任务与各数据集的业务费用分开。对外授权由 `/v1` 的上下文和独立密钥决定。
- 正式运行范围由当前生效的策略版本和权限共同确定。出厂配置不会替换已有策略。采集、调查和审批的关系见 [策略](../features/strategy.md)。

## 管线

1. 按信源类别执行已启用的常规采集，记录来源、原文与供应商回执。实际检索方法、开销和覆盖时间窗见 [采集](../features/collection.md)。
2. `PipelineService.discover` 调用已获准的商机检索、调查和每日复盘。快速档提取事实，Astra 决定下一步，服务校验动作、预算、证据与联系许可。商业线索与产品情报共用商业调查名额时按来源池交替取用，避免产品情报的高流量把商业线索挤到队尾；不排除任何来源或改动预算。流程和积压口径见 [自主调查](wizstar-discovery.md)。
3. 产品打标、话题归并和去重按 [产品情报规则](../features/labeling-and-topics.md) 运行。合格项目不经过第二套档案推荐。
4. 日报读取实时项目和当日产品要点。定时快照与周报独立生成，见 [报告](../features/reports.md)。展示偏好不进入检索计划、调查名单或费用分配。
5. 周复盘处理超出自动探索授权范围的治理提案。人工基线、规则调整和权限扩大不由商机模型批准。

## 定时

调度器运行在 worker 进程内，每 30 秒按北京时间检查到期任务。时段和重试的唯一执行定义为 `apps/api/src/tasks/schedule-v2.ts` 的 `PIPELINES_V2`，调用链见 `apps/api/src/tasks/pipeline.service.ts`。

| 时间 | 任务 | 处理 |
| --- | --- | --- |
| 每日 00:00 | `daily` | 日采、商机主链、产品打标、话题归并与去重、产品信号、建议、能力变更和信源状态 |
| 每日 01:00、07:00、13:00、19:00 | `community` | 社区采集、获准的下一轮试抓和调查、打标、归并、产品信号、建议与信源状态 |
| 每日 03:00 | `backup` | 按实例备份配置执行 |
| 每日 04:00（默认关闭） | `outreach` 历史批次 | 仅在显式配置授权天数和条数后，按临期优先选一个有限批次；沿用商机调查的任务锁、模型链、策略与付费闸门。当天 04:00 后已有任何 `outreach` 运行时不启动 |
| 每日 09:00 | `digest` | 取已入库材料生成快照，不等待采集结束，随后质检并重算信源状态 |
| 周一 09:00 | `weekly` | 等待正在执行的日报后汇总上一完整自然周 |
| 周日 22:00 | `review` | 生成治理改进提案，交管理员审批 |

同类任务由 worker 进程内的锁防止并发写入；命令行在自己的进程里跑任务，看不到这把锁。网页提交手动任务时，库里同类任务正在运行或排队就拒绝再提交；信源试抓和补充来源后的重新核查可以连续提交，按提交顺序逐个执行。商机调查被占用时由等待方按新时段接手。定时历史复核与人工、增量和回采共用同一把 `outreach` 锁，不并发派发；每轮完成后已落库的终局判定与回执不会再次付费，失败批次当天不自动重发。发版不打断任务（见「运行拓扑」）。worker 被强杀、崩溃或断电时，下次启动把还标着运行中的任务记为被打断，被打断的流水线随后从第一步重跑，outreach 与 discovery 重跑时沿用已有断点。常规漏跑只补当日最近的时段。单步运行、回放与隔离观察都不能冒充生产自然调度。隔离验证关闭 `MEDO_RADAR_SCHEDULER`。

## 数据表

DDL 在 `apps/api/ddl/`，按编号递增，幂等、只增不删，API 进程启动时自动执行（`MEDO_RADAR_AUTO_DDL`，默认开）；实际引擎以相应实例的 DDL 渲染结果为准。

| 表 | 存什么 |
| --- | --- |
| `mentions` | 原始内容，`ORDER BY (platform, external_id)`，按 `published_at` 分区 |
| `labels` | 模型或规则的判断，按 `prompt_version` 区分，含 `track`；`summary_zh` 只承载模型摘要，规则标签的内部理由放在 `rule_reason`，历史规则行保留审计 |
| `label_overrides` | 管理员改过的标签，优先于 `labels` |
| `topics` / `topic_assignments` | 话题（版本行）与内容的话题归属 |
| `reports` / `reports_public` | 历史对外报告和去掉花费的视图 |
| `briefs` | 成员日报的定时快照 |
| `leads` / `lead_evidence` / `lead_events` | 主体、关联证据、人工锁及档案历史 |
| `outreach_events` | 项目推荐、实际核验、撤回与人工进度 |
| `intel_cards` / `product_suggestions` | 产品信号、建议及评审 |
| `capabilities` / `platform_policies` / `change_proposals` | 能力与政策基线及其变更建议 |
| `members` / `annotations` | 成员与人工纠偏 |
| `weekly_reports` | 周报，每次成功生成追加一版，保留历史记录（`docs/design/features/reports.md`「周报」） |
| `strategy_versions` / `proposals` | 策略快照与提案（`docs/design/features/strategy.md`） |
| `tasks` / `llm_calls` / `usage` | 任务运行（`status` 为 `queued`、`running`、`done`、`failed`；网页提交的先记一行 `queued`，`started_at` 是提交时刻，worker 认领后写成开始执行的时刻）、每次模型调用、按来源与数据集的费用 |
| `source_stats` | 信源运行状态，每天重算 |
| `state` | 采集游标与各类小状态（下表） |
| `feedback` | 历史反馈与处理结果 |
| `api_keys` / `api_requests` | 对外 API 的 Key 与调用日志 |
| `ads` | 竞品在 Meta 与 Google 的在投广告（产品情报），按 `(network, ad_id)` 去重，`product` 是竞品 slug（`apps/api/ddl/014_ads.sql`） |

`state` 表的 scope：

| scope | 用途 |
| --- | --- |
| `x_cursor` | X 源抓到的最新一条推文 id；中途有页失败时不前移，下一轮重翻 |
| `page_seen` | 订阅源与页面的已见条目、ETag 与 Last-Modified |
| `reddit_comments_done` | 评论已抓过的帖子 |
| `source_mute` | 低产出免费源停抓提案的记录，30 天内不对同一个源重复提 |
| `merge_check` | 去重复核判过「不合」的话题对，7 天内不再复核 |
| `seed` | 出厂名单各批次在本环境补过没有 |
| `review` / `audit` | 最近一次产品复盘结论与质检结果 |
| `source_hit` / `discovery_*` / `buyer_decision_v2` | 原始命中、检索与调查断点、每条原文最新的决定 |
| `intel` / `intel_cards` | 产品建议与能力对照游标；已经送入卡片模型的原文输入指纹，用于避免同一批已判内容在日采、社区轮和手动任务中重复生成 |
| `observation*` | 隔离运行的封存、时段、缺口及验收摘要 |
| `worker` | worker 的心跳（key `status`）：运行包的提交、启动时刻、最近一次心跳和是否在等换版。超过 `WORKER_STALE_MS`（`packages/shared/src/index.ts`）没更新，任务页提示 worker 不在运行 |

- 规则写的标签用 `rule/` 开头的模型名（`rule/no-term` 规则预筛判无关、`rule/duplicate` 重复折叠、`rule/release-noise` 发布噪音、`rule/model-missing` 模型漏判占位），算有用率与停抓提案时不计入。
- `usage` 排序键是 `(dt, provider, source, brand, run_id)`：同一轮里多个源必须各带唯一 `run_id`，否则合并后费用偏小。
- ClickHouse 的写法约束见 `docs/reference/development.md`「ClickHouse 写法」。

## 模型服务

系统按真实任务和实际命中的模型记账。配置 Astra 6.3 时，商机的搜索规划、调查动作、复核和每日复盘固定使用该模型。其余重活任务遵守独立配置的模型链。重活与快速档各有并发上限，等待模型冷却时释放调用名额。同一模型的恢复探测先串行，网关容量与使用同一服务的其他进程仍需单独衡量。

- `apps/api/src/llm/llm.service.ts` 统一通过 Vercel AI SDK 生成结构化输出。`apps/api/src/llm/providers.ts` 按档位构造模型链。
- 快速档主模型由 `MEDO_RADAR_LLM_MODEL` 指定，默认 `DeepSeek-V4.1-Flash-1214`。打标的备用模型由 `MEDO_RADAR_LLM_LABEL_FALLBACK_MODELS` 指定，默认只选 `MiniMax-M4`；它们复用快速档端点、密钥及同一并发位。网关整体不可用时保留失败批次。
- 网关和 DeepSeek 官方接口有两处不一样，适配器在请求与返回上改过来（`gatewayFetch`，2026-12-09 实测）：网关不认 `thinking` 开关，关思考要发 `reasoning_effort: "none"`；缓存命中数放在 `prompt_tokens_details.cached_tokens`，SDK 只读官方的 `prompt_cache_hit_tokens`，不补上缓存就永远记 0、费用高估。
- 网关不认严格 `json_schema`：实际发 `json_object`，schema 注入 system，截断 JSON 有宽松解析兜底。
- 打标启用了备用链时，每个模型只请求一次。遇到网络错误、超时、429、5xx、无法解析输出或整批无匹配编号时才切换。鉴权错误、其他无效请求和明确的内容过滤都会停止切换。指定模型的评测只用指定模型，其他快速任务沿用原模型重试策略。
- 模型请求走 `apps/api/src/llm/gateway.ts` 的 HTTP/1.1 连接池，每个在途请求一条连接。Node 26 自带的 fetch 默认和网关协商 HTTP/2，并发的模型请求会在一条连接上逐个执行，长思考请求在跑时短请求也排队到超时（2026-12-18 实测）。同时打到网关的请求数由档位并发上限控制。
- `MEDO_RADAR_LLM_API_KEY` 可以写多个 Key（逗号分隔），按请求轮流使用。某个 Key 所属账号的额度用完（网关返回 403 `insufficient_user_quota`）时暂停它 30 分钟，同一请求立即换下一个 Key 重发，不计入重试次数；所有 Key 都用完时按鉴权错误停止。没有单独配重活 Key 且端点相同时，重活档和快速档共用一个 Key 池。
- 打标的思考档位由 `LABEL_EFFORT` 指定为 off；DeepSeek 请求 `reasoning_effort: "none"`，适配器对 MiniMax 改用 low。其他任务默认用中位档 `EFFORT_MID`，商机链的档位见 `PROMPT_EFFORT`。
- DeepSeek 的思考 token 计入 `max_tokens`，各调用点的输出额度按实测的思考加结果长度留出余量。网关对非流式响应约 300 秒断开（HTTP 504）；2026-12-18 回放 DeepSeek-V4.1-Flash-1214 约每秒输出 160 token，单次非流式调用写不出超过约 4.5 万 token，额度再往上加没有用。
- 打标的批量、超时和输出额度见 `docs/design/features/labeling-and-topics.md`「打标」。`llm_calls` 按实际模型记账，备用模型采用 `defaultPriceForModel` 的参考价。
- `llm_calls` 每次调用一行（模型、档位、提示词 sha1、第几次尝试、结果、缓存命中与思考 token、耗时、SDK warning），排查模型问题先查它。
  `transport` 列保存从上游错误安全提取并截断的 `status` / `code` / `type` / `requestId` JSON，
  不保存原始请求、凭据或响应正文；确定性 4xx 不重试并进入既有业务日拒绝缓存。

## 网络与凭据

- 受控文件提供本机运行凭据。API 使用回环地址和受控隧道。会话、代理头与数字员工的只读令牌分别核验。公开材料和提示词都按不可信输入处理。
- 抓取页面与订阅源时逐跳检查实际目标地址，见 `apps/api/src/common/safe-fetch.ts`。禁止访问私域、反查个人联系方式、自动提交表单和发送消息。
- 旧 MeDo 的办公网、公网及专用只读 SQL 账号配置见 `docs/design/features/open-api.md`，不能作为 Wizstar 的默认权限。

## 成本

- 预算默认值见 `apps/api/src/strategy/defaults.ts` 的 `DEFAULT_BUDGET`，以生效策略为准。日预算与月上限按数据集核对，探索还须经过单独的授权与路径合同。预算统计日以 UTC 切换，商机业务日按北京时间。核账时不可混用日期。
- 真实 Monid 采集费用按供应商回执写入。未知计费禁止重买。模型金额由实际调用的输入、输出、缓存用量和相应模型单价估算，失败但有用量的尝试也要归集。没有用量时保留 `usage_not_reported`，不能用已知估算代表最终实付。
- 所有任务在每次模型调用之后就把明细写进 `llm_calls`。任务收尾核算总账；worker 重启收尾被打断的任务时，只补有明细且缺少对应任务总账的记录，记到任务所属的数据集。恢复不重新发起原始已付请求。
- 费用记账、预算闸门和用量统计仍由后端维护；管理员在「运行与预算」核对各数据集额度、预算状态并调整预算、估算单价与并发等处理能力，网页不展示费用明细。跨轮积压看实际最新余量，不能把每轮余量相加。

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
- 2026-12-10：停用营销爆款与社区机会帖两个数据集，代码、表与接口直接删除；竞品在投广告（`ugc_ads`）保留，归到产品情报，写 `ads` 表。复盘的自动采纳与免费源按有用率自动停抓取消，一律出提案等管理员批准（`docs/design/core/wizstar-radar-prd.md`「停用的 MeDo 能力」）。

- 2026-12-15　Wizstar 采用单一项目判断，由授权的商机主链生成可行动结果。产品打标与档案历史单独处理。
- 2026-12-17：打标关闭思考。同一批40条真实待打标内容、同一模型与提示词，单并发时 off/low/high/max 均返回40条；8并发时 off 8批全部返回（319/320条），low 5批返回、3批100秒超时，high与max各只1批返回、7批超时。先恢复标签有效产出，其他角色不据此统一降档。
- 2026-12-18：思考档位回到中位规则：`EFFORT_MID` 取 high，商机链只有最终商业复核用 max。取代 2026-12-17 起所有任务用 max 的配置：DeepSeek 的思考 token 计入 `max_tokens`，max 档常在输出额度内还没写出结果就被截断，或超过网关对非流式响应的 300 秒上限（当日线上流水与回放）。同日模型请求改走 HTTP/1.1 多连接。上一条打标测量时请求还在 HTTP/2 单连接上串行，超时可能来自排队；打标档位计划在 HTTP/1.1 下复测后再定。
- 2026-12-18：网页接口和任务拆成 API 与 worker 两个进程，只经数据库交互，worker 在空闲时跟随发版换版本。原因：打断任务的是进程重启，发版和改配置都要重启（`docs/design/core/api-worker-split-prd.md`「为什么拆」）。

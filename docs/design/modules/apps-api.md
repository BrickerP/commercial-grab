---
title: apps/api 代码档案
scope: medo-radar
status: active
---

# apps/api 代码档案

NestJS 11 后端，同一份代码有三个入口：API 进程（`apps/api/src/main.ts`，网页 API 与对外 API）、worker 进程（`apps/api/src/worker.ts`，调度器和全部任务）和命令行（`apps/api/src/cli.ts`）。两个常驻进程的分工见 `docs/design/core/architecture.md`「运行拓扑」。模块装配在 `apps/api/src/app.module.ts`：`CoreModule`（`CORE_PROVIDERS`）是三个入口共用的服务，`AppModule` 在它上面加控制器，只给 API 用；调度器和排队任务的认领只由 worker 入口启动。

## 目录

| 目录 | 职责 |
| --- | --- |
| `apps/api/src/collectors` | 采集：`monid-client.ts`（Monid 付费采集客户端、分类诊断、GET 回执重试与服务商链）、`endpoint-routes.ts`（源到候选端点的映射）、`source-payment.ts`（预览额度、回执、实际费用和同批复用）、`x.service.ts`、`reddit.service.ts`、`free-sources.service.ts`（HN、Product Hunt、页面、订阅源，带条件请求） |
| `apps/api/src/sources` | 信源运行状态、端点健康与预算：`source-rules.ts`（纯函数 `allocate` 与健康判定）、`endpoint-health.ts`（失败分类、退避与端点状态纯函数）、`endpoint-health.service.ts`（`state` 表 `endpoint_health` 记账、MonidApi 熔断包装）、`source-state.service.ts`（每天重算写 `source_stats`，按源健康与端点退避生成采集计划，低产出免费源出停抓提案）、`purse.service.ts`（按数据集的花费闸门与预算状态） |
| `apps/api/src/discovery` | 读取合同、目录发现、按业务日冻结版本、检索去重、计费回执、复盘与独立增量验收。共用 `PipelineService.discover` |
| `apps/api/src/commands/observe.command.ts` | 对已授权的空白隔离库运行同一商机链。封存版本和排重摘要，按真实时钟读取下一轮版本。`apps/api/src/commands/observation.ts` 核对首发原文、补证和回执 |
| `apps/api/src/labeling` | 打标：规则预筛、重复折叠、模型两级判断、漏判补判 |
| `apps/api/src/topics` | 话题归并、去重（`mergeGate`、`merge_check`）、重新清洗、统计重算、人工改名与合并 |
| `apps/api/src/digest` | 成员日报、定时快照与原有公开报告读取 |
| `apps/api/src/intel` | 产品建议与信号按 ID 查询、解析引用、记录人工评审，维护能力与平台政策 |
| `apps/api/src/weekly` | 周报生成与入库前清理（`sanitize.ts`） |
| `apps/api/src/review` | 复盘 Agent（只出提案）与质检 |
| `apps/api/src/strategy` | 策略版本、提案、出厂默认值（`defaults.ts`：信息源、产品、博主、竞品广告源 `AD_SOURCES`、预算） |
| `apps/api/src/leads` | `outreach.controller.ts` 提供按项目核实的依据、人工进度与管理员审计。`outreach.queue.ts` 按首发与补证分别核算工作量。`outreach.service.ts` 从原文提取事件，`buyer-inquiry.service.ts` 每步由 Astra 决定一个调查动作，`outreach.research.ts` 核验原文、企业和合作入口，`outreach.rules.ts` 做准入校验，`outreach.store.ts` 保留版本、跟进与复盘依据。档案与人工屏蔽继续由 `LeadStore` 读取。`lead-rules.ts` 的 `draftChannelFor` / `legacyDraftProjection` 按真实 `business_contacts` 约束草稿渠道并在读取投影标注历史草稿状态，`GET /api/admin/lead-draft-audit` 提供管理员只读脱敏审计，不返回草稿正文或联系方式原值，不触发回填。`contact-investigation.rules.ts` 与 `contact-investigation.service.ts` 提供公开主体联系调查的独立最小闭环：按公司名、业务上下文和作者公开链接生成带业务限定词的查询计划，经可注入检索与抓取端口做候选收集、同名消歧评分、官网归属核验和官方同域入口候选抽取，状态记录覆盖未调查/调查中/候选待确认/查到官方入口/未找到/失败；目前未接入生产调用链。 |
| `apps/api/src/tasks` | 调度器、定时入口（daily、community、digest 等，以及显式开启的临期优先历史批次 `runScheduledHistory`）与单步任务分派（`pipeline.service.ts`）、任务记录与排队（`tasks.service.ts`）、worker 的认领循环、换版与心跳（`worker.service.ts`）、费用归集（`task-context.ts`） |
| `apps/api/src/llm` | 模型调用：模型服务适配器与网关差异的改写（`providers.ts`）；HTTP/1.1 连接池与多 Key 轮流、额度用完暂停（`gateway.ts`）；总预算、模型缺失快速切换/熔断、保持原档位的结构重试、结构化输出、思考档位、计价（`llm.service.ts`） |
| `apps/api/src/mentions` | 内容入库与读取（`store.service.ts`）、规范化、历史 Web 提及原文补全（`web-hydration.ts` 纯解析/提取/分类，`web-hydration.service.ts` 受控服务） |
| `apps/api/src/analytics` | 原文查询、信源效果、候选产品与社区、步骤报错；`raw-ledger.service.ts` 与 `raw-ledger.logic.ts` 提供原始提及全平台账本，口径见 `docs/design/features/raw-ledger.md` |
| `apps/api/src/http` | 网页用的公开与管理员控制器、会话、周报接口、SPA 兜底（`/v1` 下未知路径返回 problem 404） |
| `apps/api/src/open-api` | 对外 API：鉴权与限流（`auth.guard.ts`）、Key（`keys.service.ts`）、读接口（`v1.service.ts`）、只读 SQL（`sql.service.ts`）、OpenAPI 描述与文档页（`spec.ts`）、调用日志 |
| `apps/api/src/ads` | 竞品在投广告（产品情报）：Monid 步骤与解析（`normalize.ts`）、表读写（`ads.store.ts`，`AdsStore.save` / `list`）、采集（`ads.service.ts`，`AdsService.collect(runId)`，daily 流水线调）、`GET /api/ads` 控制器（`ads.controller.ts`，要登录） |
| `apps/api/src/feedback` | 成员反馈与历史处置 |
| `apps/api/src/common` | 限流器、安全抓取（`safe-fetch.ts`）、跨进程的本机文件锁（`file-lock.ts`）、运行包版本（`release.ts`）、工具函数 |
| `apps/api/src/clickhouse`、`apps/api/src/config` | 数据库客户端、环境变量读取 |
| `apps/api/src/commands`、`apps/api/src/evals` | 命令行（`ddl`、`run`、`topics-refresh`、`eval`、`hydrate-web`）与提示词评测 |
| `apps/api/ddl` | 建表与增量 DDL，按编号递增 |
| `apps/api/prompts` | 提示词默认文件，当前版本见 `PROMPT_FILES`（`packages/shared/src/index.ts`） |
| `apps/api/evals` | 评测黄金集与说明（`apps/api/evals/README.md`） |
| `apps/api/test` | Jest 测试，远端流水线使用隔离 ClickHouse，模型与 Monid 用假实现（`apps/api/test/helpers.ts`） |

## 怎么工作

- 调度器（`apps/api/src/tasks/scheduler.service.ts`）在 worker 里按时间调 `PipelineService` 的 `run`，其中 `daily` 和 `community` 在采集后调用 `PipelineService.discover`。显式配置后，调度器还会在北京时间 04:00 后通过 `runScheduledHistory` 提交一个 `scope: "history"`、`order: "expiry"` 的有限批次；仅当 `outreach`、`pipe_daily`、`pipe_community`、`backfill` 均未占用，且当天 04:00 后没有 `outreach` 运行记录。停用的任务种类仍可按原名查询历史，不接受重新执行。每个任务在 `TaskContext` 里跑，模型与采集费用记到这一轮。
- 网页上的手动运行用 `RunTaskSchema` 和 `checkRunParams`（`apps/api/src/tasks/pipeline.service.ts`）校验，`TasksService.submit` 写一行排队记录就返回 `run_id`。信源试抓（`source_test`）和补充来源后的重新核查（`lead_rejudge`）也这样排队，它们是 `INTERNAL_TASK_KINDS`（`packages/shared/src/index.ts`），不能从「运行与预算」或命令行直接运行。worker 的 `WorkerService.claim` 每 3 秒按提交顺序认领，跳过本版本不认识的种类和本进程正在跑的种类，经 `PipelineService.runQueued` 沿用同一个 `run_id` 执行。命令行 `cli run <kind>` 在自己的进程里直接走 `runOne(kind, by, params)`。
- 换版：worker 收到 SIGHUP（`apps/api/src/worker.ts`）后由 `WorkerService.drain` 停止认领，等 `TasksService.idle()` 和 `SchedulerService.idle()` 都为真时停掉调度器，进程退出。worker 启动时 `TasksService.sweepInterrupted` 把上次被打断的任务记为失败，并按 `llm_calls` 补记缺失的模型费用。
- 策略版本与提案裁决（`apps/api/src/strategy/strategy.service.ts`）、商机事件（`apps/api/src/leads/outreach.store.ts` 的 `write`）在 API 和 worker 里都会写，写之前拿 `FileLocks` 的同名锁（`apps/api/src/common/file-lock.ts`）。
- Monid 端点：`MonidClient` 提取脱敏错误码并在只对明确未扣费的瞬态做有界退避；回执 `GET /v1/runs/:runId` 独立有界重试，可能计费的 POST 不盲重发。`EndpointHealthService` 把每个 `provider+endpoint` 的 `health`/`failure_kind`/`last_success`/`next_retry` 写到 `state` 的 `endpoint_health` scope，并在 X、Reddit、广告、通用 Monid 和 Wizstar 官网采集外层熔断；`SourceStateService.plan` 跳过候选端点全部冷却的源，`refresh` 输出端点数汇总。失败分类与状态见 `docs/design/features/collection.md`「Monid」「健康状态」。
- `mentions` 只存一份原文。商机主链在 `state` 记录检索、补证与决定，按项目追加 `outreach_events`。日报的 `GET /api/brief` 读取实时项目，独立补充今天 `briefs` 的产品要点。
- 历史 Web 提及补全：`WebHydrationService.hydrate(limit, runId, { retryTransient })` 只挑 `platform='web'` 且标题与正文均为空、或 URL 是 Google `/goto|/url` 跳转壳的行。默认只处理 `state` 的 `raw_hydration` scope 里还没有记录的新候选；显式传 `retryTransient: true`（CLI `--retry-transient`）才追加选择可恢复的临时失败：`timeout`、网络/技术失败 `fetch_failed`、`http_failed` 且状态码为 408/429/5xx（旧状态把 429 记在 `access_denied` 时同样按限流重试）。累计尝试最多 3 次（含首次），旧状态没有 `attempts` 按已尝试 1 次计；命中后在本次运行内逐次重试到成功或耗尽。`hydrated`、登录/付费/JS、访问拒绝、搜索页、目标校验失败、非 HTML、正文过短、`too_large` 与重定向无法解析都不重试。`web-hydration.ts` 只解析一次跳转参数并校验公开 http(s) 目标，复用 `safeFetch`（逐跳公网检查、9 秒超时、1.5MB 上限）、`readCapped`、cheerio 与现有日期/正文提取函数，只读 HTML；不调用模型、不外联、不改商机判定。目标缺失/不安全（含凭据、凭据参数、私网）、AI 搜索或搜索结果页直接拒绝；登录、付费、纯 JS、访问拒绝、HTTP/网络/超时/非 HTML/超限与正文过短分别记状态。成功才向 `mentions` 追加一条新的版本行：写入提取的标题、正文与 `raw.raw_hydration` 元数据，Google 跳转壳的 `url` 改为实际落地地址，旧标题/正文/URL 保留在 `raw.raw_hydration.original`，`state` 记录原始来源地址与目标/最终地址；页面没有明确发布日期时 `published_at` 设为新的 `fetched_at`，保持「两者相等即日期未知」的占位约定，有明确日期才写入提取日期；失败只写 `state`，不伪造正文。每次尝试都在 `raw_hydration` scope 留下来源、目标/最终地址、结果、原因与累计 `attempts`、`first_at`、`last_at`（`at` 为最近一次尝试时间），重试耗尽保留最后一次诊断；默认重跑跳过已有状态的行。
- 产品打标写 `labels`，话题归并写 `topics` 和 `topic_assignments`，产品信号与建议写 `intel_cards` 与 `product_suggestions`，周报写 `weekly_reports`。原有 `reports` 供公开报告接口读取。
- 竞品广告：daily 流水线里 `AdsService.collect` 按 `ugc_ads` 源调 Monid，写 `ads` 表，花费按产品情报的闸门（`docs/design/features/collection.md`「信息源类型」）。
- 产品情报以外的数据集每次花钱都先过 `PurseService`（`apps/api/src/sources/purse.service.ts`）；模型调用的占位用 `TaskContext.releaseAfterUsage` 等模型费记账后再放，模型费为 0 的批次马上放。
- 网页 API 从 `AnalyticsService` 读，`/v1` 从 `V1Service` 读，两边读取时都合并 `label_overrides`（管理员改标签的写入在 `apps/api/src/http/admin.controller.ts`）。标签读取统一走 `AnalyticsService.labeledViewSql()`：`summary_zh` 只投影模型标签的摘要，`rule/*` 行投影为空并用 `internal_rule`、`summary_status` 标记，规则理由留在 `labels.rule_reason` 审计；`LeadsService.evidenceList` 的证据摘要口径为 `model`、`model_empty`、`rule_internal`、`unlabeled`、`source_only`，`featured` 排除规则行，`/v1/items` 同步返回 `summary_status`。
- 管理员用 `GET /api/admin/raw-ledger` 读取原始提及账本：`RawLedgerService` 读取 `mentions FINAL`、`leads`/`lead_evidence`、`buyer_decision_v2`、`discovery_incomplete` 与 `discovery_error`，交给纯函数 `buildRawLedger` 逐平台给出互斥分类；筛选与日期口径直接复用 `outreach.service.ts` 导出的候选纯函数和 `unavailableSql`。`OutreachService` 在抽取或深查实际失败时按原文写 `discovery_error`（仅 `runId`/`stage`/`errorKind`/`at` 安全分类），终局或 `wait`/`evidence` 决定在账本里优先于历史失败，口径见 `docs/design/features/raw-ledger.md`。

## 上下游

- 依赖本机 ClickHouse、Monid、快速档与重活档模型服务、各免费来源。
- 被调：网页（`/api`）、其他业务与问雷达 Skill（`/v1`）、开发机分发脚本（`/v1`）。
- API 与 worker 不互相调用：API 写 `tasks` 表的排队记录，读 `state` 表 `worker` 作用域里的心跳（`GET /api/admin/worker`）。
- 配置全部来自环境变量（`apps/api/src/config/config.ts`），本地与线上的变量表见 `docs/reference/development.md`「环境变量」。

## 改它从哪下手

| 要改的 | 从哪开始 | 同时改 |
| --- | --- | --- |
| 加一种信息源 | `apps/api/src/collectors/` 对应采集器，类型在 `packages/shared/src/index.ts` | 预算分配器是否覆盖、`docs/design/features/collection.md`、出厂名单 |
| 改打标或话题逻辑 | `apps/api/src/labeling/labeling.service.ts`、`apps/api/src/topics/topics.service.ts` | 提示词与评测（`docs/reference/prompts-and-evals.md`） |
| 加一个定时任务或任务种类 | `packages/shared/src/index.ts` 的 `TASK_KINDS` 和 `TASK_DATASET`、`apps/api/src/tasks/pipeline.service.ts` 的实际分派。定时入口同步 `apps/api/src/tasks/schedule-v2.ts`；只由网页排队的内部任务加在 `INTERNAL_TASK_KINDS`，在 `PipelineService.runQueued` 里分派 | `docs/design/core/architecture.md`「定时」。新种类在 worker 换到新版本之前留在排队中 |
| 加一处 API 和 worker 都会写的数据 | 写之前拿 `FileLocks.get(<名字>)` 的锁（`apps/api/src/common/file-lock.ts`），锁内先丢掉本进程对这份数据的缓存 | `docs/design/core/api-worker-split-prd.md`「两边的状态」 |
| 加 `/v1` 接口 | `apps/api/src/open-api/v1.service.ts` 写查询，`apps/api/src/open-api/v1.controller.ts` 加路由，`apps/api/src/open-api/spec.ts` 补描述 | `apps/api/test/open-api.test.ts`、`docs/design/features/open-api.md`「改接口时」 |
| 开放一个新数据集 | `packages/shared/src/datasets.ts` 的定义与日预算项；自己的原始内容表与标签表（`apps/api/ddl/`）、采集任务种类、`/v1` 控制器（标 `@Dataset`） | `docs/design/core/architecture.md`「数据集」、`docs/design/features/open-api.md`、出厂预算加日预算项、有真实调用方的网页功能与接口权限 |
| 加表或列 | `apps/api/ddl/` 新增一个编号文件，幂等 | `docs/design/core/architecture.md`「数据表」；只读账号要不要授权 |
| 改预算默认值 | `apps/api/src/strategy/defaults.ts` 的 `DEFAULT_BUDGET` | 已有环境不自动跟随，管理员在「运行与预算」核对后修改 |
| 接入公开主体联系调查 | `apps/api/src/leads/contact-investigation.service.ts`、`apps/api/src/leads/contact-investigation.rules.ts` | 当前独立模块，尚未接入 `BuyerInquiry` 或 `OutreachService`；接入时复用现有检索与 `createSafeContactPageFetcher`，并补真实调用链与持久化测试 |
| 改产品情报价值分等阈值 | `packages/shared/src/index.ts` 里的常量 | 随发版生效，策略中心改不了；同时改引用它的设计文档 |
| 往出厂名单加源或产品 | `apps/api/src/strategy/defaults.ts`：`DEFAULT_SOURCES` 前段的 id 按位置计数，只能往末尾加；新源写进按批次的列表并登记进 `SEED_BATCHES`（新批次 id） | 新批次 id 在已有环境启动时补一次；标了 `products: true` 的批次会把人删掉的产品也补回来，规则见 `docs/design/features/collection.md`「出厂名单」 |

远端测试包含 `apps/api/test/open-api.test.ts` 和商机、日报、核查与权限回归，细节见 `docs/reference/development.md`「测试」。

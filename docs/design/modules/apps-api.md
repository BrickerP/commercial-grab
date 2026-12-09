---
title: apps/api 代码档案
scope: medo-radar
status: active
---

# apps/api 代码档案

NestJS 11 后端，一个进程同时是网页 API、对外 API、调度器和命令行（`apps/api/src/main.ts` 起服务，`apps/api/src/cli.ts` 跑命令）。模块装配在 `apps/api/src/app.module.ts`：`CORE_PROVIDERS` 是服务与命令行共用的部分，控制器只在服务里装。

## 目录

| 目录 | 职责 |
| --- | --- |
| `apps/api/src/collectors` | 采集：`glasser.ts`（付费采集客户端与服务商链）、`x.service.ts`、`reddit.service.ts`、`free-sources.service.ts`（HN、Product Hunt、页面、订阅源，带条件请求） |
| `apps/api/src/sources` | 信源运行状态与预算分配器：`source-rules.ts`（纯函数 `allocate` 与健康判定）、`source-state.service.ts`（每天重算写 `source_stats`） |
| `apps/api/src/labeling` | 打标：规则预筛、重复折叠、模型两级判断、漏判补判 |
| `apps/api/src/topics` | 话题归并、去重（`mergeGate`、`merge_check`）、重新清洗、统计重算、人工改名与合并 |
| `apps/api/src/digest` | 日报与近 7 天简报 |
| `apps/api/src/weekly` | 周报生成与入库前清理（`sanitize.ts`）；「本周营销爆款」一栏经 `UgcStore.hitsIn`、`OppStore.qualifiedIn` 读营销与机会帖的表 |
| `apps/api/src/review` | 复盘 Agent 与质检 |
| `apps/api/src/strategy` | 策略版本、提案、出厂默认值（`defaults.ts`：信息源、产品、博主、营销主题词与广告源、预算；`ugc-creators.ts` 读营销对标账号批次 `ugc-creator-seeds.json`） |
| `apps/api/src/tasks` | 调度器、定时入口（hourly、daily、morning、reddit、营销的 ugc 一组与机会帖的 opp）与单步任务分派（`pipeline.service.ts`）、任务记录、费用归集（`task-context.ts`） |
| `apps/api/src/llm` | 模型调用：模型服务适配器与网关差异的改写（`providers.ts`）；重试、结构化输出、思考档位、计价（`llm.service.ts`） |
| `apps/api/src/mentions` | 内容入库与读取（`store.service.ts`）、规范化 |
| `apps/api/src/analytics` | 概览、内容流、信源效果、冒头的产品与社区、步骤级报错；首页数据集总览（`dataset-overview.service.ts`） |
| `apps/api/src/http` | 网页用的公开与管理员控制器、会话、周报接口、SPA 兜底（`/v1` 下未知路径返回 problem 404） |
| `apps/api/src/open-api` | 对外 API：鉴权与限流（`auth.guard.ts`）、Key（`keys.service.ts`）、读接口（`v1.service.ts`）、只读 SQL（`sql.service.ts`）、OpenAPI 描述与文档页（`spec.ts`）、调用日志 |
| `apps/api/src/opportunities` | 社区机会帖数据集：请求与解析、本地短语过滤、抹联系方式（`parse.ts`）、表读写（`opp.store.ts`）、采集与判定（`opp.service.ts`）、读查询与字段白名单（`opp-query.service.ts`）、`/v1/opportunities` 与 `/api/opportunities` 控制器（`opp.controller.ts`） |
| `apps/api/src/marketing` | 营销爆款数据集：返回解析与请求（`normalize.ts`）、表读写（`ugc.store.ts`）、采集与快照（`ugc-collect.service.ts`）、打标 / 对标账号 / 主题词 / 每日精选（`ugc-curate.service.ts`）、读查询（`ugc-query.service.ts`）、`/v1/marketing` 与 `/api/marketing` 控制器（`marketing.controller.ts`） |
| `apps/api/src/feedback` | 访客建议 |
| `apps/api/src/common` | 限流器、安全抓取（`safe-fetch.ts`）、工具函数 |
| `apps/api/src/clickhouse`、`apps/api/src/config` | 数据库客户端、环境变量读取 |
| `apps/api/src/commands`、`apps/api/src/evals` | 命令行（`ddl`、`run`、`topics-refresh`、`eval`）与提示词评测 |
| `apps/api/ddl` | 建表与增量 DDL，按编号递增 |
| `apps/api/prompts` | 提示词默认文件，当前版本见 `PROMPT_FILES`（`packages/shared/src/index.ts`） |
| `apps/api/evals` | 评测黄金集与说明（`apps/api/evals/README.md`） |
| `apps/api/test` | Jest 测试，对着本地 ClickHouse，模型与 Glasser 用假实现（`apps/api/test/helpers.ts`） |

## 怎么工作

- 调度器（`apps/api/src/tasks/scheduler.service.ts`）按时间调 `PipelineService` 的 `hourly` / `daily` / `morning` / `redditRun` 与营销的 `ugcRun` / `ugcSnapshot` / `ugcEvolve` / `ugcPicks`、机会帖的 `oppRun`；网页「任务与费用」和命令行 `cli run <kind>` 走 `runOne(kind, by, params)`。每个任务在 `TaskContext` 里跑，模型与采集费用记到这一轮。
- 采集写 `mentions` → 打标读未判或需重打的内容写 `labels` → 归并读有用内容写 `topics` / `topic_assignments` → 简报、周报读标签与话题写 `reports` / `weekly_reports`（周报另读营销爆款与机会帖） → 复盘读统计写 `proposals`，自动采纳的写 `strategy_versions`。
- 营销爆款另走一条：`UgcCollectService` 写 `ugc_items` / `ugc_snapshots` / `ugc_ads` → `UgcCurateService` 挑爆款写 `ugc_labels`、推进 `creators`、写提案与 `ugc_picks` → `UgcQueryService` 给 `/v1/marketing` 与 `/api/marketing` 读（`docs/design/features/marketing-ugc.md`）。
- 社区机会帖：`OppService.collect` 写 `opp_items` → `OppService.judge` 写 `opp_labels` → `OppQueryService` 给 `/v1/opportunities` 与 `/api/opportunities` 读（`docs/design/features/opportunities.md`）。营销与机会帖的每次花钱都先过 `PurseService`（`apps/api/src/sources/purse.service.ts`）；模型调用的占位用 `TaskContext.releaseAfterUsage` 等模型费记账后再放，模型费为 0 的批次马上放。
- 网页 API 从 `AnalyticsService` 读，`/v1` 从 `V1Service` 读，两边读取时都合并 `label_overrides`（管理员改标签的写入在 `apps/api/src/http/admin.controller.ts`）。

## 上下游

- 依赖：ClickHouse Cloud、Glasser、模型服务（企业模型平台上的 DeepSeek V4.1 Flash）、各免费来源。
- 被调：网页（`/api`）、其他业务与问雷达 Skill（`/v1`）、开发机分发脚本（`/v1`）。
- 配置全部来自环境变量（`apps/api/src/config/config.ts`），本地与线上的变量表见 `docs/reference/development.md`「环境变量」。

## 改它从哪下手

| 要改的 | 从哪开始 | 同时改 |
| --- | --- | --- |
| 加一种信息源 | `apps/api/src/collectors/` 对应采集器，类型在 `packages/shared/src/index.ts` | 预算分配器是否覆盖、`docs/design/features/collection.md`、出厂名单 |
| 改打标或话题逻辑 | `apps/api/src/labeling/labeling.service.ts`、`apps/api/src/topics/topics.service.ts` | 提示词与评测（`docs/reference/prompts-and-evals.md`） |
| 加一个定时任务或任务种类 | `TASK_KINDS` 与 `apps/api/src/tasks/pipeline.service.ts` | `docs/design/core/architecture.md`「定时」 |
| 加 `/v1` 接口 | `apps/api/src/open-api/v1.service.ts` 写查询，`apps/api/src/open-api/v1.controller.ts` 加路由，`apps/api/src/open-api/spec.ts` 补描述 | `apps/api/test/open-api.test.ts`、`docs/design/features/open-api.md`「改接口时」 |
| 开放一个新数据集 | `packages/shared/src/datasets.ts` 的定义与日预算项；自己的原始内容表与标签表（`apps/api/ddl/`）、采集任务种类、`/v1` 控制器（标 `@Dataset`） | `docs/design/core/architecture.md`「数据集」、`docs/design/features/open-api.md`、出厂预算加日预算项；首页总览的构建函数（`apps/api/src/analytics/dataset-overview.service.ts`）与网页入口（`docs/design/modules/index.md`「apps/web」） |
| 改机会帖的版块、短语、锚点或口径 | 纯规则在 `packages/shared/src/opportunities.ts`，出厂源在 `apps/api/src/strategy/defaults.ts`（`OPP_SOURCES`），解析在 `apps/api/src/opportunities/parse.ts` | `apps/api/test/opportunities.test.ts`、`docs/design/features/opportunities.md` |
| 改营销爆款的门槛、平台或端点 | 纯规则在 `packages/shared/src/marketing.ts`，端点与解析在 `apps/api/src/marketing/normalize.ts` | `apps/api/test/marketing.test.ts`（解析夹具按实测返回结构写）、`docs/design/features/marketing-ugc.md` |
| 加表或列 | `apps/api/ddl/` 新增一个编号文件，幂等 | `docs/design/core/architecture.md`「数据表」；只读账号要不要授权 |
| 改预算默认值 | `apps/api/src/strategy/defaults.ts` 的 `DEFAULT_BUDGET` | 已有环境不自动跟随，线上在策略中心「预算」页改 |
| 改简报页门槛、价值分、自动采纳等阈值 | `packages/shared/src/index.ts` 里的常量 | 随发版生效，策略中心改不了；同时改引用它的设计文档 |
| 往出厂名单加源或产品 | `apps/api/src/strategy/defaults.ts`：`DEFAULT_SOURCES` 前段的 id 按位置计数，只能往末尾加；新源写进按批次的列表并登记进 `SEED_BATCHES`（新批次 id） | 新批次 id 在已有环境启动时补一次；标了 `products: true` 的批次会把人删掉的产品也补回来，规则见 `docs/design/features/collection.md`「出厂名单」 |

测试：`pnpm test`（全部）或 `pnpm --filter api test -- test/open-api.test.ts`（单个文件），细节见 `docs/reference/development.md`「测试」。

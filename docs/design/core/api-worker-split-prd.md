---
title: API 与任务进程分离 PRD（评审稿）
scope: medo-radar
status: draft
---

# API 与任务进程分离 PRD（评审稿）

**评审稿，未实施。** 写「现在」的句子说的是当前代码，其余是计划，按「落地」分步提 PR，由远端 CI 验证。本文不授权任何线上操作。

## 问题

网页、接口、调度和任务执行现在在同一个进程里。换任何版本，哪怕只改了网页，都要重启跑任务的进程；在跑的任务被记成失败，被打断的流水线从第一步重跑。

2026-12-14 23:00 至 12-17 23:00（北京时间）发了 16 次版，其中 7 次碰上在跑的任务；另有 3 次不是发版的重启，其中一次在改模型配置之后。一共打断 25 个任务。连续发版时同一轮反复从头开始，社区流水线有一轮晚了约 3.5 小时才完成。

现在靠 `deploy/wizstar/deploy.sh` 等到没有任务在跑才重启（`docs/reference/operations.md`「本机发版与回滚」），每次发版都要等；直接用 `launchctl` 重启和崩溃都拦不住。

## 设计

计划拆成两个进程，规则如下。

1. **两个进程。** 同一个发布包，两个 launchd 作业：
   - `api`：网页、`/v1` 和管理接口；启动时执行 DDL。
   - `worker`：调度和执行全部任务，所有模型调用和付费的 Monid 调用都在这里；不开 HTTP 端口。
2. **只经数据库交互。** API 写成员操作产生的数据；要跑的任务写成一条「排队中」的任务记录（`tasks` 表加一个状态，不加表）。排队之后，任务的状态和产物只由 worker 写。worker 几秒内认领排队的任务。两边都会写的两处数据另加一把本机文件锁（见「现在靠单进程成立的机制」）。
3. **worker 在空闲时换版本。** `deploy/wizstar/deploy.sh` 先重启 API（新版本的 DDL 在这时执行），再给 worker 发信号。worker 收到后不再认领排队任务，定时任务照常跑；等手上没有任务在跑就退出，由 launchd 按新版本拉起。发版和改配置都这样走。
4. **允许差一个版本。** 换版期间新 API 和旧 worker 同时在跑，所以库结构只加不删（根 `CLAUDE.md`「硬边界」）；旧 worker 不认识的任务类型留在排队中，等新版本执行。
5. **意外重启照旧处理。** worker 被强杀、崩溃或断电后，启动时把还标着「运行中」的任务记为被打断，调度器重跑这一轮。为了被打断也有账，所有任务的模型调用都在每次调用之后写进 `llm_calls`。

付费调用的规则不因拆分改变，以 `docs/design/features/collection.md` 为准。

## 为什么这样拆

- 打断任务的是进程重启。API 随时可以重启；worker 只在空闲时换版本，发版就不会打断任务，也不用人等。
- 选在空闲时换版本，而不是停下新任务、等在跑的跑完：后者在每日流水线跑的几个小时里会让到点的社区流水线一直等着，补跑规则只补当天最近的一个时段（`docs/design/core/architecture.md`「定时」），中间的轮次就丢了。空闲时换只是让旧版本多跑几轮。
- 两个进程不互相调用，一个停了另一个照常工作：worker 停了网页照常可用，API 停了任务照常跑。
- 规则里没有超时、步骤名这类会变的东西，加步骤、改模型超时都不用改这套设计。

## 现在靠单进程成立的机制

拆开后大多只留在一边，不用改：

- 只在 worker 里用：同类任务互斥和调度（`apps/api/src/tasks/tasks.service.ts`、`apps/api/src/tasks/schedule-v2.ts`），模型并发档和冷却（`apps/api/src/llm/concurrency.ts`、`apps/api/src/llm/llm.service.ts`），付费预算的在途占位（`apps/api/src/sources/purse.service.ts`），话题归并互斥（`apps/api/src/topics/topics.service.ts`），探索配额（`apps/api/src/discovery/requests.service.ts`）。前提是模型调用和付费调用都在 worker。命令行（`apps/api/src/commands/commands.ts`）在自己的进程里跑任务，本来就看不到在途占位，这一点不变。
- 只在 API 里用：登录限流（`apps/api/src/common/rate-limit.ts`），成员和 Key 的缓存（`apps/api/src/auth/members.service.ts`、`apps/api/src/open-api/keys.service.ts`）。
- 有时效的缓存：策略缓存 5 秒，信源状态缓存 30 秒（`apps/api/src/strategy/strategy.service.ts`、`apps/api/src/sources/source-state.service.ts`）。另一个进程的改动最多晚这么久生效。

两边都写的有两处，现在靠进程内的锁防止后写的覆盖先写的：

- 策略版本：成员改策略在 API；补出厂名单、发布探索路径在 worker。锁是 `apps/api/src/strategy/strategy.service.ts` 的版本锁。
- 商机事件：成员改进度在 API；任务写推荐、核对和撤回在 worker。锁是 `apps/api/src/leads/outreach.store.ts` 的 `write`。

这两把锁要跨两个进程。两个进程在同一台机器上，计划换成本机文件锁，命令行进程也受它约束。把这些成员操作交给 worker 执行也能做到单方写，但网页上的改动会变成异步，worker 等换版时还要跟着等，代价更大。

## 要改的地方

- `apps/api/src/app.module.ts`：现在 `AppModule` 在 `MEDO_RADAR_SCHEDULER` 打开时装配调度器，`CoreModule` 不带 HTTP、给命令行用。改为 `AppModule` 不再装调度器；新增 worker 入口，用 `CoreModule` 加调度器和排队任务的执行。`MEDO_RADAR_SCHEDULER` 只在 worker 里起作用，关掉时只执行排队任务，本地开发这样用。
- `apps/api/src/main.ts`：`bootstrap` 每次启动都把「运行中」的任务记为被打断（`sweepInterrupted`），预览进程起来也会改正式实例的任务，所以 `deploy/wizstar/preview.sh` 也要先查空闲。改为只在 worker 启动时做。
- `apps/api/src/http/admin.controller.ts`：手动运行（`runOne`，现在在 API 进程里后台跑）和信源试抓（`sampleSource`，同步的付费调用）是 API 里仅有的会跑任务或花钱的两处，改为写排队任务。任务列表的「运行中」现在读 API 进程的内存（`isRunning`），改为读库。`packages/shared/src/run-status.ts` 加「排队中」。
- `apps/api/src/tasks/tasks.service.ts`：只有 `outreach`、`discovery_search`、`discovery_review` 在每次模型调用后写 `llm_calls`，其他任务结束时才写，被打断就丢了。改为全部逐次写。
- 上一节的两把锁换成本机文件锁。
- `deploy/wizstar/`：加 worker 的 launchd 作业，和 API 共用启动脚本与配置文件。`deploy/wizstar/deploy.sh` 重启 API 后给 worker 发信号；删掉 `deploy/wizstar/check-idle.sh`，以及 `deploy/wizstar/deploy.sh`、`deploy/wizstar/preview.sh` 里对它的调用和 `FORCE=1`。
- worker 定期把心跳、版本和是否在等换版写进 `state` 表，任务页显示出来。

## 落地

| 步 | 内容 |
| --- | --- |
| 0 | 现在：发版和改配置后的重启都走 `deploy/wizstar/deploy.sh`，等空闲再重启 |
| 1 | 所有任务逐次记模型调用。和拆分无关，可以先做 |
| 2 | 一次切换到两个进程：改完「要改的地方」，同时更新根 `CLAUDE.md`「当前阶段」、`docs/reference/operations.md`、`docs/design/core/architecture.md` 和 `docs/design/modules/apps-api.md`。不保留单进程的运行方式 |

## 验收

由远端 CI 的测试覆盖；上线后找一次有任务在跑的发版，实测第一项。

| 场景 | 要看到 |
| --- | --- |
| 有流水线在跑时发版 | 网页几秒内换成新版本；这一轮不中断，worker 等手上没有任务时换到新版本 |
| 改配置后用 `deploy/wizstar/deploy.sh` 重启 | 同上 |
| 网页手动运行、试抓 | 先显示排队中，由 worker 执行，结果回到网页 |
| worker 等换版时手动运行，或提交旧 worker 不认识的任务类型 | 任务留在排队中，任务页显示 worker 在等换版；换版后执行 |
| 成员改策略和 worker 写策略同时发生 | 先写的不会被后写的覆盖 |
| 启动预览 | 正式实例的任务状态不变 |
| 强杀 worker | 重启后遗留任务记为被打断，这一轮重跑；被打断前的模型调用都在 `llm_calls` 里 |

## 代价

- worker 换版本要等到它手上没有任务。2026-12-11 至 12-17，最长的一段连续忙了约 11 小时（12-15 0:00–10:44，从 0 点的每日流水线开始）；白天只有社区流水线时最长约 4 小时（12-15 13:00–17:14）。这期间网页和接口已经是新版本。急着上线任务代码时可以强制重启 worker，代价是打断在跑的任务。
- 试抓从同步变成提交后等结果，网页要加「试抓中」。
- 多一个 launchd 作业要维护；两处写入的锁从进程内换成文件锁。

## 什么时候才需要多个 worker

现在不需要。任务的耗时主要在模型调用上，`apps/api/src/llm/concurrency.ts` 按档位限制同时打到网关的调用数，为的是不触发 429 和 503；多开 worker 只会多发并发请求，不会更快。要在第二台机器上跑任务，或者单个 worker 的 CPU、内存成了瓶颈时再评审。到时：

- 认领排队任务要放进支持事务和唯一约束的数据库。ClickHouse 写入不是条件更新，读和写之间没有锁，两个 worker 会认领同一个任务。
- 「现在靠单进程成立的机制」里只在 worker 用的那些，以及两把本机文件锁，要改成跨机器共享。
- API 与 worker 的边界和排队任务的写法不变。

## 决策记录

- 2026-12-18：网页接口和任务拆成两个进程，不互相调用，worker 在空闲时跟随发版换版本。原因：打断任务的是进程重启；在单进程里做排空和逐步骤续跑需要的规则多得多，还要依赖每一步的内部做法。
- 2026-12-18：不引入事务数据库、多个 worker 和租约。原因：只有一个 worker 时没有认领冲突。
- 2026-12-18：模型调用超时照常重试或换模型（`apps/api/src/llm/llm.service.ts`）。原因：2026-12-01 至 12-18 约 740 次超时，单次调用的中位费用是 $0.0036，停下等人工的代价远大于重发。
- 2026-12-18：原评审稿的外部调用账本、状态与原因码、历史积压三节删除。付费调用以 `docs/design/features/collection.md` 为准，历史复核以 `docs/design/core/wizstar-discovery.md` 为准。

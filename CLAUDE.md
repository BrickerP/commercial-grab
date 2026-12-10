# MeDo 雷达（medo-radar）

> 仓库级协作入口，每个 Agent 开工都读：项目定位、当前阶段、硬边界、协作规则和文档路由。`AGENTS.md` 是指向本文件的相对软链接，禁止双写。往这里加内容之前先判断是不是每个 Agent 都要知道：不是的写进对应的文档，这里只留一句指过去。

## 项目定位

MeDo 雷达是 MeDo 的外部公开数据底座：统一从公开渠道采集内容，模型判断、归并后按数据集提供给团队和其他业务，重点是做营销 Agent 的数据底座。新的抓取需求由雷达统一接入，不各自买数据、写爬虫。三个数据集：

- **产品情报**（`product_intel`）：Agent 领域的需求、卡点、各家产品动作和可学做法，来自 X、Reddit、Hacker News、Product Hunt、更新页与博客等；归并成话题，写成日报、近 7 天简报和周报。
- **营销爆款**（`marketing_ugc`）：各平台正在起量的内容、对标账号、竞品广告与每日精选，给营销选题和营销 Agent 用。
- **社区机会帖**（`opportunities`）：Reddit 上小商家要做预约 / 询盘页、客户门户这类东西的求助帖，附版规口径。

抓什么、怎么判、花多少钱都在带版本的策略里，各数据集分开记预算；产品情报的复盘 Agent 每天提改法。结果通过网页 `https://radar.dev.medo.dev` 和只读数据 API（`/v1`）提供。

- 产品口径（读者、信号类型、赛道、「有用」的判据）以 `docs/design/core/product.md` 为准。
- iCode 仓库 `baidu/miaoda/medo-radar`，iCafe 卡 `MIAODA-178209`。

## 当前阶段

- 线上在跑：EKS `eks-sandbox-md-001` 命名空间 `metabase` 里一个 Deployment，数据在 ClickHouse Cloud 库 `medo_radar`。master 合入后 iPipe 流水线自动发版（`docs/reference/operations.md`「发版」）。
- 三个数据集都已上线，网页与 `/v1` 都能读；营销对标账号的起步名单（171 个 X 账号）2026-12-08 已入库（`docs/design/features/marketing-ugc.md`「对标账号」）。
- 对外数据 API 已开放，现有调用方见 `docs/design/features/open-api.md`「Key」。接入方看的说明在 KU「MeDo 雷达数据平台：接入与共建指南」。
- 文档写的是线上现在的样子。除代码与验证证据证明外，不得把规划能力写成已实现，不虚构命令、接口或部署事实。

## 硬边界

- **凭据**：只放在集群 Secret `medo-radar-runtime` 与本机受控文件，不写进代码、日志、测试、文档、提交信息和对话。读 Secret 或本机凭据只用脚本读进内存，不 `cat`、不打印。
- **付费采集只经 Monid**：X、Reddit、营销与机会帖统一走 Monid（`docs/design/features/collection.md`）。新增付费渠道或提高预算，先估每天的费用，由负责人同意。
- **线上数据只增不删**：DDL 幂等、只加不删（`apps/api/ddl/`）；错误或重复的内容记规则标签折叠，不从主表删除；回填写完必须回读核对（`docs/reference/operations.md`「改线上数据」）。
- **公开数据与合规**：只抓公开渠道的内容，不破解访问控制，不做个人画像；对外引用附原文链接，普通用户的说法写「一位用户称」，不点名。
- **对外接口不悄悄变**：`/v1` 已有的路径、参数和返回字段不删不改义；改 `/v1` 时同一个改动里改 `apps/api/src/open-api/spec.ts`，并同步 KU 接入指南与问雷达 Skill（`docs/design/features/open-api.md`「改接口时」）。
- **要先批准的线上操作**：改 Secret、Ingress、Route53、ClickHouse 账号与授权、手工 `deploy/apply.sh`、线上数据回填。先给出确切命令或 SQL，取得负责人同意再做；安全组一律不动。
- **提交信息、CR 描述与代码注释里不出现 AI 署名或会话痕迹**（`Co-Authored-By: Claude`、`Generated with …` 之类）；`Change-Id` 必须保留。

## 协作规则

- 回复用户用简体中文；仓库文档和代码注释用中文，技术标识保持原样。
- **动手前**：读本文件和「按角色读」里你这个角色的文档；`git fetch` 后基于最新的 `origin/master` 开分支或工作目录，再核对代码与 Git 状态。
- **提交与 CR**：只走 CR（`git push origin HEAD:refs/for/master`），不直推 master；标题以 `MIAODA-178209 MeDo 雷达：` 开头；暂存用 `git add -- <路径>` 白名单。评审人由负责人指定，不自动添加；推送后回读 `globalReviewers`。细节见 `docs/reference/collaboration.md`。
- **个人规则**：仓库根目录若有 `CLAUDE.local.md`（`AGENTS.local.md` 是指向它的软链），开工前一并读取。它只放维护者本机的授权、账号与环境，不入库，不能放宽本文件的硬边界。
- 根因修复，不打补丁、不写兼容层；不为想象出来的情况加锁、重试和兜底，加之前说得出正常使用中怎么触发。
- **图标**：网页图标统一用 Kubai Icons 的线条风格（`kubai-icons-react/line`，不锁版本），不引入 Lucide 等其他图标库；找图标与用法见 `docs/design/modules/index.md`「apps/web」。
- 按风险做最小充分验证；交付时如实说明改了什么、验证了什么、没覆盖什么。
- **知识库自己迭代**：被纠正、踩到一类坑、做完一件事时，把下一个 Agent 该知道的写进它会读到的那份文档（先找已有的那一处改，不另起一份），能写成检查的写成检查。执行计划和验证流水账不进本仓库（`docs/CLAUDE.md`「过程与事实分开」）。

## 按角色读

所有人先读本文件；文档开头有目录的先看目录再读需要的部分。

| 角色 | 再读 |
| --- | --- |
| 写代码的 | `docs/reference/development.md`；要改的模块的档案（`docs/design/modules/index.md`）；涉及的功能文档 |
| 改提示词或评测的 | `docs/reference/prompts-and-evals.md`、`docs/design/features/labeling-and-topics.md` |
| 做审查的 | `docs/reference/collaboration.md`「审查」与写代码的那几份 |
| 发版、查线上问题、跑线上任务 | `docs/reference/operations.md` 对应的节 |
| 接入或改对外 API 的 | `docs/design/features/open-api.md` |
| 写或改文档的 | `docs/CLAUDE.md` |

## 文档路由

- **产品与架构**：产品口径、信号类型、赛道 `docs/design/core/product.md`；进程与数据流、定时、数据表、模型服务、部署拓扑与网络边界、成本 `docs/design/core/architecture.md`；Wizstar 雷达重构的落地规格（线索档案、卡片、能力基线、平台 AI 直播政策、人工标注与自进化、两档模型、停用的 MeDo 能力、开发分工）`docs/design/core/wizstar-radar-prd.md`。
- **各功能**：信息源、Monid 采集、信源状态与付费额度 `docs/design/features/collection.md`；打标、话题归并与去重、质检 `docs/design/features/labeling-and-topics.md`；策略、提案与自进化 `docs/design/features/strategy.md`；日报、简报、周报与 KU / 如流分发 `docs/design/features/reports.md`；网页、管理员与访客建议 `docs/design/features/web-console.md`；对外数据 API 与 Key `docs/design/features/open-api.md`；营销爆款数据集（发现、爆款、对标账号、竞品广告、每日精选）`docs/design/features/marketing-ugc.md`；社区机会帖数据集（Reddit 求助帖、版规口径、判定）`docs/design/features/opportunities.md`。
- **代码**：各目录的档案与改它从哪下手 `docs/design/modules/index.md`。
- **开发与协作**：本地环境、命令、测试与代码规范 `docs/reference/development.md`；提示词版本与评测 `docs/reference/prompts-and-evals.md`；提交、CR、审查与交付 `docs/reference/collaboration.md`。
- **运维**：发版与回滚、Secret、线上跑任务、查库、改线上数据、排障 `docs/reference/operations.md`。
- **写文档的规则**：`docs/CLAUDE.md`。

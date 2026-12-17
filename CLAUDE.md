# Wizstar 雷达（medo-radar）

> 仓库级协作入口，每个 Agent 开工都读：项目定位、当前阶段、硬边界、协作规则和文档路由。`AGENTS.md` 是指向本文件的相对软链接，禁止双写。往这里加内容之前先判断是不是每个 Agent 都要知道：不是的写进对应的文档，这里只留一句指过去。

## 项目定位

Wizstar 雷达从公开业务活动发现值得沟通的项目，并为产品评审提供可回查的证据。日报是登录后的第一入口。发现与调查保留企业、个人、选型用户和未知场景。展示偏好只影响通过核验后的排序。成员在日报内人工确认真实跟进，系统不自动外联。

## 当前阶段

- 本文适用于 GitHub `BrickerP/commercial-grab`。Wizstar 使用办公网 Mac、单个 API 进程和本机 ClickHouse。原 MeDo 的 iCode、EKS、ClickHouse Cloud、iPipe 和数字分发脚本属于另一实例。
- 本分支的页面与服务行为见 `docs/design/features/web-console.md` 和 `docs/design/core/architecture.md`。区分分支实现、远端核验和实际部署。代码合并不启用正式实例的探索额度，也不能证明长期获客效果。
- 对外只读数据 API 的口径见 `docs/design/features/open-api.md`。成员项目、联系方式、内部日报与策略审计限授权范围内查看。

## 硬边界

- **凭据**：Wizstar 只用本机受控文件。原 MeDo 集群仍使用受控 Secret。敏感值不写进代码、日志、测试、文档、提交信息和对话。读 Secret 或本机凭据只用脚本读进内存，不 `cat`、不打印。
- **付费采集只经 Monid**：X、Reddit 与竞品广告统一走 Monid（`docs/design/features/collection.md`）。新增付费渠道或提高预算，先估每天的费用，由负责人同意。自动探索和人工试抓均须尊重有效合同及费用范围。
- **线上数据只增不删**：DDL 幂等、只加不删（`apps/api/ddl/`）；错误或重复的内容记规则标签折叠，不从主表删除；回填写完必须回读核对（`docs/reference/operations.md`「改线上数据」）。
- **公开数据与合规**：只抓公开渠道的内容，不破解访问控制，不做个人画像；对外引用附原文链接，普通用户的说法写「一位用户称」，不点名。
- **对外接口不悄悄变**：`/v1` 已有的路径、参数和返回字段不删不改义；改 `/v1` 时同一个改动里改 `apps/api/src/open-api/spec.ts`，并同步 KU 接入指南与问雷达 Skill（`docs/design/features/open-api.md`「改接口时」）。
- **要先批准的线上操作**：合并、发布、补快照、正式库变更与回填、开通探索预算或正式观察按明确授权执行。另一个实例的 Secret、Ingress、Route53、ClickHouse 账号与授权及手工 `deploy/apply.sh` 同样需先获批准。先给出确切命令或 SQL，取得负责人同意再做；安全组一律不动。
- **提交信息、CR 描述与代码注释里不出现 AI 署名或会话痕迹**（`Co-Authored-By: Claude`、`Generated with …` 之类）；`Change-Id` 必须保留。

## 协作规则

- 回复用户用简体中文；仓库文档和代码注释用中文，技术标识保持原样。
- **动手前**：读本文件和「按角色读」里你这个角色的文档；先核对远端对应的仓库，获取 GitHub 最新 `master` 后创建独立开发分支或工作目录，再核对代码与 Git 状态。
- **提交与评审**　Wizstar 只走 GitHub 开发分支和草稿 PR，禁止直推 `master`。不在本机编译。提交暂存用 `git add -- <路径>` 白名单。沿用 `MIAODA-178209 MeDo 雷达` 标题前缀和 `Change-Id`。未指定评审人时不添加。详见 `docs/reference/collaboration.md`。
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
- **持久化长任务运行时**：Control API 与独立 worker、事务底座、租约 epoch、检查点、命令与事件、外部付费调用对账、状态与原因码、并行扩缩容、历史积压和分阶段迁移的评审稿 `docs/design/core/durable-task-runtime-prd.md`（不直接实施）。
- **数据质量与信源治理**：UI 入口与前后端读模型契约、判定准入与重打、黄金集评测闸门、逐源质量与人工优先治理的评审稿 `docs/design/core/data-quality-governance-prd.md`（不直接实施）。
- **Wizstar 商机发现与验收**　`docs/design/core/wizstar-discovery.md` 说明搜索规划、商业调查、每日复盘、偏好排序与历史数据保护。
- **各功能**：信息源、Monid 采集、信源状态与付费额度 `docs/design/features/collection.md`；打标、话题归并与去重、质检 `docs/design/features/labeling-and-topics.md`；策略、提案与自进化 `docs/design/features/strategy.md`；日报、简报、周报与 KU / 如流分发 `docs/design/features/reports.md`；网页导航、成员操作与管理权限 `docs/design/features/web-console.md`；对外数据 API 与 Key `docs/design/features/open-api.md`；全平台原始提及账本 `docs/design/features/raw-ledger.md`。
- **代码**：各目录的档案与改它从哪下手 `docs/design/modules/index.md`。
- **开发与协作**：运行环境、远端检查与代码规范 `docs/reference/development.md`；提示词版本与评测 `docs/reference/prompts-and-evals.md`；提交、CR、审查与交付 `docs/reference/collaboration.md`。
- **运维**：发版与回滚、Secret、线上跑任务、查库、改线上数据、排障 `docs/reference/operations.md`。
- **写文档的规则**：`docs/CLAUDE.md`。

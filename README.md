# medo-radar · MeDo 雷达

一台「会自己变聪明的领域情报采集器」：持续抓 AI 应用生成 / vibe coding / 无代码 / AI coding agent 这个领域里
X、Reddit、Hacker News、Product Hunt、竞品更新日志与博客上的内容，AI 判断「相关不相关、有用没用」，把需求与卡点归并成话题，
把产品动作与领域事件串成时间线，每天早上出一页简报；抓什么、怎么判断、花多少钱都在网页「策略中心」里改（带版本），
复盘 Agent 每天读采集效果并提改法，人批准后下一轮才生效。

产品口径见 KU「MeDo 雷达（medo-radar）· 产品洞察方案」，v2 目标与阶段见 onboarding-site 的 `docs/plans/2026-09-17-medo-radar-v2-goal.md`。

```
apps/api/                NestJS 11（TypeScript，CommonJS 构建）：采集、打标、归并、简报、复盘、调度、HTTP、命令行
  src/collectors/        x（X 官方 API）、brightdata（Reddit 帖子 / 评论）、free-sources（HN / PH / 页面 / RSS）、seed-import
  src/labeling/          规则预筛 + 模型两级判断（相关 → 有用），信号类型、产品、话题短句、原文引用
  src/topics/            话题归并（模型选「归入哪个 / 新建」）、每天去重合并、统计重算、人工改名 / 状态 / 合并
  src/digest/            日报 / 近 7 天简报：结构化部分 SQL 算，正文模型写，存 reports
  src/review/            复盘 Agent：读信息源效果 + 名单外冒头的产品 / 社区 + 访客建议 → 评估 + 提案（进收件箱，不能自己改策略）
  src/feedback/          访客建议：匿名提交（限流 + 机器人陷阱），管理员采纳 / 忽略
  src/strategy/          策略（信息源 / 产品名单 / 提示词 / 预算）：默认值、版本快照、回滚、提案预览与应用
  src/tasks/             任务运行记录与费用归集（TaskContext）、进程内调度器
  src/tasks/pipeline     hourly / daily / morning 三条流水线与单步任务
  src/llm/               Vercel AI SDK + DeepSeek provider，只暴露「结构化输出」一种调用
  src/analytics/         概览、内容流查询、信息源效果、冒头的产品 / 社区
  src/http/              public（公开读 + 访客建议）/ admin（登录后）控制器、Guard、SPA 兜底；花费与任务只对管理员
  src/commands/          nest-commander 命令（本地手工跑任务）
  ddl/                   001 首版表结构；002 v2 增量；003 访客建议表。全部幂等，启动时自动执行
  prompts/               enrich_v2 / cluster_v2 / consolidate_v1 / digest_v2 / review_v2 提示词默认值；线上可在策略中心覆盖
  test/                  Jest，对着本地 Docker ClickHouse 跑，每个文件独立库，模型用 FakeLlm
apps/web/                Vite + React 19 + Tailwind v4；页面：简报 / 需求与话题 / 卡点 / 产品动态 / 内容流 / 策略中心 / 任务与费用
packages/shared/         前后端共用：枚举、API 类型、zod 入参 schema
deploy/                  Kubernetes 清单（只有一个 Deployment）、Secret 模板、apply / iPipe 部署脚本
ci.yml · build.sh        iPipe 云端编译（厂内 npm registry）→ 组装 output/；Dockerfile 只把 output/ 装进内网 Node 镜像
scripts/ch-local.sh      本地 ClickHouse（Docker）起停
```

## 架构一句话

AWS（EKS ns `metabase`，与 Metabase 同集群）跑一个 API 进程：它同时托管网页、进程内定时跑采集与 AI 任务、直连 ClickHouse Cloud 与 DeepSeek 官方 API。
没有 CronJob、没有内网工作流、没有 `/api/internal`；除了访客建议（匿名、限流），所有写操作都要管理员登录。
访客看得到简报、话题、内容与白盒策略；花费、预算、任务记录、提案与访客建议只对管理员返回（公开接口按会话裁掉花费字段）。

### 数据流

```
信息源（策略里配置，按类型分组）
  X 搜索 / X 账号 ── X API（付费，按读取计费）
  Reddit 社区 / 关键词 ── Bright Data（付费，帖子 + 已判相关帖子的评论）
  HN / Product Hunt / 页面（changelog、博客）/ RSS ── 免费
        │ mentions（原文、作者、互动数、source_id）
        ▼
打标（labels，prompt_version=enrich_v2）
  规则预筛：不含产品名 / 领域词 → 直接无关，不花模型
  模型：relevant → useful，信号类型（需求 / 卡点 / 产品动作 / 领域事件 / 可学做法 / 口碑 / 其他），产品，话题短句，摘要，原文引用
        │
        ├─ 归并（topics / topic_assignments）：有用且带话题短句的 → 归入已有话题或新建；统计列重算
        ├─ 去重（每天早上）：整类话题给模型挑「明显重复」的组并掉；人工动过的话题只当目标
        ├─ 简报（reports）：日报 / 近 7 天（滚动）；要点 + 产品 × 信号全景 + 话题 / 动态 / 做法 + 模型正文
        └─ 复盘（proposals）：信息源相关率 / 有用率 / 单位成本 + 冒头的产品 / 社区 + 访客建议 → 提案，人批准后写入 strategy_versions
```

### 定时（UTC）

| 时间 | 任务 | 内容 |
| --- | --- | --- |
| 每小时 :07 | hourly | 采 `hourly` 频率的信息源（默认只有 MeDo 提及）+ 收 Bright Data 快照 → 打标 → 归并 |
| 16:00（北京 00:00） | daily | 采全部 `daily` 频率的信息源（竞品 X、官号、Reddit 触发、免费源）→ 打标 → 归并 |
| 00:30（北京 08:30） | morning | 收快照 → 打标 → 归并 → 话题去重 → 出日报与近 7 天简报（滚动）→ 复盘 Agent 出提案 |

调度器在 API 进程内，同一种任务同时只跑一个（`TaskBusyError`）；每次运行写 `tasks` 表，token 与费用归到该任务，网页「任务与费用」能看。
`MEDO_RADAR_SCHEDULER=0` 关掉（本地开发 / 测试）。

## 本地开发

要求 Node 22+、pnpm 10.17（`corepack enable`）、Docker（跑本地 ClickHouse）。

```sh
pnpm install
pnpm ch:up                                     # 本地 ClickHouse 127.0.0.1:18123（用户 xm / xmpass，不持久化）
set -a; . ~/.config/medo-radar/credentials.env; set +a          # 本机凭据，不进仓库
export MEDO_CH_HOST=127.0.0.1 MEDO_CH_PORT=18123 MEDO_CH_USER=xm MEDO_CH_PASS=xmpass MEDO_CH_SECURE=0
export MEDO_RADAR_ADMIN_USER=dev@example.com MEDO_RADAR_ADMIN_PASSWORD=devpass MEDO_RADAR_SESSION_SECRET=devsecret MEDO_RADAR_SCHEDULER=0
pnpm --filter @medo-radar/shared build         # api / web 的类型检查引用 shared 的 dist
pnpm --filter api cli ddl                      # 建表（幂等；API 启动时也会自动执行）
pnpm --filter api cli seed data/seed           # 可选：导入 Bright Data 存量快照种子
pnpm --filter api cli run collect_daily        # 采一轮全部日源（花钱：X + Bright Data）
pnpm --filter api cli run label '{"max_batches":10}'   # 打 10 批（每批 40 条）
pnpm --filter api cli run cluster              # 归并话题；consolidate 做一次话题去重
pnpm --filter api cli run digest               # 出日报；weekly_digest 出近 7 天简报
pnpm --filter api cli run review               # 复盘 Agent 出提案
PORT=8791 pnpm dev:api                         # API（同时托管 apps/web/dist，若已构建）
pnpm dev:web                                   # 网页开发服务器 5180，/api 代理到 8791
pnpm test                                      # Jest，需要本地 ClickHouse；模型用 FakeLlm，不联网
pnpm lint && pnpm typecheck && pnpm build      # shared → web → api
```

`cli run <kind> [json]` 的 kind：`hourly` / `daily` / `morning`（整条流水线）；`collect_hourly` / `collect_daily` / `label` / `cluster` / `consolidate` / `digest` / `weekly_digest` / `review`（单步）。
`cli topics-refresh` 全量重算话题统计；`cli counts` 只查 X 计数不计费。

`ai` 与 `@ai-sdk/deepseek` 是纯 ESM 包：生产构建是 CommonJS，靠 Node 22+ 的 `require(esm)` 加载（已在 Node 22.18 验证）；
Jest 因此需要 `--experimental-vm-modules`（已写进 `apps/api` 的 test 脚本）。

## 环境变量

| 变量 | 说明 |
| --- | --- |
| `MEDO_CH_HOST` `MEDO_CH_PORT` `MEDO_CH_USER` `MEDO_CH_PASS` | ClickHouse 连接；`MEDO_CH_SECURE=0` 关 TLS（只用于本地 Docker） |
| `MEDO_RADAR_DB_DATABASE` | 库名，默认 `medo_radar`（测试用独立库名） |
| `MEDO_X_BEARER` | X API Bearer（pay-per-use） |
| `MEDO_BRIGHTDATA_TOKEN` | Bright Data API key（User 权限即可） |
| `MEDO_ONEAPI_KEY` | LLM 密钥（OpenAI 兼容端点的 Bearer）。线上是 DeepSeek 官方 key；内网本地可换 OneAPI 令牌 |
| `MEDO_RADAR_ONEAPI_ENDPOINT` | LLM 端点，默认 `https://api.deepseek.com/v1`；内网可改 `https://oneapi-comate.baidu-int.com/v1` |
| `MEDO_RADAR_LLM_MODEL` / `MEDO_RADAR_LLM_FALLBACK_MODEL` | 主模型与兜底模型，默认 `deepseek-flash`（= DeepSeek-V4.1-Flash）/ 空（兜底仍用主模型）；OneAPI 时填 `DeepSeek-V4.1-Flash` / `auto-内部` |
| `MEDO_RADAR_ADMIN_USER` | 管理员账号（邮箱，不分大小写）；设了之后只有这个账号能登录，空则只校验口令 |
| `MEDO_RADAR_ADMIN_PASSWORD` `MEDO_RADAR_SESSION_SECRET` | 管理员口令与会话签名；同一 IP 15 分钟内输错 5 次会被锁到窗口结束 |
| `MEDO_RADAR_SCHEDULER` | 进程内定时任务，默认开；本地开发 / 测试设 `0` |
| `MEDO_RADAR_AUTO_DDL` | 启动时执行 `ddl/*.sql`（幂等），默认开 |
| `PORT` `MEDO_RADAR_WEB_DIST` `MEDO_RADAR_DDL_DIR` `MEDO_RADAR_PROMPT_DIR` | 镜像里已设好，本地一般不用 |

## 策略与提案

策略 = 信息源 + 产品名单 + 五段提示词（打标 / 归并 / 去重 / 简报 / 复盘）+ 预算，整份存 `strategy_versions`（每次改动一个新版本，可回滚）。
默认值在 `apps/api/src/strategy/defaults.ts`（23 个产品、80 多个信息源），首次启动写成 v1。

- 网页「策略中心」：改信息源 / 产品 / 提示词 / 预算（PUT `/api/admin/strategy`），看版本记录并回滚；「测抓」按钮对单个信息源真抓一小批预览，不入库。
- 复盘 Agent 每天早上跑一次，把提案（标题 + 理由 + 证据 + `changes[]`）放进「提案收件箱」；批准即按 changes 生成新版本，拒绝要写一句原因，下一轮复盘能看到上一轮裁决。
- 提示词校验：打标提示词必须含 `{{PRODUCTS}}`，归并与去重必须含 `{{KIND}}`；解析失败的提案不入库，会在任务结果里列出。
- 访客建议：任何人点「告诉雷达还该看什么」匿名提交（同一 IP 每小时 5 条、全站每天 300 条；带机器人陷阱字段）。复盘 Agent 把近 14 天待处理的建议当不可信线索读（联系方式不给模型），管理员在策略中心「访客建议」采纳或忽略。

## 部署

镜像与发布都走厂内 iPipe（空间 baidu/miaoda/medo-radar 的流水线 `aws-ecr`，master 合入自动触发；不用 CNAP）：

1. 云端编译：按 `ci.yml` 执行 `sh build.sh`，在厂内 npm registry 装依赖、lint、类型检查、构建三个包并组装 `output/`（api 生产依赖 + 网页产物 + DDL + 提示词）。
2. 镜像构建：根目录 `Dockerfile` 把 `output/` 装进 `iregistry.baidu-int.com/baidu-base/node:22`，推到 iregistry `miaoda-public/extension/medo-radar:<时间戳>`。
3. 推镜像到 AWS：共享 Agent（agentos-mcp-go 空间的「aws 推送」标签）把镜像同步到 ECR `miaoda-public/extension/medo-radar:<同一时间戳>`（运维约定：内部小工具统一放 `miaoda-public/extension/<工具名>`）。
4. 部署到 EKS：同一台 Agent 用 `kubectl set image` 把 Deployment 换成本次 tag，等待滚动完成，并把 tag / commit / 构建号写进 Deployment 注解 `medo.dev/*`。

因此**线上运行的版本以流水线最近一次成功构建为准**（`kubectl -n metabase get deployment/medo-radar -o jsonpath='{.metadata.annotations}'` 里的 `medo.dev/image-tag` / `medo.dev/revision` / `medo.dev/ipipe-build` 就是当前版本）。`deploy/kubernetes.yaml` 里的镜像是占位符 `__IMAGE__`，仓库里不记录任何具体 tag。第四步的脚本副本在 `deploy/ipipe-deploy-task.sh`，改动要与 iPipe 任务配置同步。回滚：在流水线构建列表找到旧构建，只重跑「部署到 EKS」阶段；或 `deploy/apply.sh <旧 tag>`。

清单本身（Service / Ingress / Deployment 的结构、环境变量、资源配额）变更时用 `deploy/apply.sh` 手工 apply：不传参数时自动沿用线上当前 tag，不会把版本退回去；首次部署或回滚传 `deploy/apply.sh <tag>`；`RENDER_ONLY=1` 只输出渲染结果。
Deployment 是 `Recreate` 策略：调度器在进程内，同一时刻只能有一个实例。

本机复现构建：`sh build.sh && docker build -t medo-radar:local .`（`NPM_REGISTRY` 可覆盖 registry）。

其他一次性准备：

1. ClickHouse Cloud 建库：应用启动时自动执行 `ddl/*.sql`（幂等；`{{ENGINE}}` 在 Cloud 上映射成 Shared*）；应用用独立账号，只授予 `medo_radar.*` 的 SELECT / INSERT / CREATE / ALTER / OPTIMIZE 和 `system.columns` / `system.tables` 的 SELECT。
2. `cp deploy/secret.example.yaml deploy/secret.yaml`，填值后 `kubectl -n metabase apply -f deploy/secret.yaml`。
3. 域名 `radar.dev.medo.dev` 由 Route53 里已有的 `*.dev.medo.dev` 通配别名指向 office NLB，无需新增记录；证书用通配证书。

## 成本口径

X 按读取计费 $0.005/条：MeDo 提及全抓，其余 X 源按各自 `cap` 每天封顶。
Bright Data $1.5/千条：Reddit 按社区拉当天最新 + 关键词兜底 + 只给已判相关帖子抓评论。
模型按 token 计（DeepSeek-V4.1-Flash 约 $0.15 / $0.60 每百万 token，打标一整轮几千条约 $0.4）。
月预算与各类上限在策略中心「预算」页改；「任务与费用」页按来源与模型分开显示本月花费。

# medo-radar · MeDo 雷达

一台「会自己变聪明的领域情报采集器」：持续抓 Agent 产品领域（应用生成 / 通用 Agent / Coding Agent / Personal Agent / Agent 底层 五条赛道）里
X、Reddit、Hacker News、Product Hunt、官方更新页与博客、GitHub releases、Newsletter 与媒体上的内容，AI 判断「相关不相关、有用没用、属于哪条赛道」，把需求与卡点归并成话题，
把产品动作与领域事件串成时间线，每天早上出一页按赛道分区的简报；抓什么、怎么判断、花多少钱都在网页「策略中心」里改（带版本），
复盘 Agent 每天读采集效果并提改法，人批准后下一轮才生效。

产品口径、架构与运维事实见 onboarding-site 的 `docs/design/features/medo-radar.md`（稳定事实源）；本文件只讲开发与部署命令。

```
apps/api/                NestJS 11（TypeScript，CommonJS 构建）：采集、打标、归并、简报、复盘、调度、HTTP、命令行
  src/collectors/        glasser（付费采集统一入口）、x（关键词搜索 + 按账号抓）、reddit（社区 / 关键词帖子 + 有用帖子的评论）、free-sources（HN / PH / 页面 / RSS，带条件请求）
  src/sources/           信息源运行状态：健康、质量分、付费源的当日额度（预算分配器），每天重算，采集前据此决定抓不抓、抓多少
  src/labeling/          规则预筛 + 模型两级判断（相关 → 有用），信号类型、产品、话题短句、原文引用
  src/topics/            话题归并（模型选「归入哪个 / 新建」）、每天去重合并、统计重算、人工改名 / 状态 / 合并
  src/digest/            日报 / 近 7 天简报：结构化部分 SQL 算，正文模型写，存 reports
  src/weekly/            周报：每周三（morning 流水线里，UTC 周三）统计上周三到本周二，模型写成 HTML 片段，入库前按白名单清理并核对链接与原话，存 weekly_reports（每次改稿多一个版本）；网页「周报」页列历史、一键长截图、下载单文件 HTML；汇总一份历史用任务 weekly_report {backfill:true}
  src/review/            复盘 Agent：读信息源效果 + 名单外冒头的产品 / 社区 + 访客建议 → 评估 + 提案（低风险的几类自动落地，其余进收件箱等人批）
  src/feedback/          访客建议：匿名提交（限流 + 机器人陷阱），管理员采纳 / 忽略
  src/strategy/          策略（信息源 / 产品名单 / 提示词 / 预算）：默认值、版本快照、回滚、提案预览与应用
  src/tasks/             任务运行记录与费用归集（TaskContext）、进程内调度器
  src/tasks/pipeline     hourly / daily / morning 三条流水线与单步任务
  src/llm/               Vercel AI SDK，服务商链（OpenAI 兼容中转在前、ZenMux 兜底，providers.ts）+ 熔断，只暴露「结构化输出」一种调用
  src/analytics/         概览、内容流查询、信息源效果、冒头的产品 / 社区
  src/http/              public（公开读 + 访客建议）/ admin（登录后）控制器、Guard、SPA 兜底；花费与任务只对管理员
  src/open-api/          对外数据 API（/v1）：Key 鉴权与限流、调用日志、读接口、只读 SQL、OpenAPI 描述与文档页；管理员在网页「API 密钥」发放与吊销 Key
  src/commands/          nest-commander 命令（本地手工跑任务）
  ddl/                   001 首版表结构；之后每个文件一次增量（005 信源状态表，008 对外 API 的 Key 与调用日志）。全部幂等，启动时自动执行
  prompts/               提示词默认值，当前生效的版本见 packages/shared 的 PROMPT_FILES；线上可在策略中心覆盖
  test/                  Jest，对着本地 Docker ClickHouse 跑，每个文件独立库，模型用 FakeLlm
apps/web/                Vite + React 19 + Tailwind v4；页面：简报 / 需求与话题 / 卡点 / 产品动态 / 内容流 / 策略中心 / 任务与费用 / API 密钥
packages/shared/         前后端共用：枚举、API 类型、zod 入参 schema
deploy/                  Kubernetes 清单（只有一个 Deployment）、Secret 模板、apply / iPipe 部署脚本
ci.yml · build.sh        iPipe 云端编译（厂内 npm registry）→ 组装 output/；Dockerfile 只把 output/ 装进内网 Node 镜像
scripts/ch-local.sh      本地 ClickHouse（Docker）起停
```

## 架构一句话

AWS（EKS ns `metabase`，与 Metabase 同集群）跑一个 API 进程：它同时托管网页与对外数据 API（`/v1`）、进程内定时跑采集与 AI 任务、直连 ClickHouse Cloud 与模型服务（OpenAI 兼容端点；线上先走不收费的中转 gpt-6.1-sol，挂了自动换 ZenMux 上的 DeepSeek V4.1 Flash）。付费采集（X、Reddit）统一经 Glasser。
没有 CronJob、没有内网工作流、没有 `/api/internal`；除了访客建议（匿名、限流），所有写操作都要管理员登录。
访客看得到简报、话题、内容与白盒策略；花费、预算、任务记录、提案与访客建议只对管理员返回（公开接口按会话裁掉花费字段）。

### 数据流

```
信息源（策略里配置，按类型分组）
  付费源全部经 Glasser（一个账号、一把 Key，按次扣费）：每个动作先走 AnyAPI，失败或空结果再换 ScrapeCreators（`collectors/glasser.ts` 的 runChain）
  X 搜索 ── AnyAPI twitter.search（最新优先，每页 20 条），从新往旧翻到上次抓到的那条为止（游标 = 最新一条推文 id）
  X 账号 ── AnyAPI twitter.user_posts，第一页失败换 ScrapeCreators user-tweets；只收本人原创和自己的串推，置顶不算；自家产品的官号每小时抓
  X 行业博主 ── 同样按账号抓（信息源 id 以 `x_blogger-` 开头，参数 kind = blogger）：个人账号的评测与观点，不算官方来源；第一次抓回看 7 天、取满一档，预算分配器不对他们降频停抓；名单是出厂批次 `2026-11-bloggers`（`strategy/defaults.ts` 的 BLOGGERS），周报的「博主观点」读的就是这批人
  Reddit 社区 / 关键词 ── 社区按最新排序抓帖子，关键词按精确短语搜近一周；每个源每轮最多 30 条新帖、只收 3 天内的。评论只抓判为有用（或自家产品社区）、已发 6 小时以上、至少 3 条评论的帖子，每天最多 `reddit_comment_posts_per_day` 个帖子
  HN / Product Hunt / 页面（changelog、博客）/ RSS ── 免费
        │ mentions（原文、作者、互动数、source_id）
        ▼
打标（labels，prompt_version=enrich_v5）
  规则预筛：不含产品名 / 领域词 → 直接无关，不花模型
  模型：relevant → useful，信号类型（需求 / 卡点 / 产品动作 / 领域事件 / 可学做法 / 口碑 / 其他），产品，赛道，话题短句，摘要，原文引用
  一批 20 条（`label_batch`）：不思考模式下单次输出在 ZenMux 封顶 8192 token，40 条会被截断；一批里模型没返回的条目自动补判一次，
  仍没返回的写占位标签（`rule/model-missing`），之后可用 `label` 任务带 `{"missed": true}` 手动补判近 3 天的
  提示词换版后只重打近 7 天发布的内容，更早的保留旧标签；重打完跑一次「重新清洗话题」（`recluster`），把不再有用的内容从话题里放掉
        │
        ├─ 归并（topics / topic_assignments）：有用且带话题短句的 → 归入已有话题或新建；统计列重算
        ├─ 去重（每天早上）：整类话题给模型挑「明显重复」的组并掉；人工动过的话题只当目标
        ├─ 简报（reports）：日报 / 近 7 天（滚动）；要点 + 动态 / 新产品 / 做法 / 话题（各赛道保底名额）+ 产品 × 信号全景 + 模型正文
        └─ 复盘（proposals）：信息源相关率 / 有用率 / 单位成本 + 冒头的产品 / 社区 + 访客建议 → 提案，人批准后写入 strategy_versions
```

### 定时（UTC）

| 时间 | 任务 | 内容 |
| --- | --- | --- |
| 每小时 :07 | hourly | 采 `hourly` 频率的信息源（默认只有 MeDo 提及与自家官号）→ 打标 → 归并 |
| 16:00（北京 00:00） | daily | 采全部 `daily` 频率的信息源（X 搜索、X 官号、免费源）→ 打标 → 归并。采集前先按信源状态筛一遍：失效的源跳过、付费源按当日额度抓 |
| 10:20、22:20 | reddit | Reddit 帖子：每个社区 / 关键词一次请求；22:20 那一轮顺带抓已判有用帖子的评论。入库后由下一轮 hourly 打标 |
| 00:30（北京 08:30） | morning | 打标 → 归并 → 话题去重 → 出日报与近 7 天简报（滚动）→ 复盘 Agent 出提案 → 重算信源状态与当日额度 |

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
pnpm --filter api cli run collect_daily        # 采一轮全部日源（花钱：经 Glasser 抓 X 与 Reddit）
pnpm --filter api cli run label '{"max_batches":10}'   # 打 10 批（每批 40 条）
pnpm --filter api cli run cluster              # 归并话题；consolidate 做一次话题去重
pnpm --filter api cli run digest               # 出日报；weekly_digest 出近 7 天简报
pnpm --filter api cli run review               # 复盘 Agent 出提案
PORT=8791 pnpm dev:api                         # API（同时托管 apps/web/dist，若已构建）
pnpm dev:web                                   # 网页开发服务器 5180，/api 代理到 8791
pnpm test                                      # Jest，需要本地 ClickHouse；模型用 FakeLlm，不联网
pnpm lint && pnpm typecheck && pnpm build      # shared → web → api
```

`cli run <kind> [json]` 的 kind：`hourly` / `daily` / `morning`（整条流水线）；`collect_hourly` / `collect_daily` / `collect_reddit` / `label` / `cluster` / `consolidate` / `digest` / `weekly_digest` / `weekly_report`（参数 `{week_start, force}`、`{backfill:true, from, force}` 或 `{summary:true}`）/ `review`（单步）。
`cli topics-refresh` 全量重算话题统计。

`ai` 与 `@ai-sdk/deepseek` 是纯 ESM 包：生产构建是 CommonJS，靠 Node 22+ 的 `require(esm)` 加载（已在 Node 22.18 验证）；
Jest 因此需要 `--experimental-vm-modules`（已写进 `apps/api` 的 test 脚本）。

## 环境变量

| 变量 | 说明 |
| --- | --- |
| `MEDO_CH_HOST` `MEDO_CH_PORT` `MEDO_CH_USER` `MEDO_CH_PASS` | ClickHouse 连接；`MEDO_CH_SECURE=0` 关 TLS（只用于本地 Docker） |
| `MEDO_RADAR_DB_DATABASE` | 库名，默认 `medo_radar`（测试用独立库名） |
| `MEDO_GLASSER_API_KEY` | Glasser 的 Key（`gl_` 开头）：X 与 Reddit 的付费采集都用它 |
| `MEDO_RADAR_READER_USER` `MEDO_RADAR_READER_PASS` | `/v1/sql` 用的只读数据库账号；不配则 SQL 接口返回 503，其余接口不受影响 |
| `MEDO_RADAR_OFFICE_HOSTS` | 允许匿名读 `/v1` 的主机名（逗号分隔），默认 `radar.dev.medo.dev`；其他主机（公网入口）一律要 Key |
| `MEDO_RADAR_OPENAI_API_KEY` / `MEDO_RADAR_OPENAI_ENDPOINT` / `MEDO_RADAR_OPENAI_MODEL` | 主服务商：OpenAI 兼容中转（不收费），端点要带 `/v1`，模型默认 `gpt-6.1-sol`。key 为空就只用下面的 ZenMux。它会忽略 `json_schema`，schema 由代码写进 system，只发 `json_object`；思考参数是 `reasoning_effort`（不思考发 `none`，要思考一律 `medium`） |
| `MEDO_RADAR_LLM_API_KEY` | 兜底服务商的密钥：OpenAI 兼容端点的 Bearer（线上是 ZenMux 的 key）|
| `MEDO_RADAR_LLM_ENDPOINT` | 兜底服务商的端点，默认 `https://api.deepseek.com/v1`（DeepSeek 官方）；线上是 `https://zenmux.ai/api/v1` |
| `MEDO_RADAR_LLM_MODEL` / `MEDO_RADAR_LLM_FALLBACK_MODEL` | 主模型与兜底模型，默认 `deepseek-flash`（DeepSeek 官方的叫法）/ 空（兜底仍用主模型）；同一个模型在 ZenMux 上叫 `deepseek/deepseek-v4.1-flash`。换兜底服务商只改这三个变量：端点要支持 `thinking` 开关、`reasoning_effort` 与 `json_object` 输出 |
| `MEDO_RADAR_ADMIN_USER` | 管理员账号（邮箱，不分大小写）；设了之后只有这个账号能登录，空则只校验口令 |
| `MEDO_RADAR_ADMIN_PASSWORD` `MEDO_RADAR_SESSION_SECRET` | 管理员口令与会话签名；同一 IP 15 分钟内输错 5 次会被锁到窗口结束 |
| `MEDO_RADAR_SCHEDULER` | 进程内定时任务，默认开；本地开发 / 测试设 `0` |
| `MEDO_RADAR_AUTO_DDL` | 启动时执行 `ddl/*.sql`（幂等），默认开 |
| `PORT` `MEDO_RADAR_WEB_DIST` `MEDO_RADAR_DDL_DIR` `MEDO_RADAR_PROMPT_DIR` | 镜像里已设好，本地一般不用 |

## 策略与提案

策略 = 信息源 + 产品名单 + 五段提示词（打标 / 归并 / 去重 / 简报 / 复盘）+ 预算，整份存 `strategy_versions`（每次改动一个新版本，可回滚）。
默认值在 `apps/api/src/strategy/defaults.ts`（70 多个产品、约 290 个信息源），首次启动写成 v1。
已有策略的环境不会自动跟随默认值。出厂名单按批次扩充（`SEED_BATCH`）：每个环境对每个批次在启动时自动补一次，抢在第一轮打标之前，只补这一批新增而策略里没有的产品与信息源，不改已有条目，也不重新启用被停掉的；之后人删掉的不会再被加回来。需要重补时在「任务与费用」页运行「补齐出厂名单」（`seed_defaults`）。

- 网页「策略中心」：改信息源 / 产品 / 提示词 / 预算（PUT `/api/admin/strategy`），看版本记录并回滚；「测抓」按钮对单个信息源真抓一小批预览，不入库。
- 复盘 Agent 每天早上跑一次，把提案（标题 + 理由 + 证据 + `changes[]`）放进「提案收件箱」；批准即按 changes 生成新版本，拒绝要写一句原因，下一轮复盘能看到上一轮裁决。
- 自动落地（`autoApplyRule`，每轮最多 3 条，同一个源 7 天内只动一次，全部可回滚）：加产品、加免费源、加 X 官号（月预算用掉不到 70% 时）、停抓判过 20 条以上却零产出的源、只删 OR 子句地收窄 X 查询。加 X 关键词搜索、删源、动预算与提示词、动自家产品的源一律等人批。
- 提示词校验：打标提示词必须含 `{{PRODUCTS}}`，归并与去重必须含 `{{KIND}}`；解析失败的提案不入库，会在任务结果里列出。
- 访客建议：任何人点「告诉雷达还该看什么」匿名提交（同一 IP 每小时 5 条、全站每天 300 条；带机器人陷阱字段）。复盘 Agent 把近 14 天待处理的建议当不可信线索读（联系方式不给模型），管理员在策略中心「访客建议」采纳或忽略。

## 赛道

每个产品属于一条赛道（`Product.track`）：`app_builder` 应用生成 / `general_agent` 通用 Agent / `coding_agent` Coding Agent / `personal_agent` Personal Agent / `infra` Agent 底层。

- 一条内容的赛道：产品在名单里就取名单上的赛道；不在名单里取模型在打标时判的（存 `labels.track`）；都没有归到应用生成。同一家公司的不同产品各有各的赛道（Manus 是通用 Agent，Manus Cue 是 Personal Agent）。
- 简报里话题、产品动态、可学做法先给每条赛道留保底名额，再按价值分补满，避免单一赛道占满一页（`TRACK_SLOTS`）；首页可按赛道筛选。
- 新产品：信号是「产品动作」、产品不在名单里的内容，按产品名聚合、按独立来源数排序；只认官方与报道，或者至少两个不同来源都提到的。近 7 天有 3 个以上独立来源提到的，复盘 Agent 会提议加入名单。
- 首页按确定性从高到低排：要点卡 → 各赛道在发生什么 → 新产品 → 值得学的做法 → 用户在说什么（需求与卡点）。动态与做法里官方与报道排在用户转述前面（`sourceTier`），档内按价值分。
- 用户反馈在首页设门槛：话题要有 `HOME_TOPIC_MIN_PEOPLE` 人以上在说才放，需求与卡点各放前 `HOME_TOPICS` 条；要点卡里用户反馈最多 1 条，且话题人数不低于 `FEEDBACK_HIGHLIGHT_MIN_PEOPLE`（今日 3 人、近 7 天 5 人），被挡掉后不足 3 条的用排在最前面的动态补。提到自家产品的不占这个名额。话题页与内容流不受这些门槛影响。
- 日常英文词当产品名的（Today、Poke、Amp、Factory 等，见 `AMBIGUOUS_NAMES`）不拿名字本身当规则预筛的命中词，只用别名；归属由模型看上下文判断。
- 规则预筛的命中词按词首匹配（`dify` 不命中 modify，`agent` 命中 agents）；信息源本身挂了产品的内容不预筛。

## 信源状态与付费额度

信息源的**定义**在策略里（有版本、可回滚）；**运行状态**在 `source_stats` 表，每天早上由 `source_state` 任务重算一次，策略中心的信息源表直接显示。

- 健康：`healthy` 正常 / `degraded` 连续失败 3 轮以上，或发布型的源（订阅源、更新页、官号）30 天没有新内容 / `failed` 连续失败满 14 天 / `unknown` 还没跑过。成败从采集任务的输出里还原。
- 采集前的筛选：`failed` 的源平时不抓，每周一试抓一次，恢复了自动回来；连续失败的源隔天再试；页面与订阅源带 ETag / Last-Modified，没变化时对方回 304。
- 质量分 0～1：健康 0.25 + 新鲜度 0.15 + 活跃度 0.1 + 有用率 0.5（判过不足 10 条时有用率按 0.3 计）。
- 付费额度：每天把 `glasser_daily_usd` 当日预算按 `glasser_price_per_item` 折成条数分给付费源。每个源想要的条数 = 近 7 天日均新增 × 1.3 + 2（新源先给 10 条），且不低于一次请求的最小量（20 条）。预算不够时所有源按同一比例缩，缩完不足最小量的改成隔几天抓一次，最长 6 天，再不够就给 0 并写明原因；成本高于同类中位数 3 倍的源改为每 3 天抓一次，14 天不改善就停抓。自家产品的源不限量、不占预算，也从不因健康状态被跳过。源上的 `cap` 只是人手工设的封顶。
- 采集费用按 Glasser 每次调用实际扣的钱记账（`charge_usd`），返回的内容全部入库。Glasser 余额低于 `glasser_low_balance_usd` 时策略中心预算页标红，`/v1/status` 的 `collection_funds_low` 变为 true。
- 免费源不花采集费，但每条内容都要花钱打标：每个页面 / 订阅源每轮最多收 15 条新条目（设了 `cap` 的按 `cap`）；近 14 天模型判过 20 条以上、有用率低于 5% 的免费源自动停用（规则预筛掉的内容不算进分母；一天最多停 5 个，写成一次策略版本；停过的源 30 天内不再自动停，人重新启用后不会被反复停掉）。
- 打标前折叠：订阅源之间同链接（只忽略跟踪参数）或同标题的内容只让模型判一次。
- 抓外部页面与订阅源时逐跳检查目标地址，指向内网、回环或元数据地址的请求直接拦掉（`common/safe-fetch`）；自动落地的「加免费源」只认公网 https 域名，且不能自带上限与频率。
- 手动跑采集任务并指定了源或类型时，不按健康状态跳过，方便修好之后马上验证。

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
4. 对外 API 的公网域名 `radar-api.dev.medo.dev`：Route53 单独一条 A 别名记录指向 nginx-public 的 NLB；Ingress `medo-radar-api-public` 只转发 `/v1`。
5. `/v1/sql` 的只读账号：只授予 `mentions`、`labels`、`topic_assignments`、`reports_public`（去掉花费的日报视图）的 SELECT，以及 `label_overrides`、`topics`、`weekly_reports` 除改动人（`updated_by` / `built_by`）和周报生成数据（`data`）以外各列的 SELECT；账号设置 `readonly = 1`、`max_execution_time = 30`、`max_result_rows = 10001`、`max_result_bytes = 100000000`（`result_overflow_mode = 'break'`）。凭据只放在 `medo-radar-runtime` Secret。先补授权再把账号写进 Secret：`{items}` 要读 `label_overrides`，没授权时用到它的 SQL 一律报 ACCESS_DENIED。

## 成本口径

X 与 Reddit 都经 Glasser 按次扣费（AnyAPI 一次最多 20 条，按约 $0.00003/条估算额度；换到 ScrapeCreators 时单次更贵），费用以每次调用返回的 `charge_usd` 为准。MeDo 提及全抓，其余按当日额度抓，竞品与领域当天花到 `glasser_daily_usd` 就停。
模型按 token 计（DeepSeek-V4.1-Flash 约 $0.15 / $0.60 每百万 token，打标一整轮几千条约 $0.4）；主服务商（中转）不收费，只有落到 ZenMux 的调用记费用。
月度：`competitor_stop_usd` 到了停掉竞品与领域的付费采集，`monthly_cap_usd` 到了连打标也停。各项预算在策略中心「预算」页改；「任务与费用」页按来源与模型分开显示本月花费。

## 对外数据 API

`/v1` 是给其他业务用的只读接口（文档 `/v1/docs`，描述 `/v1/openapi.json`）：

- 入口：办公网 `https://radar.dev.medo.dev/v1`（读接口可匿名，每个 IP 每分钟 1200 次）；公网 `https://radar-api.dev.medo.dev/v1`（必须带 Key）。
- Key：管理员在网页「API 密钥」发放，权限 `read`（全部读接口，每分钟 1200 次）或另加 `sql`（只读 SQL，每分钟 60 次、单次 30 秒、最多 1 万行）；库里只存 sha256，明文只显示一次；吊销一分钟内生效（校验结果缓存 60 秒）；无效 Key 按 IP 每分钟最多试 30 次。
- 每次调用写一行 `api_requests`（Key、路由模板、状态码、耗时、返回条数，IP 只存哈希，保留 180 天），管理页显示每把 Key 近 7 天的调用量。
- 错误统一 `application/problem+json`；每个响应带 `RateLimit-*` 头，超限 429 带 `Retry-After`。
- 数据集：现在只有 `product_intel`（Agent 领域产品情报）。新口径（例如营销）另起数据集，Key 可以按数据集授权。
- 改 `/v1` 接口时同步改 `src/open-api/spec.ts`，测试会核对每个路由都在描述里。

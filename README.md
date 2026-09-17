# medo-radar · MeDo 雷达 产品洞察

抓 MeDo 与竞品在 X / Reddit / Hacker News / Product Hunt / 竞品更新日志上的内容，AI 打标后变成：
实时流、需求池、竞品档案、日报周报，以及如流群推送。产品口径见 KU「MeDo 雷达（medo-radar）· 产品洞察方案」。

```
apps/api/                NestJS 11（TypeScript）：采集器、打标、分析、HTTP 接口、命令行
  src/clickhouse/        ClickHouse 客户端（@clickhouse/client），DDL 应用，类型转换
  src/collectors/        x（X 官方 API）、brightdata（Reddit 帖子 / 评论）、free-sources（HN / PH / changelog）、seed-import
  src/labeling/          提示词、规则预筛、OneAPI 打标（本地用）
  src/analytics/         概览 / 需求池归并 / 报告输入
  src/http/              public / admin / internal 三组控制器，Guard，SPA 兜底
  src/commands/          nest-commander 命令（CronJob 用）
  ddl/001_medo_radar.sql   表结构；prompts/enrich_v1.md 打标提示词（版本化）
  test/                  Jest，对着本地 Docker ClickHouse 跑，每个文件独立库
apps/web/                Vite + React 19 + Tailwind v4（设计令牌见 src/index.css）
packages/shared/         前后端共用：枚举、API 类型、zod 入参 schema
deploy/                  Kubernetes 清单、Secret 模板
ci.yml · build.sh        iPipe 云端编译（厂内 npm registry）→ 组装 output/；Dockerfile 只把 output/ 装进内网 Node 镜像
workflows/README.md      数字员工工作流（内网侧：打标、日报、周报）搭建说明
scripts/ch-local.sh      本地 ClickHouse（Docker）起停
```

## 架构一句话

AWS（EKS ns `metabase`，与 Metabase 同集群）跑采集 CronJob + API + 网页，数据在 ClickHouse Cloud；
百度内网的数字员工工作流经办公网 NLB 调 `/api/internal/*` 做打标与日报，写 KU、发如流。
两边只通过 HTTPS API 交互，内网不直连库，AWS 不访问内网。

## 本地开发

要求 Node 22、pnpm 10.17（`corepack enable`）、Docker（跑本地 ClickHouse）。

```sh
pnpm install
pnpm ch:up                                     # 本地 ClickHouse 127.0.0.1:18123（用户 xm / xmpass，不持久化）
set -a; . ~/.config/medo-radar/credentials.env; set +a          # 本机凭据，不进仓库
export MEDO_CH_HOST=127.0.0.1 MEDO_CH_PORT=18123 MEDO_CH_USER=xm MEDO_CH_PASS=xmpass MEDO_CH_SECURE=0
export MEDO_RADAR_INTERNAL_TOKEN=devtoken MEDO_RADAR_ADMIN_PASSWORD=devpass MEDO_RADAR_SESSION_SECRET=devsecret
pnpm --filter @medo-radar/shared build
pnpm --filter api cli ddl                      # 建表（幂等）
pnpm --filter api cli seed-download            # 下载 Bright Data 存量快照到 data/seed
pnpm --filter api cli seed data/seed           # 导入种子
pnpm --filter api cli prefilter                # 规则预筛：不含品牌 / 赛道词的直接判无关
pnpm --filter api cli label 3                  # 公司网络下用 OneAPI 打 3 批（每批 40 条）
pnpm --filter api cli demands                  # 重建需求池
PORT=8791 pnpm dev:api                         # API（同时托管 apps/web/dist，若已构建）
pnpm dev:web                                   # 网页开发服务器 5180，/api 代理到 8791
pnpm test                                      # Jest，需要本地 ClickHouse
pnpm build                                     # shared → web → api
```

采集器单独跑：`cli collect hourly`（MeDo X + 收 Bright Data 快照）、`cli collect daily`（竞品 X、官号、Reddit 触发、免费源）、
`cli collect x|x_official|bd_trigger|bd_comments|bd_collect|hn|ph|changelog`；`cli counts` 只查 X 计数不计费。

## 环境变量

| 变量 | 说明 |
| --- | --- |
| `MEDO_CH_HOST` `MEDO_CH_PORT` `MEDO_CH_USER` `MEDO_CH_PASS` | ClickHouse 连接；`MEDO_CH_SECURE=0` 关 TLS（只用于本地 Docker） |
| `MEDO_RADAR_DB_DATABASE` | 库名，默认 `medo-radar`（测试用独立库名） |
| `MEDO_X_BEARER` | X API Bearer（pay-per-use） |
| `MEDO_BRIGHTDATA_TOKEN` | Bright Data API key（User 权限即可） |
| `MEDO_ONEAPI_KEY` | OneAPI 令牌，只在本地打标用；线上不配 |
| `MEDO_RADAR_INTERNAL_TOKEN` | `/api/internal/*` 的 Header 令牌，数字员工工作流同款 |
| `MEDO_RADAR_ADMIN_PASSWORD` `MEDO_RADAR_SESSION_SECRET` | 管理员登录与会话签名 |
| `MEDO_INFOFLOW_APP_KEY` `MEDO_INFOFLOW_APP_SECRET` `MEDO_INFOFLOW_GROUP_ID` | 可选，配置后 AWS 侧每小时推送 MeDo 新提及 |
| `PORT` `MEDO_RADAR_WEB_DIST` `MEDO_RADAR_DDL_DIR` `MEDO_RADAR_PROMPT_DIR` | 镜像里已设好，本地一般不用 |

## 部署

镜像与发布都走厂内 iPipe（空间 baidu/miaoda/medo-radar 的流水线 `aws-ecr`，master 合入自动触发；不用 CNAP）：

1. 云端编译：按 `ci.yml` 执行 `sh build.sh`，在厂内 npm registry 装依赖、lint、类型检查、构建三个包并组装 `output/`（api 生产依赖 + 网页产物 + DDL + 提示词）。
2. 镜像构建：根目录 `Dockerfile` 把 `output/` 装进 `iregistry.baidu-int.com/baidu-base/node:22`，推到 iregistry `miaoda-public/extension/medo-radar:<时间戳>`。
3. 推镜像到 AWS：共享 Agent（agentos-mcp-go 空间的「aws 推送」标签）把镜像同步到 ECR `miaoda-public/extension/medo-radar:<同一时间戳>`（运维约定：内部小工具统一放 `miaoda-public/extension/<工具名>`）。
4. 部署到 EKS：同一台 Agent 用 `kubectl set image` 把 Deployment 与两个 CronJob 换成本次 tag，等待滚动完成，并把 tag / commit / 构建号写进 Deployment 注解 `medo.dev/*`。

因此**线上运行的版本以流水线最近一次成功构建为准**（`kubectl -n metabase get deployment/medo-radar -o jsonpath='{.metadata.annotations}'` 里的 `medo.dev/image-tag` / `medo.dev/revision` / `medo.dev/ipipe-build` 就是当前版本）。`deploy/kubernetes.yaml` 里的镜像是占位符 `__IMAGE__`，仓库里不记录任何具体 tag。第四步的脚本副本在 `deploy/ipipe-deploy-task.sh`，改动要与 iPipe 任务配置同步。回滚：在流水线构建列表找到旧构建，只重跑「部署到 EKS」阶段；或 `deploy/apply.sh <旧 tag>`。

清单本身（Service / Ingress / Deployment / CronJob 的结构、环境变量、资源配额）变更时用 `deploy/apply.sh` 手工 apply：不传参数时自动沿用线上当前 tag，不会把版本退回去；首次部署或回滚传 `deploy/apply.sh <tag>`；`RENDER_ONLY=1` 只输出渲染结果。

本机复现构建：`sh build.sh && docker build -t medo-radar:local .`（`NPM_REGISTRY` 可覆盖 registry）。

其他一次性准备：

1. ClickHouse Cloud 建库：执行 `apps/api/ddl/001_medo_radar.sql`（`{{ENGINE}}` 换成 `ReplacingMergeTree`，Cloud 自动映射成 Shared*），或线上跑 `node dist/cli.js ddl`；应用用独立账号，只授予 `medo_radar.*` 的 SELECT / INSERT / CREATE / ALTER / OPTIMIZE 和 `system.columns` / `system.tables` 的 SELECT。
2. `cp deploy/secret.example.yaml deploy/secret.yaml`，填值后 `kubectl -n metabase apply -f deploy/secret.yaml`。
3. 域名 `radar.dev.medo.dev` 由 Route53 里已有的 `*.dev.medo.dev` 通配别名指向 office NLB，无需新增记录；证书用通配证书。
4. 按 `workflows/README.md` 在数字员工平台建三条工作流。

## 成本口径

X 按读取计费 $0.005/条：MeDo 提及全抓，竞品每家每天最多 60 条，月内累计到 `competitor_stop_usd` 停竞品只留 MeDo。
Bright Data $1.5/千条：Reddit 按社区拉当天最新（每社区 25 条）+ 域名级精确关键词兜底（每词 10 条）+ 只给已判相关帖子抓评论；
预计每月 X 约 $35、Bright Data 约 $10~25。网页「配置」页显示实时用量，可改上限。

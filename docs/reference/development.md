---
title: 本地开发与代码规范
scope: medo-radar
status: active
---

# 本地开发与代码规范

目录：环境 · 常用命令 · 环境变量 · 测试 · 代码规范 · ClickHouse 写法

## 环境

Wizstar 在 GitHub 开发分支和草稿 PR 上构建与检查，不在本机编译。Node 版本以 `.github/workflows/ci.yml` 为准。工作流通过 `build.sh` 安装依赖、检查文档及代码、构建共享包和前后端，使用隔离 ClickHouse 运行 Jest，发布经检查的运行包。原 MeDo 的 iPipe 配置不用于本实例。

## 常用命令

- 提交前在独立工作目录核对 `git status` 和 `git diff --check`，用明确路径暂存。提交后核对 GitHub Actions 结果、对应提交和产物摘要。
- 已验证运行包的命令行入口为 `node dist/cli.js`，在包的 API 目录调用。建表、采集、重判、补跑和真实模型评测均需核对环境与相应权限。实际参数以 `apps/api/src/commands/commands.ts` 与 `apps/api/src/tasks/pipeline.service.ts` 为准。
- 空库观察与数据保护流程见 `docs/reference/operations.md`「Wizstar 本机运行与隔离观察」。隔离库禁用生产调度、使用独立凭据并验证挂载。
- 网页改动合入前可以用 PR 的运行包在本机对着正式数据预览，见 `docs/reference/operations.md`「本机预览候选版本」；合入后的发版与回滚见同一文件「本机发版与回滚」。

## 环境变量

Wizstar 使用本机受控配置。读取与默认值在 `apps/api/src/config/config.ts`。

| 变量 | 说明 |
| --- | --- |
| `MEDO_CH_HOST` `MEDO_CH_PORT` `MEDO_CH_USER` `MEDO_CH_PASS` | ClickHouse 连接；`MEDO_CH_SECURE=0` 关 TLS（只用于本地 Docker） |
| `MEDO_RADAR_DB_DATABASE` | 库名，默认 `medo_radar`（测试与本地镜像用别的库名） |
| `MEDO_MONID_API_KEY` | Monid 的 Key：X、Reddit 与竞品广告的付费采集 |
| `MEDO_RADAR_READER_USER` `MEDO_RADAR_READER_PASS` | `/v1/sql` 用的只读账号；不配则 SQL 接口返回 503 |
| `MEDO_RADAR_OFFICE_HOSTS` | 允许匿名读 `/v1` 的主机名（逗号分隔），默认空：`/v1` 一律要 Key |
| `MEDO_RADAR_LLM_API_KEY` `MEDO_RADAR_LLM_ENDPOINT` | 模型服务（企业模型平台 Databricks AI Gateway）的 Key 与 OpenAI 兼容端点（带 `/v1`）；为空时调用模型直接报错。工作区域名不进仓库。Key 可以写多个（逗号分隔），按请求轮流使用，额度用完的 Key 自动暂停，见 `docs/design/core/architecture.md`「模型服务」 |
| `MEDO_RADAR_LLM_MODEL` | 快速档主模型，默认值见 `apps/api/src/config/config.ts` |
| `MEDO_RADAR_LLM_HEAVY_MODEL` `MEDO_RADAR_LLM_HEAVY_MODELS` | 重活模型与可用顺序，商机调查的模型选择见 `docs/design/core/architecture.md`「模型服务」 |
| `MEDO_RADAR_LLM_HEAVY_API_KEY` `MEDO_RADAR_LLM_HEAVY_ENDPOINT` | 重活档单独的 Key 与端点，Key 同样可以写多个。不配 Key 时复用快速档的 Key 池 |
| `MEDO_RADAR_DIGEST_TOKEN` | 数字员工读取日报与周报的受限令牌 |
| `MEDO_RADAR_LLM_LABEL_FALLBACK_MODELS` | 打标备用模型，按顺序用逗号分隔。显式置空关闭备用链，默认值见 `apps/api/src/config/config.ts` |
| `MEDO_RADAR_ADMIN_USER` `MEDO_RADAR_ADMIN_PASSWORD` | 首个管理员的邮箱与密码：`members` 表里没有启用的管理员时启动建号，之后改密码在页面上做，不再读这两项 |
| `MEDO_RADAR_SESSION_SECRET` | 会话签名；`MEDO_RADAR_COOKIE_SECURE=1` 时会话 cookie 带 Secure（经 https 隧道对外时开） |
| `MEDO_RADAR_TRUST_PROXY` | Express 的 `trust proxy`，默认关；前面没有反向代理时开着，伪造 `X-Forwarded-For` 就能绕过登录锁定 |
| `MEDO_RADAR_CLIENT_IP_HEADER` | 隧道写入的客户端地址头（如 `cf-connecting-ip`），只在连接来自本机回环时采信，用于登录锁定与限流；默认空，只认连接地址 |
| `MEDO_RADAR_HOST` | 监听地址，默认 `0.0.0.0`；只让本机隧道进来时设 `127.0.0.1` |
| `MEDO_RADAR_SCHEDULER` | worker 进程的定时任务，默认开，只有 worker 读；本地与测试设 `0`，网页提交的任务照常执行 |
| `MEDO_RADAR_OUTREACH_HISTORY_AUTO` | 是否启用每日 04:00 的定时历史复核，默认关。开启时必须同时显式设置下面两项；不新增模型、预算或付费来源 |
| `MEDO_RADAR_OUTREACH_HISTORY_DAYS` | 定时历史复核的授权窗口（1 至 30 天），未开启可留空；开启后必填 |
| `MEDO_RADAR_OUTREACH_HISTORY_LIMIT` | 每个定时历史批次的授权条数（1 至 500），未开启可留空；开启后必填 |
| `MEDO_RADAR_AUTO_DDL` | API 进程启动时执行 DDL，默认开；worker 不执行 DDL |
| `MEDO_RADAR_PUBLIC_API_URL` | 对外 API 的公网地址，写进 OpenAPI 描述与文档页，默认 `https://radar-api.dev.medo.dev` |
| `MEDO_RADAR_EVAL_DIR` | 评测黄金集目录，默认用仓库里的 `apps/api/evals` |
| `PORT` `MEDO_RADAR_WEB_DIST` `MEDO_RADAR_DDL_DIR` `MEDO_RADAR_PROMPT_DIR` | 镜像里已设好，本地一般不用 |

## 测试

- 远端工作流运行 `pnpm test`，测试使用独立 ClickHouse 库，常规回归由 `apps/api/test/helpers.ts` 提供模型和 Monid 测试替身。外部实测须另行核对授权、费用和隔离。
- 改规则、接口或写入行为时补能失败的回归。对外数据 API 的路由和描述必须同步。
- 页面在远端产物上以 320px 与桌面实际检查，核对未登录、授权成员、越权、无数据、失败、筛选和人工操作回读。隔离人工操作不能计入自动获客结果。

## 代码规范

- lint 用 oxlint（`pnpm lint`），类型检查 `pnpm typecheck`，远端编译时两者都跑，任一失败不出运行包。
- 对 JS（含 `.mjs` 脚本）：`if` / `for` / `else` 必须带花括号、每行不超过 120 列、一行只写一条语句。
- CSS 使用 4 空格缩进、每行一条声明、多选择器逐行，且不认 Tailwind 的 `@layer` 块（改用 `@import "…" layer(…)` 拆文件）。
- 后端按功能分目录，一个目录一个职责（`docs/design/modules/apps-api.md`）；规则判断尽量写成 `packages/shared` 里的纯函数，方便测试和前后端共用。
- 不写兼容层，旧代码、旧字段直接删干净；数据靠 DDL 增量与规则标签保留。
- 注释写为什么，不写做了什么；不写 AI 署名。

## ClickHouse 写法

- 版本类表用 `DateTime64(3)`：同一秒写入的两行在 `argMax` 里会打平（`labels.judged_at` 是秒级，同一秒内的两次写入分不出先后）。
- `max(x) AS x` 与同层的 `argMax(…, x)` 冲突，报 ILLEGAL_AGGREGATION，换个别名。
- `left()` 按字节截，中文用 `substringUTF8`。
- JSON 输出默认把 64 位整数写成字符串，客户端设了 `output_format_json_quote_64bit_integers: 0`；`/v1/sql` 返回的仍是字符串，调用方按列类型还原。
- 写 DateTime 列：经 `apps/api/src/clickhouse/clickhouse.service.ts` 插入时按列类型把 Date 转成 UTC 字符串；手写 SQL 时自己按 UTC 转成 `YYYY-MM-DD HH:MM:SS`。
- 回填与改数据的写法见 `docs/reference/operations.md`「改线上数据」。

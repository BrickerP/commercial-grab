---
title: 本地开发与代码规范
scope: medo-radar
status: active
---

# 本地开发与代码规范

目录：环境 · 常用命令 · 环境变量 · 测试 · 代码规范 · ClickHouse 写法

## 环境

- Node ≥ 22.12（Vite 8 与 oxlint 的要求；iPipe 编译用 24.4.1，见 `ci.yml`），pnpm 10.17（`corepack enable`），Docker（本地 ClickHouse）。
- `package.json` 的 engines 只写了 `>=22`，以上面的 22.12 为准。
- `ai` 与 `@ai-sdk/deepseek` 是纯 ESM 包：生产构建是 CommonJS，靠 Node 的 `require(esm)` 加载；Jest 因此要 `--experimental-vm-modules`（已写进 `apps/api` 的 test 脚本）。
- 本机凭据不进仓库。要真采集或真调模型时，从受控位置把对应变量导入当前 shell，不写进文件、不打印。不配 Monid 与模型的 Key 也能跑测试和网页。

## 常用命令

```sh
pnpm install
pnpm ch:up                                     # 本地 ClickHouse 127.0.0.1:18123（用户 xm / xmpass，不持久化）
export MEDO_CH_HOST=127.0.0.1 MEDO_CH_PORT=18123 MEDO_CH_USER=xm MEDO_CH_PASS=xmpass MEDO_CH_SECURE=0
export MEDO_RADAR_ADMIN_USER=dev@example.com MEDO_RADAR_ADMIN_PASSWORD=devpass MEDO_RADAR_SESSION_SECRET=devsecret MEDO_RADAR_SCHEDULER=0
pnpm --filter @medo-radar/shared build         # api / web 的类型检查引用 shared 的 dist；api / web 用的是 shared 的注入副本，要经 pnpm 跑 build 才会同步过去
pnpm --filter api cli ddl                      # 建表（幂等；API 启动时也会自动执行）
pnpm --filter api cli run collect_daily        # 采一轮全部日源（会经 Monid 花钱）
pnpm --filter api cli run label '{"max_batches":10}'
pnpm --filter api cli run cluster              # 归并话题；consolidate 做一次去重
pnpm --filter api cli run digest               # 出日报；weekly_digest 出近 7 天简报
PORT=8791 pnpm dev:api                         # API（同时托管已构建的 apps/web/dist）
pnpm dev:web                                   # 网页开发服务器 5180，/api 代理到 8791
pnpm lint && pnpm typecheck && pnpm build      # 提交前必过；lint 里含文档检查
```

- `cli run <kind> [json]`：`hourly` / `daily` / `morning` 跑整条流水线（`apps/api/src/commands/commands.ts`），其余 kind 交给 `apps/api/src/tasks/pipeline.service.ts` 的 `runOne`，以它能分派的为准。常用参数：`label {"missed": true}` 补判漏判；`weekly_report` 的 `{week_start, force}`、`{backfill: true, from}`、`{summary: true}`。
- `cli topics-refresh` 全量重算话题统计；`cli eval …` 跑提示词评测（`docs/reference/prompts-and-evals.md`）。
- 本机复现编译：`sh build.sh && docker build -t medo-radar:local .`（`NPM_REGISTRY` 可覆盖 registry）。

## 环境变量

线上的值都在 Secret `medo-radar-runtime`（键名见 `deploy/secret.example.yaml`），读取与默认值在 `apps/api/src/config/config.ts`。

| 变量 | 说明 |
| --- | --- |
| `MEDO_CH_HOST` `MEDO_CH_PORT` `MEDO_CH_USER` `MEDO_CH_PASS` | ClickHouse 连接；`MEDO_CH_SECURE=0` 关 TLS（只用于本地 Docker） |
| `MEDO_RADAR_DB_DATABASE` | 库名，默认 `medo_radar`（测试与本地镜像用别的库名） |
| `MEDO_MONID_API_KEY` | Monid 的 Key：X、Reddit 与竞品广告的付费采集 |
| `MEDO_RADAR_READER_USER` `MEDO_RADAR_READER_PASS` | `/v1/sql` 用的只读账号；不配则 SQL 接口返回 503 |
| `MEDO_RADAR_OFFICE_HOSTS` | 允许匿名读 `/v1` 的主机名（逗号分隔），默认空：`/v1` 一律要 Key |
| `MEDO_RADAR_LLM_API_KEY` `MEDO_RADAR_LLM_ENDPOINT` | 模型服务（企业模型平台 Databricks AI Gateway）的 Key 与 OpenAI 兼容端点（带 `/v1`）；为空时调用模型直接报错。工作区域名不进仓库 |
| `MEDO_RADAR_LLM_MODEL` | 快速档主模型，默认 `system.ai.deepseek-v4-1-flash-1017` |
| `MEDO_RADAR_LLM_LABEL_FALLBACK_MODELS` | 打标备用模型，按顺序用逗号分隔。显式置空关闭备用链，默认值见 `apps/api/src/config/config.ts` |
| `MEDO_RADAR_ADMIN_USER` `MEDO_RADAR_ADMIN_PASSWORD` | 首个管理员的邮箱与密码：`members` 表里没有启用的管理员时启动建号，之后改密码在页面上做，不再读这两项 |
| `MEDO_RADAR_SESSION_SECRET` | 会话签名；`MEDO_RADAR_COOKIE_SECURE=1` 时会话 cookie 带 Secure（经 https 隧道对外时开） |
| `MEDO_RADAR_TRUST_PROXY` | Express 的 `trust proxy`，默认关；前面没有反向代理时开着，伪造 `X-Forwarded-For` 就能绕过登录锁定 |
| `MEDO_RADAR_CLIENT_IP_HEADER` | 隧道写入的客户端地址头（如 `cf-connecting-ip`），只在连接来自本机回环时采信，用于登录锁定与限流；默认空，只认连接地址 |
| `MEDO_RADAR_HOST` | 监听地址，默认 `0.0.0.0`；只让本机隧道进来时设 `127.0.0.1` |
| `MEDO_RADAR_SCHEDULER` | 进程内定时任务，默认开；本地与测试设 `0` |
| `MEDO_RADAR_AUTO_DDL` | 启动时执行 DDL，默认开 |
| `MEDO_RADAR_PUBLIC_API_URL` | 对外 API 的公网地址，写进 OpenAPI 描述与文档页，默认 `https://radar-api.dev.medo.dev` |
| `MEDO_RADAR_EVAL_DIR` | 评测黄金集目录，默认用仓库里的 `apps/api/evals` |
| `PORT` `MEDO_RADAR_WEB_DIST` `MEDO_RADAR_DDL_DIR` `MEDO_RADAR_PROMPT_DIR` | 镜像里已设好，本地一般不用 |

## 测试

- `pnpm test` 跑 `apps/api` 的 Jest，对着本地 ClickHouse，每个测试文件一个独立库；模型与 Monid 用假实现（`apps/api/test/helpers.ts`），不联网、不花钱。单个文件：`pnpm --filter api test -- test/open-api.test.ts`。
- `apps/api/test/api.test.ts` 偶尔卡住不退出（环境相关，与改动无关），重跑能过；跑全量时把输出写进文件并加 `--forceExit`，不要接管道 `head`（会让 Jest 挂住）。
- 改了规则函数、接口或数据写入就补一个能失败的测试；`/v1` 的路由必须出现在 OpenAPI 描述里，测试会查。
- 没有前端单测；改界面后在 320px 与桌面宽度下各看一次。
- 后端测试不在 iPipe 里跑（要起 ClickHouse 容器），提交前在本机跑。

## 代码规范

- lint 用 oxlint（`pnpm lint`），类型检查 `pnpm typecheck`，iPipe 编译时两者都跑，任一失败不出镜像。
- iCode 的编码规范检查不过，CR 合不进去。对 JS（含 `.mjs` 脚本）：`if` / `for` / `else` 必须带花括号、每行不超过 120 列、一行只写一条语句。
- 它对 CSS 的要求：4 空格缩进、每行一条声明、多选择器逐行，且不认 Tailwind 的 `@layer` 块（改用 `@import "…" layer(…)` 拆文件）。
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

---
title: 对外数据 API
scope: medo-radar
status: active
---

# 对外数据 API

雷达把采集和打标的结果作为只读数据集开放给其他业务。接口参数以线上 `/v1/docs` 与 `/v1/openapi.json`（OpenAPI 3.1，源在 `apps/api/src/open-api/spec.ts`）为准；接入方看的说明在 KU「MeDo 雷达数据平台：接入与共建指南」。代码在 `apps/api/src/open-api/`。

目录：入口与鉴权 · 限额与错误 · 接口 · 增量拉取 · 只读 SQL · Key · 改接口时 · 决策记录

## 入口与鉴权

- 办公网 `https://radar.dev.medo.dev/v1`：读接口可以不带 Key（主机名列表 `MEDO_RADAR_OFFICE_HOSTS`）。
- 公网 `https://radar-api.dev.medo.dev/v1`：一律要 Key。入口判断只看原始 `Host`，原因见 `docs/design/core/architecture.md`「网络与凭据」。
- Key 放在 `Authorization: Bearer rdr_…` 或 `X-API-Key`。库里只存 sha256，明文只在发放时显示一次。权限分 `read`（全部读接口）与 `sql`（另加只读 SQL），并按数据集授权（`*` 或数据集 id 的列表，未开放的数据集也可以预先授权，写错的 id 发不出 Key）。
- 每个接口用 `@Dataset` 标明读哪个数据集（`apps/api/src/open-api/auth.guard.ts`）：控制器上标默认值，`/v1/me` 与 `/v1/datasets` 不读数据、标 `null`，任何 Key 都能调。没标的接口一律报错，不会悄悄对所有 Key 放开。已开放的数据集是 `product_intel`（`/v1/items`、`/v1/topics` 等）、`marketing_ugc`（`/v1/marketing/*`，控制器 `apps/api/src/marketing/marketing.controller.ts`）与 `opportunities`（`/v1/opportunities/*`，控制器 `apps/api/src/opportunities/opp.controller.ts`）；`/v1/datasets` 与 OpenAPI 描述只列已开放的数据集。
- 授权为 `*` 的 Key 自动能读之后开放的每个数据集：营销开放时 `growth-console`、`radar-dist` 与维护者的 Key 都是 `*`，因此直接能读营销数据，这是有意的（增长平台要用营销数据）。只想给某个数据集的调用方，发 Key 时列出数据集 id。办公网匿名读同样覆盖全部已开放数据集。
- Key 校验结果在进程内缓存 60 秒；网页上吊销或新建时清缓存，立即生效。无效 Key 每个 IP 每分钟最多试 30 次。

## 限额与错误

默认值都在 `packages/shared/src/open-api.ts`（`API_DEFAULT_RATE_PER_MIN`、`API_ANON_RATE_PER_MIN`、`API_DEFAULT_SQL_PER_MIN`、`API_PAGE_MAX`、`API_SQL_MAX_ROWS`、`API_SQL_TIMEOUT_S`）：

- 普通读接口按 Key 限每分钟次数；办公网不带 Key 时按 IP 限。每把 Key 的限额（`rate_per_min`、`sql_per_min`）发 Key 时设定，存在 `api_keys`。
- 只读 SQL 另有每分钟次数、单次超时与最大行数。
- 单页有上限；`/v1/items` 用偏移翻页，超过一万条报 `cursor_too_deep`。
- 每个响应带 `RateLimit-Limit`、`RateLimit-Remaining`、`RateLimit-Reset`，超限 429 带 `Retry-After`。
- 错误统一 `application/problem+json`（`apps/api/src/open-api/problem.ts`），`code` 字段是稳定的错误码。
- 每次调用写一行 `api_requests`（Key、路由模板、状态、耗时、返回条数，IP 只存哈希），保留 180 天（`apps/api/ddl/008_open_api.sql`）。

## 接口

| 接口 | 回答什么 |
| --- | --- |
| `GET /v1/items` | 按产品、信号、来源角色、赛道、平台、关键词、时间筛内容；`stats=true` 返回命中数、去重人数和按产品小计 |
| `GET /v1/items/changes` | 增量拉取（下一节） |
| `GET /v1/items/{platform}/{external_id}` | 一条内容的完整原文 |
| `GET /v1/topics`、`GET /v1/topics/{id}` | 话题排行与单个话题的说明、产品分布和原文 |
| `GET /v1/products`、`GET /v1/products/{slug}/summary` | 产品名单与某产品一页看完 |
| `GET /v1/overview` | 各信号类型总数、产品 × 信号、条数最多和涨得最快的话题 |
| `GET /v1/reports`、`GET /v1/weekly`、`GET /v1/weekly/{doc_id}` | 日报、近 7 天简报、周报 |
| `GET /v1/sources`、`GET /v1/status` | 信息源与健康；最近一次采集、待打标条数、采集资金是否偏低 |
| `GET /v1/budget` | 各数据集的预算状态：今天与本月花费、日预算、月上限、竞品停采线，是否快到上限或已停。花费不对匿名开放，办公网也要带 Key |
| `GET /v1/me`、`GET /v1/datasets` | 当前 Key 的身份与限额；数据集 |
| `GET /v1/marketing/items` | 营销爆款列表（完整原文、营销标签、UGC 分），按平台、发现方式、主题短语、作者、能否做同款、关键词、近几天（最多 30 天）筛，按 UGC 分 / 互动量 / 增速 / 发布时间排；默认只给爆款，模型判为和营销无关的默认不给（`offtopic=include` 一起给、`only` 只给无关的）。按 UGC 分或增速排时每条带 `trend`（最近两次快照的互动量，与 `velocity` 同一口径）；每条带 `reposted_by`（转发过它的对标账号） |
| `GET /v1/marketing/items/changes` | 营销标签的增量拉取（下一节） |
| `GET /v1/marketing/items/{platform}/{external_id}` | 一条营销内容：字段同列表，另加历次互动快照与媒体链接（图片、视频、封面）；不返回平台原始返回，不含邮箱、电话等联系方式 |
| `GET /v1/opportunities/items` | 社区机会帖列表，按场景、版块、版规口径、近几天（1～30，默认 7）、是否合格（默认只给合格）、是否还能回复筛，按发布时间倒序；疑似托帖默认不返回（`include_planted=true` 才返回）。字段是白名单（`OppItemView`），正文里的邮箱、电话入库前已抹掉 |
| `GET /v1/opportunities/items/changes` | 机会帖判定的增量拉取，游标 `(判定时间, external_id)`；疑似托帖跳过但游标照常前移 |
| `GET /v1/opportunities/items/reddit/{external_id}` | 一条机会帖；疑似托帖不带 `include_planted=true` 时 404 |
| `GET /v1/marketing/creators`、`GET /v1/marketing/ads`、`GET /v1/marketing/picks` | 对标账号（候选 / 跟踪 / 降频 / 移除，可按 `category` 筛分类）；竞品广告（`active` 是在投：最近一次见到时标为在投、且近 15 天两轮抓取内还见到过）；每日精选（按北京时间日期存档） |
| `POST /v1/sql`、`GET /v1/schema` | 只读 SQL 与可查的表和列（要 `sql` 权限） |

- `product` 参数的口径是「提到这个产品」（主产品或提到的产品之一），只要主产品用 `brand`。
- 读取时管理员改过的标签（`label_overrides`）优先于模型标签。
- 周报接口对外把改稿人遮掉。

## 增量拉取

- `/v1/items/changes` 按 `labeled_at = greatest(judged_at, 人工改标的最新时间)` 排序，游标是 `(labeled_at, platform, external_id)`。
- 只返回 5 秒以前的写入，避开同一秒里还没写完的批次。
- 默认包含「没用」的内容，供下游把改判成没用的删掉；带 `useful=true` 才只要有用的。
- `/v1/marketing/items/changes` 按营销标签写入时间排序，游标 `(labeled_at, platform, external_id)`，同样有 5 秒延迟；互动数的变化不进增量，最新互动数看列表或单条。判为和营销无关的（`label.relevant = false`）默认只在 `removed` 里给键（`reason = offtopic`；重判成无关的，下游已同步的副本据此删掉），`include_offtopic=true` 才放进 `data`。`/v1/marketing/items` 的排序在服务端按 UGC 分算，偏移翻页最多到第 5000 条，再深报 `cursor_too_deep`。
- 游标是没有签名的 base64url JSON，服务端只校验格式（`decodeCursor`，`apps/api/src/open-api/v1.service.ts`），格式不对报 `invalid_cursor`；调用方应原样回传上一页的 `next_cursor`。

## 只读 SQL

- 走只读账号 `medo_radar_reader`（凭据在 Secret 的 `MEDO_RADAR_READER_USER` / `MEDO_RADAR_READER_PASS`；不配时 SQL 接口返回 503，其余不受影响）。账号设置 `readonly = 1`、`max_execution_time = 30`、`max_result_rows = 10001`、`max_result_bytes = 100000000`、`result_overflow_mode = 'break'`。
- 授权：`mentions`、`labels`、`topic_assignments`、`reports_public` 的 SELECT；`label_overrides`、`topics`、`weekly_reports` 只授不含改动人（`updated_by` / `built_by`）和周报生成数据（`data`）的列。先补授权再把账号写进 Secret：`{items}` 要读 `label_overrides`，没授权时用到它的 SQL 一律 ACCESS_DENIED。
- 只读 SQL 目前只开放产品情报的表：营销的表（`ugc_*`、`creators`）与机会帖的表（`opp_*`）不在白名单里、也没授权给只读账号，要开放时先补授权再改白名单，并在 `/v1/schema` 里体现。
- 服务端再按白名单拒绝未开放的表和列（`apps/api/src/open-api/sql.service.ts` 的 `SQL_TABLES`、`SQL_HIDDEN_COLUMNS`），只接受单条只读查询，外层包 `LIMIT n+1` 判断是否截断。
- 占位符 `{items}` 是「原文 + 最新标签 + 话题归属」的宽表，`{topics}` 是每个话题的最新版本。
- ClickHouse 的 JSON 输出把 64 位整数写成字符串，调用方按 `columns[].type` 还原。

## Key

- 管理员在网页「API 密钥」页发放与吊销（`apps/api/src/open-api/admin-keys.controller.ts`），发放时定名称、权限、数据集、限额、有效期。Key 明文交给调用方后由调用方放在服务端的密钥管理里，前端不能直接带 Key 调。
- 现有调用方：`growth-console`（增长平台的服务端，read）、`radar-dist`（开发机上的分发脚本，read）、维护者个人（read + sql）。

## 改接口时

- 已有的路径、参数和返回字段不删不改义，新增字段可以。
- 同一个改动里改 `apps/api/src/open-api/spec.ts`；`apps/api/test/open-api.test.ts` 会核对每个路由都在描述里。
- 同步 KU 接入指南；参数、返回字段、`{items}` / `{topics}` 的列或只读账号授权变化时，同步问雷达 Skill（`baidu/miaoda/miaoda-dev-skills` 的 `skills/medo-radar-ask/`，改 `bin/radar-ask` 与 `references/schema.md`）。
- 新的数据口径另起数据集，不往 `product_intel` 里塞别的东西；新数据集的接口用自己的控制器与路由前缀，控制器上标它的 `@Dataset`。
- 唯一的例外是周报：周报本身跨数据集，带一栏「本周营销爆款」（前 10 条爆款与 3 条合格机会帖的链接摘要，不含疑似托帖），`/v1/weekly/*` 与 `/v1/sql` 的 `weekly_reports` 仍按 `product_intel` 授权读取。只授权 `product_intel` 的 Key 能读到这一栏摘要，读不到营销与机会帖的明细接口。

## 决策记录

- 2026-12-07：开放营销爆款数据集（`/v1/marketing/*`）。`*` 的 Key 自动获得访问权，不逐个改授权；只读 SQL 暂不开放营销表，等有调用方要再补授权。
- 2026-12-02：开放只读数据 API，作为团队的外部数据基建。读接口限额由负责人定为每 Key、每办公网 IP 每分钟 1200 次，按「基本是自己人用、成本不高」放宽；问雷达 Skill 与开发机分发都改走这套 API，不再直连数据库。
- 2026-12-07：开放社区机会帖数据集（`/v1/opportunities/*`）。`*` 的 Key 自动获得访问权；疑似托帖默认不返回；只读 SQL 不开放 `opp_*`。

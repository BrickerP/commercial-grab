---
title: 信息源与采集
scope: medo-radar
status: active
---

# 信息源与采集

目录：商机检索与历史回采 · 信息源类型 · Monid · 试抓与归属 · 出厂名单 · 健康状态 · 付费额度 · 打标前的收敛 · 采集硬事实 · 决策记录

信息源的**定义**（类型、参数、归属产品、启用与否）在带版本的策略里（`docs/design/features/strategy.md`）；**运行状态**（健康、质量、额度）在 `source_stats` 表，由 `source_state` 在采集轮和日报任务中重算，不产生策略版本。代码在 `apps/api/src/collectors/` 与 `apps/api/src/sources/`。

## 商机检索与历史回采

`DiscoveryService` 在日常采集后读取带版本的路径。策略中的 `sources` 保留原有来源。`paths` 只由服务端在授权内追加或调整频率。搜索、调查和周治理各有自己的调用范围，销售偏好不参与这三项操作。运行记录及隔离验收见[运维说明](../../reference/operations.md)。

每日检索单独记录冻结时点和实际收取响应的时间。发帖时间落在这两者之间的，仍作为增量保存并允许调查，在配对比较中单独统计。缺失日期的索引只能进入待核实流程。选择同一业务窗的计量时，应排除这些未确认时间和窗口外增量。

`RedditHistory` 按发布时间固定区间，记录页首请求、回执、真实下一页游标和最早时间。一次最多四页，继续同一时间段时利用原断点。空页、游标停滞、时间未知、乱序或预算不足都不能证明已覆盖。只有跨过左边界且无未知日期才标记完整。遇到撤文、锁帖和归档时保留状态，避免旧入口重新出现。该覆盖结论仅限实际取到的分页流。X 和普通 Monid 来源仍以各自支持的分页及窗口为准。

## 信息源类型

| 类型 | 走哪里 | 费用 | 说明 |
| --- | --- | --- | --- |
| `feed` | 直连 | 免费 | RSS / Atom：官方博客、GitHub releases、Newsletter、媒体、播客与 YouTube 频道（只取标题与简介）、Google News 关键词订阅、Product Hunt AI 类目、GitHub Trending、Hacker News 首页高分 |
| `changelog` | 直连；Wizstar 官网经 Monid | 直连免费；Monid 按次 | 名单内产品的官方更新页、博客和 GitHub releases。Wizstar 公开官网与 sitemap 用 `mrscraper /scrape/html`，保留原信源 ID 与变更比对，计入产品情报预算。打标时算官方来源 |
| `hn_query` | Algolia | 免费 | Hacker News 关键词搜索 |
| `reddit_subreddit` / `reddit_keyword` | Monid | 按次 | 日常增量只收近三天，线索默认宽泛匹配，产品情报默认精确匹配。可按来源显式指定 `match`。历史回采从独立空游标按实际发布时间翻页。产品情报的日常评论任务保留原筛选，独立商机调查还能直接检索评论并核实本人后续 |
| `x_account` | Monid | 按次 | 官号时间线，从最新一页往回翻到上次抓到的那条；只收本人原创与自己的串推，置顶不算。按已启用的信源时段读取 |
| `x_search` | Monid | 按次 | 按实际查询与来源归属检索。对话原文、作者和回复关系分别核验 |
| `x_account`（博主） | Monid | 按次 | 行业账号按个人观点与官方发布分别处理，不能混为品牌公告 |
| `ugc_ads` | Monid | 按次 | 竞品在投广告：Meta 按数字主页 id（`page_id`）查广告库，Google 按域名（`domain`）查广告透明度中心。只能放在 `product_intel`、必须挂一个产品；每天跟 daily 流水线抓一次（`AdsService.collect`，`apps/api/src/ads/ads.service.ts`），写 `ads` 表，不进 `mentions`、不打标。闸门同 X 采集：日预算 `glasser_daily_usd`（自家产品不占）、竞品停采线与月上限。出厂名单是 `apps/api/src/strategy/defaults.ts` 的 `AD_SOURCES`。网页与内部读接口 `GET /api/ads?product=&days=`（要登录） |
| `monid` | Monid | 依端点合同 | 经已登记的服务商、路径与参数抓取公开材料。按条计费时须能约束实际请求量 |

商机探索合同单独在 `apps/api/src/discovery/paths.ts` 注册。支持的操作包括论坛检索、语义检索、社媒和社区目录、帖子与评论、招聘、公开项目和广告。不能从目录可见性推断某接口已获准、可读取或一定能产出客户。

## Monid

- 付费源全部经 Monid，使用受控的 `MEDO_MONID_API_KEY`，客户端在 `apps/api/src/collectors/monid-client.ts`（`MonidClient`）。
- 支持多个已授权端点的常规采集按 `runChain` 选择。独立商机检索和手动预览则按各自合同执行。请求超时、轮询出错这类「可能已经扣费」的错误不换下一家，整条链停下，避免同一批数据付两次钱。
- 请求必须带显式 User-Agent（否则被 Cloudflare 1010 拦）和 `Idempotency-Key`；200 是同步结果，202 要按 Run id 轮询 `GET /v1/runs/:runId`；被拒（余额不足、没有端点权限、参数不合法）不产生 Run、不扣钱。AnyAPI 的结果包一层（`output.data`）。Run 状态是大写（`COMPLETED`）。
- `input` 分 `body` 与 `queryParams`：AnyAPI 的参数直接当 body，ScrapeCreators 在 Monid 上是 GET 端点，参数放进 `input.queryParams`（值转成字符串）。
- 按条计费的通用 Monid 源以本地核准单价与本次 `cap` 控制购买量。即时目录声明整数 `limit` 时取目录范围、端点上限与可用额度的最小值；未声明 `limit` 的端点只有在目录同时声明 `max_cost_usd` 且计费类型为 `PER_ITEM`、`PER_UNIT` 或 `PER_UNIT_MATRIX` 时，才按实际目录单价 × 本次上限写入请求金额上限。调用方原有的更低 `max_cost_usd` 保留，更高或缺失时由核准金额补齐或压低；缺金额上限字段、价格高于本地核准值或计费单位不支持时在派发前闭锁。2026-12-17 的即时目录里，已登记的按条 AnyAPI 端点（包括 `anyapi /tiktok.search_keyword` 与 `anyapi /tiktok.ad_library_search`）报 `PER_UNIT_MATRIX`，后两者只声明 `max_cost_usd` 而不声明 `limit`。
- 合同核对失败只输出脱敏诊断：错误码、登记的提供方与端点、目录计费类型、`limit`/`max_cost_usd` 声明情况、布尔值与计数；不含查询原词、请求参数值或上游响应正文。常规采集摘要按 200 字符截断，诊断码与上限字段排在前面。
- 输出大于约 1MB 时 `output` 为空，结果在 `responseFile` 的链接里，客户端按链接取回（`MonidClient.withFile`）。链接来自服务商返回，按不可信处理：Key 只发给 Monid 自己的域名，且不跟重定向；其他链接（预签名的存储地址）只收 https、不带 Key、不跟重定向，域名解析到内网、回环或元数据地址的拒绝（复用 `safe-fetch.ts`）；响应体限 `FILE_MAX_BYTES`（30 MB），取不回按失败算。
- 端点失败分类和退避规则在 `apps/api/src/sources/endpoint-health.ts`（纯函数）。上游 provider 级失败区分 `provider_failure`、`provider_timeout`、`malformed`、`rate_limited`；402 余额归 `balance`；本地预算/合同预检与 `max_cost` 校验归 `local_preflight`；本地文本编码/Unicode 错误归 `local_unicode`；无法确认费用归 `billing_uncertain`，已产生费用的失败归 `upstream_billed`。`MonidClient` 只保存白名单提取的 `status`/`code`/`type`/`requestId` 到运行回执和错误诊断，不保存上游消息正文或响应体。
- 只有运行回执明确 `billing === 'confirmed'` 且 `charge === 0`（或网关在创建 Run 前直接返回 429）的已知瞬态才允许自动退避：普通采集调用最多在请求内额外重试一次，等待从 250 ms 起、上限 2 s；带调用方幂等回执/预览 `opts` 的调用不在客户端代重发。已扣费、费用缺失/非 0、超时、断连、402 余额、本地预检/Unicode 均不重发 POST，也不因此建立端点退避；无法确认时继续抛 `MonidError(uncertain=true)`。
- 读回执的 `GET /v1/runs/:runId` 是幂等恢复通道：对网络失败、408/425/429/5xx 与损坏的 JSON 响应最多尝试 3 次（首次 + 2 次重试，等待 250/500 ms、单次上限 2 s）；`Retry-After` 超过上限或最终仍失败时按“费用待核对”报错。轮询同一 Run 复用这套 GET 重试，不重新 POST。
- 端点健康台账由 `EndpointHealthService` 写入现有 `state` 表（`scope = 'endpoint_health'`，键为 `provider + endpoint`），记录 `health`（`healthy` / `degraded` / `open`）、`failure_kind`、`consecutive_failures`、`last_success`、`last_failure_at`、`next_retry` 及脱敏诊断。明确未扣费的瞬态失败按连续失败次数做有界冷却：15 分钟起、每次 ×4，最长 24 小时；冷却期内 `open` 直接拒绝再发 POST，到期转为允许一次半开探测的 `degraded`，成功才恢复 `healthy` 并清空失败字段。余额、已扣费等非重试失败记为 `degraded` 但不设 `next_retry`；本地预检/Unicode 不改端点记录。
- X、Reddit 帖子/评论、竞品广告、通用 Monid 源与 Wizstar 官网付费页都经 `EndpointHealthService.wrap` 做调用前熔断和调用后记账；`SourceStateService.plan` 读取端点快照，源的候选端点全部处于冷却期时以“端点退避中”跳过（手动 force 与自家源也不穿透端点冷却）。采集任务输出保留真实错误，并附脱敏 `failure_kind`/`charge`/可选 `next_retry`；冷却跳过明确写为 `skipped: ...`，不算成功也不重复打坏端点。任何失败都不改写已收到的回执费用或已记账的实收。
- 每次调用按返回的 `cost.value` 记账。余额缓存 5 分钟，低于 `glasser_low_balance_usd` 时 `/v1/status` 的 `collection_funds_low` 为 true；网页不展示 Monid 余额。
- X 搜索经 `anyapi /twitter.search`，按 `apps/api/src/collectors/x.service.ts` 的单页 `max_cost_usd` 上限允许 AnyAPI 自动选路。Facebook 主页搜索的 `limit` 按端点最大值截断，Indeed 的 `country` 在发请求前统一为大写。
- 预算与用量记录里的服务商名仍是 `glasser`（`usage.provider`、`glasser_daily_usd`、`glasser_price_per_item`、`glasser_low_balance_usd`）：这些是已上线策略快照和历史费用行里的键，改名会让线上预算读不回来。记录中的该键对应 Monid 采集费用。

### 主动检索的参数与回执

- 每次首发请求前核对 Monid 的即时目录，分别识别渠道不可用、价格或计价异常、参数缺失和约束变化。待核查项保存在 `discovery_contract_block`，只记批准合同、目录价格、原因、字段名和请求摘要。请求在派发前被拦截时不记作已付款或搜索无命中。相同请求后来被派发则按最新回执核对。
- 网页检索按原生页号取下一页。招聘只有满足返回条数与已批准页数时才可按偏移继续。评论按实际父帖和楼层解析，删除父帖不丢弃仍可核的独立回复，不以父帖时间代替评论时间。日期取首个可正确解析的真实事件字段。缺失日期继续标为未核，不能用抓取时间充当发布日期。
- 采集记录保留实际原始排名。同页重复材料不挤占新条目的名额。样本的供应商返回量、去重入库量和实际完成判断量分别报告。计划天数不能替代实际覆盖天数。

## 试抓与归属

- 管理员从「采集与判断」编辑并预览信息源。`apps/web/src/components/SourceList.tsx` 将实际的类型、数据集、产品、参数、语言和上限交给 `POST /api/admin/source-test`。采集归属限定为 `product_intel` 或 `leads`。信源本身不合法（缺参数、归属不对、竞品广告源）时接口直接返回 400；合法的排成一条 `source_test` 任务，由 worker 执行（`docs/design/core/api-worker-split-prd.md`「规则」），页面按任务编号轮询，排队中、试抓中和失败原因都显示在编辑框里。参数与端点不合、价格无法确认、预算不足时任务失败，不发付费请求。
- `apps/api/src/collectors/source-payment.ts` 对付费预览按提供方、端点与实际请求参数去重。只请求首选服务一页。按条计费必须核对提供方允许的真实数量上限。最低请求量超过预览上限时拒绝，不依靠截断展示结果控制账单。预览结果只存在这次任务的输出里（平台、编号、标题、正文前 400 字、链接、作者、社区、发布时间和互动数，以及实收金额），不写内容库、不推进采集游标；另外只保留必要的请求状态和费用记录。
- 试抓授权后先预占预算及适用的端点额度。用唯一编号回读实收，已收费的失败同样记账。未决请求写入 `sample_pending`，只能按原编号核对，无法确认时不重买。实收超过授权上限进入异常核对，不能据此继续购买。
- 常规 X、Reddit 帖子和评论按实际来源的数据集核对预算。同批 X、Reddit 和通用 Monid 的完全相同请求可复用回执，实际付款只记一次。辅助命中不能当作独立付费请求或新客户。日常采集与预览的范围不同，一页成功不能代替常规覆盖或历史回采。

## 出厂名单

- 默认值在 `apps/api/src/strategy/defaults.ts`（`DEFAULT_SOURCES`、`DEFAULT_PRODUCTS`），首次启动写成策略 v1。已有策略的环境不自动跟随默认值，以已生效版本为准。
- `DEFAULT_SOURCES` 前段的 id 按位置计数，只能往末尾加；新加的源写进按批次的列表，id 由类型和关键参数生成。
- 名单按批次扩充（`SEED_BATCHES`，补齐逻辑在 `apps/api/src/strategy/strategy.service.ts` 的 `seedDefaults`）：每个环境对每个批次在启动时自动补一次（`state` 表 `seed` 记着补过哪些批次），抢在第一轮打标之前。信息源只补本批列表里、策略中还没有的（按类型加关键参数对齐，被人停用的不会重新启用）；批次标了 `products: true` 时，产品从整个 `DEFAULT_PRODUCTS` 里补回策略中缺的全部（只排除 `LEGACY_PRODUCTS`），**人删掉的产品也会回来**。
- 手动跑 `seed_defaults` 任务会对所有批次的源重补、产品全量重补，人删掉的源和产品都会回来，跑之前先确认。
- 为什么抢在打标之前：见 `docs/reference/prompts-and-evals.md`「改提示词的规矩」。
- 判断「是不是同一个源」按类型加规范化后的关键参数（去掉 `@`、`r/`、协议、`www.` 与末尾斜杠；订阅源与更新页按地址比、不分类型）。

- 非直播线索每天从 Indeed 招聘和 Google 公共采购与合作搜索采集，覆盖互动客服与导购机台、短剧与数字人口播制作、电商商品广告三个方向。查询按各目标市场的语言分别配置，使用现有的招聘与公开需求证据判定流程。

## 健康状态

- `healthy` 正常；`degraded` 连续失败 3 轮以上，或发布型的源（订阅源、更新页、官号）30 天没有新内容；`failed` 连续失败满 14 天；`unknown` 还没跑过。成败从采集任务的输出里还原。
- 失效的源平时不抓，每周一试抓一次，恢复后自动回来；连续失败 3 轮以上的非每小时源隔天重试。自家产品的源不跳过。手动跑采集并指定了源或类型时，不按健康状态跳过，方便修好后马上验证。
- 质量分 = 健康 0.25 + 新鲜度 0.15 + 活跃度 0.1 + 有用率 0.5（判过不足 10 条时有用率按 0.3 计）。
- 订阅源与页面带 `If-None-Match` / `If-Modified-Since` 请求，304 记成功但不解析。
- 低产出免费源只出停抓提案：非自家、非官方更新的免费源，近 14 天模型判过 20 条以上且有用率低于 5% 的，重算信源状态时出一条停抓提案（提案人 `system:source-quality`），管理员批准才停；一天最多提 5 个，同一个源 30 天内不重复提（`apps/api/src/sources/source-state.service.ts` 的 `MUTE_*`）。
- 按真实调用和账单记录故障，不能把零返回、拒绝、响应未取全、费用待核与未提供端点混为一类。采集任务输出保留故障线索，步骤级错误由 `pipelineErrors` 汇总。已发生的实收不能因为任务失败而丢弃。
- 端点退避只覆盖明确未扣费的上游瞬态；源级健康仍由任务输出里的真实失败累计，本地 `local_preflight` / `local_unicode` 与端点健康分开，不因它们冷却 provider/endpoint。

## 付费额度

预算分配器是纯函数 `allocate`（`apps/api/src/sources/source-rules.ts`），在重算信源状态时按当日预算分配。

- 每个付费源当日需要量 = 近 7 天日均新入库 × 1.3 + 2；新源或打标样本不足 20 条时至少给 10 条探索额度；不低于一次请求的最小量（20 条）。
- 每个数据集一个预算池，各分各的（`docs/design/core/architecture.md`「数据集」）；下面讲的是一个池里怎么分。
- 当日预算（产品情报是 `glasser_daily_usd`，其他数据集见 `DATASET_DAILY_BUDGET_KEY`）按 `glasser_price_per_item` 折成条数分给付费源，不够时所有源按同一比例缩；缩完不足最小量的改成隔几天抓一次，最长 6 天，再长就给 0 并写明原因。不让成本最低的源把预算拿光：拿不到额度的源没有新样本，排名永远翻不了身。
- 每条有用内容的成本高于同类中位数 3 倍的源（打标 20 条以上）先降到每 3 天一次，14 天没有改善就停抓。
- 自家产品的源不限量、不占预算。人工设的 `cap` 仍然生效，取两者较小值。
- 采集时再封一次顶：当日花到预算就不再触发（只算本数据集当天的花费，`StoreService.daySpend`）；月度闸门见 `docs/design/core/architecture.md`「成本」。
- 首次跑、还没有游标的源只回看有限时间（关键词搜索 24 小时、官号 2 天、博主 7 天），否则会把存量按条全买一遍。

## 打标前的收敛

- 订阅源与产品动态按规范化链接（只去掉跟踪参数）或同标题去重，重复的记 `rule/duplicate`，不送模型、不删数据。
- 规则预筛（Reddit、订阅源、Product Hunt）：正文、标题、社区名里既不含产品名也不含领域词的直接判无关。纯英文的词按词首匹配（`dify` 不命中 modify，`agent` 命中 agents）。日常英文词当产品名的（`AMBIGUOUS_NAMES`）不拿名字本身当命中词，只用别名；信息源本身挂了产品的内容不预筛。
- **发布噪音**：更新页与订阅源条目标题前三个词里第一个带数字的词是预发布版本（canary、nightly、alpha、beta、rc、preview、dev、insiders）、子包版本（`@scope/pkg@x.y.z`，大版本 x.0.0 除外）或按提交出的构建号（如 `b12111`），以及渠道写在括号里（`1.146 (Insiders)`）、不带版本号的 nightly / canary 时，采集时跳过（先剔再按每轮上限截，正式版不会被挤掉）；漏进库的由规则预筛记 `rule/release-noise`。
- 每个免费源每轮新入库封顶：订阅源与页面 15 条（设了 `cap` 的按 `cap`），只收近 30 天发布的内容。
- 订阅源与页面的地址只认公网 https 域名，请求逐跳校验（`docs/design/core/architecture.md`「网络与凭据」）。
- 更新页条目的相对链接（`/path`、`#锚点`、`./xx`）按跟完重定向后的最终地址补全；条目 id 仍按配置的地址算。

## 采集硬事实

- **Reddit 帖子 id 带 `t3_` 前缀**，评论 id 与 `parent_id` 不带；入库前两种写法都查。换采集通道前先比对新旧通道的主键写法，否则同一批帖子会重复入库。
- **X 官号的回复**：官方公告常是一串线程，第二条起是 reply；只留回复自己的（回复对象是作者本人，或会话根帖是本人的）。
- **X 的游标是推文 id**：snowflake 按数值比较。
- **官号零产出先查账号本身**：有的官号是 0 条推文的空账号（Windsurf 的动态在 @cognition）。
- **精确匹配按检索意图选择**　查明确品牌短语可以限定匹配。查工作流程、采购困难或不同语言的表达时，在获准参数内保留宽泛匹配和对照请求。不可将平台空回执视为没有需求。
- **X 查询整体裹一层括号**（`xQuery`）：追加的过滤器否则只绑最后一个 OR 分支。
- **更新页**：HTML / Markdown 更新页的条目没有日期，首次抓取只记为已见、不入库，之后新出现的才收；RSS / Atom 自带日期照常收。xml2js 对带属性的节点给出原型为 null 的对象，解析要容错。部分更新页响应头超过 Node 默认 16KB，镜像里设了 `NODE_OPTIONS=--max-http-header-size=65536`。
- **Google News 关键词订阅**：`news.google.com/rss/search?q=<词>+when:7d` 免费可用，用来覆盖没有自己社区的产品。
- **互动数可能为负**：被踩成负分的 Reddit 帖子 `upvotes` 为负，而 `metrics` 是无符号整数，入库时夹到 0 以上。
- **X raw 入库**：raw 在序列化副本上把孤立的 UTF-16 代理项替换为 U+FFFD，合法的 emoji 等代理对保留；超过 8000 个 UTF-16 码元时按码点与 JSON 转义边界截断并闭合 JSON，不留下半截 emoji 或非法转义。落库前只对 `platform='x'` 的 raw 再做一次孤立代理项修复，原文、标题等其他字段不被改写。

## 各渠道的产出（2026-10-16 ～ 11-04 实测）

下列为原 MeDo 的历史观测，不作为 Wizstar 的采集权重、商机验收或成本依据。模型判过的内容里有用的比例为 更新页 91%、X 官号 66%、订阅源 57%、Reddit 帖子 51%、HN 36%、Reddit 评论 36%、X 关键词搜索 26%；规则预筛约占 8%。每天有用内容约 550 条。用户原声的大头在 Reddit 与 HN，X 上用户角色的有用内容 20 天约 200 条。

## 决策记录

- 2026-10-09：付费额度由预算分配器每天计算，取代「调上限」提案与相关自动规则。额度跟着真实新增量走，能涨也能落；只让 Agent 自动收紧时一周内退化成单向棘轮（七天自动落地 20 次全是下调）。
- 2026-10-09：信源定义留在带版本的策略里，只把每天变化的运行状态拆到 `source_stats`：策略的版本与回滚已经是现成的审计与撤销机制。
- 2026-10-09：历史数据不删，重复入库的帖子记规则标签折叠。
- 2026-10-19：预发布构建与子包补丁版本采集时跳过、不送模型：它们几乎都被判成有用，单个子包话题堆到过 51 条。正式版本照收。
- 2026-11-05：X 关键词搜索不作为用户原声的主要来源，预算只补到现有源的需要量，不加从业者名单。
- 2026-12-02：付费采集统一经 Glasser，AnyAPI 为主、ScrapeCreators 备用。
- 2026-12-10：付费采集网关从 Glasser 换成 Monid，接口形状（`provider` + `endpoint` + `input`、202 轮询、按 Run 实收）一致，换掉的只有地址、字段名和备用端点。Monid 目录里没有的备用端点直接删掉（X 搜索的 Apify `apidojo/tweet-scraper`，Meta 与 Google 广告的 ScrapeCreators 备用），不另找替代；Instagram 搜索原来只有 ScrapeCreators，Monid 上没有，换成 AnyAPI。预算键与 `usage.provider` 不改名，见「Monid」。
- 2026-12-10：免费源按有用率自动停抓改成只出停抓提案，管理员批准才停；竞品广告（`ugc_ads`）从营销数据集移到产品情报，改为每天抓一次（广告库按天更新）。

- 2026-12-15　独立探索、日常采集和手动预览分别记账。预览按供应商可验证的真实请求上限控制成本，禁止在收费状态不明时重买。

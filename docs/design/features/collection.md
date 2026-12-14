---
title: 信息源与采集
scope: medo-radar
status: active
---

# 信息源与采集

目录：信息源类型 · Monid · 出厂名单 · 健康状态 · 付费额度 · 打标前的收敛 · 采集硬事实 · 决策记录

信息源的**定义**（类型、参数、归属产品、启用与否）在带版本的策略里（`docs/design/features/strategy.md`）；**运行状态**（健康、质量、额度）在 `source_stats` 表，每天早上由 `source_state` 任务重算，不产生策略版本。代码在 `apps/api/src/collectors/` 与 `apps/api/src/sources/`。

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
| `x_account` | Monid | 按次 | 官号时间线，从最新一页往回翻到上次抓到的那条；只收本人原创与自己的串推，置顶不算。自家产品的官号每小时抓 |
| `x_search` | Monid | 按次 | 关键词搜索（最新优先，每页 20 条），只给自家品牌与应用生成赛道的直接竞品 |
| `x_account`（博主） | Monid | 按次 | 行业博主的个人账号：id 以 `x_blogger-` 开头、参数 `kind = blogger`，名单是 `apps/api/src/strategy/defaults.ts` 的 `BLOGGERS`（2026-11 第一批）与 `BLOGGERS_2`（2026-12-08 第二批，各家产品与模型的负责人、一线工程师和长期写实测的开发者）。帖子是个人观点，不算官方来源；预算分配器不对他们降频停抓；第一次抓回看 7 天。周报的「博主观点」读的就是这批人 |
| `ugc_ads` | Monid | 按次 | 竞品在投广告：Meta 按数字主页 id（`page_id`）查广告库，Google 按域名（`domain`）查广告透明度中心。只能放在 `product_intel`、必须挂一个产品；每天跟 daily 流水线抓一次（`AdsService.collect`，`apps/api/src/ads/ads.service.ts`），写 `ads` 表，不进 `mentions`、不打标。闸门同 X 采集：日预算 `glasser_daily_usd`（自家产品不占）、竞品停采线与月上限。出厂名单是 `apps/api/src/strategy/defaults.ts` 的 `AD_SOURCES`。网页与内部读接口 `GET /api/ads?product=&days=`（要登录） |

没有自己社区的产品（Personal Agent 赛道的大多数）靠官号、官方更新页和 Google News 关键词订阅覆盖。

## Monid

- 付费源全部经 Monid，一个账号一把 Key（Secret 里的 `MEDO_MONID_API_KEY`），客户端在 `apps/api/src/collectors/glasser.ts`（`GlasserClient`）。
- 每个动作先走 AnyAPI，失败或没有结果再换 ScrapeCreators（`runChain`）。请求超时、轮询出错这类「可能已经扣费」的错误不换下一家，整条链停下，避免同一批数据付两次钱。
- 请求必须带显式 User-Agent（否则被 Cloudflare 1010 拦）和 `Idempotency-Key`；200 是同步结果，202 要按 Run id 轮询 `GET /v1/runs/:runId`；被拒（余额不足、没有端点权限、参数不合法）不产生 Run、不扣钱。AnyAPI 的结果包一层（`output.data`）。Run 状态是大写（`COMPLETED`）。
- `input` 分 `body` 与 `queryParams`：AnyAPI 的参数直接当 body，ScrapeCreators 在 Monid 上是 GET 端点，参数放进 `input.queryParams`（值转成字符串）。
- 输出大于约 1MB 时 `output` 为空，结果在 `responseFile` 的链接里，客户端按链接取回（`GlasserClient.withFile`）。链接来自服务商返回，按不可信处理：Key 只发给 Monid 自己的域名，且不跟重定向；其他链接（预签名的存储地址）只收 https、不带 Key、不跟重定向，域名解析到内网、回环或元数据地址的拒绝（复用 `safe-fetch.ts`）；响应体限 `FILE_MAX_BYTES`（30 MB），取不回按失败算。
- 每次调用按返回的 `cost.value` 记账。余额缓存 5 分钟，低于 `glasser_low_balance_usd` 时策略中心预算页标红，`/v1/status` 的 `collection_funds_low` 为 true。
- X 搜索经 `anyapi /twitter.search`，按 `apps/api/src/collectors/x.service.ts` 的单页 `max_cost_usd` 上限允许 AnyAPI 自动选路。Facebook 主页搜索的 `limit` 按端点最大值截断，Indeed 的 `country` 在发请求前统一为大写。
- 预算与费用表里的服务商名仍是 `glasser`（`usage.provider`、`glasser_daily_usd`、`glasser_price_per_item`、`glasser_low_balance_usd`）：这些是已上线策略快照和历史费用行里的键，改名会让线上预算读不回来。页面上显示的「Glasser」指的就是这笔付费采集的钱。

## 出厂名单

- 默认值在 `apps/api/src/strategy/defaults.ts`（`DEFAULT_SOURCES`、`DEFAULT_PRODUCTS`，另有博主批次），首次启动写成策略 v1。已有策略的环境不自动跟随默认值，线上以策略中心为准。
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
- 失败的源不记 `usage`，报错在采集任务输出里，每天还原进 `source_stats`。不属于单个源的步骤级报错由 `pipelineErrors`（`apps/api/src/analytics/analytics.service.ts`）汇总，策略中心顶部标红，复盘输入里也带上。

## 付费额度

预算分配器是纯函数 `allocate`（`apps/api/src/sources/source-rules.ts`），每天早上算一次：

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
- **X 关键词必须用精确品牌词**，裸产品名全是噪音。MeDo 提及源查询排除葡、西、印尼语（`"medo ai"` 在葡语里是常见短语；印尼语的语言码是 `id` 不是 `in`）。
- **X 查询整体裹一层括号**（`xQuery`）：追加的过滤器否则只绑最后一个 OR 分支。
- **更新页**：HTML / Markdown 更新页的条目没有日期，首次抓取只记为已见、不入库，之后新出现的才收；RSS / Atom 自带日期照常收。xml2js 对带属性的节点给出原型为 null 的对象，解析要容错。部分更新页响应头超过 Node 默认 16KB，镜像里设了 `NODE_OPTIONS=--max-http-header-size=65536`。
- **Google News 关键词订阅**：`news.google.com/rss/search?q=<词>+when:7d` 免费可用，用来覆盖没有自己社区的产品。
- **互动数可能为负**：被踩成负分的 Reddit 帖子 `upvotes` 为负，而 `metrics` 是无符号整数，入库时夹到 0 以上。

## 各渠道的产出（2026-10-16 ～ 11-04 实测）

模型判过的内容里有用的比例：更新页 91%、X 官号 66%、订阅源 57%、Reddit 帖子 51%、HN 36%、Reddit 评论 36%、X 关键词搜索 26%；规则预筛约占 8%。每天有用内容约 550 条。用户原声的大头在 Reddit 与 HN，X 上用户角色的有用内容 20 天约 200 条。

## 决策记录

- 2026-10-09：付费额度由预算分配器每天计算，取代「调上限」提案与相关自动规则。额度跟着真实新增量走，能涨也能落；只让 Agent 自动收紧时一周内退化成单向棘轮（七天自动落地 20 次全是下调）。
- 2026-10-09：信源定义留在带版本的策略里，只把每天变化的运行状态拆到 `source_stats`：策略的版本与回滚已经是现成的审计与撤销机制。
- 2026-10-09：历史数据不删，重复入库的帖子记规则标签折叠。
- 2026-10-19：预发布构建与子包补丁版本采集时跳过、不送模型：它们几乎都被判成有用，单个子包话题堆到过 51 条。正式版本照收。
- 2026-11-05：X 关键词搜索不作为用户原声的主要来源，预算只补到现有源的需要量，不加从业者名单。
- 2026-12-02：付费采集统一经 Glasser，AnyAPI 为主、ScrapeCreators 备用。
- 2026-12-10：付费采集网关从 Glasser 换成 Monid，接口形状（`provider` + `endpoint` + `input`、202 轮询、按 Run 实收）一致，换掉的只有地址、字段名和备用端点。Monid 目录里没有的备用端点直接删掉（X 搜索的 Apify `apidojo/tweet-scraper`，Meta 与 Google 广告的 ScrapeCreators 备用），不另找替代；Instagram 搜索原来只有 ScrapeCreators，Monid 上没有，换成 AnyAPI。预算键与 `usage.provider` 不改名，见「Monid」。
- 2026-12-10：免费源按有用率自动停抓改成只出停抓提案，管理员批准才停；竞品广告（`ugc_ads`）从营销数据集移到产品情报，改为每天抓一次（广告库按天更新）。

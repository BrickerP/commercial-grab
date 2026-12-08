---
title: 营销爆款内容（marketing_ugc）
scope: medo-radar
status: active
---

# 营销爆款内容（marketing_ugc）

给营销选题用的数据集：各平台正在起量的内容、它为什么火、能不能用 MeDo 做出同款；值得长期盯的对标账号；竞品在投的广告；每天一份精选。与产品情报各自一套信息源、预算、标签和接口，互不影响（`docs/design/core/architecture.md`「数据集」）。代码在 `apps/api/src/marketing/`，纯规则在 `packages/shared/src/marketing.ts`。

目录：数据表 · 发现 · 爆款与营销标签 · 快照、增速与 UGC 分 · 对标账号 · 主题词 · 竞品广告 · 每日精选 · 预算与费用 · 定时与任务 · 接口与网页 · 上线设置 · 已知限制 · 决策记录

## 数据表

DDL 在 `apps/api/ddl/010_marketing_ugc.sql`（相关性与转发在 `012_ugc_relevance.sql`），不写 `mentions`：同一条帖子可以同时是产品情报和营销素材，各存各的。

| 表 | 存什么 |
| --- | --- |
| `ugc_items` | 原文，一条帖子 / 视频一行，`(platform, external_id)` 唯一；第一次发现时写入，带发现方式 `discovery`、命中的主题词或账号 `query`、原始 JSON。不按发布时间分区：发布时间会被单条回抓改写，跨分区的新版本 `FINAL` 去不了重 |
| `ugc_snapshots` | 互动数快照，每次搜索重新返回、对标账号回抓、定点回抓各记一行，带发布后第几小时 `age_hours` |
| `ugc_labels` | 营销标签（形式、钩子、主题短语、能否做同款与思路、版权风险、适合平台、中文概括）。排序键是 `(platform, external_id)`，每条只保留最新一版；`prompt_version` 记是哪一版提示词打的，换版本后重打会覆盖旧标签；`first_labeled_at` 是第一次打标的时间，重打时沿用（周报按它算进哪一期），早于这个字段的旧标签为 0、按 `labeled_at` 算；`relevant` 是和营销相不相关（0 = 无关，见「爆款与营销标签」），ugc_label_v2 之前的旧标签默认 1 |
| `ugc_reposts` | 对标账号的转推：一次转推一行（`repost_id` 是转推自己的 id），记转推的账号、找回的原帖 id（找不到为空）、找没找到。按 `repost_id` 判断找过没有，不重复花钱 |
| `creators` | 对标账号：平台、handle、显示名、粉丝、状态、来源、基线、近 30 天命中次数、最近一次转为跟踪的时间。不存邮箱、电话 |
| `ugc_ads` | 竞品广告（Meta 广告库、Google 广告透明度中心），每次见到都重写一行，`fetched_at` 就是最近一次见到的时间 |
| `ugc_picks` | 每日精选，按北京时间的日期一天一份 |

平台标识与互动数的统一键见 `UGC_PLATFORMS`、`UGC_METRIC_KEYS`。各端点字段名不同（`likeCount` / `likes` / `like_count`、TikTok 备用端点的 `statistics.digg_count`），统一在 `apps/api/src/marketing/normalize.ts` 归一；Instagram 与 Threads 的 ScrapeCreators id 带「_作者 id」后缀，归一成媒体 id，两家抓到的同一条才能去重。TikTok 返回的视频地址带分享追踪参数（`u_code`、`sharer_language`、`share_item_id` 等），入库前只留 `@账号/video/id` 路径（`cleanTikTokUrl`）；2026-12-07 之前入库的旧链接不回填，原样保留。

## 发现

五种方式，都经 Glasser（`docs/design/features/collection.md`「Glasser」）：

- **主题搜索**（`theme_search`）：策略里每个 `ugc_search` 源是「一个平台 + 一个主题词」。X 用 `Latest` 加 `min_faves`（默认 `X_MIN_FAVES`，源参数 `min_faves` 可覆盖）并去掉回复与转推，`Top` 不是热度排序、不用；TikTok 按点赞排、只要 7 天内；YouTube 按热度、本周上传；Instagram、Threads、LinkedIn 只能按时间搜，入库前按互动量本地筛（`LOCAL_MIN_ENGAGEMENT`）。只收 7 天内发布的（`FRESH_DAYS`）。端点与备用链在 `searchSteps`。X 上多词的主题词按整句搜（加引号，`xPhrase`）：不加引号时 X 把词拆开各自匹配，「side project」「made this with AI」曾搜出同时提到这几个词的政治新闻和炒股帖；已带引号、括号、`OR` 或运算符的写法原样用。
- **领域事件突击**（`event_burst`）：产品情报里近 72 小时官方或媒体发的「领域事件 / 产品动作」、赛道是 Agent 底层的产品（新模型发布落在这里），按产品名在 X 与 TikTok 上加搜，赶发布后 0～72 小时的爆款窗口；每轮最多 `BURST_MAX` 个产品，X 门槛 `BURST_MIN_FAVES`。不算 changelog 渠道的条目：那是版本流水，cua、supabase 这类产品每天好几条小版本，算进来会占满突击名额；真正的发布会有官方博客、官方账号或媒体报道。只在 changelog 里发布、没有任何博客或报道的新版本会漏掉，接受。
- **引用链**（`quote_chain`）：近 24 小时发现、点赞过 `QUOTE_MIN_LIKES` 的 X 帖子，查谁引用了它（`quoted_tweet_id:`），每轮最多 `QUOTE_MAX` 条、每条 7 天内只查一次。引用帖入库，`parent_id` 指回原帖；引用者里反复出爆款的会进对标账号候选。
- **对标账号**（`creator_track`）：跟踪中的账号每天抓一次最近一页，3 天内发布的新帖入库，顺手更新作者基线；降频的账号每 `CREATOR_SLOW_CADENCE_DAYS` 天抓一次。只支持能按账号抓时间线的平台（`UGC_CREATOR_PLATFORMS`：X、TikTok、YouTube）。X 的时间线只带显示名、不带粉丝数，另查一次账号资料（`/twitter.profile`，约 $0.0001/次）：还没有粉丝数的每轮查，有了以后每 `CREATOR_PROFILE_DAYS`（7）天按账号错开刷新；资料查不到不影响基线与入库。时间线里的转推（正文是「RT @原作者: 原文」，不带转推标记）不算这个账号自己的帖子：不进基线、不按它入库，交给下一种方式。
- **对标账号转发**（`creator_repost`）：跟踪的账号转推的内容，点赞达到 `REPOST_MIN_LIKES`（500）的按「原作者 + 原文开头的整句」搜回原帖（`repostSteps`、`pickOriginal`），按原作者入库，`query` 记第一个转发它的账号；几个账号转同一条只存一份，`ugc_reposts` 记下都有谁转过，接口的 `reposted_by` 给出来（被几个对标账号转发本身就是起量信号）。原作者反复出爆款会进对标账号候选。找过的按转推 id 不再找；原文去掉链接后不到 `REPOST_SNIPPET_MIN`（15）个字符的（纯图片 / 视频、「gm」）不找，整句搜会随便命中作者的哪一条；时间线截断的长转推去掉末尾的「…」和半个词再搜。搜索成功但找不到原帖的（原帖删了、太老没被收录）只记一行 `found = 0`、不入库：转推没有原帖的发布时间，按转推入库会让几个月前的旧帖当成刚发布的进榜。搜索失败的不记，下一轮再找。每轮最多找 `REPOST_MAX` 条；找原帖在写完账号基线之后，被花费闸门拦下也不影响基线更新。改版前已按转推者入库的旧转推（2026-12-08 之前）不找、不改，随 7 天爆款窗口与 30 天命中窗口自然退出。

全程不用浏览器、不用任何个人账号的登录态。

## 爆款与营销标签

- **爆款**：近 7 天同一平台里互动量排在前 30%（`UGC_TOP_SHARE`），或达到作者基线 3 倍（`UGC_HIT_MULTIPLE`）；一个平台不足 `UGC_MIN_SAMPLE` 条时全算，零互动不算（`selectHits`）。互动量 = 点赞 + 评论 + 收藏 + 2 ×（转发 + 引用 + 分享），只有播放数的条目按播放的 1% 估（`engagementOf`、`effectiveEngagement`）。各平台口径不同，只在同平台内比较。
- **相关性**：打标时模型同时判这条和 MeDo 营销有没有关系（`relevant`）。相关：AI 产品、模型与工具；用 AI 或代码做出来的东西；做产品、建站、独立开发、副业、创作者增长的方法；AI 与科技行业的热点争议；设计与编程的梗。无关：政治社会新闻、犯罪灾难、个人生活与旅行、城市与美食点评、股票与宏观经济、加密货币与区块链、娱乐八卦与追星、体育、只讲剧情玩法或行业新闻的游戏内容、只有一条链接的帖子、只挂了 AI 话题标签而内容讲别的。判为无关的不算爆款：爆款榜、上升最快、每日精选、周报、首页总览的爆款数、快照回抓、对标账号命中、主题词提案与信息源「有用」条数都不算它（统一用 `ugcHitKeysSql`）；数据留在库里，网页爆款榜写明「已隐藏 N 条」、可以点开抽查，`/v1` 用 `offtopic` 参数取回。模型没给或给错时按相关算：拿不准时宁可让人看到，也不悄悄藏掉。
- **打标**：只给爆款打，提示词 `apps/api/prompts/ugc_label_v2.md`（`PROMPT_FILES.ugc_label`，策略中心可覆盖），一批 `UGC_LABEL_BATCH` 条、串行、每轮最多 `UGC_LABEL_MAX_BATCHES` 批，不思考。换提示词版本后近 7 天的爆款按新版重打，打过标的不管现在还在不在前 30% 都重打（榜单按有没有标签显示，不重打的旧标签一直按旧口径出现）。返回逐条容错：某一条不是对象或没有 `id` 就丢掉这一条，同批其余照收；一批的返回一条都对不上时任务记失败、这一轮停下。模型费记在 `marketing_ugc`，每批先过营销的花费闸门（见「预算与费用」）。标签字段与枚举见 `UGC_FORMATS`、`UGC_RISKS`；`fit_platforms` 只留合法平台。
- **评测**：黄金集 `apps/api/evals/golden/ugc-labels.jsonl`（152 条，只存键、公开地址和期望结果），看「判为无关」的 P·R·F1 与相关条目的误杀率、能否做同款的 P·R·F1、版权风险与形式的准确率（`docs/reference/prompts-and-evals.md`「评测」）。2026-12-07 基线（magpie，两遍）：能否做同款 F1 0.889 / 0.800（召回都是 1，错在偏宽），版权风险准确率 0.815 / 0.852，形式准确率 0.889；明细与下一版要改的地方见 `apps/api/evals/README.md`。2026-12-08 ugc_label_v2（加相关性）：无关的检出 56/58、57/58，相关条目误杀 0/74（两遍）；v1 不判相关性，检出 0。`--fetch` 回抓的费用记一行 `usage`（营销数据集、`source = eval`）。

## 快照、增速与 UGC 分

- **快照**：每次搜索重新返回、对标账号回抓都会白拿一份互动数；另外对已打标的爆款按发布后的固定时点定点回抓（`SNAPSHOT_HOURS`：X 6、24 小时，视频平台 24、72 小时），到点后 12 小时内补，错过不补（`snapshotDue`）。每轮最多 `SNAPSHOT_MAX` 条。Threads、LinkedIn 没有单条回抓端点，只有搜索时的快照。
- **增速**：最近两次快照之间每小时多出来的互动量（`velocityOf`）。
- **UGC 分**：互动量的数量级 + 互动率（5% 封顶 2 分）+ 相对作者基线的倍数（封顶 4 分）+ 增速（封顶 3 分），常见范围 0～15（`ugcScore`）。超级大号不会一票定音，小号出圈的内容能排上来，还在涨的排在到顶的前面。列表与精选按它排。

## 对标账号

状态：候选 → 跟踪 → 降频 → 移除（`CREATOR_STATUS`）。每天在 `ugc_creators` 任务里推进（`UgcCurateService.creators`）：

1. **进候选**：近 30 天有 `CREATOR_CANDIDATE_HITS` 条进爆款的作者；或已知基线、单条达到基线 3 倍（`isCandidate`）。新作者没有基线，所以第一次只靠命中次数进。近 30 天没再进爆款的作者命中数清零。
2. **算基线**：近 30 天还有命中的候选抓一次最近一页，取近 20 条互动量的中位数，每天最多 `BASELINE_PER_DAY` 个。抓过的不管成败（失败、空页、基线为 0）都记 `baseline_at`，`BASELINE_RETRY_DAYS`（7）天内不重抓。
3. **提案**：有基线、近 30 天有命中的候选按命中次数排序，每天最多 `CREATOR_PROPOSALS_PER_DAY` 个「开始跟踪」提案（提案人 `agent:ugc-review`），等人在策略中心批；同一账号 14 天内不重复提。跟踪要花钱，扩张一律人批。
4. **同步**：策略里的 `ugc_creator` 源启用就是跟踪（记下转为跟踪的时间 `tracked_at`），被停用就是移除。状态只在这里改：采集任务抓对标账号时只更新基线与资料（`UgcCollectService.track`），所以人刚启用的账号不管当天先跑采集还是先跑整理，都从启用那天起算。
5. **收紧（自动、可回滚）**：跟踪中 30 天（`CREATOR_IDLE_DAYS`）没有爆款降频，天数从最近一次命中与转为跟踪里较晚的一个算（刚批准或重新启用的不会当天降频）；降频后再 30 天没有移除，并停掉对应信息源（提交人 `system:ugc-creators`）；降频期间出了爆款恢复跟踪（`nextCreatorStatus`）。

起步名单在 `apps/api/src/strategy/ugc-creator-seeds.json`（批次 `2026-12-creators-1`，2026-12-08 负责人审过）：171 个 X 账号，分竞品官号与合作作者、交互网页与小游戏作品、vibe coding、AI 工具与新模型上手、独立开发与增长、中文 AI 博主六类，启动时补进策略、直接是跟踪。暂时只有 X 账号。名单可带审名单时拿到的显示名和粉丝数（`display_name`、`followers`），账号第一次建档时写入：不管先跑的是采集（抓回来没带资料时兜底）还是整理，页面都不用等第一轮采集；已有的账号不覆盖，之后由采集更新。平时互动量（基线）不收，审名单时的算法和系统口径不同，由第一轮采集按近 20 条的中位数算。这两项只对之后写入的新批次生效：线上策略按批次只补一次，`2026-12-creators-1` 的资料靠采集补。

**数量与费用**：跟踪多少个账号由人批多少个提案决定，系统每天最多提 `CREATOR_PROPOSALS_PER_DAY` 个，不自动扩。每个跟踪中的账号每天抓一页，约 $0.0004～0.001；100 个约 $0.04～0.1/天、$1～3/月，300 个约 $0.1～0.3/天，都在营销日预算以内；降频的账号每 3 天抓一次，费用再降三分之二。候选算基线每天最多 30 个、每个一次，约 $0.03/天。

**出厂名单**：`apps/api/src/strategy/ugc-creator-seeds.json`。名单经负责人审过才写入；写入一批时把 `batch` 改成新值，每个环境对每个批次只自动补一次，之后人停用的不会被加回来（`apps/api/src/strategy/ugc-creators.ts`）。补齐只看当前策略里有没有同一个源，所以新批次只写新增的账号，不要把上一批的名单留在文件里改个批次号：人在策略中心删掉（不是停用）的账号会被再加回来。仓库与文档不记录名单的来源。

## 主题词

- 出厂主题词与平台组合在 `UGC_THEMES`（`apps/api/src/strategy/defaults.ts`），批次 `UGC_SEED_BATCH`。
- **收紧（自动）**：第一次采集（`usage` 里最早一行，试抓 `sample` 与评测 `eval` 不算）满 14 天、近 14 天没有一条爆款的主题搜索源自动停用，每天最多 3 个（`UGC_THEME_IDLE_DAYS`，提交人 `system:ugc-themes`）；自动停过的 30 天内不再自动停（`THEME_MUTE_COOLDOWN_DAYS`），人重新启用就是裁决。
- **扩张（人批）**：近 7 天爆款里出现 `THEME_PROPOSE_MIN` 次以上、又不在任何主题词里的主题短语，提议加成 X 主题搜索，每天最多 `THEME_PROPOSE_PER_DAY` 个。
- 信源状态与付费额度照产品情报的规则算，只是口径换成「入库条数 / 进爆款条数」：营销源的「判过」是入库条数、「有用」是进了爆款的条数，预算分配器按每条爆款的成本给营销源排序（`AnalyticsService.sourceStats`）。爆款只记在第一个发现它的源上，对标账号常常排在主题搜索之后，所以对标账号不参与按成本降频停抓（同行业博主），收紧只交给上面的状态机。

## 竞品广告

- `ugc_ads` 源：Meta 按主页 id 查（`network: meta`、`page_id`），Google 按域名查（`network: google`、`domain`）。每个源每 `ADS_EVERY_DAYS` 天查一次。
- Meta 按公司名查会撞同名品牌（2026-12-07 实测 `Lovable` 撞上一家同名珠宝店），所以只认主页 id：用 Glasser `/facebook.ads_search`（`searchType: keyword_exact_phrase`）反查，再按主页 id 查在投广告、核对主页名与落地页后加。按品牌名搜常搜到用该产品做出来的网站在投的广告（`*.replit.app`、`*.base44.app`、`*.vercel.app`），要按主页名认。出厂核实了 Lovable、Bolt、Base44、Replit、Vercel 五家（2026-12-07）：v0 没有单独主页，广告挂在 Vercel 下；Replit 当天美国没有在投广告。
- Google 广告透明度中心不给文案，只有素材图、形式（原始 JSON 的 `format`）与首末展示时间；末次展示在 7 天内算广告库标的在投。
- **在投**（接口的 `active`、`active=true` 筛选）：最近一次见到时广告库标为在投，且 `ADS_STALE_DAYS`（15）天内、也就是最近两轮里还见到过（`adActive`）。每次只抓一页（Meta 30 条、Google 40 条，Lovable 在投约 90 条），某一轮没出现不一定是停投，所以连着两轮没见到才算不在投；不再见到的广告保留在库里，`fetched_at` 停在最后一次见到的时间。
- 每次抓到的广告全部重写一行（刷新在投状态与最后见到的时间）；任务输出的 `new` 与用量的新增条数只算库里原来没有的广告（`UgcStore.saveAds` 的返回值）。
- TikTok 广告库只覆盖欧盟 / 英国，拿不到美国在投广告，不接。

## 每日精选

每天 UTC 23:50（北京 07:50，9 点前可用）从近 48 小时发布、已打标且判为相关的爆款里按 UGC 分选前 20 条（`PICKS_TOP`），同平台最多 `PICKS_PER_PLATFORM` 条、同作者最多 `PICKS_PER_AUTHOR` 条，带一句理由（平台、互动量、相对基线倍数、增速），按日期存档在 `ugc_picks`。选之前先把还没打的爆款打完。精选之后才被重判为无关的条目，读接口不再返回，名次按剩下的重排。

## 预算与费用

- 营销自己的日预算 `marketing_ugc_daily_usd`（出厂 1 美元）与月上限 `marketing_ugc_monthly_usd`（出厂 30 美元），只看营销自己的花费（`usage.dataset = marketing_ugc`，Glasser 与模型合计）。产品情报的月上限是 `monthly_cap_usd`（45 美元），两边各算各的：营销花多少都不停产品情报，产品情报到了上限也不停营销（`DATASET_MONTHLY_BUDGET_KEY`）。默认值在 `DEFAULT_BUDGET`。
- 闸门在每次调用前检查（`UgcCollectService.reserve`，委托按数据集通用的 `PurseService`）：先在进程里占一份额度（`CALL_RESERVE_USD`，打标每批 `UGC_LABEL_RESERVE_USD`），再重查 `usage` 里营销当天与当月的实际花费、加上其他在途调用的占位，到了日预算或月上限就不放行，这一类后面的调用记成跳过；记完账才放掉占位：Glasser 调用记完 `usage` 就放，打标的占位要等任务结束把模型费写进 `usage` 后才放（`TaskContext.releaseAfterUsage`），这一批模型费是 0（订阅制模型）就马上放，免得一轮里占位越积越多把日预算白白占满。命令行任务与评测 `--fetch` 在另一个进程，只按已记账的花费判。采集、快照、候选基线、打标共用这一份，同时跑也不会都按同一个旧余额放行。营销没有「自家产品不限量」的源。每次调用记一行 `usage`（`dataset = marketing_ugc`、`source_id`、抓回与新入库条数），信源状态按它算每天新增量。
- **估算**（2026-12-07 按实测单价，条数是估算）：出厂 47 个主题源，X 每页约 $0.0004、TikTok 约 $0.0005、其余平台约 $0.001～0.004，一轮约 $0.05，X 每天两轮，合计约 $0.07/天。快照每条约 $0.0005，按每天 300～500 条估约 $0.15～0.25/天（每轮最多 `SNAPSHOT_MAX` 条）。对标账号见上节，100～300 个约 $0.04～0.3/天（X 账号资料每 7 天刷新一次，171 个约 $0.003/天；转推找原帖每次约 $0.0003，够点赞门槛的每天约 20～30 条，约 $0.01/天）。候选基线约 $0.03/天，广告每周一次约 $0.01。合计约 $0.3～0.7/天、$9～20/月，在 30 美元的月上限以内；日预算 1 美元留了突击搜索和起步阶段的余量。模型费用走 magpie 记 0，兜底时每批约 $0.002。

## 定时与任务

调度在 `apps/api/src/tasks/scheduler.service.ts`（UTC），任务种类都属于 `marketing_ugc`（`TASK_DATASET`）：

| 时间 | 做什么 | 任务 |
| --- | --- | --- |
| 04:40 | 全平台采集（主题、突击、对标账号、广告、引用链）→ 打营销标签 | `ugc_collect`、`ugc_label` |
| 19:40 | 只跑 X 的主题与突击搜索 → 打标 | `ugc_collect`、`ugc_label` |
| 每小时 :37 | 定点快照（只调 Glasser） | `ugc_snapshot` |
| 05:50 | 对标账号与主题词的升降级与提案；先等 04:40 那一轮的采集与打标跑完（最多等 3 小时），对标账号多了以后那一轮可能超过 70 分钟 | `ugc_creators` |
| 23:50（北京 07:50） | 补打标 → 每日精选，北京 9 点前可用 | `ugc_label`、`ugc_picks` |
| 01:50（北京 09:50） | 当天精选还没出（23:50 那轮被发版重启打断）就补一次，出过了不动 | `ugc_label`、`ugc_picks` |

营销打标也走 magpie，和产品情报共用订阅额度，所以避开产品情报的高峰：16:00 daily 之后的打标与归并、00:30 morning 的打标 / 归并 / 简报 / 复盘；23:50 也排在 22:20 Reddit 那一轮之后、23:07 hourly 打标的后面。

手动跑：`pnpm --filter api cli run ugc_collect '{"platform":"x"}'`（给了 platform 只跑这个平台；手动运行不按健康状态跳过）。采集任务的输出按 `{…: {sources: {id: …}}}` 记每个源的成败，信源健康度据此算（`COLLECT_KINDS`）。

## 接口与网页

- 对外：`/v1/marketing/items`、`/v1/marketing/items/changes`、`/v1/marketing/items/{platform}/{external_id}`、`/v1/marketing/creators`、`/v1/marketing/ads`、`/v1/marketing/picks`，标 `@Dataset('marketing_ugc')`（`apps/api/src/marketing/marketing.controller.ts`），细节见 `docs/design/features/open-api.md`。返回完整原文；字段是白名单（原文、标题、链接、作者公开名与粉丝数、互动数、标签），单条详情另加历次快照与媒体链接（`mediaUrlsOf` 从原始 JSON 里挑图、视频、封面，不要作者头像与被引用帖的），不返回平台原始 JSON，不含邮箱、电话等联系方式。列表的爆款、主题、能否做同款在库里关联标签时筛，正文只取当页。判为无关的条目（`label.relevant = false`）列表默认不给，`offtopic=include` 一起给、`offtopic=only` 只给无关的；增量 `/items/changes` 默认只在 `removed` 里给出它们的键（重判成无关的，下游已同步的副本据此删掉），`include_offtopic=true` 才放进 `data`；单条详情照常给。每条带 `reposted_by`（转发过它的对标账号）。
- 列表另有作者筛选（`author`，账号名不分大小写，可带 `@`），对标账号页的「看 TA 的爆款」用它；按 UGC 分或增速排序时，每条带 `trend`：最近两次快照的时间与有效互动量（和 `velocity` 同一口径，不足两次快照为 `null`），上升最快页用它做前后对比。对标账号可按分类筛（`category`，照返回的分类原文写，`none` 是没有分类的自动发现账号），按近 30 天爆款数、再按粉丝排序。网页接口另给几样：`/api/marketing/items` 的第一页带当前条件下被隐藏的无关条数 `offtopic`；`/api/marketing/creators` 返回各状态人数 `counts`、当前状态下各分类人数 `categories`（没有分类的记在 `none`）和候选的待审批提案 id `pending_proposal_id`；`/api/marketing/ads` 可按 `per_advertiser` 每家取几条，并返回各家符合条件的总条数 `advertisers`。
- 网页：`/api/marketing/*` 同口径（办公网可见，与其他页面一样不需要登录）。营销组五个页面（每日精选、爆款榜、上升最快、对标账号、竞品广告）都是只读，页面说明见 `docs/design/features/web-console.md`「页面」。
- 首页总览的营销卡（`DatasetOverviewService.marketing`）：「今日」「近 7 天」与产品情报同一个时间窗（`periodOf`），条数按发布时间数 `ugc_items`，「爆款」是其中打了营销标签的；亮点是最近一份每日精选（精选日起 7 天内，`PICKS_FRESH_DAYS`）的前 5 条，标题写精选日期，点进去是网页每日精选里的那一条（`to`），原文链接也带着（`url`）；管理员另看本月营销花费与待打标的爆款数。内容流不含营销数据（`STREAM_DATASETS`）。

## 上线设置

- 策略中心「预算」不用改：`monthly_cap_usd` 现在只管产品情报，线上已存的 45 继续有效；`marketing_ugc_daily_usd`、`marketing_ugc_monthly_usd` 线上没存过，读出来就是出厂的 1 与 30。
- 出厂主题词与广告源在第一次启动时自动补进策略（批次 `UGC_SEED_BATCH`）。
- Secret 不需要新增键：沿用 `MEDO_GLASSER_API_KEY` 与模型服务的键。

## 已知限制

- YouTube 搜索与频道列表只有播放数，互动量按播放的 1% 估，定点回抓后才有点赞；频道列表不带作者，按跟踪的账号补。
- LinkedIn、Threads 没有单条回抓，增速只能靠重复搜到。
- Instagram AnyAPI 的搜索结果不按时间，靠 7 天窗口过滤；ScrapeCreators 能按「上周」搜，所以它在前。
- 新作者第一次进候选只看命中次数，「单帖超过基线 3 倍」只对已有基线的作者生效。
- 转推找原帖靠原文开头整句搜，原帖被删、搜索没收录或原文开头被平台改写时找不到，这条转推就不入库；纯图片 / 视频的转推不找。点赞不到 `REPOST_MIN_LIKES` 的转推不入库。
- 相关性是模型判的，评测集上无关的检出约 97%、相关的误杀 0；漏网的无关内容仍会出现在榜单上，误杀的在「已隐藏」里能看到。

## 决策记录

- 2026-12-07：营销对标账号只经 Glasser 按账号抓，不用浏览器、不用个人账号批量操作 X，避免个人账号受影响；名单要负责人审过才进出厂批次。
- 2026-12-08：起步名单入库。应用生成竞品 Anything 在关停，不进名单。
- 2026-12-07：营销内容在网页与 `/v1` 都给完整原文，可见范围与产品情报一致，不另做登录。
- 2026-12-07：扩张（加对标账号、加主题词）一律提案等人批，收紧自动做并可回滚：扩张花钱，收紧省钱。
- 2026-12-07：TikTok 竞品广告不接，只覆盖欧盟 / 英国。
- 2026-12-07：月上限按数据集分，不用全平台合计：营销另设 `marketing_ugc_monthly_usd`，`monthly_cap_usd` 只管产品情报，避免营销挤占产品情报。
- 2026-12-07：广告「在投」按最近一次见到判，连着两轮没见到才算停：每次只抓一页，单轮没出现不等于停投。
- 2026-12-07：单条详情不返回平台原始 JSON，只给白名单字段与媒体链接：原始返回里可能带作者的邮箱、电话等联系方式。
- 2026-12-08：爆款按和营销相不相关过滤，判断交给打标的模型，不在采集时按关键词或账号硬筛；无关的只隐藏不删，网页可抽查。起因是 586 条爆款里约 85 条和 MeDo 营销无关（对标账号转推的政治新闻、拆词搜出的政治与炒股帖、博主的生活帖）。
- 2026-12-08：对标账号的转推不丢，顺着找回原帖按原作者入库：约三分之二的高赞转推和 AI 相关，几个账号转同一条本身就是起量信号；直接按转推入库会把原帖的点赞记到转推者头上、跟转推者的基线比。只找点赞够门槛的，控制费用。
- 2026-12-07：领域事件突击不算 changelog 渠道：首轮线上 cua、supabase 靠 changelog 的小版本流水挤进突击名额，真正的模型发布（Gemini 4 Neon）反而要和它们抢 3 个名额。

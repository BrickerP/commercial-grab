-- 营销爆款数据集（marketing_ugc）：自己的原始内容、互动快照、营销标签、对标账号、每日精选、竞品广告。
-- 不往 mentions 里写：同一条帖子可以同时是产品情报和营销素材，各存各的（docs/design/core/architecture.md「数据集」）。

-- 1. 原始内容：一条帖子 / 视频一行，platform + external_id 唯一。第一次被发现时写入；之后的互动变化记在 ugc_snapshots。
CREATE TABLE IF NOT EXISTS medo_radar.ugc_items
(
    `platform`         LowCardinality(String) COMMENT 'x / tiktok / youtube / instagram / threads / linkedin',
    `external_id`      String,
    `url`              String,
    `author`           String                 COMMENT '账号（handle）',
    `author_id`        String,
    `author_name`      String                 COMMENT '显示名',
    `author_followers` UInt64                 COMMENT '采集时的粉丝数；端点不给时为 0',
    `title`            String,
    `text`             String,
    `lang`             LowCardinality(String),
    `published_at`     DateTime('UTC'),
    `metrics`          Map(String, UInt64)    COMMENT '第一次发现时的互动数；最新值看 ugc_snapshots',
    `source_id`        String                 COMMENT '策略里的信息源；突击搜索与引用溯源为空',
    `discovery`        LowCardinality(String) COMMENT 'theme_search / event_burst / quote_chain / creator_track / creator_repost',
    `query`            String                 COMMENT '命中的主题词、事件产品名或被引用的帖子 id',
    `parent_id`        String                 COMMENT '引用溯源：被引用的那条帖子的 external_id',
    `raw`              String                 COMMENT '原始 JSON，重打标不用重新抓',
    `source_run`       String,
    `fetched_at`       DateTime64(3, 'UTC')
)
ENGINE = {{ENGINE}}(fetched_at)
-- 不按 published_at 分区：发布时间会被单条回抓改写，重写的一行落进别的分区后 FINAL 去不了重
ORDER BY (platform, external_id)
SETTINGS index_granularity = 8192;

-- 2. 互动快照：发现时一次，之后按发布后的时点回抓（X 6h / 24h，视频 24h / 72h）。增长速度 = 最近两次快照的差 / 间隔小时。
CREATE TABLE IF NOT EXISTS medo_radar.ugc_snapshots
(
    `platform`      LowCardinality(String),
    `external_id`   String,
    `taken_at`      DateTime64(3, 'UTC'),
    `age_hours`     Float32                COMMENT '快照时距发布多少小时',
    `metrics`       Map(String, UInt64),
    `source_run`    String
)
ENGINE = {{ENGINE}}(taken_at)
ORDER BY (platform, external_id, taken_at)
SETTINGS index_granularity = 8192;

-- 3. 营销标签：只给爆款（平台内互动前 30% 或达到作者平时 3 倍）打。和产品情报的 labels 分开，换提示词互不触发重打。
CREATE TABLE IF NOT EXISTS medo_radar.ugc_labels
(
    `platform`       LowCardinality(String),
    `external_id`    String,
    `format`         LowCardinality(String) COMMENT '内容形式：互动网页 / 小游戏 / 工具演示 / 教程 / 对比测评 / 梗与段子 / 作品展示 / 观点 / 新闻 / 其他',
    `hook`           String                 COMMENT '开头钩子（原文语言）',
    `hook_zh`        String                 COMMENT '一句话钩子（中文）',
    `theme`          String                 COMMENT '主题短语（英文小写，便于聚合）',
    `replicable`     UInt8                  COMMENT '能不能用 MeDo 一句话做出同款（可玩的网页、小游戏、工具页）',
    `replicate_how`  String                 COMMENT '做同款的思路，或做不了的原因',
    `risk`           LowCardinality(String) COMMENT 'none / ip / real_person / brand',
    `fit_platforms`  Array(LowCardinality(String)) COMMENT '适合发的平台',
    `summary_zh`     String,
    `model`          LowCardinality(String),
    `prompt_version` LowCardinality(String),
    `labeled_at`     DateTime64(3, 'UTC')
)
ENGINE = {{ENGINE}}(labeled_at)
ORDER BY (platform, external_id)
SETTINGS index_granularity = 8192;

-- 4. 对标账号：候选、跟踪、降频、移除。只存公开的账号信息与统计，不存邮箱和电话。跟踪的账号同时是策略里的 ugc_creator 信息源。
CREATE TABLE IF NOT EXISTS medo_radar.creators
(
    `platform`      LowCardinality(String),
    `handle`        String                 COMMENT '小写，不带 @',
    `author_id`     String,
    `display_name`  String,
    `followers`     UInt64,
    `category`      LowCardinality(String) COMMENT '分类，人工名单带来；自动发现的为空',
    `status`        LowCardinality(String) COMMENT 'candidate / tracked / slowed / removed',
    `origin`        LowCardinality(String) COMMENT '来源代号：seed / discovered / quote_chain',
    `baseline`      Float64                COMMENT '近 20 条的互动量中位数；0 = 还没算',
    `baseline_at`   DateTime('UTC'),
    `hits_30d`      UInt32,
    `last_hit_at`   DateTime('UTC'),
    `first_seen`    DateTime('UTC'),
    `slowed_at`     DateTime('UTC'),
    `tracked_at`    DateTime('UTC')        COMMENT '最近一次转为跟踪的时间；闲置天数从它与最近命中里较晚的一个算',
    `note`          String,
    `updated_at`    DateTime64(3, 'UTC')
)
ENGINE = {{ENGINE}}(updated_at)
ORDER BY (platform, handle)
SETTINGS index_granularity = 8192;

-- 5. 每日精选：北京时间每天 9 点出前 20 条，按天存档；同一天重跑覆盖。
CREATE TABLE IF NOT EXISTS medo_radar.ugc_picks
(
    `day`           Date                   COMMENT '北京时间的日期',
    `rank`          UInt8,
    `platform`      LowCardinality(String),
    `external_id`   String,
    `score`         Float32,
    `reason`        String,
    `built_at`      DateTime64(3, 'UTC')
)
ENGINE = {{ENGINE}}(built_at)
ORDER BY (day, rank)
SETTINGS index_granularity = 8192;

-- 6. 竞品广告：Meta 按主页 id、Google 按域名查在投素材。TikTok 广告库只覆盖欧盟与英国，不接。
CREATE TABLE IF NOT EXISTS medo_radar.ugc_ads
(
    `network`       LowCardinality(String) COMMENT 'meta / google',
    `ad_id`         String,
    `advertiser`    String                 COMMENT '竞品名（信息源上配的）',
    `page_id`       String,
    `domain`        String,
    `title`         String,
    `text`          String,
    `cta`           String,
    `landing_url`   String,
    `media_url`     String,
    `started_at`    DateTime('UTC'),
    `ended_at`      DateTime('UTC'),
    `active`        UInt8,
    `source_id`     String,
    `raw`           String,
    `fetched_at`    DateTime64(3, 'UTC')
)
ENGINE = {{ENGINE}}(fetched_at)
ORDER BY (network, ad_id)
SETTINGS index_granularity = 8192;

-- 7. 首次打标时间：换提示词重打时沿用第一次的，周报按它把每条爆款算进且只算进一期。0 = 早于这个字段的标签，按 labeled_at 算
ALTER TABLE medo_radar.ugc_labels ADD COLUMN IF NOT EXISTS `first_labeled_at` DateTime64(3, 'UTC') COMMENT '第一次打营销标签的时间，重打不变；0 = 旧标签，按 labeled_at';

-- MeDo 雷达（medo_radar）ClickHouse 表结构 v1
-- 版本列去重：{{ENGINE}} 由 db.apply_ddl 渲染成 ReplacingMergeTree（ClickHouse Cloud 会自动映射为 SharedReplacingMergeTree；手工在 Cloud 控制台执行时把 {{ENGINE}} 替换成 ReplacingMergeTree 即可）。
-- 数据库独立为 medo_radar，不进 miaoda_funnel。

CREATE DATABASE IF NOT EXISTS medo_radar;

-- 1. 原始提及：一条帖子 / 评论 / 视频 / 更新日志条目一行。platform + external_id 唯一。
CREATE TABLE IF NOT EXISTS medo_radar.mentions
(
    `platform`        LowCardinality(String) COMMENT 'x / reddit / reddit_comment / hn / producthunt / changelog / youtube',
    `external_id`     String                 COMMENT '平台内唯一 id（推文 id / reddit post id / ...）',
    `kind`            LowCardinality(String) COMMENT 'mention=用户提及 / official=官号动态 / longform=长内容 / changelog=更新日志',
    `brand_hint`      LowCardinality(String) COMMENT '采集时命中的品牌关键词所属品牌',
    `keyword`         String                 COMMENT '命中的关键词',
    `author`          String,
    `author_id`       String,
    `title`           String,
    `text`            String,
    `url`             String,
    `lang`            LowCardinality(String),
    `community`       String                 COMMENT 'subreddit / 频道 / 站点',
    `metrics`         Map(String, UInt32)    COMMENT 'likes / replies / reposts / views / upvotes / comments',
    `parent_id`       String                 COMMENT '评论所属帖子 external_id',
    `published_at`    DateTime('UTC'),
    `raw`             String                 COMMENT '原始 JSON，原样落库，重跑打标不需要重新抓',
    `source_run`      String                 COMMENT '采集批次 id',
    `fetched_at`      DateTime('UTC') DEFAULT now() COMMENT '去重版本列'
)
ENGINE = {{ENGINE}}(fetched_at)
PARTITION BY toYYYYMM(published_at)
ORDER BY (platform, external_id)
SETTINGS index_granularity = 8192;

-- 2. AI 标签：每条提及最新一次判定；prompt_version 升级后重跑会写新行，按 judged_at 去重取最新。人工覆盖单独一表。
CREATE TABLE IF NOT EXISTS medo_radar.labels
(
    `platform`        LowCardinality(String),
    `external_id`     String,
    `relevant`        UInt8                  COMMENT '是否与 AI 应用生成赛道相关',
    `confidence`      Float32,
    `brand`           LowCardinality(String) COMMENT '判定归属品牌，可能与 brand_hint 不同',
    `sentiment`       LowCardinality(String) COMMENT 'positive / negative / neutral / mixed',
    `signal_type`     LowCardinality(String) COMMENT '用户诉求 / 使用受阻 / 定价与额度 / 口碑评价 / 竞品动作 / 赛道事件',
    `direction`       LowCardinality(String) COMMENT '对 MeDo 利多 bull / 利空 bear / 中性 neutral',
    `impact`          UInt8                  COMMENT '1-10',
    `module`          LowCardinality(String) COMMENT '产品模块：生成质量 / 部署 / 计费 / 集成 / ...',
    `summary_zh`      String                 COMMENT '一句话中文摘要',
    `pain_point`      String                 COMMENT '诉求或痛点的规范化短句，用于归并',
    `has_comparison`  UInt8                  COMMENT '是否含竞品对比',
    `model`           LowCardinality(String),
    `prompt_version`  LowCardinality(String),
    `judged_at`       DateTime('UTC') DEFAULT now()
)
ENGINE = {{ENGINE}}(judged_at)
ORDER BY (platform, external_id)
SETTINGS index_granularity = 8192;

-- 3. 人工覆盖：人改过的字段永远优先于 AI，重跑不覆盖。
CREATE TABLE IF NOT EXISTS medo_radar.label_overrides
(
    `platform`        LowCardinality(String),
    `external_id`     String,
    `field`           LowCardinality(String) COMMENT 'relevant / brand / sentiment / signal_type / module / pain_point',
    `value`           String,
    `updated_by`      String,
    `updated_at`      DateTime('UTC') DEFAULT now()
)
ENGINE = {{ENGINE}}(updated_at)
ORDER BY (platform, external_id, field)
SETTINGS index_granularity = 8192;

-- 4. 需求池：归并后的需求 / 痛点条目，人工状态在这张表。
CREATE TABLE IF NOT EXISTS medo_radar.demands
(
    `demand_id`       String                 COMMENT 'pain_point 规范化后的哈希',
    `title`           String,
    `signal_type`     LowCardinality(String),
    `module`          LowCardinality(String),
    `status`          LowCardinality(String) COMMENT '待评估 / 已排期 / 不做 / 已上线',
    `status_reason`   String,
    `icafe_card`      String,
    `mention_count`   UInt32,
    `author_count`    UInt32,
    `brands`          Array(String),
    `first_seen`      DateTime('UTC'),
    `last_seen`       DateTime('UTC'),
    `sample_ids`      Array(String)          COMMENT '代表性提及的 platform:external_id',
    `updated_by`      String,
    `updated_at`      DateTime('UTC') DEFAULT now()
)
ENGINE = {{ENGINE}}(updated_at)
ORDER BY (demand_id)
SETTINGS index_granularity = 8192;

-- 5. 日报 / 周报：正文与结构化统计，KU 文档 URL 回填。
CREATE TABLE IF NOT EXISTS medo_radar.reports
(
    `report_type`     LowCardinality(String) COMMENT 'daily / weekly',
    `period_start`    Date,
    `period_end`      Date,
    `summary_md`      String,
    `stats`           String                 COMMENT 'JSON：按品牌 / 平台 / 信号的计数与 top 条目',
    `ku_doc_url`      String,
    `sent_at`         Nullable(DateTime('UTC')),
    `built_at`        DateTime('UTC') DEFAULT now()
)
ENGINE = {{ENGINE}}(built_at)
ORDER BY (report_type, period_start)
SETTINGS index_granularity = 8192;

-- 6. 采集用量与费用：每次采集一行，网页实时用量与月度上限从这里算。
CREATE TABLE IF NOT EXISTS medo_radar.usage
(
    `dt`              Date,
    `provider`        LowCardinality(String) COMMENT 'x_api / brightdata / free',
    `source`          LowCardinality(String) COMMENT 'x_mentions / x_official / reddit_posts / reddit_comments / hn / producthunt / changelog',
    `brand`           LowCardinality(String),
    `records`         UInt32                 COMMENT '本次拿到的原始记录数（计费口径）',
    `new_records`     UInt32                 COMMENT '去重后新入库数',
    `cost_usd`        Float32                COMMENT '按单价估算：X 0.005/条，Bright Data 1.5/千条',
    `run_id`          String,
    `ran_at`          DateTime('UTC') DEFAULT now()
)
ENGINE = {{ENGINE}}(ran_at)
ORDER BY (dt, provider, source, brand, run_id)
SETTINGS index_granularity = 8192;

-- 7. 配置：品牌 / 关键词 / 预算 / 提示词版本等 JSON，key 唯一，按 updated_at 取最新。
--    放在 ClickHouse 而不是 PVC 上的 SQLite，是为了让 API 与 CronJob 无共享卷、可各自独立部署。
CREATE TABLE IF NOT EXISTS medo_radar.config
(
    `key`             String,
    `value`           String                 COMMENT 'JSON',
    `updated_by`      String,
    `updated_at`      DateTime('UTC') DEFAULT now()
)
ENGINE = {{ENGINE}}(updated_at)
ORDER BY (key)
SETTINGS index_granularity = 8192;

-- 8. 采集游标与运行状态：X since_id、Bright Data 未完成的 snapshot、changelog 上次内容哈希等。
CREATE TABLE IF NOT EXISTS medo_radar.state
(
    `scope`           LowCardinality(String) COMMENT 'x_cursor / bd_job / changelog_hash / run',
    `key`             String,
    `value`           String                 COMMENT 'JSON',
    `updated_at`      DateTime('UTC') DEFAULT now()
)
ENGINE = {{ENGINE}}(updated_at)
ORDER BY (scope, key)
SETTINGS index_granularity = 8192;

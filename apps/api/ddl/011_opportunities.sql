-- 社区机会帖数据集（opportunities）：Reddit 小商家与无代码版块里的求助帖与模型判定。
-- 不往 mentions / ugc_items 里写：各数据集各存各的（docs/design/core/architecture.md「数据集」）。不存邮箱、电话：入库前从正文里抹掉。

-- 1. 帖子：一条一行，platform + external_id 唯一。每次搜到都重写一行（sampled_at 是版本列），锁帖、归档、评论数是最近一次采样时的状态。
CREATE TABLE IF NOT EXISTS medo_radar.opp_items
(
    `platform`       LowCardinality(String) COMMENT '目前只有 reddit',
    `external_id`    String,
    `community`      LowCardinality(String) COMMENT '版块名（不带 r/）',
    `url`            String,
    `title`          String,
    `text`           String                 COMMENT '正文，邮箱与电话已抹掉',
    `author`         String                 COMMENT '公开用户名',
    `published_at`   DateTime('UTC'),
    `comments`       UInt32,
    `locked`         UInt8,
    `archived`       UInt8,
    `reply_policy`   LowCardinality(String) COMMENT '采样时信息源上的版规口径：can_mention_tool / advice_only / no_reply',
    `source_id`      String,
    `query`          String                 COMMENT '搜到它的短语（多个短语搜到时记第一个）',
    `first_seen_at`  DateTime64(3, 'UTC'),
    `sampled_at`     DateTime64(3, 'UTC')   COMMENT '最近一次搜到的时间',
    `source_run`     String
)
ENGINE = {{ENGINE}}(sampled_at)
ORDER BY (platform, external_id)
SETTINGS index_granularity = 8192;

-- 2. 模型判定：一条一个最新版本（judged_at 是版本列）。换 opp_judge 提示词版本时近 7 天的重判。
CREATE TABLE IF NOT EXISTS medo_radar.opp_labels
(
    `platform`          LowCardinality(String),
    `external_id`       String,
    `qualified`         UInt8                  COMMENT '有明确的建站 / 小应用需求、发帖人是需求方、不是招聘外包',
    `scenario`          LowCardinality(String) COMMENT 'booking / portal / other_site',
    `requester_type`    LowCardinality(String) COMMENT 'owner / operator / founder_builder / vendor / unknown',
    `industry`          String,
    `region_hint`       String                 COMMENT '正文里明确出现的国家或城市；没有为 unknown',
    `asks_for_tool`     UInt8,
    `suspected_planted` UInt8                  COMMENT '疑似厂商铺垫的托帖：照样入库，对外接口默认不返回',
    `reply_angle_zh`    String                 COMMENT '回复从哪个点切入，一句中文，不是回复正文',
    `summary_zh`        String,
    `model`             LowCardinality(String),
    `prompt_version`    LowCardinality(String),
    `judged_at`         DateTime64(3, 'UTC')
)
ENGINE = {{ENGINE}}(judged_at)
ORDER BY (platform, external_id)
SETTINGS index_granularity = 8192;

-- 3. 提案属于哪个数据集：复盘回喂「最近提过什么」在库里按它筛。'' = 早于这个字段的旧提案
ALTER TABLE medo_radar.proposals ADD COLUMN IF NOT EXISTS `dataset` LowCardinality(String) DEFAULT '' COMMENT '提案动的是哪个数据集；空 = 旧提案';

-- 4. 首次判定时间：重判时沿用第一次的，周报按它把每条机会帖算进且只算进一期。0 = 早于这个字段的判定，按 judged_at 算
ALTER TABLE medo_radar.opp_labels ADD COLUMN IF NOT EXISTS `first_judged_at` DateTime64(3, 'UTC') COMMENT '第一次判定的时间，重判不变；0 = 旧判定，按 judged_at';

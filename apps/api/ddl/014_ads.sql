-- 竞品在投广告（产品情报数据集）：Meta 按主页 id、Google 按域名查在投素材，供竞品叙事用。由 ugc_ads 类型的信息源每日采集写入。
-- 同一条广告每次见到都重写一行（fetched_at 是版本列），在投状态与最后见到的时间取最新一行。
CREATE TABLE IF NOT EXISTS medo_radar.ads
(
    `network`       LowCardinality(String) COMMENT 'meta / google',
    `ad_id`         String,
    `product`       LowCardinality(String) COMMENT '竞品 slug（信息源上配的 product）',
    `advertiser`    String                 COMMENT '广告主名（信息源上配的 advertiser）',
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

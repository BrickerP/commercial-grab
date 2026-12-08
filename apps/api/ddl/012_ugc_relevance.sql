-- 营销爆款的相关性与转发：模型判为和营销无关的爆款默认不出现；对标账号的转推顺着找回原帖，记下谁转过。

-- 1. 相关性：营销打标（ugc_label_v2 起）判断这条和 MeDo 营销有没有关系。0 = 无关：爆款榜、每日精选、/v1 默认结果、对标账号命中与主题词提案都不算。
--    默认 1：v2 之前的旧标签按相关算，换提示词重打后以新标签为准
ALTER TABLE medo_radar.ugc_labels ADD COLUMN IF NOT EXISTS `relevant` UInt8 DEFAULT 1 COMMENT '和 MeDo 营销相关；0 = 无关，默认不出现';

-- 2. 对标账号转发：跟踪的账号转推了哪条原帖。一次转推一行（repost_id 是转推自己的 id），按它判断找过没有，不重复花钱找。
--    external_id 是找回的原帖（存在 ugc_items，作者是原作者）；找不到原帖时为空（found = 0，不入库）
CREATE TABLE IF NOT EXISTS medo_radar.ugc_reposts
(
    `platform`     LowCardinality(String),
    `repost_id`    String                 COMMENT '转推自己的 id',
    `by_handle`    String                 COMMENT '转推的对标账号（小写）',
    `external_id`  String                 COMMENT '原帖 id；找不到原帖时为空',
    `found`        UInt8                  COMMENT '1 = 找回了原帖',
    `seen_at`      DateTime64(3, 'UTC')
)
ENGINE = {{ENGINE}}(seen_at)
ORDER BY (platform, repost_id)
SETTINGS index_granularity = 8192;

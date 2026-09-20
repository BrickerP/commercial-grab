-- MeDo 雷达：情报归因。谁说的决定了这条情报该怎么写、能不能进热点。
-- 一位用户晒「用 Lovable 跑通了支付」和 Lovable 官方发布支付功能，是两种完全不同的情报；
-- 没有这一列时两者都会被写成「Lovable ……」，读者会误以为是官方能力。
ALTER TABLE medo_radar.labels ADD COLUMN IF NOT EXISTS `source_role` LowCardinality(String) DEFAULT '' COMMENT '来源角色：official（官方账号 / 更新日志）/ media（媒体与博客报道）/ user（用户自述）/ promo（第三方推广、晒作品、求关注）';

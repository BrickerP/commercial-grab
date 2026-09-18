-- MeDo 雷达 v3：访客建议。幂等，应用启动时自动执行。
-- 访客可以匿名提交「这个领域 / 信息源 / 产品值得看」；复盘 Agent 读待处理的建议当线索，管理员采纳或忽略。
-- ip_hash 是带服务端密钥的 HMAC，只用于限流与识别刷屏，不存原始 IP。
CREATE TABLE IF NOT EXISTS medo_radar.feedback
(
    `feedback_id` String,
    `kind`        LowCardinality(String) COMMENT '信息源 / 领域方向 / 产品 / 其他',
    `text`        String                 COMMENT '访客写的建议',
    `url`         String                 COMMENT '可选的参考链接',
    `contact`     String                 COMMENT '可选的联系方式，只对管理员可见',
    `status`      LowCardinality(String) COMMENT 'pending / adopted / dismissed',
    `note`        String                 COMMENT '管理员的处理说明',
    `handled_by`  String,
    `ip_hash`     String,
    `created_at`  DateTime64(3, 'UTC'),
    `updated_at`  DateTime64(3, 'UTC') DEFAULT now64(3)
)
ENGINE = {{ENGINE}}(updated_at)
ORDER BY (feedback_id)
SETTINGS index_granularity = 8192;

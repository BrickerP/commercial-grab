-- MeDo 雷达：对外 API（/v1）。调用方各持一把 Key，库里只存 Key 的 sha256，明文只在创建时显示一次。
-- 同一个 key_id 每改一次（吊销、改限额）写一行新版本，读最新一行。
CREATE TABLE IF NOT EXISTS medo_radar.api_keys
(
    `key_id`        String                 COMMENT 'k-<随机>，对外显示与审计用，不是密钥',
    `name`          String                 COMMENT '调用方，例如 growth-console',
    `owner`         String                 COMMENT '负责人，联系用',
    `prefix`        String                 COMMENT '密钥前 12 位，便于认出是哪一把',
    `secret_hash`   String                 COMMENT 'sha256(密钥) 十六进制',
    `scopes`        Array(LowCardinality(String)) COMMENT 'read / sql',
    `datasets`      Array(String)          COMMENT '能读的数据集；* = 全部',
    `rate_per_min`  UInt32                 COMMENT '普通接口每分钟上限',
    `sql_per_min`   UInt32                 COMMENT 'SQL 接口每分钟上限',
    `expires_at`    DateTime('UTC')        COMMENT '1970-01-01 = 不过期',
    `revoked_at`    DateTime('UTC')        COMMENT '1970-01-01 = 未吊销',
    `note`          String,
    `created_by`    String,
    `created_at`    DateTime('UTC'),
    `updated_at`    DateTime64(3, 'UTC')
)
ENGINE = {{ENGINE}}(updated_at)
ORDER BY key_id
SETTINGS index_granularity = 8192;

-- 每次 /v1 调用一行：谁、哪个接口、结果、耗时、返回条数。匿名调用 key_id 为空，IP 只存带密钥的哈希。保留 180 天。
CREATE TABLE IF NOT EXISTS medo_radar.api_requests
(
    `ts`            DateTime64(3, 'UTC'),
    `key_id`        String,
    `ip_hash`       String,
    `method`        LowCardinality(String),
    `route`         LowCardinality(String) COMMENT '路由模板，例如 /v1/topics/:id',
    `status`        UInt16,
    `ms`            UInt32,
    `rows`          UInt32
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(ts)
ORDER BY (ts, key_id)
TTL toDateTime(ts) + INTERVAL 180 DAY
SETTINGS index_granularity = 8192;

-- 同一主体可以同时有多个需求；项目也可能先于企业建档。保留决策快照和独立的人工作业历史。
CREATE TABLE IF NOT EXISTS medo_radar.outreach_events
(
    opportunity_id String,
    revision String,
    at DateTime64(3, 'UTC'),
    action LowCardinality(String),
    actor String,
    lead_id String,
    source_id String,
    subject String,
    origin String,
    snapshot String
)
ENGINE = MergeTree
ORDER BY (opportunity_id, at, revision)
SETTINGS index_granularity = 8192;

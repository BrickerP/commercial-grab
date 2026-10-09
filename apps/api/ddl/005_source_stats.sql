-- MeDo 雷达：信息源的运行状态。定义（类型、参数、启用与否）在带版本的策略里；这里只放每天重算的状态，
-- 不产生策略版本：健康、活跃度、质量分，以及付费源当日的抓取额度（由预算分配器按真实新增量与单条成本算出）。
CREATE TABLE IF NOT EXISTS medo_radar.source_stats
(
    `source_id`            String,
    `health`               LowCardinality(String) COMMENT 'unknown / healthy / degraded / failed',
    `consecutive_failures` UInt16                 COMMENT '最近连续失败的轮数，成功一次清零',
    `failing_since`        String                 COMMENT '这一段连续失败从哪一轮开始（UTC），没有在失败时为空',
    `last_error`           String,
    `last_ok_at`           String                 COMMENT '最近一次成功抓取（UTC）',
    `last_item_at`         String                 COMMENT '最近一条内容的发布时间（UTC）',
    `items_per_day`        Float32                COMMENT '近 7 天日均新入库条数',
    `labeled`              UInt32                 COMMENT '近 14 天判过的条数',
    `useful`               UInt32                 COMMENT '近 14 天有用条数',
    `cost_usd`             Float32                COMMENT '近 14 天花费',
    `quality`              Float32                COMMENT '质量分 0～1：健康 + 新鲜度 + 活跃度 + 有用率',
    `quota`                Int32                  COMMENT '付费源当日额度（条）：-1 不限，0 今天不抓；免费源恒为 -1',
    `cadence_days`         UInt8                  COMMENT '几天抓一次：1 每天，3 每三天（单条成本过高的源降频）',
    `slow_since`           String                 COMMENT '从哪天起被判为单条成本过高（UTC 日期），恢复后清空',
    `note`                 String                 COMMENT '额度是怎么定的，给人看',
    `updated_at`           DateTime64(3, 'UTC') DEFAULT now64(3)
)
ENGINE = {{ENGINE}}(updated_at)
ORDER BY (source_id)
SETTINGS index_granularity = 8192;

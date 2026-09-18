-- MeDo 雷达 v2：领域情报采集器。全部幂等（ADD COLUMN IF NOT EXISTS / CREATE TABLE IF NOT EXISTS），应用启动时自动执行。
-- 新增：信息源归属、标签的「有用」维度、话题（归并结果）、策略版本、提案、任务记录。
-- 新表的版本列用 DateTime64(3)：同一秒内连续写两次（建任务 → 完成、建提案 → 批准）在秒精度下会打平，argMax 取到旧行。

-- mentions：记录来自哪个信息源（策略中心按源算相关率与单位成本）
ALTER TABLE medo_radar.mentions ADD COLUMN IF NOT EXISTS `source_id` LowCardinality(String) DEFAULT '' COMMENT '信息源 id（策略里的 sources[].id）';

-- usage：按源记账 + LLM token
ALTER TABLE medo_radar.usage ADD COLUMN IF NOT EXISTS `source_id` LowCardinality(String) DEFAULT '';
ALTER TABLE medo_radar.usage ADD COLUMN IF NOT EXISTS `tokens_in` UInt32 DEFAULT 0;
ALTER TABLE medo_radar.usage ADD COLUMN IF NOT EXISTS `tokens_out` UInt32 DEFAULT 0;

-- labels v2：相关之外再判「有用」；topic 是归并用的规范化短句；products 是提到的所有产品名（可含名单外的新产品）
ALTER TABLE medo_radar.labels ADD COLUMN IF NOT EXISTS `useful` UInt8 DEFAULT 0 COMMENT '是否含可用情报（需求 / 卡点 / 产品动作 / 领域事件 / 可学做法）';
ALTER TABLE medo_radar.labels ADD COLUMN IF NOT EXISTS `why_useful` String DEFAULT '' COMMENT '一句话：对我们有用在哪';
ALTER TABLE medo_radar.labels ADD COLUMN IF NOT EXISTS `products` Array(String) DEFAULT [] COMMENT '提到的产品名（小写），名单外的也记';
ALTER TABLE medo_radar.labels ADD COLUMN IF NOT EXISTS `topic` String DEFAULT '' COMMENT '归并用的规范化短句（需求 / 卡点 / 事件 / 做法）';
ALTER TABLE medo_radar.labels ADD COLUMN IF NOT EXISTS `quote` String DEFAULT '' COMMENT '原文里最有代表性的一句（原语言）';
ALTER TABLE medo_radar.labels ADD COLUMN IF NOT EXISTS `quote_zh` String DEFAULT '' COMMENT 'quote 的中文';

-- 话题：需求 / 卡点 / 产品动作 / 领域事件 / 可学做法 归并后的条目。统计列由 refresh 重算，人工字段（title_override / status）随版本保留。
CREATE TABLE IF NOT EXISTS medo_radar.topics
(
    `topic_id`        String,
    `kind`            LowCardinality(String) COMMENT '需求 / 卡点 / 产品动作 / 领域事件 / 可学做法',
    `title`           String                 COMMENT 'AI 起的人话标题',
    `title_override`  String                 COMMENT '人改过的标题，非空则优先',
    `description`     String                 COMMENT '一两句说明',
    `status`          LowCardinality(String) COMMENT '待评估 / 已确认 / 已排期 / 已上线 / 不做',
    `status_reason`   String,
    `merged_into`     String                 COMMENT '被合并进哪个话题，非空则本话题隐藏',
    `mention_count`   UInt32,
    `author_count`    UInt32,
    `products`        Array(String),
    `platforms`       Array(String),
    `first_seen`      DateTime('UTC'),
    `last_seen`       DateTime('UTC'),
    `sample_ids`      Array(String)          COMMENT '代表性提及 platform:external_id，按影响力排',
    `daily`           String                 COMMENT 'JSON [{dt,c}] 近 30 天每日条数',
    `new_7d`          UInt32                 COMMENT '近 7 天新增条数',
    `prev_7d`         UInt32                 COMMENT '再前 7 天条数，算趋势',
    `updated_by`      String,
    `updated_at`      DateTime64(3, 'UTC') DEFAULT now64(3)
)
ENGINE = {{ENGINE}}(updated_at)
ORDER BY (topic_id)
SETTINGS index_granularity = 8192;

-- 提及 → 话题 的归属：一条提及只属于一个话题；重新归并写新行覆盖。
CREATE TABLE IF NOT EXISTS medo_radar.topic_assignments
(
    `platform`        LowCardinality(String),
    `external_id`     String,
    `topic_id`        String,
    `kind`            LowCardinality(String),
    `assigned_by`     String                 COMMENT 'agent:cluster / 用户名',
    `assigned_at`     DateTime64(3, 'UTC') DEFAULT now64(3)
)
ENGINE = {{ENGINE}}(assigned_at)
ORDER BY (platform, external_id)
SETTINGS index_granularity = 8192;

-- 策略版本：每次改策略（产品 / 信息源 / 预算 / 提示词）写一行，快照可回滚。
CREATE TABLE IF NOT EXISTS medo_radar.strategy_versions
(
    `version`         UInt32,
    `created_by`      String,
    `reason`          String,
    `changed_keys`    Array(String),
    `snapshot`        String                 COMMENT 'JSON：该版本生效后的完整策略',
    `created_at`      DateTime64(3, 'UTC') DEFAULT now64(3)
)
ENGINE = {{ENGINE}}(created_at)
ORDER BY (version)
SETTINGS index_granularity = 8192;

-- 提案：复盘 Agent（或人）提出的策略改动，批准后才生效。
CREATE TABLE IF NOT EXISTS medo_radar.proposals
(
    `proposal_id`     String,
    `created_by`      String                 COMMENT 'agent:review / 用户名',
    `status`          LowCardinality(String) COMMENT 'pending / approved / rejected',
    `title`           String,
    `reason`          String,
    `evidence`        String                 COMMENT 'Markdown，数字与依据',
    `changes`         String                 COMMENT 'JSON [{key, op, id, field, value}]',
    `decided_by`      String,
    `decision_note`   String,
    `applied_version` UInt32,
    `created_at`      DateTime64(3, 'UTC'),
    `updated_at`      DateTime64(3, 'UTC') DEFAULT now64(3)
)
ENGINE = {{ENGINE}}(updated_at)
ORDER BY (proposal_id)
SETTINGS index_granularity = 8192;

-- 任务记录：每次采集 / 打标 / 归并 / 简报 / 复盘一行，任务页与费用页从这里读。
CREATE TABLE IF NOT EXISTS medo_radar.tasks
(
    `run_id`          String,
    `kind`            LowCardinality(String) COMMENT 'collect_hourly / collect_daily / label / cluster / digest / review / source_test',
    `status`          LowCardinality(String) COMMENT 'running / done / failed',
    `trigger`         LowCardinality(String) COMMENT 'schedule / manual:<user>',
    `input`           String                 COMMENT 'JSON',
    `output`          String                 COMMENT 'JSON',
    `error`           String,
    `cost_usd`        Float32,
    `tokens_in`       UInt32,
    `tokens_out`      UInt32,
    `started_at`      DateTime64(3, 'UTC'),
    `finished_at`     Nullable(DateTime64(3, 'UTC')),
    `updated_at`      DateTime64(3, 'UTC') DEFAULT now64(3)
)
ENGINE = {{ENGINE}}(updated_at)
ORDER BY (run_id)
SETTINGS index_granularity = 8192;

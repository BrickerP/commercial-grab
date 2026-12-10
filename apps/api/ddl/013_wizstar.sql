-- Wizstar 雷达：线索档案、证据、状态流水、卡片、产品建议、能力基线、平台政策、人工标注、成员。
-- 只增不删：改动写新行，读取取每个主键的最新一行（FINAL 或 argMax）。字段口径见 docs/design/core/wizstar-radar-prd.md「新增数据」。

CREATE TABLE IF NOT EXISTS medo_radar.leads
(
    `lead_id`            String,
    `kind`               LowCardinality(String) COMMENT 'company / person / undetermined',
    `company_lead_id`    String                 COMMENT '个人档案所属公司的档案',
    `user_type`          LowCardinality(String) COMMENT 'b2b / individual / undetermined',
    `name`               String,
    `country`            String,
    `language`           String,
    `org_type`           String,
    `track`              LowCardinality(String),
    `tracks`             Array(String),
    `platforms`          Array(String),
    `markets`            Array(String),
    `domain`             String                 COMMENT '官网域名（小写、去 www），合并与屏蔽用',
    `profile_urls`       Array(String)          COMMENT '公开主页链接（LinkedIn、社媒），合并与屏蔽用',
    `wizstar_support`    String                 COMMENT 'JSON：按平台与市场对照能力基线的结果',
    `policy_risk`        String                 COMMENT 'JSON：按平台与市场对照平台政策的结果',
    `scene`              String,
    `target_role`        String,
    `current_tools`      Array(String),
    `pain_points`        Array(String),
    `fit`                LowCardinality(String) COMMENT '高 / 中 / 低 / 待定',
    `intent`             LowCardinality(String),
    `reachability`       LowCardinality(String),
    `queue`              LowCardinality(String) COMMENT 'priority / nurture / none',
    `reason`             String,
    `contact_permission` LowCardinality(String) COMMENT '公开回复 / 商务联系 / 仅观察',
    `business_contacts`  String                 COMMENT 'JSON：[{kind,value,url}]，只收公开商务联系方式',
    `draft`              String,
    `draft_zh`           String,
    `draft_channel`      String,
    `draft_at`           Nullable(DateTime64(3, 'UTC')),
    `status`             LowCardinality(String),
    `invalid_reason`     String,
    `invalid_note`       String,
    `owner_email`        String,
    `claimed_at`         Nullable(DateTime64(3, 'UTC')),
    `merged_into`        String,
    `suppressed`         UInt8,
    `locked_fields`      Array(String)          COMMENT '被人工改判锁定的字段，模型重判不覆盖',
    `judged_by`          String                 COMMENT 'fast / heavy 与模型名',
    `prompt_version`     String,
    `first_seen`         DateTime64(3, 'UTC'),
    `last_signal_at`     DateTime64(3, 'UTC'),
    `judged_at`          Nullable(DateTime64(3, 'UTC')),
    `updated_at`         DateTime64(3, 'UTC')
)
ENGINE = {{ENGINE}}(updated_at)
ORDER BY lead_id
SETTINGS index_granularity = 8192;

CREATE TABLE IF NOT EXISTS medo_radar.lead_evidence
(
    `lead_id`       String,
    `kind`          String                 COMMENT '帖子 / LinkedIn 资料 / 社媒主页 / 官网 / 招聘 / 采购 / 公开合作 / 服务商名录 / 店铺与直播间',
    `signal`        String                 COMMENT '画像匹配 / 需求 / 痛点 / 采购意向 / 招聘 / 在用竞品',
    `source_label`  String                 COMMENT '官方 / 媒体报道 / 官方广告 / 用户自述 / 推广帖',
    `url`           String,
    `url_hash`      String,
    `mention_id`    String                 COMMENT 'platform:external_id，来自内容表时指向原文',
    `excerpt`       String,
    `language`      String,
    `observed_at`   Nullable(DateTime64(3, 'UTC')),
    `added_by`      String,
    `irrelevant`    UInt8,
    `updated_at`    DateTime64(3, 'UTC')
)
ENGINE = {{ENGINE}}(updated_at)
ORDER BY (lead_id, url_hash)
SETTINGS index_granularity = 8192;

CREATE TABLE IF NOT EXISTS medo_radar.lead_events
(
    `lead_id`        String,
    `action`         LowCardinality(String) COMMENT 'judge / claim / status / merge / suppress / draft',
    `from_status`    String,
    `to_status`      String,
    `invalid_reason` String,
    `note`           String,
    `actor`          String                 COMMENT '操作人邮箱；system = 流水线',
    `at`             DateTime64(3, 'UTC')
)
ENGINE = MergeTree
ORDER BY (lead_id, at)
SETTINGS index_granularity = 8192;

CREATE TABLE IF NOT EXISTS medo_radar.intel_cards
(
    `card_id`        String,
    `kind`           LowCardinality(String) COMMENT 'gap / learnable / narrative / newcomer',
    `track`          LowCardinality(String),
    `product`        String,
    `title`          String,
    `evidence_ids`   Array(String),
    `capability_ids` Array(String),
    `fields`         String                 COMMENT 'JSON：按 kind 的专有字段',
    `status`         LowCardinality(String),
    `status_reason`  String,
    `decided_by`     String,
    `decided_at`     Nullable(DateTime64(3, 'UTC')),
    `judged_by`      String,
    `prompt_version` String,
    `created_at`     DateTime64(3, 'UTC'),
    `updated_at`     DateTime64(3, 'UTC')
)
ENGINE = {{ENGINE}}(updated_at)
ORDER BY card_id
SETTINGS index_granularity = 8192;

CREATE TABLE IF NOT EXISTS medo_radar.product_suggestions
(
    `suggestion_id`  String,
    `track`          LowCardinality(String),
    `card_id`        String,
    `title`          String,
    `q_user_problem` String COMMENT '给哪类目标用户解决什么问题',
    `q_evidence`     String COMMENT '用户证据',
    `evidence_ids`   Array(String),
    `q_current`      String COMMENT 'Wizstar 当前已经能做到什么',
    `capability_ids` Array(String),
    `q_gap`          String COMMENT '具体差在哪一步',
    `q_change`       String COMMENT '该改哪个页面、流程或能力',
    `q_acceptance`   String COMMENT '怎么验收',
    `q_unknown`      String COMMENT '哪些还无法判断',
    `verdict`        LowCardinality(String) COMMENT '已有 / 部分已有 / 未观察到',
    `single_case`    UInt8,
    `independent_users` UInt32,
    `status`         LowCardinality(String) COMMENT '待评审 / 采纳 / 不采纳',
    `status_reason`  String,
    `reviewed_by`    String,
    `reviewed_at`    Nullable(DateTime64(3, 'UTC')),
    `judged_by`      String,
    `prompt_version` String,
    `created_at`     DateTime64(3, 'UTC'),
    `updated_at`     DateTime64(3, 'UTC')
)
ENGINE = {{ENGINE}}(updated_at)
ORDER BY suggestion_id
SETTINGS index_granularity = 8192;

CREATE TABLE IF NOT EXISTS medo_radar.capabilities
(
    `capability_id` String,
    `basis`         LowCardinality(String) COMMENT '公开资料 / 内部确认',
    `domain`        String                 COMMENT '能力域',
    `name`          String,
    `statement`     String,
    `limits`        String,
    `languages`     Array(String),
    `entry`         String                 COMMENT '体验入口',
    `status`        LowCardinality(String) COMMENT '官方确认 / 官方宣传 / 公开资料未观察到 / 内部确认',
    `source_type`   String,
    `source_url`    String,
    `verified_at`   Nullable(Date),
    `confirmed_by`  String,
    `conflict`      UInt8,
    `note`          String,
    `updated_by`    String,
    `updated_at`    DateTime64(3, 'UTC')
)
ENGINE = {{ENGINE}}(updated_at)
ORDER BY (capability_id, basis)
SETTINGS index_granularity = 8192;

CREATE TABLE IF NOT EXISTS medo_radar.platform_policies
(
    `platform`     String,
    `market`       String,
    `policy_id`    String,
    `topic`        String                 COMMENT '政策要点：AI 直播是否允许、标识要求、真人要求等',
    `statement`    String,
    `risk`         LowCardinality(String) COMMENT '允许 / 有条件 / 限制 / 禁止 / 待确认',
    `source_url`   String,
    `source_type`  String,
    `verified_at`  Nullable(Date),
    `confirmed_by` String,
    `conflict`     UInt8,
    `note`         String,
    `updated_by`   String,
    `updated_at`   DateTime64(3, 'UTC')
)
ENGINE = {{ENGINE}}(updated_at)
ORDER BY (platform, market, policy_id)
SETTINGS index_granularity = 8192;

CREATE TABLE IF NOT EXISTS medo_radar.annotations
(
    `target_type`     LowCardinality(String) COMMENT 'lead / evidence / card / suggestion / capability_diff / mention',
    `target_id`       String,
    `field`           LowCardinality(String),
    `model_value`     String,
    `human_value`     String,
    `prompt_version`  String,
    `model_tier`      LowCardinality(String),
    `source_id`       String,
    `track`           LowCardinality(String),
    `user_type`       LowCardinality(String),
    `annotator_email` String,
    `note`            String,
    `created_at`      DateTime64(3, 'UTC')
)
ENGINE = MergeTree
ORDER BY (target_type, target_id, field, created_at)
SETTINGS index_granularity = 8192;

CREATE TABLE IF NOT EXISTS medo_radar.members
(
    `email`         String,
    `role`          LowCardinality(String) COMMENT 'admin / sales / product',
    `password_hash` String                 COMMENT 'scrypt$N$salt$hash',
    `enabled`       UInt8,
    `added_by`      String,
    `added_at`      DateTime64(3, 'UTC'),
    `updated_at`    DateTime64(3, 'UTC')
)
ENGINE = {{ENGINE}}(updated_at)
ORDER BY email
SETTINGS index_granularity = 8192;

CREATE TABLE IF NOT EXISTS medo_radar.change_proposals
(
    `proposal_id`   String,
    `target`        LowCardinality(String) COMMENT 'capability / policy',
    `target_key`    String                 COMMENT 'capability_id 或 platform|market|policy_id；新增条目为空',
    `before`        String                 COMMENT 'JSON 快照',
    `after`         String                 COMMENT 'JSON：建议的新值',
    `source_url`    String,
    `excerpt`       String,
    `reason`        String,
    `status`        LowCardinality(String) COMMENT 'pending / accepted / rejected',
    `decided_by`    String,
    `decided_at`    Nullable(DateTime64(3, 'UTC')),
    `judged_by`     String,
    `created_at`    DateTime64(3, 'UTC'),
    `updated_at`    DateTime64(3, 'UTC')
)
ENGINE = {{ENGINE}}(updated_at)
ORDER BY proposal_id
SETTINGS index_granularity = 8192;

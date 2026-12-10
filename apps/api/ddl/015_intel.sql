-- 产品建议的性质（新增功能 / 体验问题 / 认知问题）：对照结论为「已有」的只能出体验或认知问题，评审时要看得到。
ALTER TABLE medo_radar.product_suggestions ADD COLUMN IF NOT EXISTS `change_type` LowCardinality(String) DEFAULT '' COMMENT '新增功能 / 体验问题 / 认知问题';

-- 2026-10 范围扩到 Agent 全赛道：标签增加赛道（app_builder / general_agent / coding_agent / personal_agent / infra）。
-- 旧标签为空，读取时按产品名单与兜底规则补（shared 的 trackOf）。
ALTER TABLE medo_radar.labels ADD COLUMN IF NOT EXISTS `track` LowCardinality(String) DEFAULT '' COMMENT '赛道，空 = 改版前的旧标签';

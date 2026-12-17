-- 规则预筛、重复折叠和漏判占位的理由只做内部审计，不能继续写进读者摘要；历史规则行的 summary_zh 原样留在表里，由读取投影按 model 的 rule/ 前缀排除。
ALTER TABLE medo_radar.labels
    ADD COLUMN IF NOT EXISTS `rule_reason` String DEFAULT '' COMMENT '内部规则标签的原因，仅供审计，不作为读者摘要';

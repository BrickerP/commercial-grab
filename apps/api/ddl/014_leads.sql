-- Wizstar 线索：补充来源记页面标题；建联草稿旁边存它引用的证据 id（docs/design/core/wizstar-radar-prd.md「判定流水线与模型」）。
ALTER TABLE medo_radar.lead_evidence ADD COLUMN IF NOT EXISTS `title` String DEFAULT '' COMMENT '人工补充来源时抓到的页面标题';
ALTER TABLE medo_radar.leads ADD COLUMN IF NOT EXISTS `draft_evidence_ids` Array(String) DEFAULT [] COMMENT '建联草稿引用的证据 id';

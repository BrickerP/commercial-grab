-- 经验条目版本追溯（PRD「人工标注与自进化」「经验条目」）：记下每次线索判定、每次人工标注时的策略经验版本，
-- 以及预筛漏判抽检标记（抽检命中的记录标为 sampled_audit=1，方便信源效果页按信源×语言算漏判率）。
ALTER TABLE medo_radar.leads ADD COLUMN IF NOT EXISTS `lessons_version` UInt32 DEFAULT 0 COMMENT '出这次判定时生效的经验条目策略版本';
ALTER TABLE medo_radar.annotations ADD COLUMN IF NOT EXISTS `lessons_version` UInt32 DEFAULT 0 COMMENT '标注当时对应的经验条目策略版本';
ALTER TABLE medo_radar.llm_calls ADD COLUMN IF NOT EXISTS `lesson_ids` Array(String) DEFAULT [] COMMENT '本次模型调用注入的经验条目 id';
ALTER TABLE medo_radar.labels ADD COLUMN IF NOT EXISTS `sampled_audit` UInt8 DEFAULT 0 COMMENT '预筛 1% 漏判抽检标记';

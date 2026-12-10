-- 提案属于哪个数据集：复盘回喂「最近提过什么」在库里按它筛。
ALTER TABLE medo_radar.proposals ADD COLUMN IF NOT EXISTS `dataset` LowCardinality(String) DEFAULT '' COMMENT '提案动的是哪个数据集';

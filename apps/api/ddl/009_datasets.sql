-- 数据集：费用按数据集记账，各数据集的日预算各算各的（docs/design/core/architecture.md「数据集」）。
-- 加列前的费用都是产品情报的，默认值即历史事实，不用回填。
ALTER TABLE medo_radar.usage ADD COLUMN IF NOT EXISTS `dataset` LowCardinality(String) DEFAULT 'product_intel' COMMENT '花在哪个数据集上；空 = 平台级任务';

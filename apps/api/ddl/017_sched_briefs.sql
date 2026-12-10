-- 每日简报（WizBrief）：每个北京日期一份，重新生成写新行，按 built_at 取最新。不放 reports：reports 经 /v1 对外，简报里有线索与产品建议，不对外。
CREATE TABLE IF NOT EXISTS medo_radar.briefs
(
    `date`      Date                    COMMENT '北京日期；统计窗口是前一天 09:00 到当天 09:00（北京时间）',
    `brief`     String                  COMMENT 'JSON：WizBrief',
    `input`     String                  COMMENT 'JSON：生成时喂给模型的数据，复核用',
    `built_by`  String                  COMMENT 'schedule / 手动触发人',
    `built_at`  DateTime64(3, 'UTC')
)
ENGINE = {{ENGINE}}(built_at)
ORDER BY date
SETTINGS index_granularity = 8192;

-- 周报的 Markdown 版：给数字员工推送与归档（GET /api/digest/weekly），页面仍用 body_html。
ALTER TABLE medo_radar.weekly_reports ADD COLUMN IF NOT EXISTS `markdown` String DEFAULT '' AFTER `body_html`;

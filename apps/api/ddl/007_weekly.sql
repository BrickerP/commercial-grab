-- MeDo 雷达：周报。每周三生成上一周三到本周二的周报，正文是模型写的 HTML（入库前已清理，只含白名单标签与 wk- 类名）。
-- doc_id 周报 w-<周三日期>，汇总 s-<截止日期>；同一个 doc_id 每改一次（重新生成或人改稿）多一个 version，页面读最新版，历史版本留着。
CREATE TABLE IF NOT EXISTS medo_radar.weekly_reports
(
    `doc_id`        String,
    `version`       UInt32,
    `kind`          LowCardinality(String) COMMENT 'weekly=周报 / summary=汇总',
    `period_start`  Date,
    `period_end`    Date                   COMMENT '含当天',
    `title`         String,
    `headline`      String                 COMMENT '一句话，推送与列表用',
    `body_html`     String,
    `data`          String                 COMMENT 'JSON：生成时喂给模型的结构化数据，复核与重写用，不对外',
    `note`          String                 COMMENT '本版说明',
    `built_by`      String                 COMMENT 'system = 定时生成；其余是改稿人',
    `built_at`      DateTime('UTC') DEFAULT now()
)
ENGINE = {{ENGINE}}(built_at)
ORDER BY (doc_id, version)
SETTINGS index_granularity = 8192;

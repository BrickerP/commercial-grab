-- MeDo 雷达：LLM 调用流水的安全传输诊断。只记录白名单提取并清理截断的 status/code/type/requestId，
-- 不记录原始请求、凭据或可能含客户资料的响应正文。
ALTER TABLE medo_radar.llm_calls
    ADD COLUMN IF NOT EXISTS `transport` String DEFAULT '{}' COMMENT '传输/网关诊断 JSON：status/code/type/requestId' AFTER `error`;

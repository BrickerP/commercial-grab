-- MeDo 雷达：单次 LLM 调用流水。
-- tasks 表只有任务级汇总（一轮打标 40 次调用合成一行），出问题定位不到是哪一次、用的哪个提示词、哪个思考档位、
-- 有没有触发宽松解析或退避重试。这张表补上这一层，也是评测与调参的依据。量级很小（每天几十行）。
CREATE TABLE IF NOT EXISTS medo_radar.llm_calls
(
    `dt`            Date,
    `run_id`        String,
    `kind`          LowCardinality(String) COMMENT '任务类型：label / cluster / consolidate / digest / weekly_digest / review',
    `task`          LowCardinality(String) COMMENT '调用点标签（LlmOpts.task）',
    `seq`           UInt16                 COMMENT '同一任务内第几次调用，从 1 开始',
    `model`         LowCardinality(String),
    `effort`        LowCardinality(String) COMMENT '思考档位：off / high / max',
    `attempt`       UInt8                  COMMENT '第几次尝试，1 = 首次',
    `outcome`       LowCardinality(String) COMMENT 'ok / ok_loose（宽松解析救回）/ error',
    `prompt_sha`    String                 COMMENT 'system 提示词内容 sha1 前 8 位：人工在策略中心改过提示词也能区分',
    `tokens_in`     UInt32,
    `cached_in`     UInt32                 COMMENT '命中上下文缓存的输入 token，单价约为未命中的 1/50',
    `tokens_out`    UInt32,
    `reasoning_out` UInt32                 COMMENT 'tokens_out 里属于思考的部分',
    `cost_usd`      Float32,
    `ms`            UInt32,
    `warnings`      String                 COMMENT 'SDK warning（参数被丢弃、能力不支持等），正常为空',
    `error`         String,
    `ran_at`        DateTime64(3, 'UTC') DEFAULT now64(3)
)
ENGINE = {{ENGINE}}(ran_at)
ORDER BY (dt, kind, task, run_id, seq, attempt)
SETTINGS index_granularity = 8192;

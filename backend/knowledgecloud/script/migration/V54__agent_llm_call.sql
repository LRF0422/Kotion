-- ============================================================
-- Agent LLM call ledger (V54) — 客户端宿主化后的计费账本
--
-- 无状态 LLM 代理（LlmUsageRecorder）每次调用写一行：token 用量、当时的价格
-- 快照与折算后的积分。client-hosted run 没有 agent_run 的累计 token 列，积分
-- 必须从这里汇总。
--
-- 设计约定：
--   * request_id 按用户唯一（uk_user_request = user_id + request_id）：
--     requestId 由客户端生成，不同用户可能撞上同一个 key；只按 request_id
--     建唯一键会让两个用户的账串成一行。加 user_id 后，同一用户重试/重放
--     仍然幂等（ON DUPLICATE KEY UPDATE），跨用户互不影响。
--   * 价格按调用时快照写入（prompt_price / cache_prompt_price /
--     completion_price + credits）：之后管理端改价不会改写历史账目，
--     对账时可以直接用行内单价复算。
--   * 时间戳为 epoch millis（BIGINT），与其他 agent 表一致；不建外键。
--   * CREATE TABLE IF NOT EXISTS，迁移可重复执行。
-- ============================================================

CREATE TABLE IF NOT EXISTS `agent_llm_call` (
    `id`                   BIGINT         NOT NULL AUTO_INCREMENT,
    `request_id`           VARCHAR(128)   NOT NULL COMMENT '客户端幂等 key；与 user_id 联合唯一',
    `user_id`              BIGINT         NOT NULL,
    `tenant_id`            BIGINT         NOT NULL,
    `run_id`               VARCHAR(64)    DEFAULT NULL COMMENT '归属 run（可能为空：无状态代理）',
    `conversation_id`      VARCHAR(64)    DEFAULT NULL,
    `purpose`              VARCHAR(32)    DEFAULT NULL COMMENT 'run|sub_run|compaction|title|profile|skill|other',
    `provider`             VARCHAR(64)    DEFAULT NULL,
    `requested_model`      VARCHAR(128)   DEFAULT NULL COMMENT '调用方请求的模型（别名保留）',
    `used_model`           VARCHAR(128)   DEFAULT NULL COMMENT '实际发往上游的 vendor model id',
    `prompt_tokens`        BIGINT         NOT NULL DEFAULT 0,
    `cached_prompt_tokens` BIGINT         NOT NULL DEFAULT 0,
    `completion_tokens`    BIGINT         NOT NULL DEFAULT 0,
    `prompt_price`         DECIMAL(12,6)  NOT NULL DEFAULT 0 COMMENT '调用时快照：每 1K 输入 token 单价',
    `cache_prompt_price`   DECIMAL(12,6)  NOT NULL DEFAULT 0 COMMENT '调用时快照：每 1K 缓存输入 token 单价',
    `completion_price`     DECIMAL(12,6)  NOT NULL DEFAULT 0 COMMENT '调用时快照：每 1K 输出 token 单价',
    `credits`              DECIMAL(18,6)  NOT NULL DEFAULT 0 COMMENT '本次调用折算积分（快照价格计算）',
    `usage_reported`       TINYINT(1)     NOT NULL DEFAULT 0 COMMENT 'provider 是否回报了 usage',
    `finish_reason`        VARCHAR(64)    DEFAULT NULL,
    `error_code`           VARCHAR(64)    DEFAULT NULL COMMENT '失败码；成功后清空',
    `attempts`             INT            NOT NULL DEFAULT 0,
    `any_delta`            TINYINT(1)     NOT NULL DEFAULT 0 COMMENT '是否已有可见增量发给客户端',
    `duration_ms`          BIGINT         NOT NULL DEFAULT 0,
    `created_at`           BIGINT         NOT NULL COMMENT '首次写入时间（epoch millis）',
    PRIMARY KEY (`id`),
    UNIQUE KEY `uk_user_request` (`user_id`, `request_id`),
    KEY `idx_user_created` (`user_id`, `created_at`),
    KEY `idx_run` (`run_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Per-call LLM usage ledger (price snapshot, per-user request idempotency)';
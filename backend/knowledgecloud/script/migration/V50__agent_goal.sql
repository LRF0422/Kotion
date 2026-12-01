-- ============================================================
-- Agent goals (V50) — 目标是一等公民：一个目标可以产生多次 run
--
-- 2 tables:
--   agent_goal      目标定义 + 调度状态 + 预算/次数
--   agent_goal_run  目标与 run 的绑定（每次尝试一行）
--
-- 约定：时间戳为 epoch millis（BIGINT），与其他 agent 表一致；
-- 不建外键；所有读写按 (tenant_id, user_id) 归属校验。
-- ============================================================

CREATE TABLE IF NOT EXISTS `agent_goal` (
    `id`            BIGINT       NOT NULL AUTO_INCREMENT,
    `goal_id`       VARCHAR(64)  NOT NULL COMMENT '服务端目标 id (g_ + uuid)',
    `tenant_id`     BIGINT       NOT NULL,
    `user_id`       BIGINT       NOT NULL,
    `conversation_id` VARCHAR(128) NOT NULL COMMENT '目标产出落在哪个会话',
    `title`         VARCHAR(512) NOT NULL,
    `objective`     TEXT         NOT NULL COMMENT '自然语言目标',
    `criteria_json` TEXT         COMMENT '成功判据数组；空 = run_completed',
    `host`          VARCHAR(16)  NOT NULL DEFAULT 'server' COMMENT 'server|client|any（P0 只支持 server）',
    `schedule_kind` VARCHAR(16)  NOT NULL DEFAULT 'once' COMMENT 'once|cron|manual|event',
    `schedule_expr` VARCHAR(128) DEFAULT NULL COMMENT 'cron 表达式（schedule_kind=cron）',
    `event_source`  VARCHAR(64)  DEFAULT NULL COMMENT '事件源；为空或 * 表示任意来源（schedule_kind=event）',
    `event_type`    VARCHAR(128) DEFAULT NULL COMMENT '事件类型；为空或 * 表示任意类型',
    `event_filter_json` TEXT     COMMENT 'payload 子集匹配条件（可选）',
    `next_run_at`   BIGINT       DEFAULT NULL COMMENT '下次可派发时间；NULL = 不自动触发',
    `deadline_at`   BIGINT       DEFAULT NULL,
    `status`        VARCHAR(24)  NOT NULL DEFAULT 'active'
        COMMENT 'active|dispatching|running|settling|blocked|done|failed|cancelled',
    `paused`        TINYINT      NOT NULL DEFAULT 0,
    `attempt`       INT          NOT NULL DEFAULT 0 COMMENT '当前这次触发已尝试次数',
    `max_attempts`  INT          NOT NULL DEFAULT 3,
    `max_steps`     INT          NOT NULL DEFAULT 100,
    `model`         VARCHAR(128) DEFAULT NULL COMMENT 'NULL = 使用 agent.default-model',
    `last_run_id`   VARCHAR(64)  DEFAULT NULL,
    `last_error`    TEXT         COMMENT '最近一次失败/阻塞原因（用户可读）',
    `create_time`   BIGINT       NOT NULL,
    `update_time`   BIGINT       NOT NULL,
    PRIMARY KEY (`id`),
    UNIQUE KEY `uk_goal_id` (`goal_id`),
    KEY `idx_due` (`status`, `paused`, `next_run_at`),
    KEY `idx_status` (`status`, `update_time`),
    KEY `idx_owner` (`tenant_id`, `user_id`, `status`, `update_time`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Agent goals (durable objectives, many runs each)';

CREATE TABLE IF NOT EXISTS `agent_goal_event` (
    `id`            BIGINT       NOT NULL AUTO_INCREMENT,
    `event_id`      VARCHAR(64)  NOT NULL COMMENT '服务端事件 id (e_ + uuid)',
    `goal_id`       VARCHAR(64)  NOT NULL,
    `tenant_id`     BIGINT       NOT NULL,
    `user_id`       BIGINT       NOT NULL,
    `source`        VARCHAR(64)  NOT NULL,
    `type`          VARCHAR(128) NOT NULL,
    `event_key`     VARCHAR(256) DEFAULT NULL COMMENT '调用方事件 key（去重/追踪用）',
    `dedupe_key`    VARCHAR(160) NOT NULL COMMENT 'goal 内幂等键（默认 sha256(source:type:key)）',
    `payload_json`  TEXT         COMMENT '外部事件数据；对模型是 external 信任级',
    `status`        VARCHAR(16)  NOT NULL DEFAULT 'pending'
        COMMENT 'pending|dispatching|running|retry|done|failed|ignored',
    `attempt`       INT          NOT NULL DEFAULT 1 COMMENT '本事件已尝试次数（下一次派发用这个值）',
    `next_attempt_at` BIGINT     NOT NULL COMMENT '最早可派发时间（重试用）',
    `run_id`        VARCHAR(64)  DEFAULT NULL,
    `error`         TEXT         COMMENT '最近一次失败原因',
    `received_at`   BIGINT       NOT NULL,
    `updated_at`    BIGINT       NOT NULL,
    PRIMARY KEY (`id`),
    UNIQUE KEY `uk_goal_dedupe` (`goal_id`, `dedupe_key`),
    KEY `idx_due` (`status`, `next_attempt_at`),
    KEY `idx_goal` (`goal_id`, `received_at`),
    KEY `idx_run` (`run_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Goal event inbox (crash-safe, deduped per goal)';

CREATE TABLE IF NOT EXISTS `agent_goal_run` (
    `id`            BIGINT       NOT NULL AUTO_INCREMENT,
    `goal_id`       VARCHAR(64)  NOT NULL,
    `run_id`        VARCHAR(64)  NOT NULL,
    `attempt`       INT          NOT NULL,
    `status`        VARCHAR(24)  NOT NULL DEFAULT 'running'
        COMMENT 'running|done|failed|blocked|cancelled',
    `verdict_json`  TEXT         COMMENT '判据逐条结果',
    `error`         TEXT         COMMENT '本次尝试的失败/阻塞原因',
    `prompt_tokens`     BIGINT   NOT NULL DEFAULT 0,
    `completion_tokens` BIGINT   NOT NULL DEFAULT 0,
    `started_at`    BIGINT       NOT NULL,
    `ended_at`      BIGINT       DEFAULT NULL,
    PRIMARY KEY (`id`),
    UNIQUE KEY `uk_goal_run` (`goal_id`, `run_id`),
    KEY `idx_run` (`run_id`),
    KEY `idx_goal` (`goal_id`, `started_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Goal → run bindings (one row per attempt)';
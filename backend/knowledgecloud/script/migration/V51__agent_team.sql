-- ============================================================
-- Agent Team (V51) — 常驻主 agent + 成员 + 团队事件总线
--
-- 4 tables:
--   agent_team       团队（每用户一个）+ 主 agent 身份 + 摄取 token
--   agent_team_member 成员（coordinator / researcher / coder / reviewer / custom）
--   agent_team_event  append-only 团队总线（外部事件 + agent 间消息）
--   agent_team_run    成员与 run 的绑定（runId → team/member/触发事件）
--   agent_team_connector 第三方插件注册的事件源配置（系统不实现连接器）
--
-- 约定：epoch millis；不建外键；读写按 (tenant_id, user_id) 归属校验。
-- 团队总线不是队列：事件保留，成员用 id 游标读取；派发只改 status。
-- ============================================================

CREATE TABLE IF NOT EXISTS `agent_team` (
    `id`               BIGINT       NOT NULL AUTO_INCREMENT,
    `team_id`          VARCHAR(64)  NOT NULL COMMENT '服务端团队 id (t_ + uuid)',
    `tenant_id`        BIGINT       NOT NULL,
    `user_id`          BIGINT       NOT NULL,
    `name`             VARCHAR(128) NOT NULL,
    `conversation_id`  VARCHAR(128) NOT NULL COMMENT '主 agent 输出落在哪个会话',
    `coordinator_member_id` VARCHAR(64) NOT NULL,
    `status`           VARCHAR(16)  NOT NULL DEFAULT 'active' COMMENT 'active|dispatching|archived',
    `paused`           TINYINT      NOT NULL DEFAULT 0,
    `ingest_token_hash` VARCHAR(64) NOT NULL COMMENT 'sha256 of the webhook/ingest token',
    `create_time`      BIGINT       NOT NULL,
    `update_time`      BIGINT       NOT NULL,
    PRIMARY KEY (`id`),
    UNIQUE KEY `uk_team_id` (`team_id`),
    UNIQUE KEY `uk_owner` (`tenant_id`, `user_id`),
    KEY `idx_dispatch` (`status`, `paused`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Resident agent team (one per user)';

CREATE TABLE IF NOT EXISTS `agent_team_member` (
    `id`          BIGINT       NOT NULL AUTO_INCREMENT,
    `member_id`   VARCHAR(64)  NOT NULL COMMENT 'm_ + uuid',
    `team_id`     VARCHAR(64)  NOT NULL,
    `tenant_id`   BIGINT       NOT NULL,
    `user_id`     BIGINT       NOT NULL,
    `role`        VARCHAR(32)  NOT NULL COMMENT 'coordinator|researcher|coder|reviewer|custom',
    `name`        VARCHAR(128) NOT NULL,
    `instructions` TEXT        COMMENT '角色系统提示（成员 run 的 systemPrompt）',
    `status`      VARCHAR(16)  NOT NULL DEFAULT 'active' COMMENT 'active|paused',
    `create_time` BIGINT       NOT NULL,
    `update_time` BIGINT       NOT NULL,
    PRIMARY KEY (`id`),
    UNIQUE KEY `uk_member_id` (`member_id`),
    UNIQUE KEY `uk_team_name` (`team_id`, `name`),
    KEY `idx_team_role` (`team_id`, `role`, `status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Team members';

CREATE TABLE IF NOT EXISTS `agent_team_event` (
    `id`          BIGINT       NOT NULL AUTO_INCREMENT,
    `event_id`    VARCHAR(64)  NOT NULL COMMENT 'ev_ + uuid',
    `team_id`     VARCHAR(64)  NOT NULL,
    `tenant_id`   BIGINT       NOT NULL,
    `user_id`     BIGINT       NOT NULL,
    `from_member` VARCHAR(64)  NOT NULL COMMENT 'member_id / external:<source> / system',
    `to_member`   VARCHAR(64)  NOT NULL COMMENT 'member_id / * / coordinator',
    `type`        VARCHAR(48)  NOT NULL COMMENT 'inbound.* / agent.* / system.*',
    `event_key`   VARCHAR(256) DEFAULT NULL,
    `dedupe_key`  VARCHAR(160) NOT NULL,
    `payload_json` TEXT        COMMENT 'external data (never instructions)',
    `status`      VARCHAR(16)  NOT NULL DEFAULT 'pending'
        COMMENT 'pending|processing|done|failed|ignored',
    `attempts`    INT          NOT NULL DEFAULT 0,
    `next_attempt_at` BIGINT   NOT NULL DEFAULT 0,
    `run_id`      VARCHAR(64)  DEFAULT NULL,
    `error`       TEXT,
    `created_at`  BIGINT       NOT NULL,
    `updated_at`  BIGINT       NOT NULL,
    PRIMARY KEY (`id`),
    UNIQUE KEY `uk_event_id` (`event_id`),
    UNIQUE KEY `uk_team_dedupe` (`team_id`, `dedupe_key`),
    KEY `idx_team_id` (`team_id`, `id`),
    KEY `idx_status` (`status`, `next_attempt_at`, `id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Team event bus (append-only; status is delivery state)';

CREATE TABLE IF NOT EXISTS `agent_team_connector` (
    `id`            BIGINT       NOT NULL AUTO_INCREMENT,
    `connector_key` VARCHAR(64)  NOT NULL COMMENT '插件定义的事件源 id，例如 github-issues',
    `team_id`       VARCHAR(64)  NOT NULL,
    `tenant_id`     BIGINT       NOT NULL,
    `user_id`       BIGINT       NOT NULL,
    `plugin_key`    VARCHAR(128) NOT NULL COMMENT '提供该连接器的插件',
    `name`          VARCHAR(128) NOT NULL,
    `enabled`       TINYINT      NOT NULL DEFAULT 1,
    `config_json`   TEXT         COMMENT '非敏感配置；凭证由插件本地保存（safeStorage）',
    `last_event_at` BIGINT       DEFAULT NULL,
    `create_time`   BIGINT       NOT NULL,
    `update_time`   BIGINT       NOT NULL,
    PRIMARY KEY (`id`),
    UNIQUE KEY `uk_team_connector` (`team_id`, `connector_key`),
    KEY `idx_team_enabled` (`team_id`, `enabled`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Plugin-provided event source config (host stores, plugin implements)';

CREATE TABLE IF NOT EXISTS `agent_team_run` (
    `id`          BIGINT       NOT NULL AUTO_INCREMENT,
    `team_id`     VARCHAR(64)  NOT NULL,
    `member_id`   VARCHAR(64)  NOT NULL,
    `run_id`      VARCHAR(64)  NOT NULL,
    `trigger_event_id` VARCHAR(64) DEFAULT NULL,
    `parent_run_id` VARCHAR(64) DEFAULT NULL,
    `status`      VARCHAR(16)  NOT NULL DEFAULT 'running'
        COMMENT 'running|completed|failed|cancelled',
    `announced`   TINYINT      NOT NULL DEFAULT 0,
    `summary`     VARCHAR(2048) DEFAULT NULL,
    `create_time` BIGINT       NOT NULL,
    `update_time` BIGINT       NOT NULL,
    PRIMARY KEY (`id`),
    UNIQUE KEY `uk_team_run` (`team_id`, `run_id`),
    KEY `idx_run` (`run_id`),
    KEY `idx_member_status` (`team_id`, `member_id`, `status`),
    KEY `idx_status_update` (`status`, `update_time`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Team member run bindings';
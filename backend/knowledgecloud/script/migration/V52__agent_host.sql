-- ============================================================
-- Agent host state API (V52) — 客户端宿主化（存算分离）的服务端状态表
--
-- 设计：docs/AGENT_CLIENT_HOSTED.md §5.1 / §4.3–§4.6，
--       盘点：docs/design/client-hosted-agent/state-api-inventory.md §6.8。
--
-- 新增 6 张表：
--   agent_host_lease        通用租约（resource_kind=run|goal|team|team_run）
--   agent_run_envelope      创建时冻结的 run 输入（工具 spec / 技能 / contextNote）
--   agent_run_input         外部输入收件箱（user_message / tool_results / plan|budget decision）
--   agent_run_event_batch   事件批次（响应丢失后的幂等重放 + 审计"这批是谁写的"）
--   agent_run_terminal      终态收尾幂等键（finalize 只投影一次）
--   agent_client            在线客户端登记（心跳驱动；host=client 目标挑选宿主）
--
-- 3 处 ALTER（幂等）：
--   agent_run.host                        server|client，只写一次、永不更新
--   agent_run_event.origin                事件来源 server|client（兼容期排障）
--   agent_run_event.idempotency_key       客户端批次/单事件幂等键（可空）
--   agent_goal.required_capabilities_json 目标声明所需能力（认领前校验）
--
-- 约定与仓库一致：无外键、epoch millis（BIGINT）、(tenant_id,user_id) 归属校验、utf8mb4。
-- 租约只落在 agent_host_lease：agent_run 上**不**重复 fencing_token/lease_expires_at
-- （冗余快照迟早不一致；host 只写一次不会漂移），见 inventory §6.8 的取舍说明。
--
-- 幂等：MySQL 的 ADD COLUMN 不支持 IF NOT EXISTS，且 DDL 自动提交，
-- 因此三处 ALTER 用 information_schema 守卫（与 V40/V41/V43 同风格），
-- 迁移可重跑；新表用 CREATE TABLE IF NOT EXISTS。
-- ============================================================

-- ---------------------------------------------------------------
-- 1) 通用租约：run / goal / team / team_run 共用一张，resource_kind 区分
--    抢租 = 条件 UPDATE（expires_at < now - cooldown）+ PK INSERT 兜底；
--    fencing_token 每次 claim +1，旧写者从此被拒（严格相等校验，不是 >=）。
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `agent_host_lease` (
    `resource_kind` VARCHAR(16)  NOT NULL COMMENT 'run|goal|team|team_run',
    `resource_id`   VARCHAR(64)  NOT NULL COMMENT 'runId / goalId / teamId',
    `host_id`       VARCHAR(128) NOT NULL COMMENT '持有租约的客户端安装 id',
    `device_id`     VARCHAR(128) DEFAULT NULL COMMENT '标签页/窗口 id（同 host 多标签）',
    `fencing_token` BIGINT       NOT NULL COMMENT '单调 +1；写请求必须严格相等',
    `expires_at`    BIGINT       NOT NULL COMMENT 'Epoch millis；0 = 已显式 release',
    `update_time`   BIGINT       NOT NULL COMMENT 'Epoch millis',
    PRIMARY KEY (`resource_kind`, `resource_id`),
    KEY `idx_expiry` (`expires_at`),
    KEY `idx_host` (`host_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Agent host lease (run/goal/team single-writer fence)';

-- ---------------------------------------------------------------
-- 2) 创建时冻结的 run 输入（envelope 体积见 doc §10-6，未来可能需要压缩）
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `agent_run_envelope` (
    `run_id`        VARCHAR(64)  NOT NULL,
    `envelope_json` LONGTEXT     NOT NULL COMMENT 'AgentRunEnvelope：工具 spec + 技能 + contextNote（只有 spec，没有实现）',
    `create_time`   BIGINT       NOT NULL COMMENT 'Epoch millis',
    PRIMARY KEY (`run_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Frozen run inputs (envelope)';

-- ---------------------------------------------------------------
-- 3) 外部输入收件箱：用户动作先落库，再由持租约的 host 消费
--    （这一步不需要 fence —— 它按归属鉴权，可以从任何设备提交）
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `agent_run_input` (
    `id`              BIGINT       NOT NULL AUTO_INCREMENT,
    `input_id`        VARCHAR(64)  NOT NULL COMMENT 'in_ + uuid',
    `run_id`          VARCHAR(64)  NOT NULL,
    `tenant_id`       BIGINT       NOT NULL,
    `user_id`         BIGINT       NOT NULL,
    `kind`            VARCHAR(24)  NOT NULL COMMENT 'user_message|tool_results|plan_decision|budget_decision',
    `payload_json`    LONGTEXT     NOT NULL COMMENT 'AgentRunInput 原样 JSON',
    `idempotency_key` VARCHAR(128) NOT NULL COMMENT '同一 key 只落一行（重试安全）',
    `status`          VARCHAR(16)  NOT NULL DEFAULT 'pending' COMMENT 'pending|consumed',
    `create_time`     BIGINT       NOT NULL,
    `consumed_at`     BIGINT       DEFAULT NULL,
    PRIMARY KEY (`id`),
    UNIQUE KEY `uk_input_id` (`input_id`),
    UNIQUE KEY `uk_run_idem` (`run_id`, `idempotency_key`),
    KEY `idx_pending` (`run_id`, `status`, `id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Durable run inputs (user intent inbox)';

-- ---------------------------------------------------------------
-- 4) 事件批次：响应丢失后的幂等重放（batchId 是整批的幂等键）
--    顺序不能反：先 CAS agent_run.last_seq 再插事件；批次行由本表 PK 仲裁并发。
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `agent_run_event_batch` (
    `run_id`      VARCHAR(64)  NOT NULL,
    `batch_id`    VARCHAR(64)  NOT NULL COMMENT '客户端为整批选的幂等键',
    `host_id`     VARCHAR(128) NOT NULL,
    `first_seq`   BIGINT       NOT NULL,
    `last_seq`    BIGINT       NOT NULL,
    `event_count` INT          NOT NULL,
    `create_time` BIGINT       NOT NULL,
    PRIMARY KEY (`run_id`, `batch_id`),
    KEY `idx_run_last` (`run_id`, `last_seq`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Client event batch (idempotent replay of a lost response)';

-- ---------------------------------------------------------------
-- 5) 终态收尾幂等键：finalize 只消费"已经终结"这个事实，不写 run 状态。
--    唯一键保证投影只做一次（替代已不再单调的 as_of_seq 判据）。
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `agent_run_terminal` (
    `run_id`       VARCHAR(64) NOT NULL,
    `status`       VARCHAR(16) NOT NULL COMMENT 'COMPLETED|FAILED|CANCELLED',
    `terminal_seq` BIGINT      NOT NULL COMMENT '终态事件 seq',
    `finalized_at` BIGINT      NOT NULL COMMENT '首次 finalize 的 epoch millis',
    PRIMARY KEY (`run_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Run terminal hand-off (finalize idempotency key)';

-- ---------------------------------------------------------------
-- 6) 在线客户端登记（心跳顺带 upsert）：host=client 目标挑宿主 +
--    UI 显示"哪台设备在跑"。capabilities_json 不含任何凭证。
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `agent_client` (
    `host_id`           VARCHAR(128) NOT NULL COMMENT '安装级 id（桌面=机器/安装 id；web=origin 级 id）',
    `device_id`         VARCHAR(128) DEFAULT NULL COMMENT '最近一次心跳的标签页/窗口 id',
    `tenant_id`         BIGINT       NOT NULL,
    `user_id`           BIGINT       NOT NULL,
    `platform`          VARCHAR(16)  NOT NULL DEFAULT 'web' COMMENT 'web|desktop|mobile',
    `app_version`       VARCHAR(64)  DEFAULT NULL,
    `capabilities_json` TEXT         COMMENT '工具名 + backgroundScheduling，用于目标/接管挑选',
    `last_seen_at`      BIGINT       NOT NULL COMMENT 'Epoch millis',
    PRIMARY KEY (`host_id`),
    KEY `idx_owner_seen` (`tenant_id`, `user_id`, `last_seen_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Online client registry (heartbeat driven)';

-- ---------------------------------------------------------------
-- 7) ALTER：重启安全（information_schema 守卫，可重跑）
-- ---------------------------------------------------------------
DROP PROCEDURE IF EXISTS `migrate_agent_host_columns`;

DELIMITER //
CREATE PROCEDURE `migrate_agent_host_columns`()
BEGIN
    DECLARE column_count BIGINT DEFAULT 0;

    -- agent_run.host —— server|client，只写一次、永不更新（双栈运行期的开关）
    SELECT COUNT(*) INTO column_count
    FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'agent_run' AND column_name = 'host';
    IF column_count = 0 THEN
        ALTER TABLE `agent_run`
            ADD COLUMN `host` VARCHAR(16) NOT NULL DEFAULT 'server'
            COMMENT 'server|client — which side executes this run (written once)' AFTER `status`;
    END IF;

    -- agent_run_event.origin —— 事件来源，兼容期分辨服务端/客户端写入
    SELECT COUNT(*) INTO column_count
    FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'agent_run_event' AND column_name = 'origin';
    IF column_count = 0 THEN
        ALTER TABLE `agent_run_event`
            ADD COLUMN `origin` VARCHAR(16) NOT NULL DEFAULT 'server'
            COMMENT 'server|client' AFTER `payload`;
    END IF;

    -- agent_run_event.idempotency_key —— 客户端批次/单事件的去重键。
    -- 不加唯一键：一批事件共用一个 batchId 前缀，行数 > 1 会让 uk_run_idem 互相冲突；
    -- 整批幂等由 agent_run_event_batch 的 PK 裁决（inventory §6.8 的 uk 只是备选）。
    SELECT COUNT(*) INTO column_count
    FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'agent_run_event' AND column_name = 'idempotency_key';
    IF column_count = 0 THEN
        ALTER TABLE `agent_run_event`
            ADD COLUMN `idempotency_key` VARCHAR(128) DEFAULT NULL
            COMMENT 'client batch/event dedupe key (diagnostics)' AFTER `origin`;
    END IF;

    -- agent_goal.required_capabilities_json —— 目标声明所需能力（认领前校验；
    -- 没有满足的客户端时保持 pending，不失败）
    SELECT COUNT(*) INTO column_count
    FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'agent_goal'
      AND column_name = 'required_capabilities_json';
    IF column_count = 0 THEN
        ALTER TABLE `agent_goal`
            ADD COLUMN `required_capabilities_json` TEXT
            COMMENT 'required tool names / capability tags (checked before claim)';
    END IF;
END//

DELIMITER ;

CALL `migrate_agent_host_columns`();

DROP PROCEDURE IF EXISTS `migrate_agent_host_columns`;
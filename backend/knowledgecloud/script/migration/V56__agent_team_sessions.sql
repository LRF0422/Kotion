-- ============================================================
-- Agent Team sessions (V56) — 团队成员作为独立会话 + 会话树
--
-- 目标（docs/AGENT_TEAM.md）：
--   * 每个团队成员都有一个可继续聊的会话（session），而不是把成员 run
--     偷偷写进主 Agent 的会话；
--   * 会话通过 parent_session_id 组成树，前端据此做分级导航；
--   * 会话上记录 agent 身份（team/member/name/role），列表可区分主会话
--     与团队成员会话。
--
-- agent_team_member.session_id 指向该成员的会话；成员 run 的
-- conversationId 就是它，因此 run/投影/续聊全部复用普通根会话路径。
--
-- 约定与仓库一致：无外键、epoch millis、读写按 (tenant_id,user_id) 归属校验。
-- 幂等：ADD COLUMN 用 information_schema 守卫（与 V49/V52 同风格）。
-- ============================================================

DROP PROCEDURE IF EXISTS `migrate_agent_team_sessions`;

DELIMITER //
CREATE PROCEDURE `migrate_agent_team_sessions`()
BEGIN
    DECLARE column_count BIGINT DEFAULT 0;
    DECLARE index_count BIGINT DEFAULT 0;

    -- 父会话：NULL = 普通根会话；否则是另一条会话的子会话。
    SELECT COUNT(*) INTO column_count
    FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'agent_chat_session'
      AND column_name = 'parent_session_id';
    IF column_count = 0 THEN
        ALTER TABLE `agent_chat_session`
            ADD COLUMN `parent_session_id` VARCHAR(128) DEFAULT NULL
            COMMENT 'Parent session id; NULL for a root conversation' AFTER `session_id`;
    END IF;

    -- chat = 用户普通会话；team_member = 团队成员会话；subagent = 委派子 Agent 会话。
    SELECT COUNT(*) INTO column_count
    FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'agent_chat_session'
      AND column_name = 'session_kind';
    IF column_count = 0 THEN
        ALTER TABLE `agent_chat_session`
            ADD COLUMN `session_kind` VARCHAR(24) NOT NULL DEFAULT 'chat'
            COMMENT 'chat|team_member|subagent' AFTER `parent_session_id`;
    END IF;

    -- 团队会话的身份标签：列表/面包屑显示成员名与角色。
    SELECT COUNT(*) INTO column_count
    FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'agent_chat_session'
      AND column_name = 'agent_name';
    IF column_count = 0 THEN
        ALTER TABLE `agent_chat_session`
            ADD COLUMN `agent_name` VARCHAR(128) DEFAULT NULL
            COMMENT 'Display name of the agent owning this session' AFTER `session_kind`;
    END IF;

    SELECT COUNT(*) INTO column_count
    FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'agent_chat_session'
      AND column_name = 'agent_role';
    IF column_count = 0 THEN
        ALTER TABLE `agent_chat_session`
            ADD COLUMN `agent_role` VARCHAR(32) DEFAULT NULL
            COMMENT 'Team role (coordinator/researcher/...)' AFTER `agent_name`;
    END IF;

    SELECT COUNT(*) INTO column_count
    FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'agent_chat_session'
      AND column_name = 'team_id';
    IF column_count = 0 THEN
        ALTER TABLE `agent_chat_session`
            ADD COLUMN `team_id` VARCHAR(64) DEFAULT NULL
            COMMENT 'Owning agent_team id for a team member session' AFTER `agent_role`;
    END IF;

    SELECT COUNT(*) INTO column_count
    FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'agent_chat_session'
      AND column_name = 'team_member_id';
    IF column_count = 0 THEN
        ALTER TABLE `agent_chat_session`
            ADD COLUMN `team_member_id` VARCHAR(64) DEFAULT NULL
            COMMENT 'Owning agent_team_member id for a team member session' AFTER `team_id`;
    END IF;

    SELECT COUNT(*) INTO index_count
    FROM information_schema.statistics
    WHERE table_schema = DATABASE() AND table_name = 'agent_chat_session'
      AND index_name = 'idx_chat_session_parent';
    IF index_count = 0 THEN
        ALTER TABLE `agent_chat_session`
            ADD KEY `idx_chat_session_parent` (`tenant_id`, `user_id`, `parent_session_id`);
    END IF;

    -- 成员 → 会话。成员 run 的 conversationId 会写入这里。
    SELECT COUNT(*) INTO column_count
    FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'agent_team_member'
      AND column_name = 'session_id';
    IF column_count = 0 THEN
        ALTER TABLE `agent_team_member`
            ADD COLUMN `session_id` VARCHAR(128) DEFAULT NULL
            COMMENT 'Chat session owned by this team member' AFTER `name`;
    END IF;

    SELECT COUNT(*) INTO index_count
    FROM information_schema.statistics
    WHERE table_schema = DATABASE() AND table_name = 'agent_team_member'
      AND index_name = 'idx_team_member_session';
    IF index_count = 0 THEN
        ALTER TABLE `agent_team_member`
            ADD KEY `idx_team_member_session` (`team_id`, `session_id`);
    END IF;
END//

DELIMITER ;

CALL `migrate_agent_team_sessions`();

DROP PROCEDURE IF EXISTS `migrate_agent_team_sessions`;

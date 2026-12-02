-- V53 — idempotent run creation.
--
-- A client may retry POST /runs after a lost response. Without a key it creates
-- a second QUEUED run, consumes quota and starts a duplicate turn. The caller
-- supplies clientRequestId; (user_id, client_request_id) makes the retry return
-- the first run instead.

DROP PROCEDURE IF EXISTS `migrate_agent_client_request`;

DELIMITER //
CREATE PROCEDURE `migrate_agent_client_request`()
BEGIN
    DECLARE column_count BIGINT DEFAULT 0;
    DECLARE index_count BIGINT DEFAULT 0;

    SELECT COUNT(*) INTO column_count
    FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'agent_run'
      AND column_name = 'client_request_id';
    IF column_count = 0 THEN
        ALTER TABLE `agent_run`
            ADD COLUMN `client_request_id` VARCHAR(128) DEFAULT NULL
            COMMENT 'caller idempotency key for create retries' AFTER `parent_run_id`;
    END IF;

    -- NULL values do not collide in MySQL, so legacy/child runs are unaffected.
    SELECT COUNT(*) INTO index_count
    FROM information_schema.statistics
    WHERE table_schema = DATABASE() AND table_name = 'agent_run'
      AND index_name = 'uk_user_client_request';
    IF index_count = 0 THEN
        CREATE UNIQUE INDEX `uk_user_client_request`
            ON `agent_run` (`user_id`, `client_request_id`);
    END IF;
END //
DELIMITER ;

CALL `migrate_agent_client_request`();
DROP PROCEDURE IF EXISTS `migrate_agent_client_request`;

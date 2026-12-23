-- A creation-time index alone can drift if the canonical log head is trimmed
-- or other runs insert around it. Store a hash of the last few history messages
-- so finalize can locate the run's true insertion end.
ALTER TABLE `agent_run`
    ADD COLUMN `history_anchor` VARCHAR(64) DEFAULT NULL
        COMMENT 'SHA-256 of the last history messages at run creation';

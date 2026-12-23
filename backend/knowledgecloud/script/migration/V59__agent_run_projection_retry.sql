-- Projection repair is retried by the host reaper. A permanently failing
-- projector used to be re-selected every 2 minutes (and oldest-first could
-- fill the batch), so record attempts and the next eligible time per run.
ALTER TABLE `agent_run`
    ADD COLUMN `projection_attempts` INT NOT NULL DEFAULT 0
        COMMENT 'Terminal projection repair attempts',
    ADD COLUMN `projection_next_attempt_at` BIGINT DEFAULT NULL
        COMMENT 'Epoch millis; null = eligible now',
    ADD COLUMN `projection_last_error` VARCHAR(1000) DEFAULT NULL
        COMMENT 'Last terminal projection repair error';

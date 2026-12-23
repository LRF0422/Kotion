-- A terminal row can exist before a soft-skipped projection is actually
-- written (missing checkpoint / input boundary / transient projector issue).
-- Track whether the terminal hand-off is settled so the repair sweep can
-- retry the unprojected rows instead of treating "row exists" as "answer saved".
ALTER TABLE `agent_run_terminal`
    ADD COLUMN `projected` TINYINT NOT NULL DEFAULT 1
        COMMENT 'Projection settled (1) vs needs retry (0); new rows start at 0';

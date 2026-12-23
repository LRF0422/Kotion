-- Windowed envelopes need the canonical log insertion point to survive even
-- when the envelope JSON is missing or unreadable at finalize/repair time.
ALTER TABLE `agent_run`
    ADD COLUMN `history_insert_index` INT DEFAULT NULL
        COMMENT 'Canonical session index where this root run history ended';

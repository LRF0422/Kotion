-- ============================================================
-- Session archive (V49): hide a chat without deleting it.
--
-- The session list only ever grew: users who wanted to declutter had to delete
-- old conversations, which also deleted their transcripts. Archiving splits
-- that decision in two — the chat leaves the working list, while its
-- transcript, title, group membership and working target stay intact and can
-- be restored later.
--
--   * agent_chat_session.archived_at is client-owned UI metadata exactly like
--     title / bound_page_json / group_id, so it travels through the existing
--     PUT /api/agent/v1/sessions/{id} upsert (NULL restores, epoch millis
--     archives).
--   * Archiving deliberately does NOT touch update_time: that column orders
--     the recency list, and putting a chat away must not promote it to
--     "today" when it is restored. The archived section sorts by this column
--     instead.
--   * The index orders ACTIVE sessions first so a long archive cannot push
--     recent conversations out of a limited index query.
--
-- Timestamps are epoch millis, matching the other AgentCore tables.
-- ============================================================

ALTER TABLE `agent_chat_session`
    ADD COLUMN `archived_at` BIGINT DEFAULT NULL COMMENT 'Epoch millis when archived; NULL = active' AFTER `group_id`,
    ADD KEY `idx_chat_session_owner_archived` (`tenant_id`, `user_id`, `archived_at`);
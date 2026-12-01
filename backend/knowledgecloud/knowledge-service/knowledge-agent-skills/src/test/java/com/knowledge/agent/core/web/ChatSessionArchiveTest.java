package com.knowledge.agent.core.web;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.knowledge.agent.core.entity.AgentChatSessionEntity;
import com.knowledge.agent.core.mapper.AgentChatSessionMapper;
import com.knowledge.agent.core.web.dto.ChatSessionView;
import com.knowledge.agent.core.web.dto.SaveChatSessionRequest;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Select;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Archiving is client-owned session metadata that must survive the whole wire
 * path. The failure modes pinned here are silent ones:
 *  - the list index forgetting the column (an archived chat would come back as
 *    active after a reload);
 *  - the metadata upsert forgetting it (restore/archive would never persist);
 *  - the view dropping it (the client cannot tell which chats are archived).
 */
class ChatSessionArchiveTest {

    @Test
    void viewCarriesTheArchiveTimestamp() {
        AgentChatSessionEntity entity = new AgentChatSessionEntity();
        entity.setSessionId("s-1");
        entity.setTitle("复盘");
        entity.setArchivedAt(1730000000000L);

        ChatSessionView view = ChatSessionView.of(entity, new ObjectMapper(), false);

        assertNotNull(view);
        assertEquals(Long.valueOf(1730000000000L), view.getArchivedAt());
    }

    @Test
    void activeSessionSerialisesWithoutAnArchiveTimestamp() {
        AgentChatSessionEntity entity = new AgentChatSessionEntity();
        entity.setSessionId("s-1");

        ChatSessionView view = ChatSessionView.of(entity, new ObjectMapper(), false);

        assertNotNull(view);
        assertNull(view.getArchivedAt());
    }

    @Test
    void requestExposesTheArchiveField() {
        SaveChatSessionRequest request = new SaveChatSessionRequest();
        request.setArchivedAt(42L);
        assertEquals(Long.valueOf(42L), request.getArchivedAt());
    }

    @Test
    void indexAndMetadataUpsertCarryTheColumn() throws NoSuchMethodException {
        String indexSql = String.join(" ", AgentChatSessionMapper.class
                .getMethod("selectOwnedIndex", Long.class, Long.class, int.class)
                .getAnnotation(Select.class).value());
        assertTrue(indexSql.contains("archived_at"), indexSql);
        // Active sessions must win the bounded index over archived ones.
        assertTrue(indexSql.contains("archived_at IS NOT NULL"), indexSql);

        String upsertSql = String.join(" ", AgentChatSessionMapper.class
                .getMethod("upsertMeta", AgentChatSessionEntity.class)
                .getAnnotation(Insert.class).value());
        assertTrue(upsertSql.contains("archived_at"), upsertSql);
        assertTrue(upsertSql.contains("archived_at = VALUES(archived_at)"), upsertSql);
    }
}
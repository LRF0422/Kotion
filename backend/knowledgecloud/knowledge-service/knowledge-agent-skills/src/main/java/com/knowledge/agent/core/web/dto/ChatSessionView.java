package com.knowledge.agent.core.web.dto;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.knowledge.agent.core.entity.AgentChatSessionEntity;
import lombok.Data;

/**
 * API view of one chat session. {@code messages} is only populated by the
 * detail endpoint; the list endpoint omits it to keep the index small.
 */
@Data
public class ChatSessionView {

    private String sessionId;

    /** Parent conversation in the session tree; absent for a root chat. */
    private String parentSessionId;

    /** chat | team_member. */
    private String sessionKind;

    /** Agent identity for a team member session. */
    private String agentName;

    private String agentRole;

    private String teamId;

    private String teamMemberId;

    private String title;

    private JsonNode targetPage;

    private JsonNode boundPage;

    /** Conversation group id; absent when the session is ungrouped. */
    private String groupId;

    /** Epoch millis when archived; absent when the session is active. */
    private Long archivedAt;

    private JsonNode messages;

    private int messageCount;

    private Long createdAt;

    private Long updatedAt;

    public static ChatSessionView of(AgentChatSessionEntity entity, ObjectMapper mapper,
                                     boolean includeMessages) {
        if (entity == null) {
            return null;
        }
        ChatSessionView view = new ChatSessionView();
        view.setSessionId(entity.getSessionId());
        view.setParentSessionId(entity.getParentSessionId());
        view.setSessionKind(entity.getSessionKind());
        view.setAgentName(entity.getAgentName());
        view.setAgentRole(entity.getAgentRole());
        view.setTeamId(entity.getTeamId());
        view.setTeamMemberId(entity.getTeamMemberId());
        view.setTitle(entity.getTitle());
        view.setTargetPage(read(mapper, entity.getTargetPageJson()));
        view.setBoundPage(read(mapper, entity.getBoundPageJson()));
        view.setGroupId(entity.getGroupId());
        view.setArchivedAt(entity.getArchivedAt());
        view.setMessageCount(entity.getMessageCount() != null ? entity.getMessageCount() : 0);
        view.setCreatedAt(entity.getCreateTime());
        view.setUpdatedAt(entity.getUpdateTime());
        if (includeMessages) {
            view.setMessages(read(mapper, entity.getMessagesJson()));
        }
        return view;
    }

    private static JsonNode read(ObjectMapper mapper, String json) {
        if (json == null || json.trim().isEmpty()) {
            return null;
        }
        try {
            return mapper.readTree(json);
        } catch (Exception e) {
            return null;
        }
    }
}

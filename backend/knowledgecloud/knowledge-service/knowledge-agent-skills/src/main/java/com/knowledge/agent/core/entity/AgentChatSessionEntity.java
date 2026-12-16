package com.knowledge.agent.core.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import lombok.Data;

import java.io.Serializable;

/**
 * MyBatis-Plus entity for the {@code agent_chat_session} table — the
 * engine-written PROJECTION CACHE of one AI side-panel chat session.
 *
 * <p>The durable truth is the run log ({@code agent_run_checkpoint} holds the
 * full model-visible conversation; {@code agent_run_event} the execution
 * events). This table is a derived read model materialized by
 * {@code SessionTranscriptProjector} so the client can list and load sessions
 * without replaying every run. JSON columns are opaque strings at this layer.
 */
@Data
@TableName("agent_chat_session")
public class AgentChatSessionEntity implements Serializable {

    @TableId(type = IdType.AUTO)
    private Long id;

    /** Session id (frontend session id == conversationId / threadId). */
    private String sessionId;

    /**
     * Parent session id for the conversation tree. NULL for a root chat and
     * for every legacy session; team member sessions point at the session that
     * created them (the coordinator chat or another member session).
     */
    private String parentSessionId;

    /**
     * chat = a user conversation; team_member = a team member's own session
     * (its runs are the member's runs, projected through the normal root path).
     */
    private String sessionKind;

    /** Display name of the agent owning this session (team member sessions). */
    private String agentName;

    /** Team role (coordinator/researcher/...) for agent sessions. */
    private String agentRole;

    /** Owning team id for team member sessions. */
    private String teamId;

    /** Owning team member id for team member sessions. */
    private String teamMemberId;

    private Long tenantId;

    private Long userId;

    /** Conversation title. */
    private String title;

    /** JSON ChatTargetPage the agent edits off-screen (client-owned UI meta). */
    private String targetPageJson;

    /** JSON ChatTargetPage this session belongs to (client-owned UI meta). */
    private String boundPageJson;

    /**
     * Client-owned conversation group id ({@code agent_session_group.group_id}).
     * NULL means ungrouped; the id is not a foreign key — deleting a group
     * clears it through {@code AgentChatSessionMapper#clearGroupId}.
     */
    private String groupId;

    /**
     * Epoch millis when the user archived this conversation; NULL means active.
     * Client-owned UI metadata (like {@link #groupId}): archiving hides the
     * chat from the list without deleting the transcript, and is deliberately
     * not reflected in {@link #updateTime} (that column orders the recency
     * list; putting a chat away must not promote it when restored).
     */
    private Long archivedAt;

    /** JSON array of projected UI messages (engine-written display read model). */
    private String messagesJson;

    /** Canonical ChatMessage[] — engine-owned context history (source of truth). */
    private String modelMessagesJson;

    /** Cached length of {@link #messagesJson}. */
    private Integer messageCount;

    /** Projection schema version. */
    private Integer schemaVersion;

    /** Run whose terminal checkpoint produced this projection. */
    private String sourceRunId;

    /** Run event seq reflected by this projection. */
    private Long asOfSeq;

    /** Optimistic-lock version, bumped by every transcript write (CAS). */
    private Long version;

    private Long createTime;

    private Long updateTime;
}

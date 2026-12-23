package com.knowledge.agent.core.mapper;

import com.baomidou.mybatisplus.annotation.InterceptorIgnore;
import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import com.knowledge.agent.core.entity.AgentChatSessionEntity;
import org.apache.ibatis.annotations.Delete;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;
import org.apache.ibatis.annotations.Update;

import java.util.List;

/**
 * Owner-scoped SQL access for {@code agent_chat_session}.
 *
 * <p>The list query deliberately omits the (potentially large)
 * {@code messages_json} so the session index stays cheap; the detail query
 * selects it.
 */
@InterceptorIgnore(tenantLine = "true")
public interface AgentChatSessionMapper extends BaseMapper<AgentChatSessionEntity> {

    @Select("SELECT id, session_id, parent_session_id, session_kind, agent_name, agent_role, "
            + "team_id, team_member_id, tenant_id, user_id, title, target_page_json, "
            + "bound_page_json, group_id, archived_at, message_count, schema_version, "
            + "source_run_id, as_of_seq, create_time, update_time "
            + "FROM agent_chat_session "
            + "WHERE tenant_id = #{tenantId} AND user_id = #{userId} "
            // Active sessions first: the index is limit-bounded, and a long
            // archive must not push recent conversations out of it.
            + "ORDER BY (archived_at IS NOT NULL) ASC, update_time DESC, session_id ASC LIMIT #{limit}")
    List<AgentChatSessionEntity> selectOwnedIndex(@Param("tenantId") Long tenantId,
                                                   @Param("userId") Long userId,
                                                   @Param("limit") int limit);

    /**
     * One page of the session index. The client loads consecutive pages instead
     * of stopping at the first 200 rows: older active chats and every archived
     * chat used to be unreachable once the active set filled the cap.
     */
    @Select("SELECT id, session_id, parent_session_id, session_kind, agent_name, agent_role, "
            + "team_id, team_member_id, tenant_id, user_id, title, target_page_json, "
            + "bound_page_json, group_id, archived_at, message_count, schema_version, "
            + "source_run_id, as_of_seq, create_time, update_time "
            + "FROM agent_chat_session "
            + "WHERE tenant_id = #{tenantId} AND user_id = #{userId} "
            + "ORDER BY (archived_at IS NOT NULL) ASC, update_time DESC, session_id ASC "
            + "LIMIT #{limit} OFFSET #{offset}")
    List<AgentChatSessionEntity> selectOwnedIndexPage(@Param("tenantId") Long tenantId,
                                                      @Param("userId") Long userId,
                                                      @Param("limit") int limit,
                                                      @Param("offset") int offset);

    @Select("SELECT * FROM agent_chat_session "
            + "WHERE tenant_id = #{tenantId} AND user_id = #{userId} AND session_id = #{sessionId}")
    AgentChatSessionEntity selectOwned(@Param("tenantId") Long tenantId,
                                       @Param("userId") Long userId,
                                       @Param("sessionId") String sessionId);

    /**
     * Insert a session row, or update only its UI metadata (title / @-page
     * bindings / update_time). Existing projected messages are preserved.
     */
    @Insert("INSERT INTO agent_chat_session (session_id, tenant_id, user_id, title, target_page_json, "
            + "bound_page_json, group_id, archived_at, messages_json, message_count, schema_version, "
            + "source_run_id, as_of_seq, create_time, update_time) "
            + "VALUES (#{sessionId}, #{tenantId}, #{userId}, #{title}, #{targetPageJson}, #{boundPageJson}, "
            + "#{groupId}, #{archivedAt}, #{messagesJson}, #{messageCount}, 1, #{sourceRunId}, 0, "
            + "#{createTime}, #{updateTime}) "
            + "ON DUPLICATE KEY UPDATE "
            + "title = VALUES(title), "
            + "target_page_json = VALUES(target_page_json), "
            + "bound_page_json = VALUES(bound_page_json), "
            + "group_id = VALUES(group_id), "
            // NULL restores: the client always sends the current archive state
            // (same contract as group_id), so VALUES() is the intended value.
            + "archived_at = VALUES(archived_at), "
            + "update_time = VALUES(update_time)")
    void upsertMeta(AgentChatSessionEntity entity);

    /**
     * Team/agent-owned metadata write: create the member session row, or fill
     * in identity + parent on an existing one. Client-owned fields (title once
     * set, page bindings, group, archive) are preserved, and update_time is
     * deliberately untouched so opening/reconciling a member never reorders
     * the conversation list.
     */
    @Insert("INSERT INTO agent_chat_session (session_id, tenant_id, user_id, title, "
            + "parent_session_id, session_kind, agent_name, agent_role, team_id, team_member_id, "
            + "message_count, schema_version, create_time, update_time) "
            + "VALUES (#{sessionId}, #{tenantId}, #{userId}, #{title}, #{parentSessionId}, "
            + "#{sessionKind}, #{agentName}, #{agentRole}, #{teamId}, #{teamMemberId}, 0, 1, "
            + "#{createTime}, #{updateTime}) "
            + "ON DUPLICATE KEY UPDATE "
            + "title = IF(CHAR_LENGTH(COALESCE(title, '')) = 0, VALUES(title), title), "
            // Keep an existing parent (creation hierarchy is stable); fill it only
            // when a legacy/empty row has none.
            + "parent_session_id = COALESCE(parent_session_id, VALUES(parent_session_id)), "
            + "session_kind = VALUES(session_kind), "
            + "agent_name = COALESCE(agent_name, VALUES(agent_name)), "
            + "agent_role = COALESCE(agent_role, VALUES(agent_role)), "
            + "team_id = COALESCE(team_id, VALUES(team_id)), "
            + "team_member_id = COALESCE(team_member_id, VALUES(team_member_id))")
    void upsertAgentMeta(AgentChatSessionEntity entity);

    /**
     * Move a session under a new parent (team_spawn of an already-existing
     * member). Does not touch update_time: navigation moves must not reorder
     * the recency list.
     */
    @Update("UPDATE agent_chat_session SET parent_session_id = #{parentSessionId} "
            + "WHERE tenant_id = #{tenantId} AND user_id = #{userId} AND session_id = #{sessionId}")
    int updateParentSession(@Param("tenantId") Long tenantId,
                            @Param("userId") Long userId,
                            @Param("sessionId") String sessionId,
                            @Param("parentSessionId") String parentSessionId);

    /**
     * Engine write path: replace the projected transcript (+ its provenance)
     * while preserving the client-owned UI metadata. Inserts the row when the
     * engine produces a session before the client ever opened it.
     */
    @Insert("INSERT INTO agent_chat_session (session_id, tenant_id, user_id, title, target_page_json, "
            + "bound_page_json, messages_json, model_messages_json, message_count, schema_version, "
            + "source_run_id, as_of_seq, create_time, update_time) "
            + "VALUES (#{sessionId}, #{tenantId}, #{userId}, #{title}, #{targetPageJson}, #{boundPageJson}, "
            + "#{messagesJson}, #{modelMessagesJson}, #{messageCount}, #{schemaVersion}, #{sourceRunId}, "
            + "#{asOfSeq}, #{createTime}, #{updateTime}) "
            + "ON DUPLICATE KEY UPDATE "
            + "messages_json = VALUES(messages_json), "
            + "model_messages_json = VALUES(model_messages_json), "
            + "message_count = VALUES(message_count), "
            + "schema_version = VALUES(schema_version), "
            + "source_run_id = VALUES(source_run_id), "
            + "as_of_seq = VALUES(as_of_seq), "
            + "version = version + 1, "
            + "update_time = VALUES(update_time)")
    void upsertTranscript(AgentChatSessionEntity entity);

    /**
     * Compare-and-swap update of the projected transcript. Matches only while
     * the row is still at the version the caller read; returns 0 when the row is
     * absent or another writer moved the version (the caller must reload).
     */
    @Update("UPDATE agent_chat_session SET messages_json = #{messagesJson}, "
            + "model_messages_json = #{modelMessagesJson}, message_count = #{messageCount}, "
            + "schema_version = #{schemaVersion}, source_run_id = #{sourceRunId}, as_of_seq = #{asOfSeq}, "
            + "update_time = #{updateTime}, version = version + 1 "
            + "WHERE tenant_id = #{tenantId} AND user_id = #{userId} AND session_id = #{sessionId} "
            + "AND version = #{version}")
    int updateTranscriptIfVersion(AgentChatSessionEntity entity);

    /**
     * Initial CAS insert: succeeds only when no row exists yet. The no-op
     * duplicate branch reports 0 affected rows, which the store treats as a
     * conflict (another writer created the row first).
     */
    @Insert("INSERT INTO agent_chat_session (session_id, tenant_id, user_id, title, target_page_json, "
            + "bound_page_json, messages_json, model_messages_json, message_count, schema_version, "
            + "source_run_id, as_of_seq, version, create_time, update_time) "
            + "VALUES (#{sessionId}, #{tenantId}, #{userId}, #{title}, #{targetPageJson}, #{boundPageJson}, "
            + "#{messagesJson}, #{modelMessagesJson}, #{messageCount}, #{schemaVersion}, "
            + "#{sourceRunId}, #{asOfSeq}, #{version}, #{createTime}, #{updateTime}) "
            + "ON DUPLICATE KEY UPDATE id = id")
    int insertTranscriptIfAbsent(AgentChatSessionEntity entity);

    /** Explicit user "clear chat": reset the projected transcript. */
    @Update("UPDATE agent_chat_session SET messages_json = '[]', model_messages_json = NULL, "
            + "message_count = 0, source_run_id = NULL, as_of_seq = 0, "
            + "version = version + 1, update_time = #{updateTime} "
            + "WHERE tenant_id = #{tenantId} AND user_id = #{userId} AND session_id = #{sessionId}")
    int clearTranscript(@Param("tenantId") Long tenantId,
                        @Param("userId") Long userId,
                        @Param("sessionId") String sessionId,
                        @Param("updateTime") long updateTime);

    /**
     * Ungroup every session of a deleted group. Deliberately does not touch
     * {@code update_time}: that column orders the session list, and removing a
     * folder must not reshuffle the user's conversations.
     */
    @Update("UPDATE agent_chat_session SET group_id = NULL "
            + "WHERE tenant_id = #{tenantId} AND user_id = #{userId} AND group_id = #{groupId}")
    int clearGroupId(@Param("tenantId") Long tenantId,
                     @Param("userId") Long userId,
                     @Param("groupId") String groupId);

    @Delete("DELETE FROM agent_chat_session "
            + "WHERE tenant_id = #{tenantId} AND user_id = #{userId} AND session_id = #{sessionId}")
    int deleteOwned(@Param("tenantId") Long tenantId,
                    @Param("userId") Long userId,
                    @Param("sessionId") String sessionId);

    /**
     * One-time backfill work queue: sessions that predate the cross-session task
     * index ({@code tasks_indexed = 0}) and still have a projected transcript to
     * mine. Only the columns the backfill needs are selected.
     */
    @Select("SELECT id, tenant_id, user_id, session_id, messages_json "
            + "FROM agent_chat_session "
            + "WHERE tasks_indexed = 0 AND messages_json IS NOT NULL AND messages_json <> '[]' "
            + "ORDER BY update_time DESC LIMIT #{limit}")
    List<AgentChatSessionEntity> selectTasksBackfillCandidates(@Param("limit") int limit);

    /**
     * Mark one backfilled session as done. Deliberately does not touch
     * {@code update_time}: that column drives the session-list ordering, and a
     * migration/backfill must never reorder the user's conversation list.
     */
    @Update("UPDATE agent_chat_session SET tasks_indexed = 1 WHERE id = #{id}")
    int markTasksIndexed(@Param("id") Long id);
}

package com.knowledge.agent.core.mapper;

import com.baomidou.mybatisplus.annotation.InterceptorIgnore;
import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import com.knowledge.agent.core.entity.AgentRunEntity;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;
import org.apache.ibatis.annotations.Update;

import java.util.List;

/**
 * MyBatis-Plus mapper for {@link AgentRunEntity}. Bypasses the tenant-line
 * interceptor (runs are already tenant-scoped in the service layer) and
 * upserts atomically by {@code run_id}.
 */
@InterceptorIgnore(tenantLine = "true")
public interface AgentRunMapper extends BaseMapper<AgentRunEntity> {

    @Insert("INSERT INTO agent_run " +
            "(run_id, conversation_id, parent_run_id, client_request_id, user_id, tenant_id, model, mode, space_id, page_id, status, " +
            "finish_reason, suspend_reason, error_code, error_message, last_seq, prompt_tokens, " +
            "completion_tokens, cached_prompt_tokens, create_time, update_time, history_insert_index, history_anchor) " +
            "VALUES (#{runId}, #{conversationId}, #{parentRunId}, #{clientRequestId,jdbcType=VARCHAR}, #{userId}, #{tenantId}, #{model}, #{mode}, #{spaceId}, #{pageId}, #{status}, " +
            "#{finishReason}, #{suspendReason}, #{errorCode}, #{errorMessage}, #{lastSeq}, #{promptTokens}, " +
            "#{completionTokens}, #{cachedPromptTokens}, #{createTime}, #{updateTime}, #{historyInsertIndex}, #{historyAnchor}) " +
            "ON DUPLICATE KEY UPDATE " +
            "conversation_id = VALUES(conversation_id), " +
            "parent_run_id = VALUES(parent_run_id), " +
            "client_request_id = COALESCE(client_request_id, VALUES(client_request_id)), " +
            "space_id = VALUES(space_id), " +
            "page_id = VALUES(page_id), " +
            // `persist` is a cold mirror used by create and background analyzers,
            // never by the client's lifecycle writers. A stale analyzer copy must
            // not roll status/last_seq back (the event append CAS would then
            // reject a host that is ahead); only monotonic counters move here.
            "last_seq = GREATEST(COALESCE(last_seq, 0), VALUES(last_seq)), " +
            "prompt_tokens = GREATEST(COALESCE(prompt_tokens, 0), VALUES(prompt_tokens)), " +
            "completion_tokens = GREATEST(COALESCE(completion_tokens, 0), VALUES(completion_tokens)), " +
            "cached_prompt_tokens = GREATEST(COALESCE(cached_prompt_tokens, 0), VALUES(cached_prompt_tokens)), " +
            "history_insert_index = COALESCE(history_insert_index, VALUES(history_insert_index)), " +
            "history_anchor = COALESCE(history_anchor, VALUES(history_anchor)), " +
            "update_time = GREATEST(COALESCE(update_time, 0), VALUES(update_time))")
    void upsertByRunId(AgentRunEntity entity);

    @Select("SELECT * FROM agent_run WHERE run_id = #{runId}")
    AgentRunEntity selectByRunId(@Param("runId") String runId);

    /** Serialize delegate fan-out checks on the parent run row. */
    @Select("SELECT * FROM agent_run WHERE run_id = #{runId} FOR UPDATE")
    AgentRunEntity selectByRunIdForUpdate(@Param("runId") String runId);

    /** Active (non-terminal) run count for a tenant — concurrency quota signal. */
    @Select("SELECT COUNT(*) FROM agent_run WHERE tenant_id = #{tenantId} " +
            "AND status IN ('QUEUED','RUNNING','SUSPENDED','WAITING_TOOLS')")
    long countActiveByTenant(@Param("tenantId") Long tenantId);

    /** 某用户当日 token 累计（输入 + 输出）——管理端用量。 */
    @Select("SELECT COALESCE(SUM(prompt_tokens + completion_tokens), 0) FROM agent_run " +
            "WHERE user_id = #{userId} AND create_time >= #{startMs}")
    long sumDailyTokensByUser(@Param("userId") Long userId, @Param("startMs") long startMs);

    /** 某用户当日根 run 数（子 agent 不重复计）——每日次数额度。 */
    @Select("SELECT COUNT(*) FROM agent_run WHERE user_id = #{userId} " +
            "AND parent_run_id IS NULL AND create_time >= #{startMs}")
    long countDailyRootRunsByUser(@Param("userId") Long userId, @Param("startMs") long startMs);

    /** 某用户区间内按模型的 token 汇总——积分折算用。 */
    @Select("SELECT model AS model, COALESCE(SUM(prompt_tokens), 0) AS promptTokens, " +
            "COALESCE(SUM(cached_prompt_tokens), 0) AS cachedPromptTokens, " +
            "COALESCE(SUM(completion_tokens), 0) AS completionTokens FROM agent_run " +
            "WHERE user_id = #{userId} AND parent_run_id IS NULL AND create_time >= #{startMs} " +
            "GROUP BY model")
    java.util.List<java.util.Map<String, Object>> selectTokenRowsByUser(
            @Param("userId") Long userId, @Param("startMs") long startMs);

    /**
     * 旧 server-hosted 根 run 的 token 汇总——与 {@code agent_llm_call} 一起算积分。
     *
     * <p>只统计 {@code host = 'server' OR host IS NULL} 的根 run：client-hosted
     * run 的 token 已经逐次记入 {@code agent_llm_call}，若这里再算一遍会双计。
     * 保留 {@link #selectTokenRowsByUser} 不动（管理端仍在用）。
     */
    @Select("SELECT model AS model, COALESCE(SUM(prompt_tokens), 0) AS promptTokens, " +
            "COALESCE(SUM(cached_prompt_tokens), 0) AS cachedPromptTokens, " +
            "COALESCE(SUM(completion_tokens), 0) AS completionTokens FROM agent_run " +
            "WHERE user_id = #{userId} AND parent_run_id IS NULL AND create_time >= #{startMs} " +
            "AND (host = 'server' OR host IS NULL) " +
            "GROUP BY model")
    java.util.List<java.util.Map<String, Object>> selectLegacyTokenRowsByUser(
            @Param("userId") Long userId, @Param("startMs") long startMs);

    /** 某用户当前活跃 run 数——权益并发信号。 */
    @Select("SELECT COUNT(*) FROM agent_run WHERE user_id = #{userId} " +
            "AND status IN ('RUNNING','QUEUED','WAITING_TOOLS','SUSPENDED')")
    long countActiveByUser(@Param("userId") Long userId);

    /** Active runs in one conversation, oldest first (single-active auto-cancel). */
    @Select("SELECT * FROM agent_run WHERE conversation_id = #{conversationId} " +
            "AND user_id = #{userId} AND tenant_id = #{tenantId} " +
            "AND status IN ('QUEUED','RUNNING','WAITING_TOOLS','SUSPENDED') " +
            "ORDER BY create_time ASC LIMIT #{limit}")
    List<AgentRunEntity> selectActiveByConversation(
            @Param("conversationId") String conversationId,
            @Param("userId") Long userId,
            @Param("tenantId") Long tenantId,
            @Param("limit") int limit);

    /** Active runs across all conversations for one owner (boot discovery). */
    @Select("SELECT * FROM agent_run WHERE user_id = #{userId} AND tenant_id = #{tenantId} "
            + "AND status IN ('QUEUED','RUNNING','WAITING_TOOLS','SUSPENDED') "
            + "ORDER BY update_time DESC LIMIT #{limit}")
    List<AgentRunEntity> selectActiveByOwner(@Param("userId") Long userId,
                                             @Param("tenantId") Long tenantId,
                                             @Param("limit") int limit);

    /** Child runs of a parent run (sub-agent delegation tree). */
    @Select("SELECT * FROM agent_run WHERE parent_run_id = #{parentRunId} ORDER BY create_time ASC")
    List<AgentRunEntity> selectByParentRunId(@Param("parentRunId") String parentRunId);

    /** Direct children still occupying slots under a parent. */
    @Select("SELECT COUNT(*) FROM agent_run WHERE parent_run_id = #{parentRunId} " +
            "AND status IN ('QUEUED','RUNNING','SUSPENDED','WAITING_TOOLS')")
    long countActiveByParentRunId(@Param("parentRunId") String parentRunId);

    // ---- admin usage analytics (replaces agent_usage_record) ----

    /** Daily token trend from agent_run (epoch millis cutoff). */
    @Select("SELECT FROM_UNIXTIME(create_time / 1000, '%Y-%m-%d') AS date, " +
            "SUM(prompt_tokens) AS promptTokens, SUM(completion_tokens) AS completionTokens, " +
            "SUM(prompt_tokens + completion_tokens) AS totalTokens, " +
            "SUM(CASE WHEN parent_run_id IS NULL THEN 1 ELSE 0 END) AS sessions " +
            "FROM agent_run WHERE create_time >= #{startMs} " +
            "AND (#{tenantId} IS NULL OR tenant_id = #{tenantId}) " +
            "GROUP BY FROM_UNIXTIME(create_time / 1000, '%Y-%m-%d') ORDER BY date")
    List<com.knowledge.agent.core.web.vo.UsageStatsVO.DailyTokens> selectDailyTokens(
            @Param("startMs") long startMs, @Param("tenantId") Long tenantId);

    /** Top users by token consumption (name resolved from knowledge_user). */
    @Select("SELECT r.user_id AS userId, MAX(u.user_name) AS userName, " +
            "SUM(CASE WHEN r.parent_run_id IS NULL THEN 1 ELSE 0 END) AS sessions, " +
            "SUM(r.prompt_tokens) AS promptTokens, SUM(r.completion_tokens) AS completionTokens, " +
            "SUM(r.prompt_tokens + r.completion_tokens) AS totalTokens " +
            "FROM agent_run r LEFT JOIN knowledge_user u ON u.id = r.user_id " +
            "WHERE r.create_time >= #{startMs} AND r.user_id IS NOT NULL " +
            "AND (#{tenantId} IS NULL OR r.tenant_id = #{tenantId}) " +
            "GROUP BY r.user_id ORDER BY totalTokens DESC LIMIT #{limit}")
    List<com.knowledge.agent.core.web.vo.UsageStatsVO.ByUser> selectUsageByUser(@Param("startMs") long startMs,
                                                                              @Param("limit") int limit,
                                                                              @Param("tenantId") Long tenantId);

    /** Usage grouped by model with estimated cost from agent_model_price. */
    // Cache-aware cost: cached prompt tokens are billed at the cache unit
    // price (falling back to the full prompt price when unset); sessions count
    // only root runs so delegated children do not inflate the number.
    @Select("SELECT r.model AS modelName, " +
            "SUM(CASE WHEN r.parent_run_id IS NULL THEN 1 ELSE 0 END) AS sessions, " +
            "SUM(r.prompt_tokens) AS promptTokens, SUM(r.completion_tokens) AS completionTokens, " +
            "SUM(r.prompt_tokens + r.completion_tokens) AS totalTokens, " +
            "ROUND(SUM(GREATEST(r.prompt_tokens - r.cached_prompt_tokens, 0)) / 1000 * IFNULL(p.prompt_price, 0) " +
            "  + SUM(r.cached_prompt_tokens) / 1000 * IFNULL(p.cache_prompt_price, IFNULL(p.prompt_price, 0)) " +
            "  + SUM(r.completion_tokens) / 1000 * IFNULL(p.completion_price, 0), 4) AS cost, " +
            "IFNULL(p.currency, 'CNY') AS currency " +
            "FROM agent_run r LEFT JOIN agent_model_price p ON p.model_name = r.model " +
            "WHERE r.create_time >= #{startMs} " +
            "AND (#{tenantId} IS NULL OR r.tenant_id = #{tenantId}) " +
            "GROUP BY r.model, p.prompt_price, p.cache_prompt_price, p.completion_price, p.currency " +
            "ORDER BY totalTokens DESC")
    List<com.knowledge.agent.core.web.vo.UsageStatsVO.ByModel> selectUsageByModel(
            @Param("startMs") long startMs, @Param("tenantId") Long tenantId);

    // ---- client-hosted state API (V52) ----

    /**
     * Client-numbered event append: one conditional update arbitrates
     * continuity ({@code last_seq = baseSeq}), liveness (the fenced lease row
     * must exist, belong to this host and not be expired) and terminal
     * absorption (no event after a terminal one) in a single statement.
     *
     * <p>Zero affected rows is the answer to "who wins", not an error: the
     * caller distinguishes terminal / lease-lost / seq-conflict by re-reading
     * afterwards. The subquery reads {@code agent_host_lease}, so MySQL does not
     * complain about updating {@code agent_run} inside its own subquery.
     *
     * @return 1 when the range {@code (baseSeq, lastSeq]} was granted
     */
    @org.apache.ibatis.annotations.Update("UPDATE agent_run SET last_seq = #{lastSeq}, update_time = #{now} " +
            "WHERE run_id = #{runId} AND last_seq = #{baseSeq} " +
            "AND status NOT IN ('COMPLETED','FAILED','CANCELLED') " +
            "AND EXISTS (SELECT 1 FROM agent_host_lease l " +
            "  WHERE l.resource_kind = 'run' AND l.resource_id = #{runId} " +
            "  AND l.host_id = #{hostId} AND l.fencing_token = #{fencingToken} " +
            "  AND l.expires_at > #{now})")
    int casLastSeq(@Param("runId") String runId,
                   @Param("baseSeq") long baseSeq,
                   @Param("lastSeq") long lastSeq,
                   @Param("hostId") String hostId,
                   @Param("fencingToken") long fencingToken,
                   @Param("now") long now);

    /** Record who executes a run. Written once at creation; no later update path. */
    @Update("UPDATE agent_run SET host = #{host}, update_time = #{now} WHERE run_id = #{runId}")
    int updateHost(@Param("runId") String runId, @Param("host") String host, @Param("now") long now);

    /** Keep the row's status aligned with non-terminal client events. */
    @Update("UPDATE agent_run SET status = #{status}, update_time = #{now} "
            + "WHERE run_id = #{runId} AND status NOT IN ('COMPLETED','FAILED','CANCELLED')")
    int updateStatusIfActive(@Param("runId") String runId, @Param("status") String status,
                             @Param("now") long now);

    /**
     * Absorb a terminal event into the run row. The {@code status NOT IN (...) }
     * guard makes a duplicate terminal batch a no-op instead of a second
     * terminal transition (invariant I3), and the optional usage columns keep
     * token accounting alive when the host owns execution.
     */
    @org.apache.ibatis.annotations.Update("<script>UPDATE agent_run SET status = #{status}, " +
            "finish_reason = #{finishReason,jdbcType=VARCHAR}, " +
            "error_code = #{errorCode,jdbcType=VARCHAR}, " +
            "error_message = #{errorMessage,jdbcType=VARCHAR}, " +
            "update_time = #{now}" +
            "<if test='promptTokens != null'>, prompt_tokens = #{promptTokens}</if>" +
            "<if test='completionTokens != null'>, completion_tokens = #{completionTokens}</if>" +
            "<if test='cachedPromptTokens != null'>, cached_prompt_tokens = #{cachedPromptTokens}</if>" +
            " WHERE run_id = #{runId} AND status NOT IN ('COMPLETED','FAILED','CANCELLED')</script>")
    int markTerminalIfActive(@Param("runId") String runId,
                             @Param("status") String status,
                             @Param("finishReason") String finishReason,
                             @Param("errorCode") String errorCode,
                             @Param("errorMessage") String errorMessage,
                             @Param("promptTokens") Long promptTokens,
                             @Param("completionTokens") Long completionTokens,
                             @Param("cachedPromptTokens") Long cachedPromptTokens,
                             @Param("now") long now);

    /**
     * Active rows not updated since the cutoff (stale executor sweep).
     *
     * <p>Client-hosted runs are excluded on purpose: they have no server loop and
     * never renew the legacy {@code RunLease}, so every sweep would otherwise
     * rebuild one and race the client's own execution. Their recovery path is
     * the lease + claim API, not reconcile.
     */
    @Select("SELECT * FROM agent_run WHERE status IN ('RUNNING','QUEUED','WAITING_TOOLS','SUSPENDED') " +
            "AND (host IS NULL OR host <> 'client') " +
            "AND update_time < #{cutoffMs} ORDER BY update_time ASC LIMIT #{limit}")
    List<AgentRunEntity> selectStaleActive(@Param("cutoffMs") long cutoffMs,
                                           @Param("limit") int limit);

    /** Idempotent create: one run per (user, clientRequestId). */
    @Select("SELECT * FROM agent_run WHERE user_id = #{userId} "
            + "AND client_request_id = #{clientRequestId} ORDER BY id ASC LIMIT 1")
    AgentRunEntity selectByClientRequestId(@Param("userId") Long userId,
                                           @Param("clientRequestId") String clientRequestId);

    /**
     * Client-hosted runs that were started but have not touched their row since
     * the cutoff. QUEUED is excluded: a run waiting for any client to come online
     * is not stale, it is intentionally pending. The reaper checks the lease
     * before acting, so a live-but-slow host is never failed by age alone.
     */
    @Select("SELECT r.* FROM agent_run r WHERE r.host = 'client' " +
            "AND r.status IN ('RUNNING','WAITING_TOOLS','SUSPENDED') " +
            "AND r.update_time < #{cutoffMs} " +
            // A live lease outranks age. Filtering it in SQL keeps
            // long-suspended / slow-tool runs that still heartbeat from
            // consuming the whole LIMIT batch and starving really-dead runs.
            "AND NOT EXISTS (SELECT 1 FROM agent_host_lease l " +
            "  WHERE l.resource_kind = 'run' AND l.resource_id = r.run_id " +
            "  AND l.expires_at > #{nowMs}) " +
            "ORDER BY r.update_time ASC LIMIT #{limit}")
    List<AgentRunEntity> selectStaleClientActive(@Param("cutoffMs") long cutoffMs,
                                                 @Param("nowMs") long nowMs,
                                                 @Param("limit") int limit);

    /**
     * Terminal client runs whose projection never completed (no
     * {@code agent_run_terminal} row). The finalize transaction inserts that row
     * before projecting, so its absence is the durable "still needs projection"
     * marker — including after a projector failure deleted the row for retry.
     */
    @Select("SELECT r.* FROM agent_run r "
            + "LEFT JOIN agent_run_terminal t ON t.run_id = r.run_id "
            + "WHERE r.host = 'client' "
            + "AND r.status IN ('COMPLETED','FAILED','CANCELLED') "
            + "AND (t.run_id IS NULL OR t.projected = 0) "
            + "AND r.update_time >= #{sinceMs} "
            + "AND r.update_time <= #{beforeMs} "
            + "AND (r.projection_next_attempt_at IS NULL OR r.projection_next_attempt_at <= #{nowMs}) "
            + "AND NOT EXISTS (SELECT 1 FROM agent_host_lease l "
            + "  WHERE l.resource_kind = 'run' AND l.resource_id = r.run_id "
            + "  AND l.expires_at > #{nowMs}) "
            + "ORDER BY r.update_time ASC LIMIT #{limit}")
    List<AgentRunEntity> selectTerminalUnprojected(@Param("sinceMs") long sinceMs,
                                                   @Param("beforeMs") long beforeMs,
                                                   @Param("nowMs") long nowMs,
                                                   @Param("limit") int limit);

    @Update("UPDATE agent_run SET projection_attempts = #{attempts}, " +
            "projection_next_attempt_at = #{nextAttemptAt}, " +
            "projection_last_error = #{lastError} WHERE run_id = #{runId}")
    int recordProjectionFailure(@Param("runId") String runId,
                                @Param("attempts") int attempts,
                                @Param("nextAttemptAt") long nextAttemptAt,
                                @Param("lastError") String lastError);

    @Update("UPDATE agent_run SET projection_attempts = 0, " +
            "projection_next_attempt_at = NULL, projection_last_error = NULL " +
            "WHERE run_id = #{runId}")
    int clearProjectionFailure(@Param("runId") String runId);
}

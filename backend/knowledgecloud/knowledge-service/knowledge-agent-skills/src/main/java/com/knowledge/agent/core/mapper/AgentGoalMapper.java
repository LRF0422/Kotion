package com.knowledge.agent.core.mapper;

import com.baomidou.mybatisplus.annotation.InterceptorIgnore;
import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import com.knowledge.agent.core.entity.AgentGoalEntity;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;
import org.apache.ibatis.annotations.Update;

import java.util.List;

/**
 * Owner-scoped SQL for {@code agent_goal}.
 *
 * <p>State transitions are conditional updates: two dispatcher instances (or a
 * dispatcher racing a manual cancel) must never both win the same goal. Every
 * public read filters by {@code (tenant_id, user_id)}; the dispatcher's
 * cross-owner scans are deliberately limited to status/due predicates.
 */
@InterceptorIgnore(tenantLine = "true")
public interface AgentGoalMapper extends BaseMapper<AgentGoalEntity> {

    @Select("SELECT * FROM agent_goal WHERE tenant_id = #{tenantId} "
            + "AND user_id = #{userId} AND goal_id = #{goalId}")
    AgentGoalEntity selectByOwner(@Param("tenantId") Long tenantId,
                                  @Param("userId") Long userId,
                                  @Param("goalId") String goalId);

    @Select("SELECT * FROM agent_goal WHERE tenant_id = #{tenantId} "
            + "AND user_id = #{userId} "
            + "AND (#{status,jdbcType=VARCHAR} IS NULL OR status = #{status,jdbcType=VARCHAR}) "
            + "ORDER BY update_time DESC LIMIT #{limit}")
    List<AgentGoalEntity> selectOwned(@Param("tenantId") Long tenantId,
                                      @Param("userId") Long userId,
                                      @Param("status") String status,
                                      @Param("limit") int limit);

    /** Active goals whose next_run_at is due — the dispatcher's work queue. */
    @Select("SELECT * FROM agent_goal WHERE status = 'active' AND paused = 0 "
            + "AND next_run_at IS NOT NULL AND next_run_at <= #{now} "
            + "ORDER BY next_run_at ASC LIMIT #{limit}")
    List<AgentGoalEntity> selectDue(@Param("now") long now, @Param("limit") int limit);

    @Select("SELECT * FROM agent_goal WHERE status = #{status} "
            + "ORDER BY update_time ASC LIMIT #{limit}")
    List<AgentGoalEntity> selectByStatus(@Param("status") String status, @Param("limit") int limit);

    /**
     * Event-driven subscriptions of one owner. Source/type use '' or '*' as a
     * wildcard; the payload subset filter is applied in Java (it is a JSON
     * document, not a column we can index usefully in P0).
     */
    @Select("SELECT * FROM agent_goal WHERE tenant_id = #{tenantId} AND user_id = #{userId} "
            + "AND schedule_kind = 'event' "
            + "AND status IN ('active','dispatching','running','settling') "
            + "AND (event_source IS NULL OR event_source = '' OR event_source = '*' "
            + "     OR event_source = #{source}) "
            + "AND (event_type IS NULL OR event_type = '' OR event_type = '*' "
            + "     OR event_type = #{type}) "
            + "ORDER BY update_time DESC LIMIT #{limit}")
    List<AgentGoalEntity> selectEventGoals(@Param("tenantId") Long tenantId,
                                           @Param("userId") Long userId,
                                           @Param("source") String source,
                                           @Param("type") String type,
                                           @Param("limit") int limit);

    @Insert("INSERT INTO agent_goal (goal_id, tenant_id, user_id, conversation_id, title, objective, "
            + "criteria_json, host, schedule_kind, schedule_expr, event_source, event_type, "
            + "event_filter_json, next_run_at, deadline_at, status, "
            + "paused, attempt, max_attempts, max_steps, model, last_run_id, last_error, "
            + "create_time, update_time) "
            + "VALUES (#{goalId}, #{tenantId}, #{userId}, #{conversationId}, #{title}, #{objective}, "
            + "#{criteriaJson,jdbcType=LONGVARCHAR}, #{host}, #{scheduleKind}, "
            + "#{scheduleExpr,jdbcType=VARCHAR}, #{eventSource,jdbcType=VARCHAR}, "
            + "#{eventType,jdbcType=VARCHAR}, #{eventFilterJson,jdbcType=LONGVARCHAR}, "
            + "#{nextRunAt,jdbcType=BIGINT}, "
            + "#{deadlineAt,jdbcType=BIGINT}, #{status}, #{paused}, #{attempt}, #{maxAttempts}, "
            + "#{maxSteps}, #{model,jdbcType=VARCHAR}, #{lastRunId,jdbcType=VARCHAR}, "
            + "#{lastError,jdbcType=LONGVARCHAR}, #{createTime}, #{updateTime})")
    int insertGoal(AgentGoalEntity entity);

    /** active → dispatching. Exactly one caller wins. */
    @Update("UPDATE agent_goal SET status = 'dispatching', update_time = #{now} "
            + "WHERE goal_id = #{goalId} AND status = 'active' AND paused = 0 "
            + "AND next_run_at IS NOT NULL AND next_run_at <= #{now}")
    int claimDue(@Param("goalId") String goalId, @Param("now") long now);

    /** active → dispatching for an event-triggered run (next_run_at is unused). */
    @Update("UPDATE agent_goal SET status = 'dispatching', update_time = #{now} "
            + "WHERE goal_id = #{goalId} AND status = 'active' AND paused = 0")
    int claimEventDispatch(@Param("goalId") String goalId, @Param("now") long now);

    /** dispatching → active after an event dispatch failed or was deferred. */
    @Update("UPDATE agent_goal SET status = 'active', next_run_at = NULL, "
            + "last_error = #{error,jdbcType=LONGVARCHAR}, update_time = #{now} "
            + "WHERE goal_id = #{goalId} AND status = 'dispatching'")
    int releaseEventDispatch(@Param("goalId") String goalId,
                             @Param("error") String error, @Param("now") long now);

    /** dispatching → running, after the run was created. */
    @Update("UPDATE agent_goal SET status = 'running', attempt = #{attempt}, "
            + "last_run_id = #{runId}, last_error = NULL, update_time = #{now} "
            + "WHERE goal_id = #{goalId} AND status = 'dispatching'")
    int markRunning(@Param("goalId") String goalId, @Param("runId") String runId,
                    @Param("attempt") int attempt, @Param("now") long now);

    /** dispatching → active, when the run could not be created (counts as an attempt). */
    @Update("UPDATE agent_goal SET status = 'active', next_run_at = #{nextRunAt}, attempt = #{attempt}, "
            + "last_error = #{error,jdbcType=LONGVARCHAR}, update_time = #{now} "
            + "WHERE goal_id = #{goalId} AND status = 'dispatching'")
    int releaseDispatch(@Param("goalId") String goalId, @Param("nextRunAt") Long nextRunAt,
                        @Param("attempt") int attempt, @Param("error") String error,
                        @Param("now") long now);

    /** dispatching → blocked, when creating the run failed and attempts are exhausted. */
    @Update("UPDATE agent_goal SET status = 'blocked', attempt = #{attempt}, "
            + "last_error = #{error,jdbcType=LONGVARCHAR}, update_time = #{now} "
            + "WHERE goal_id = #{goalId} AND status = 'dispatching'")
    int blockDispatch(@Param("goalId") String goalId, @Param("attempt") int attempt,
                      @Param("error") String error, @Param("now") long now);

    /** settling → running, when the claimed run turned out to be non-terminal. */
    @Update("UPDATE agent_goal SET status = 'running', update_time = #{now} "
            + "WHERE goal_id = #{goalId} AND status = 'settling'")
    int releaseSettle(@Param("goalId") String goalId, @Param("now") long now);

    /** running → settling. Exactly one evaluator wins. */
    @Update("UPDATE agent_goal SET status = 'settling', update_time = #{now} "
            + "WHERE goal_id = #{goalId} AND status = 'running'")
    int claimSettle(@Param("goalId") String goalId, @Param("now") long now);

    /** settling → next state (active/blocked/done/failed). */
    @Update("UPDATE agent_goal SET status = #{status}, next_run_at = #{nextRunAt,jdbcType=BIGINT}, "
            + "attempt = #{attempt}, last_error = #{lastError,jdbcType=LONGVARCHAR}, "
            + "update_time = #{now} WHERE goal_id = #{goalId} AND status = 'settling'")
    int settle(@Param("goalId") String goalId, @Param("status") String status,
               @Param("nextRunAt") Long nextRunAt, @Param("attempt") int attempt,
               @Param("lastError") String lastError, @Param("now") long now);

    /** Pause/resume keeps the status; terminal goals are not resurrected. */
    @Update("UPDATE agent_goal SET paused = #{paused}, update_time = #{now} "
            + "WHERE tenant_id = #{tenantId} AND user_id = #{userId} AND goal_id = #{goalId} "
            + "AND status NOT IN ('done','failed','cancelled')")
    int setPaused(@Param("tenantId") Long tenantId, @Param("userId") Long userId,
                  @Param("goalId") String goalId, @Param("paused") int paused,
                  @Param("now") long now);

    /** Manual run-now / retry: move the goal back into the due queue. */
    @Update("UPDATE agent_goal SET status = 'active', paused = 0, next_run_at = #{now}, "
            + "attempt = #{attempt}, last_error = NULL, update_time = #{now} "
            + "WHERE tenant_id = #{tenantId} AND user_id = #{userId} AND goal_id = #{goalId} "
            + "AND status IN ('active','blocked','failed')")
    int requeue(@Param("tenantId") Long tenantId, @Param("userId") Long userId,
                @Param("goalId") String goalId, @Param("attempt") int attempt,
                @Param("now") long now);

    /** Cancel is owner-scoped and terminal. */
    @Update("UPDATE agent_goal SET status = 'cancelled', paused = 0, next_run_at = NULL, "
            + "update_time = #{now} WHERE tenant_id = #{tenantId} AND user_id = #{userId} "
            + "AND goal_id = #{goalId} AND status NOT IN ('done')")
    int cancel(@Param("tenantId") Long tenantId, @Param("userId") Long userId,
               @Param("goalId") String goalId, @Param("now") long now);

    @Update("UPDATE agent_goal SET status = 'active', next_run_at = #{now}, update_time = #{now} "
            + "WHERE status = 'dispatching' AND update_time < #{cutoff}")
    int recoverStaleDispatch(@Param("cutoff") long cutoff, @Param("now") long now);

    @Update("UPDATE agent_goal SET status = 'running', update_time = #{now} "
            + "WHERE status = 'settling' AND update_time < #{cutoff}")
    int recoverStaleSettle(@Param("cutoff") long cutoff, @Param("now") long now);

    @Select("SELECT COUNT(*) FROM agent_goal WHERE tenant_id = #{tenantId} AND user_id = #{userId} "
            + "AND status NOT IN ('done','failed','cancelled')")
    int countActiveByOwner(@Param("tenantId") Long tenantId, @Param("userId") Long userId);
}
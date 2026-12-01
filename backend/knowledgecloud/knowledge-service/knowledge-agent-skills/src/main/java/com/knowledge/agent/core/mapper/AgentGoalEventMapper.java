package com.knowledge.agent.core.mapper;

import com.baomidou.mybatisplus.annotation.InterceptorIgnore;
import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import com.knowledge.agent.core.entity.AgentGoalEventEntity;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;
import org.apache.ibatis.annotations.Update;

import java.util.List;

/**
 * SQL for the goal event inbox.
 *
 * <p>The insert is an upsert: the same dedupe key coalesces into the existing
 * pending row (latest payload wins), but never revives an event that is already
 * running/done/failed — that would execute the same work twice.
 */
@InterceptorIgnore(tenantLine = "true")
public interface AgentGoalEventMapper extends BaseMapper<AgentGoalEventEntity> {

    @Insert("INSERT INTO agent_goal_event (event_id, goal_id, tenant_id, user_id, source, type, "
            + "event_key, dedupe_key, payload_json, status, attempt, next_attempt_at, run_id, error, "
            + "received_at, updated_at) "
            + "VALUES (#{eventId}, #{goalId}, #{tenantId}, #{userId}, #{source}, #{type}, "
            + "#{eventKey,jdbcType=VARCHAR}, #{dedupeKey}, #{payloadJson,jdbcType=LONGVARCHAR}, "
            + "#{status}, #{attempt}, #{nextAttemptAt}, #{runId,jdbcType=VARCHAR}, "
            + "#{error,jdbcType=LONGVARCHAR}, #{receivedAt}, #{updatedAt}) "
            + "ON DUPLICATE KEY UPDATE "
            + "payload_json = IF(status IN ('pending','retry'), VALUES(payload_json), payload_json), "
            + "event_key = IF(status IN ('pending','retry'), VALUES(event_key), event_key), "
            + "source = IF(status IN ('pending','retry'), VALUES(source), source), "
            + "type = IF(status IN ('pending','retry'), VALUES(type), type), "
            + "next_attempt_at = IF(status IN ('pending','retry'), "
            + "  LEAST(next_attempt_at, VALUES(next_attempt_at)), next_attempt_at), "
            + "received_at = IF(status IN ('pending','retry'), VALUES(received_at), received_at), "
            + "updated_at = VALUES(updated_at)")
    int upsert(AgentGoalEventEntity entity);

    @Select("SELECT * FROM agent_goal_event WHERE event_id = #{eventId}")
    AgentGoalEventEntity selectByEventId(@Param("eventId") String eventId);

    @Select("SELECT * FROM agent_goal_event WHERE run_id = #{runId} LIMIT 1")
    AgentGoalEventEntity selectByRunId(@Param("runId") String runId);

    @Select("SELECT * FROM agent_goal_event WHERE goal_id = #{goalId} "
            + "ORDER BY id DESC LIMIT #{limit}")
    List<AgentGoalEventEntity> selectByGoal(@Param("goalId") String goalId, @Param("limit") int limit);

    @Select("SELECT COUNT(*) FROM agent_goal_event WHERE goal_id = #{goalId} "
            + "AND status IN ('pending','retry')")
    int countPendingByGoal(@Param("goalId") String goalId);

    /** Due inbox rows — the event dispatcher's work queue. */
    @Select("SELECT * FROM agent_goal_event WHERE status IN ('pending','retry') "
            + "AND next_attempt_at <= #{now} ORDER BY next_attempt_at ASC, id ASC LIMIT #{limit}")
    List<AgentGoalEventEntity> selectDue(@Param("now") long now, @Param("limit") int limit);

    @Update("UPDATE agent_goal_event SET status = 'dispatching', updated_at = #{now} "
            + "WHERE event_id = #{eventId} AND status IN ('pending','retry') "
            + "AND next_attempt_at <= #{now}")
    int claim(@Param("eventId") String eventId, @Param("now") long now);

    /** dispatching → retry, when no run could be created (or the goal was busy). */
    @Update("UPDATE agent_goal_event SET status = 'retry', next_attempt_at = #{nextAttemptAt}, "
            + "error = #{error,jdbcType=LONGVARCHAR}, updated_at = #{now} "
            + "WHERE event_id = #{eventId} AND status = 'dispatching'")
    int release(@Param("eventId") String eventId, @Param("nextAttemptAt") long nextAttemptAt,
                @Param("error") String error, @Param("now") long now);

    @Update("UPDATE agent_goal_event SET status = 'running', run_id = #{runId}, "
            + "updated_at = #{now} WHERE event_id = #{eventId} AND status = 'dispatching'")
    int markRunning(@Param("eventId") String eventId, @Param("runId") String runId,
                    @Param("now") long now);

    /** Terminal (or retry) outcome of one event; attempt points at the NEXT try. */
    @Update("UPDATE agent_goal_event SET status = #{status}, attempt = #{attempt}, "
            + "next_attempt_at = #{nextAttemptAt}, run_id = #{runId,jdbcType=VARCHAR}, "
            + "error = #{error,jdbcType=LONGVARCHAR}, updated_at = #{now} "
            + "WHERE event_id = #{eventId}")
    int finish(@Param("eventId") String eventId, @Param("status") String status,
               @Param("attempt") int attempt, @Param("nextAttemptAt") long nextAttemptAt,
               @Param("runId") String runId, @Param("error") String error,
               @Param("now") long now);

    /** Cancel/pause cleanup: pending events of a goal are dropped, not executed. */
    @Update("UPDATE agent_goal_event SET status = 'ignored', updated_at = #{now} "
            + "WHERE goal_id = #{goalId} "
            + "AND status IN ('pending','retry','dispatching','running')")
    int ignorePending(@Param("goalId") String goalId, @Param("now") long now);
}
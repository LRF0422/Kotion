package com.knowledge.agent.core.mapper;

import com.baomidou.mybatisplus.annotation.InterceptorIgnore;
import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import com.knowledge.agent.core.entity.AgentGoalRunEntity;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;
import org.apache.ibatis.annotations.Update;

import java.util.List;

/**
 * SQL for {@code agent_goal_run}. One row per attempt; the unique key on
 * (goal_id, attempt) is the concurrency guard against double-dispatch.
 */
@InterceptorIgnore(tenantLine = "true")
public interface AgentGoalRunMapper extends BaseMapper<AgentGoalRunEntity> {

    @Insert("INSERT INTO agent_goal_run (goal_id, run_id, attempt, status, verdict_json, error, "
            + "prompt_tokens, completion_tokens, started_at, ended_at) "
            + "VALUES (#{goalId}, #{runId}, #{attempt}, #{status}, "
            + "#{verdictJson,jdbcType=LONGVARCHAR}, #{error,jdbcType=LONGVARCHAR}, "
            + "#{promptTokens}, #{completionTokens}, #{startedAt}, #{endedAt,jdbcType=BIGINT})")
    int insertRun(AgentGoalRunEntity entity);

    @Select("SELECT * FROM agent_goal_run WHERE goal_id = #{goalId} "
            + "ORDER BY id DESC LIMIT #{limit}")
    List<AgentGoalRunEntity> selectByGoal(@Param("goalId") String goalId, @Param("limit") int limit);

    @Select("SELECT * FROM agent_goal_run WHERE run_id = #{runId} LIMIT 1")
    AgentGoalRunEntity selectByRunId(@Param("runId") String runId);

    @Update("UPDATE agent_goal_run SET status = #{status}, verdict_json = #{verdictJson,jdbcType=LONGVARCHAR}, "
            + "error = #{error,jdbcType=LONGVARCHAR}, prompt_tokens = #{promptTokens}, "
            + "completion_tokens = #{completionTokens}, ended_at = #{endedAt} "
            + "WHERE goal_id = #{goalId} AND run_id = #{runId}")
    int finish(@Param("goalId") String goalId, @Param("runId") String runId,
               @Param("status") String status, @Param("verdictJson") String verdictJson,
               @Param("error") String error, @Param("promptTokens") long promptTokens,
               @Param("completionTokens") long completionTokens, @Param("endedAt") long endedAt);
}
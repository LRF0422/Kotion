package com.knowledge.agent.core.mapper;

import com.baomidou.mybatisplus.annotation.InterceptorIgnore;
import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import com.knowledge.agent.core.entity.AgentTeamRunEntity;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;
import org.apache.ibatis.annotations.Update;

import java.util.List;

/** SQL for {@code agent_team_run}; the run id is the lookup key for tools. */
@InterceptorIgnore(tenantLine = "true")
public interface AgentTeamRunMapper extends BaseMapper<AgentTeamRunEntity> {

    @Insert("INSERT INTO agent_team_run (team_id, member_id, run_id, trigger_event_id, parent_run_id, "
            + "status, announced, summary, create_time, update_time) "
            + "VALUES (#{teamId}, #{memberId}, #{runId}, #{triggerEventId,jdbcType=VARCHAR}, "
            + "#{parentRunId,jdbcType=VARCHAR}, #{status}, #{announced}, "
            + "#{summary,jdbcType=VARCHAR}, #{createTime}, #{updateTime})")
    int insertRun(AgentTeamRunEntity entity);

    @Select("SELECT * FROM agent_team_run WHERE run_id = #{runId} LIMIT 1")
    AgentTeamRunEntity selectByRunId(@Param("runId") String runId);

    @Select("SELECT * FROM agent_team_run WHERE status = 'running' "
            + "ORDER BY update_time ASC LIMIT #{limit}")
    List<AgentTeamRunEntity> selectRunning(@Param("limit") int limit);

    @Select("SELECT COUNT(*) FROM agent_team_run WHERE team_id = #{teamId} "
            + "AND member_id = #{memberId} AND status = 'running'")
    int countRunningForMember(@Param("teamId") String teamId,
                              @Param("memberId") String memberId);

    @Select("SELECT * FROM agent_team_run WHERE team_id = #{teamId} "
            + "ORDER BY id DESC LIMIT #{limit}")
    List<AgentTeamRunEntity> selectByTeam(@Param("teamId") String teamId,
                                          @Param("limit") int limit);

    @Update("UPDATE agent_team_run SET status = #{status}, summary = #{summary,jdbcType=VARCHAR}, "
            + "update_time = #{now} WHERE run_id = #{runId}")
    int finish(@Param("runId") String runId, @Param("status") String status,
               @Param("summary") String summary, @Param("now") long now);

    @Update("UPDATE agent_team_run SET announced = 1, update_time = #{now} WHERE run_id = #{runId}")
    int markAnnounced(@Param("runId") String runId, @Param("now") long now);
}
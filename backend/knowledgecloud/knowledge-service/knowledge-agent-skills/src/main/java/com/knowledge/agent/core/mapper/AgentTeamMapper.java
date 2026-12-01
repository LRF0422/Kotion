package com.knowledge.agent.core.mapper;

import com.baomidou.mybatisplus.annotation.InterceptorIgnore;
import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import com.knowledge.agent.core.entity.AgentTeamEntity;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;
import org.apache.ibatis.annotations.Update;

import java.util.List;

/** Owner-scoped SQL for {@code agent_team}; dispatch claims are conditional. */
@InterceptorIgnore(tenantLine = "true")
public interface AgentTeamMapper extends BaseMapper<AgentTeamEntity> {

    @Select("SELECT * FROM agent_team WHERE tenant_id = #{tenantId} AND user_id = #{userId}")
    AgentTeamEntity selectByOwner(@Param("tenantId") Long tenantId,
                                  @Param("userId") Long userId);

    @Select("SELECT * FROM agent_team WHERE team_id = #{teamId}")
    AgentTeamEntity selectByTeamId(@Param("teamId") String teamId);

    @Select("SELECT * FROM agent_team WHERE status = 'active' AND paused = 0 "
            + "ORDER BY update_time ASC LIMIT #{limit}")
    List<AgentTeamEntity> selectDispatchable(@Param("limit") int limit);

    @Insert("INSERT INTO agent_team (team_id, tenant_id, user_id, name, conversation_id, "
            + "coordinator_member_id, status, paused, ingest_token_hash, create_time, update_time) "
            + "VALUES (#{teamId}, #{tenantId}, #{userId}, #{name}, #{conversationId}, "
            + "#{coordinatorMemberId}, #{status}, #{paused}, #{ingestTokenHash}, "
            + "#{createTime}, #{updateTime})")
    int insertTeam(AgentTeamEntity entity);

    /** active → dispatching (only one scheduler instance wins). */
    @Update("UPDATE agent_team SET status = 'dispatching', update_time = #{now} "
            + "WHERE team_id = #{teamId} AND status = 'active' AND paused = 0")
    int claimDispatch(@Param("teamId") String teamId, @Param("now") long now);

    @Update("UPDATE agent_team SET status = 'active', update_time = #{now} "
            + "WHERE team_id = #{teamId} AND status = 'dispatching'")
    int releaseDispatch(@Param("teamId") String teamId, @Param("now") long now);

    @Update("UPDATE agent_team SET status = 'active', update_time = #{now} "
            + "WHERE status = 'dispatching' AND update_time < #{cutoff}")
    int recoverStale(@Param("cutoff") long cutoff, @Param("now") long now);

    @Update("UPDATE agent_team SET paused = #{paused}, update_time = #{now} "
            + "WHERE tenant_id = #{tenantId} AND user_id = #{userId} AND team_id = #{teamId} "
            + "AND status <> 'archived'")
    int setPaused(@Param("tenantId") Long tenantId, @Param("userId") Long userId,
                  @Param("teamId") String teamId, @Param("paused") int paused,
                  @Param("now") long now);

    @Update("UPDATE agent_team SET conversation_id = #{conversationId}, update_time = #{now} "
            + "WHERE team_id = #{teamId}")
    int updateConversation(@Param("teamId") String teamId,
                           @Param("conversationId") String conversationId,
                           @Param("now") long now);

    @Update("UPDATE agent_team SET ingest_token_hash = #{hash}, update_time = #{now} "
            + "WHERE tenant_id = #{tenantId} AND user_id = #{userId} AND team_id = #{teamId}")
    int updateIngestToken(@Param("tenantId") Long tenantId, @Param("userId") Long userId,
                          @Param("teamId") String teamId, @Param("hash") String hash,
                          @Param("now") long now);
}
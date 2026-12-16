package com.knowledge.agent.core.mapper;

import com.baomidou.mybatisplus.annotation.InterceptorIgnore;
import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import com.knowledge.agent.core.entity.AgentTeamMemberEntity;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;
import org.apache.ibatis.annotations.Update;

import java.util.List;

/** SQL for {@code agent_team_member}; member names are unique per team. */
@InterceptorIgnore(tenantLine = "true")
public interface AgentTeamMemberMapper extends BaseMapper<AgentTeamMemberEntity> {

    @Select("SELECT * FROM agent_team_member WHERE team_id = #{teamId} "
            + "ORDER BY role ASC, create_time ASC")
    List<AgentTeamMemberEntity> selectByTeam(@Param("teamId") String teamId);

    @Select("SELECT * FROM agent_team_member WHERE member_id = #{memberId}")
    AgentTeamMemberEntity selectByMemberId(@Param("memberId") String memberId);

    @Select("SELECT * FROM agent_team_member WHERE team_id = #{teamId} AND name = #{name} LIMIT 1")
    AgentTeamMemberEntity selectByTeamAndName(@Param("teamId") String teamId,
                                              @Param("name") String name);

    @Select("SELECT * FROM agent_team_member WHERE team_id = #{teamId} "
            + "AND session_id = #{sessionId} LIMIT 1")
    AgentTeamMemberEntity selectByTeamAndSession(@Param("teamId") String teamId,
                                                 @Param("sessionId") String sessionId);

    @Select("SELECT * FROM agent_team_member WHERE team_id = #{teamId} "
            + "AND role = 'coordinator' LIMIT 1")
    AgentTeamMemberEntity selectCoordinator(@Param("teamId") String teamId);

    @Insert("INSERT INTO agent_team_member (member_id, team_id, tenant_id, user_id, role, name, "
            + "session_id, instructions, status, create_time, update_time) "
            + "VALUES (#{memberId}, #{teamId}, #{tenantId}, #{userId}, #{role}, #{name}, "
            + "#{sessionId}, #{instructions,jdbcType=LONGVARCHAR}, #{status}, "
            + "#{createTime}, #{updateTime})")
    int insertMember(AgentTeamMemberEntity entity);

    @Update("UPDATE agent_team_member SET session_id = #{sessionId}, update_time = #{now} "
            + "WHERE team_id = #{teamId} AND member_id = #{memberId} "
            + "AND (session_id IS NULL OR session_id = '')")
    int bindSession(@Param("teamId") String teamId, @Param("memberId") String memberId,
                    @Param("sessionId") String sessionId, @Param("now") long now);
}

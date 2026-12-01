package com.knowledge.agent.core.mapper;

import com.baomidou.mybatisplus.annotation.InterceptorIgnore;
import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import com.knowledge.agent.core.entity.AgentTeamConnectorEntity;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;
import org.apache.ibatis.annotations.Update;

import java.util.List;

/** SQL for plugin-provided event source configs. */
@InterceptorIgnore(tenantLine = "true")
public interface AgentTeamConnectorMapper extends BaseMapper<AgentTeamConnectorEntity> {

    @Select("SELECT * FROM agent_team_connector WHERE team_id = #{teamId} "
            + "ORDER BY name ASC")
    List<AgentTeamConnectorEntity> selectByTeam(@Param("teamId") String teamId);

    @Select("SELECT * FROM agent_team_connector WHERE team_id = #{teamId} "
            + "AND connector_key = #{connectorKey} LIMIT 1")
    AgentTeamConnectorEntity selectByKey(@Param("teamId") String teamId,
                                         @Param("connectorKey") String connectorKey);

    @Insert("INSERT INTO agent_team_connector (connector_key, team_id, tenant_id, user_id, "
            + "plugin_key, name, enabled, config_json, last_event_at, create_time, update_time) "
            + "VALUES (#{connectorKey}, #{teamId}, #{tenantId}, #{userId}, #{pluginKey}, "
            + "#{name}, #{enabled}, #{configJson,jdbcType=LONGVARCHAR}, #{lastEventAt,jdbcType=BIGINT}, "
            + "#{createTime}, #{updateTime}) "
            + "ON DUPLICATE KEY UPDATE plugin_key = VALUES(plugin_key), name = VALUES(name), "
            + "config_json = VALUES(config_json), update_time = VALUES(update_time)")
    int upsert(AgentTeamConnectorEntity entity);

    @Update("UPDATE agent_team_connector SET enabled = #{enabled}, update_time = #{now} "
            + "WHERE team_id = #{teamId} AND connector_key = #{connectorKey}")
    int setEnabled(@Param("teamId") String teamId, @Param("connectorKey") String connectorKey,
                   @Param("enabled") int enabled, @Param("now") long now);

    @Update("UPDATE agent_team_connector SET last_event_at = #{now}, update_time = #{now} "
            + "WHERE team_id = #{teamId} AND connector_key = #{connectorKey}")
    int touch(@Param("teamId") String teamId, @Param("connectorKey") String connectorKey,
              @Param("now") long now);
}
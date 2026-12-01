package com.knowledge.agent.core.mapper;

import com.knowledge.agent.core.entity.AgentClientEntity;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;

/**
 * SQL for {@code agent_client} — the online-client registry, upserted by the
 * heartbeat / claim so "which device is running this" is answerable.
 */
public interface AgentClientMapper {

    @Insert("INSERT INTO agent_client "
            + "(host_id, device_id, tenant_id, user_id, platform, app_version, "
            + "capabilities_json, last_seen_at) "
            + "VALUES (#{hostId}, #{deviceId,jdbcType=VARCHAR}, #{tenantId}, #{userId}, #{platform}, "
            + "#{appVersion,jdbcType=VARCHAR}, #{capabilitiesJson,jdbcType=LONGVARCHAR}, #{lastSeenAt}) "
            + "ON DUPLICATE KEY UPDATE device_id = VALUES(device_id), tenant_id = VALUES(tenant_id), "
            + "user_id = VALUES(user_id), platform = VALUES(platform), "
            + "app_version = VALUES(app_version), "
            + "capabilities_json = COALESCE(VALUES(capabilities_json), capabilities_json), "
            + "last_seen_at = VALUES(last_seen_at)")
    int upsert(AgentClientEntity entity);

    @Select("SELECT * FROM agent_client WHERE host_id = #{hostId}")
    AgentClientEntity selectByHostId(@Param("hostId") String hostId);

    /** Recent clients of one owner, newest first (goal/team host picking). */
    @Select("SELECT * FROM agent_client WHERE tenant_id = #{tenantId} AND user_id = #{userId} "
            + "AND last_seen_at >= #{seenAfter} ORDER BY last_seen_at DESC LIMIT #{limit}")
    java.util.List<AgentClientEntity> selectRecentByOwner(@Param("tenantId") Long tenantId,
                                                         @Param("userId") Long userId,
                                                         @Param("seenAfter") long seenAfter,
                                                         @Param("limit") int limit);
}
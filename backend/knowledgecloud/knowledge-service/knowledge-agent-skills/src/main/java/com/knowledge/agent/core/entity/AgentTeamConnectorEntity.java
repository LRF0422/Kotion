package com.knowledge.agent.core.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import lombok.Data;

import java.io.Serializable;

/**
 * MyBatis-Plus entity for {@code agent_team_connector}.
 *
 * <p>The HOST only stores configuration. Event sources (IMAP, GitHub, arbitrary
 * webhooks, …) are implemented by third-party plugins; they read this row's
 * non-secret config, keep credentials in their own local secret storage, and
 * post normalized events to the team ingest API.
 */
@Data
@TableName("agent_team_connector")
public class AgentTeamConnectorEntity implements Serializable {

    @TableId(type = IdType.AUTO)
    private Long id;

    /** Plugin-defined source id, unique per team (e.g. github-issues). */
    private String connectorKey;

    private String teamId;

    private Long tenantId;

    private Long userId;

    /** Plugin that owns the implementation. */
    private String pluginKey;

    private String name;

    private Integer enabled;

    /** Non-secret config JSON; credentials belong to the plugin. */
    private String configJson;

    private Long lastEventAt;

    private Long createTime;

    private Long updateTime;
}
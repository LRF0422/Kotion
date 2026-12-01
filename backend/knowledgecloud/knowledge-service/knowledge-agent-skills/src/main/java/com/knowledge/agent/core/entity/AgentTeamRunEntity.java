package com.knowledge.agent.core.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import lombok.Data;

import java.io.Serializable;

/**
 * MyBatis-Plus entity for {@code agent_team_run} — binds one member to the run
 * that executed one delivery. The run itself stays a normal AgentRun; team
 * identity is resolved through this table by runId.
 */
@Data
@TableName("agent_team_run")
public class AgentTeamRunEntity implements Serializable {

    @TableId(type = IdType.AUTO)
    private Long id;

    private String teamId;

    private String memberId;

    private String runId;

    /** First event consumed by this run (null for a manual wake). */
    private String triggerEventId;

    private String parentRunId;

    /** running|completed|failed|cancelled. */
    private String status;

    /** 1 = the terminal outcome was already published to the bus. */
    private Integer announced;

    private String summary;

    private Long createTime;

    private Long updateTime;
}
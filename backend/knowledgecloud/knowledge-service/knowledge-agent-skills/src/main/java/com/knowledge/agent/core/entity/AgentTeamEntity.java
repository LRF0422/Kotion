package com.knowledge.agent.core.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import lombok.Data;

import java.io.Serializable;

/**
 * MyBatis-Plus entity for {@code agent_team} — the durable identity behind the
 * resident main agent. The team itself never runs; its members do.
 */
@Data
@TableName("agent_team")
public class AgentTeamEntity implements Serializable {

    @TableId(type = IdType.AUTO)
    private Long id;

    /** Server team id ({@code t_ + uuid}). */
    private String teamId;

    private Long tenantId;

    private Long userId;

    private String name;

    /** Conversation the coordinator/member runs append to. */
    private String conversationId;

    private String coordinatorMemberId;

    /** active|dispatching|archived. */
    private String status;

    /** Orthogonal pause: events keep queuing, nothing dispatches. */
    private Integer paused;

    /** sha256 of the ingest token (raw token is shown once). */
    private String ingestTokenHash;

    private Long createTime;

    private Long updateTime;
}
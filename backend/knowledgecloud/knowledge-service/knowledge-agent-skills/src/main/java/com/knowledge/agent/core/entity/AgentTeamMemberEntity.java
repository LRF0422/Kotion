package com.knowledge.agent.core.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import lombok.Data;

import java.io.Serializable;

/**
 * MyBatis-Plus entity for {@code agent_team_member} — a role inside one team.
 * Members are durable identities; each piece of work is one of their runs.
 */
@Data
@TableName("agent_team_member")
public class AgentTeamMemberEntity implements Serializable {

    @TableId(type = IdType.AUTO)
    private Long id;

    /** Server member id ({@code m_ + uuid}). */
    private String memberId;

    private String teamId;

    private Long tenantId;

    private Long userId;

    /** coordinator|researcher|coder|reviewer|custom. */
    private String role;

    private String name;

    /**
     * The member's own chat session. Runs for this member use it as their
     * conversationId, so the member is a first-class, continuable conversation
     * in the session tree (see V56).
     */
    private String sessionId;

    /** System prompt for this member's runs. */
    private String instructions;

    /** active|paused. */
    private String status;

    private Long createTime;

    private Long updateTime;
}

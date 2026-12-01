package com.knowledge.agent.core.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import lombok.Data;

import java.io.Serializable;

/**
 * MyBatis-Plus entity for {@code agent_goal_run} — binds one attempt of a goal
 * to the run that executed it. Unique on (goalId, attempt), so a dispatcher
 * retry cannot silently create a second row for the same attempt.
 */
@Data
@TableName("agent_goal_run")
public class AgentGoalRunEntity implements Serializable {

    @TableId(type = IdType.AUTO)
    private Long id;

    private String goalId;

    private String runId;

    private Integer attempt;

    /** running|done|failed|blocked|cancelled. */
    private String status;

    /** Per-criterion verdicts (JSON). */
    private String verdictJson;

    private String error;

    private Long promptTokens;

    private Long completionTokens;

    private Long startedAt;

    private Long endedAt;
}
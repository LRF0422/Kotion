package com.knowledge.agent.core.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import lombok.Data;

import java.io.Serializable;

/**
 * MyBatis-Plus entity for {@code agent_goal} — a durable objective that can
 * produce many runs over time (see {@code docs/SUPER_AGENT_ROADMAP.md}).
 *
 * <p>The goal itself is not execution state: the run/checkpoint remain the
 * source of truth for what happened. This row only answers "what should
 * happen next, and when".
 */
@Data
@TableName("agent_goal")
public class AgentGoalEntity implements Serializable {

    @TableId(type = IdType.AUTO)
    private Long id;

    /** Server goal id ({@code g_ + uuid}). */
    private String goalId;

    private Long tenantId;

    private Long userId;

    /** Conversation the goal's runs append to. */
    private String conversationId;

    private String title;

    private String objective;

    /** JSON array of success criteria; empty = run_completed. */
    private String criteriaJson;

    /** server|client|any — P0 dispatches only server. */
    private String host;

    /** once|cron|manual. */
    private String scheduleKind;

    /** Cron expression when scheduleKind=cron. */
    private String scheduleExpr;

    /** Event source filter (null/empty/* = any) when scheduleKind=event. */
    private String eventSource;

    /** Event type filter (null/empty/* = any) when scheduleKind=event. */
    private String eventType;

    /** Optional JSON object: all entries must match the event payload. */
    private String eventFilterJson;

    /** Epoch millis of the next allowed dispatch; null = no auto trigger. */
    private Long nextRunAt;

    private Long deadlineAt;

    /** active|dispatching|running|settling|blocked|done|failed|cancelled. */
    private String status;

    /** Orthogonal pause flag: paused goals keep their status but never dispatch. */
    private Integer paused;

    /** Attempts already used for the current trigger. */
    private Integer attempt;

    private Integer maxAttempts;

    private Integer maxSteps;

    /** Null = agent.default-model. */
    private String model;

    /**
     * Required tool names / capability tags (V52), checked before a client host
     * may claim the goal. A goal whose requirements no online host satisfies
     * stays pending instead of failing half-way through.
     */
    private String requiredCapabilitiesJson;

    private String lastRunId;

    private String lastError;

    private Long createTime;

    private Long updateTime;
}
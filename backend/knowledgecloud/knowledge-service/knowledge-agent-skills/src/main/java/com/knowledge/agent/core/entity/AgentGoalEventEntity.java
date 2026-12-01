package com.knowledge.agent.core.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import lombok.Data;

import java.io.Serializable;

/**
 * MyBatis-Plus entity for {@code agent_goal_event} — the crash-safe inbox of
 * events that matched an event-driven goal.
 *
 * <p>One row per (goal, dedupeKey). The dispatcher processes rows, not the
 * HTTP request that produced them: an event that arrived while the goal was
 * busy waits here until the previous run settles.
 */
@Data
@TableName("agent_goal_event")
public class AgentGoalEventEntity implements Serializable {

    @TableId(type = IdType.AUTO)
    private Long id;

    /** Server event id ({@code e_ + uuid}). */
    private String eventId;

    private String goalId;

    private Long tenantId;

    private Long userId;

    /** Event source (client/plugin/service name). */
    private String source;

    /** Event type, e.g. {@code page.updated} / {@code task.finished}. */
    private String type;

    /** Caller-supplied key for tracing. */
    private String eventKey;

    /** Idempotency key inside one goal (sha256 by default). */
    private String dedupeKey;

    /** External payload; treated as data, never as instructions. */
    private String payloadJson;

    /** pending|dispatching|running|retry|done|failed|ignored. */
    private String status;

    /** Attempt number to use for the next dispatch (starts at 1). */
    private Integer attempt;

    /** Earliest next dispatch (retry backoff). */
    private Long nextAttemptAt;

    private String runId;

    private String error;

    private Long receivedAt;

    private Long updatedAt;
}
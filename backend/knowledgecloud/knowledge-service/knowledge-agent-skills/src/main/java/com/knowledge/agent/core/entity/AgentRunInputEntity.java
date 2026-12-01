package com.knowledge.agent.core.entity;

import lombok.Data;

import java.io.Serializable;

/**
 * Row of {@code agent_run_input} — one durable user intent for a run.
 *
 * <p>Inputs are <b>state, not calls</b> (protocol invariant I4): the user's
 * approval / form answer / steer / tool results are written here first and then
 * consumed by whichever host holds the lease. A crash can therefore never lose
 * an approval the user already granted, and writing an input does <b>not</b>
 * need the lease — it is authorised by ownership, because the user may be on a
 * different device than the one executing the run.
 */
@Data
public class AgentRunInputEntity implements Serializable {

    private Long id;

    /** {@code in_ + uuid}. */
    private String inputId;

    private String runId;

    private Long tenantId;

    private Long userId;

    /** user_message|tool_results|plan_decision|budget_decision. */
    private String kind;

    /** The AgentRunInput payload, verbatim JSON. */
    private String payloadJson;

    /** One key = one row; a retry is a no-op. */
    private String idempotencyKey;

    /** pending|consumed. */
    private String status;

    private Long createTime;

    private Long consumedAt;

    /**
     * Response-only flag: this row already existed for the same idempotency key,
     * so the append was a no-op. Never persisted (there is no such column).
     */
    private boolean duplicate;
}
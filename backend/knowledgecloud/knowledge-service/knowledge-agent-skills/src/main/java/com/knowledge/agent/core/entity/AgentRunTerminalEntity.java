package com.knowledge.agent.core.entity;

import lombok.Data;

import java.io.Serializable;

/**
 * Row of {@code agent_run_terminal} — the idempotency key of the terminal
 * hand-off.
 *
 * <p>{@code finalize} does not write run state; it only consumes the fact that
 * the run has already ended (the host appended the terminal event and wrote the
 * final checkpoint). Its primary key is what makes the transcript projection
 * happen <b>exactly once</b>: the old {@code as_of_seq >= run.lastSeq} test is
 * no longer monotonic once the client owns seq allocation.
 */
@Data
public class AgentRunTerminalEntity implements Serializable {

    private String runId;

    /** COMPLETED|FAILED|CANCELLED. */
    private String status;

    /** Seq of the terminal event. */
    private Long terminalSeq;

    private Long finalizedAt;

    /**
     * Whether the terminal hand-off is settled. New rows are inserted at 0 and
     * set to 1 only after a real projection (or a definitive no-target result).
     */
    private Boolean projected;
}

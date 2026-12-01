package com.knowledge.agent.core.entity;

import lombok.Data;

import java.io.Serializable;

/**
 * Row of {@code agent_run_event_batch} — the idempotency record of one
 * client-authored event batch.
 *
 * <p>The host numbers events itself ({@code baseSeq + 1 .. baseSeq + n}) and the
 * server arbitrates with {@code UPDATE agent_run SET last_seq = ? WHERE
 * last_seq = ?}. That makes an append atomic, but a <b>lost response</b> is
 * still indistinguishable from a stale {@code baseSeq} — both come back as a
 * conflict. This row is what tells them apart: if the batch id is already here,
 * the write succeeded once and the caller gets the stored
 * {@code firstSeq/lastSeq} back with {@code replayed: true} instead of being
 * told to renumber (which would duplicate the events).
 */
@Data
public class AgentRunEventBatchEntity implements Serializable {

    private String runId;

    /** Idempotency key chosen by the host for the whole batch. */
    private String batchId;

    private String hostId;

    private Long firstSeq;

    private Long lastSeq;

    private Integer eventCount;

    private Long createTime;
}
package com.knowledge.agent.core.host;

import com.knowledge.agent.core.entity.AgentRunEntity;
import com.knowledge.agent.core.entity.AgentRunEventBatchEntity;
import com.knowledge.agent.core.entity.AgentRunEventEntity;
import com.knowledge.agent.core.mapper.AgentRunEventBatchMapper;
import com.knowledge.agent.core.mapper.AgentRunEventMapper;
import com.knowledge.agent.core.mapper.AgentRunMapper;
import lombok.Data;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Transactional;

import java.util.List;

/**
 * The durable half of a client event append — one transaction, three decisions.
 *
 * <p>Ordering, and why it is not the obvious one:
 *
 * <ol>
 *   <li><b>batch row first</b>. Its primary key {@code (run_id, batch_id)} is the
 *       idempotency arbiter, so a duplicate-key error aborts the transaction
 *       before anything else has been written. (The design doc puts the
 *       {@code last_seq} CAS first; that ordering works too, but then a
 *       duplicate batch leaves a granted {@code last_seq} to roll back. Putting
 *       the arbiter first costs nothing and keeps the failure path clean.)</li>
 *   <li><b>{@code last_seq} CAS</b> — the single statement that decides
 *       <em>who</em> may write this range: the row must still be at
 *       {@code baseSeq}, the run must not be terminal, and the presented fence
 *       must be the current live one. Zero rows means "you lost"; the caller
 *       diagnoses which of the three it was by re-reading.</li>
 *   <li><b>the events themselves</b>, numbered by the client. Still after the
 *       CAS, so no event row can exist outside a granted range — and a failure
 *       here rolls the CAS back instead of leaving {@code last_seq} ahead of the
 *       log.</li>
 * </ol>
 *
 * <p>This class is separate from {@link HostRunEventStore} on purpose:
 * {@code @Transactional} is proxy-based, so the facade that catches
 * {@code DuplicateKeyException} and re-reads the batch must not be the same
 * object — otherwise the retry would run inside the rolled-back transaction.
 */
@Slf4j
@Component
public class RunEventAppendTx {

    private final AgentRunEventBatchMapper batchMapper;
    private final AgentRunEventMapper eventMapper;
    private final AgentRunMapper runMapper;

    public RunEventAppendTx(AgentRunEventBatchMapper batchMapper,
                            AgentRunEventMapper eventMapper,
                            AgentRunMapper runMapper) {
        this.batchMapper = batchMapper;
        this.eventMapper = eventMapper;
        this.runMapper = runMapper;
    }

    @Transactional(rollbackFor = Exception.class)
    public Accepted append(AgentRunEntity run, String hostId, long fencingToken,
                           String batchId, long baseSeq, List<AgentRunEventEntity> rows,
                           TerminalSignal terminal) {
        long now = System.currentTimeMillis();
        long lastSeq = baseSeq + rows.size();

        AgentRunEventBatchEntity batch = new AgentRunEventBatchEntity();
        batch.setRunId(run.getRunId());
        batch.setBatchId(batchId);
        batch.setHostId(hostId);
        batch.setFirstSeq(baseSeq + 1);
        batch.setLastSeq(lastSeq);
        batch.setEventCount(rows.size());
        batch.setCreateTime(now);
        batchMapper.insert(batch);

        int cas = runMapper.casLastSeq(run.getRunId(), baseSeq, lastSeq, hostId, fencingToken, now);
        if (cas == 0) {
            throw new Rejected();
        }

        eventMapper.insertClientBatch(rows);

        if (terminal == null && !rows.isEmpty()) {
            // Client events are the only liveness signal for a host run; without
            // this the row stayed QUEUED for the whole turn, so recovery/UI read
            // a stale status and could not tell a live run from a stranded one.
            String status = "RUNNING";
            for (AgentRunEventEntity row : rows) {
                if ("run.suspended".equals(row.getEventType())) {
                    String payload = row.getPayload() == null ? "" : row.getPayload();
                    status = payload.contains("plan_approval") || payload.contains("budget")
                            ? "SUSPENDED" : "WAITING_TOOLS";
                }
            }
            runMapper.updateStatusIfActive(run.getRunId(), status, now);
        }
        if (terminal != null) {
            // The terminal event is the last one of this batch (validated by the
            // caller); the guard inside the UPDATE makes a duplicate terminal a
            // no-op instead of a second transition.
            runMapper.markTerminalIfActive(run.getRunId(), terminal.getStatus(),
                    terminal.getFinishReason(), terminal.getErrorCode(),
                    terminal.getErrorMessage(), terminal.getPromptTokens(),
                    terminal.getCompletionTokens(), terminal.getCachedPromptTokens(), now);
        }

        Accepted accepted = new Accepted();
        accepted.setFirstSeq(baseSeq + 1);
        accepted.setLastSeq(lastSeq);
        accepted.setAccepted(rows.size());
        return accepted;
    }

    /** Thrown to roll the transaction back when the CAS lost. */
    public static class Rejected extends RuntimeException {
        public Rejected() {
            super("seq/fence/terminal CAS rejected the batch");
        }
    }

    /** How a terminal event maps onto the run row. */
    @Data
    public static class TerminalSignal {
        private String status;
        private String finishReason;
        private String errorCode;
        private String errorMessage;
        private Long promptTokens;
        private Long completionTokens;
        private Long cachedPromptTokens;
    }

    @Data
    public static class Accepted {
        private long firstSeq;
        private long lastSeq;
        private int accepted;
    }
}
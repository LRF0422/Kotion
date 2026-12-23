package com.knowledge.agent.core.host;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.knowledge.agent.core.checkpoint.Checkpoint;
import com.knowledge.agent.core.checkpoint.CheckpointStore;
import com.knowledge.agent.core.config.AgentCoreProperties;
import com.knowledge.agent.core.entity.AgentRunEntity;
import com.knowledge.agent.core.entity.AgentRunEnvelopeEntity;
import com.knowledge.agent.core.entity.AgentRunTerminalEntity;
import com.knowledge.agent.core.mapper.AgentRunEnvelopeMapper;
import com.knowledge.agent.core.mapper.AgentRunMapper;
import com.knowledge.agent.core.mapper.AgentRunTerminalMapper;
import com.knowledge.agent.core.run.AgentRun;
import com.knowledge.agent.core.run.RunStore;
import com.knowledge.agent.core.session.SessionTranscriptProjector;
import com.knowledge.agent.core.supervisor.ThreadStore;
import lombok.Data;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

/**
 * Terminal hand-off: {@code append terminal} → {@code put checkpoint} →
 * {@code finalize}.
 *
 * <p>{@code finalize} writes <b>no run state</b>. The run already ended (the host
 * wrote the terminal event, which absorbed the status); what is left is to
 * consume that fact once, and only once, so the transcript projection cannot
 * run twice or race a half-written checkpoint.
 *
 * <p>The idempotency key is the primary key of {@code agent_run_terminal}, not
 * {@code as_of_seq >= lastSeq}: once the client allocates seq, "the transcript is
 * already up to date" is no longer expressible as a seq comparison (a merged
 * delta batch moves {@code lastSeq} without moving the transcript).
 */
@Slf4j
@Component
public class RunTerminalStore {

    private final AgentRunTerminalMapper terminalMapper;
    private final AgentRunMapper runMapper;
    private final AgentRunEnvelopeMapper envelopeMapper;
    private final RunStore runStore;
    private final CheckpointStore checkpointStore;
    private final SessionTranscriptProjector transcriptProjector;
    private final ThreadStore threadStore;
    private final ObjectMapper objectMapper;
    private final AgentCoreProperties properties;

    public RunTerminalStore(AgentRunTerminalMapper terminalMapper,
                            AgentRunMapper runMapper,
                            AgentRunEnvelopeMapper envelopeMapper,
                            RunStore runStore,
                            CheckpointStore checkpointStore,
                            SessionTranscriptProjector transcriptProjector,
                            ThreadStore threadStore,
                            ObjectMapper objectMapper,
                            AgentCoreProperties properties) {
        this.terminalMapper = terminalMapper;
        this.runMapper = runMapper;
        this.envelopeMapper = envelopeMapper;
        this.runStore = runStore;
        this.checkpointStore = checkpointStore;
        this.transcriptProjector = transcriptProjector;
        this.threadStore = threadStore;
        this.objectMapper = objectMapper;
        this.properties = properties != null ? properties : new AgentCoreProperties();
    }

    /**
     * Idempotent finalize. The first caller records the terminal and projects;
     * every later caller (a retry, another device) gets
     * {@code finalized=true, projected=false, reason=already_finalized}.
     */
    @Transactional(isolation = Isolation.READ_COMMITTED)
    public FinalizeOutcome finalizeRun(AgentRunEntity run, Long baseSeq) {
        return finalizeRun(run, baseSeq, null);
    }

    /**
     * Finalize with the client's own projection payload. When present it wins
     * over the stored checkpoint: the answer must project even if the last
     * checkpoint write was refused.
     */
    @Transactional(isolation = Isolation.READ_COMMITTED)
    public FinalizeOutcome finalizeRun(AgentRunEntity run, Long baseSeq, Checkpoint projection) {
        if (!properties.getHost().isEnabled()) {
            throw new HostException(HostException.HOST_DISABLED, 503,
                    "client-host state API is disabled (agent.host.enabled=false)");
        }
        AgentRunEntity fresh = runMapper.selectByRunId(run.getRunId());
        if (fresh == null) {
            throw new HostException(HostException.RUN_NOT_FOUND, 404, "no such run: " + run.getRunId());
        }
        if (!HostRuns.terminal(fresh)) {
            // The order is append terminal → checkpoint → finalize; finalizing a
            // live run would project a half turn.
            throw new HostException(HostException.RUN_NOT_TERMINAL, 409,
                    "run " + run.getRunId() + " is still " + fresh.getStatus()
                            + "; append the terminal event before finalizing");
        }

        long lastSeq = HostRuns.lastSeqOf(fresh);
        long terminalSeq = baseSeq != null && baseSeq.longValue() > lastSeq
                ? baseSeq.longValue() : lastSeq;

        AgentRunTerminalEntity row = new AgentRunTerminalEntity();
        row.setRunId(fresh.getRunId());
        row.setStatus(fresh.getStatus());
        row.setTerminalSeq(Long.valueOf(terminalSeq));
        row.setFinalizedAt(Long.valueOf(System.currentTimeMillis()));

        FinalizeOutcome outcome = new FinalizeOutcome();
        outcome.setFinalized(true);
        outcome.setStatus(fresh.getStatus());
        outcome.setTerminalSeq(terminalSeq);

        // INSERT IGNORE: 1 exactly once. A second finalizer either sees an
        // already-projected hand-off or takes over a row left at projected=0 by
        // a soft-skipped attempt. The row is locked so only one of them wins.
        boolean owned = false;
        for (int attempt = 0; attempt < 3; attempt++) {
            if (terminalMapper.insertIfAbsent(row) > 0) {
                owned = true;
                break;
            }
            AgentRunTerminalEntity existingRow =
                    terminalMapper.selectForUpdate(fresh.getRunId());
            if (existingRow == null) {
                continue; // the competing insert rolled back; try to claim again
            }
            if (Boolean.TRUE.equals(existingRow.getProjected())) {
                outcome.setProjected(true);
                outcome.setProjectionSettled(true);
                outcome.setReason("already_finalized");
                return outcome;
            }
            owned = true;
            break;
        }
        if (!owned) {
            throw new HostException(HostException.PROJECTION_FAILED, 500,
                    "terminal handoff unavailable for " + fresh.getRunId());
        }

        // A terminal run must stop being the conversation's "active run", or a
        // reload would try to attach to it forever (the client-host path has no
        // supervisor exit hook to clear the pointer).
        try {
            threadStore.clearActive(fresh.getConversationId(), fresh.getRunId());
        } catch (Exception e) {
            log.warn("Finalize: clearActive failed for {}: {}", fresh.getRunId(), e.getMessage());
        }

        try {
            project(fresh, outcome, projection);
        } catch (RuntimeException e) {
            // Do not leave the idempotency row behind: a retry must be able to
            // project again, otherwise one transient projector failure means a
            // permanently missing assistant turn.
            terminalMapper.deleteByRunId(fresh.getRunId());
            throw e;
        }
        if (outcome.isProjectionSettled()) {
            terminalMapper.markProjected(fresh.getRunId());
        }
        log.info("Finalize {} status={} projected={} reason={} terminalSeq={}",
                fresh.getRunId(), outcome.getStatus(), outcome.isProjected(),
                outcome.getReason(), outcome.getTerminalSeq());
        return outcome;
    }

    /**
     * Optional server-side projection of the turn into the session transcript.
     *
     * <p>It only works when the host's final checkpoint is a <b>Java-shaped</b>
     * {@code Checkpoint}: the projector appends {@code messages[inputMessageCount..]}
     * and needs the count to know where this run's turns start. A client that
     * stores its own engine state (no {@code messages}, or a zero
     * {@code inputMessageCount}) is skipped with a reason instead of guessing —
     * guessing duplicates the whole conversation into the transcript.
     *
     * <p>The boundary is {@code checkpoint.inputMessageCount}. A client snapshot
     * that predates the contract omits it (0); in that case the frozen envelope's
     * {@code messages} length is the prefix size, which is exactly what the host
     * started from. If neither is available the projection is skipped with a
     * reason — never a wrong write.
     */
    private void project(AgentRunEntity fresh, FinalizeOutcome outcome, Checkpoint provided) {
        Checkpoint checkpoint = provided;
        if (checkpoint == null) {
            try {
                checkpoint = checkpointStore.load(fresh.getRunId());
            } catch (Exception e) {
                log.warn("Finalize: checkpoint read failed for {}: {}", fresh.getRunId(), e.toString());
                // Reading the checkpoint is required to project, and a read
                // failure is usually transient. Fail so the terminal row is
                // removed and this run can be retried by the finalize client or
                // the repair sweep instead of silently losing the answer.
                throw new HostException(HostException.PROJECTION_FAILED, 500,
                        "checkpoint unreadable for " + fresh.getRunId());
            }
        }
        if (checkpoint == null || checkpoint.getMessages() == null
                || checkpoint.getMessages().isEmpty()) {
            outcome.setProjected(false);
            outcome.setReason("no_java_checkpoint");
            return;
        }
        EnvelopeMeta meta = null;
        Integer insertIndex = fresh.getHistoryInsertIndex();
        if (insertIndex == null) {
            // Old runs (pre-V60) only carried the index in the envelope.
            meta = envelopeMeta(fresh.getRunId());
            insertIndex = meta.historyInsertIndex;
        }
        if (insertIndex != null) {
            if (insertIndex.intValue() < 0) {
                throw new HostException(HostException.PROJECTION_FAILED, 500,
                        "invalid history insert index for " + fresh.getRunId());
            }
            checkpoint.setHistoryInsertIndex(insertIndex);
        }
        if (fresh.getHistoryAnchor() != null) {
            checkpoint.setHistoryAnchor(fresh.getHistoryAnchor());
        }
        if (checkpoint.getInputMessageCount() <= 0) {
            if (meta == null) {
                meta = envelopeMeta(fresh.getRunId());
            }
            // A client that predates the projection contract (or one that sent only
            // the produced turns) omits the boundary. The envelope is frozen at
            // creation and contains exactly the history prefix the run started
            // with, so its message count is the boundary — never guess from the
            // produced turns. Without an envelope we refuse to write rather than
            // duplicate the whole conversation into the transcript.
            int prefix = meta.messageCount;
            if (prefix <= 0 || checkpoint.getMessages().size() < prefix) {
                // 0 would mean "every message in the snapshot belongs to this run",
                // including the history prefix — the one case that corrupts a session.
                outcome.setProjected(false);
                outcome.setReason("input_message_count_missing");
                return;
            }
            checkpoint.setInputMessageCount(prefix);
            log.info("Finalize {}: projection boundary recovered from envelope ({} messages)",
                    fresh.getRunId(), Integer.valueOf(prefix));
        }
        try {
            boolean projected = transcriptProjector.onRunTerminal(agentRunOf(fresh), checkpoint);
            outcome.setProjected(projected);
            outcome.setProjectionSettled(true);
            if (!projected) {
                outcome.setReason("not_eligible");
            }
        } catch (Exception e) {
            log.warn("Finalize: transcript projection failed for {}: {}",
                    fresh.getRunId(), e.toString());
            outcome.setProjected(false);
            outcome.setReason("projection_failed");
            throw new HostException(HostException.PROJECTION_FAILED, 500,
                    "transcript projection failed for " + fresh.getRunId());
        }
    }

    /**
     * What the frozen envelope says about this run's history view. A bounded
     * window changes the message count, so the full-log insertion point is
     * carried separately as {@code historyInsertIndex}. Missing values are
     * {@code null}/-1 so callers can treat them as "unknown".
     */
    private EnvelopeMeta envelopeMeta(String runId) {
        AgentRunEnvelopeEntity envelope;
        try {
            envelope = envelopeMapper.selectByRunId(runId);
        } catch (Exception e) {
            log.warn("Finalize: envelope read failed for {}: {}", runId, e.toString());
            throw new HostException(HostException.PROJECTION_FAILED, 500,
                    "envelope unreadable for " + runId);
        }
        if (envelope == null || envelope.getEnvelopeJson() == null
                || envelope.getEnvelopeJson().isEmpty()) {
            return new EnvelopeMeta(-1, null);
        }
        try {
            JsonNode root = objectMapper.readTree(envelope.getEnvelopeJson());
            JsonNode messages = root.path("messages");
            int messageCount = messages.isArray() ? messages.size() : -1;
            Integer insertIndex = null;
            JsonNode index = root.path("historyInsertIndex");
            if (index.isNumber()) {
                insertIndex = Integer.valueOf(index.intValue());
            } else if (index.isTextual()) {
                try {
                    insertIndex = Integer.valueOf(index.asText().trim());
                } catch (NumberFormatException ignored) {
                    // treat a malformed index as absent; fall back to the old boundary
                }
            }
            return new EnvelopeMeta(messageCount, insertIndex);
        } catch (Exception e) {
            log.warn("Finalize: envelope unreadable for {}: {}", runId, e.toString());
            throw new HostException(HostException.PROJECTION_FAILED, 500,
                    "envelope unreadable for " + runId);
        }
    }

    private static final class EnvelopeMeta {
        private final int messageCount;
        private final Integer historyInsertIndex;

        private EnvelopeMeta(int messageCount, Integer historyInsertIndex) {
            this.messageCount = messageCount;
            this.historyInsertIndex = historyInsertIndex;
        }
    }

    /** Prefer the full run (hot/JDBC store); fall back to the row we already have. */
    private AgentRun agentRunOf(AgentRunEntity entity) {
        try {
            AgentRun run = runStore.load(entity.getRunId());
            if (run != null) {
                // The hot copy may predate event appends (lastSeq=0). The row is
                // authoritative for status/seq; projection idempotency uses both.
                run.setStatus(entity.getStatus());
                run.setLastSeq(HostRuns.lastSeqOf(entity));
                return run;
            }
        } catch (Exception e) {
            log.debug("RunStore load failed for {}: {}", entity.getRunId(), e.toString());
        }
        AgentRun run = new AgentRun();
        run.setRunId(entity.getRunId());
        run.setConversationId(entity.getConversationId());
        run.setParentRunId(entity.getParentRunId());
        run.setUserId(entity.getUserId());
        run.setTenantId(entity.getTenantId());
        run.setModel(entity.getModel());
        run.setMode(entity.getMode());
        run.setStatus(entity.getStatus());
        run.setLastSeq(HostRuns.lastSeqOf(entity));
        run.setCreateTime(entity.getCreateTime() == null ? 0L : entity.getCreateTime().longValue());
        run.setUpdateTime(entity.getUpdateTime() == null ? 0L : entity.getUpdateTime().longValue());
        return run;
    }

    @Data
    public static class FinalizeOutcome {
        private boolean finalized;
        private boolean projected;
        private String status;
        private long terminalSeq;
        private String reason;
        /** True when the terminal hand-off is settled (projected or no target). */
        private boolean projectionSettled;
    }
}

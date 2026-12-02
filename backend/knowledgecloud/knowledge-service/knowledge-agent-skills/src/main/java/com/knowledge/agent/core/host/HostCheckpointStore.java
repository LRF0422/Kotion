package com.knowledge.agent.core.host;

import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.knowledge.agent.core.checkpoint.Checkpoint;
import com.knowledge.agent.core.checkpoint.CheckpointCodec;
import com.knowledge.agent.core.config.AgentCoreProperties;
import com.knowledge.agent.core.entity.AgentRunCheckpointEntity;
import com.knowledge.agent.core.entity.AgentRunEntity;
import com.knowledge.agent.core.mapper.AgentRunCheckpointMapper;
import com.knowledge.agent.core.mapper.AgentRunMapper;
import lombok.Data;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Component;

import java.util.Map;

/**
 * Checkpoint write for a client-owned run.
 *
 * <p>A checkpoint is the whole run state folded up to {@code seq}; the write is
 * therefore idempotent on {@code (runId, seq)} and <b>monotonic</b>: a delayed
 * older snapshot must never win. {@code WHERE seq <= ?} is the whole protection
 * — same seq rewrites (a retry after a lost response), a smaller one is refused.
 *
 * <p>Two shapes are accepted on the wire, because the two hosts differ:
 * <ul>
 *   <li>a Java-shaped {@code Checkpoint} (the state carries {@code messages},
 *       {@code inputMessageCount}, pending tool calls…) — it is normalized and
 *       stored so {@code DefaultCheckpointStore.load} and the transcript
 *       projector can read it;</li>
 *   <li>any other JSON object (the client engine's own state) — stored verbatim.
 *       It is recoverable by the host that wrote it, but not projectable on the
 *       server (see {@code RunTerminalStore}), which is why finalize verifies the
 *       shape before projecting.</li>
 * </ul>
 *
 * <p>The JDBC row is the only write: {@code DefaultCheckpointStore.load} already
 * prefers whichever of hot/JDBC has the higher {@code seq}, so there is no need
 * to touch Redis (and no way for a stale hot copy to shadow this one).
 */
@Slf4j
@Component
public class HostCheckpointStore {

    private final AgentRunCheckpointMapper checkpointMapper;
    private final AgentRunMapper runMapper;
    private final HostLeaseStore leaseStore;
    private final CheckpointCodec codec;
    private final AgentCoreProperties properties;
    /** Lenient view of the client payload: unknown fields are future state, not errors. */
    private final ObjectMapper lenientMapper;

    public HostCheckpointStore(AgentRunCheckpointMapper checkpointMapper,
                               AgentRunMapper runMapper,
                               HostLeaseStore leaseStore,
                               CheckpointCodec codec,
                               AgentCoreProperties properties,
                               ObjectMapper objectMapper) {
        this.checkpointMapper = checkpointMapper;
        this.runMapper = runMapper;
        this.leaseStore = leaseStore;
        this.codec = codec;
        this.properties = properties != null ? properties : new AgentCoreProperties();
        this.lenientMapper = (objectMapper != null ? objectMapper : new ObjectMapper()).copy()
                .configure(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES, false);
    }

    public PutOutcome put(AgentRunEntity run, PutCommand cmd) {
        if (!properties.getHost().isEnabled()) {
            throw new HostException(HostException.HOST_DISABLED, 503,
                    "client-host state API is disabled (agent.host.enabled=false)");
        }
        if (cmd == null || cmd.getState() == null) {
            throw HostException.badRequest("state is required");
        }
        String hostId = HostRuns.requireText(cmd.getHostId(), 128, "hostId");
        if (cmd.getFencingToken() == null) {
            throw HostException.badRequest("fencingToken is required");
        }
        long fencingToken = cmd.getFencingToken().longValue();
        long seq = cmd.getSeq() == null ? -1L : cmd.getSeq().longValue();
        if (seq < 0) {
            throw HostException.badRequest("seq must be >= 0");
        }

        // Fence first (and renew: a write is a heartbeat); terminal runs reject
        // every write, including the final checkpoint of a *different* host.
        leaseStore.renewOrThrow(run, hostId, fencingToken, cmd.getTtlMs());

        AgentRunEntity fresh = runMapper.selectByRunId(run.getRunId());
        long durableSeq = HostRuns.lastSeqOf(fresh);
        if (seq > durableSeq) {
            // A checkpoint may only fold up events that are already durable.
            throw HostException.badRequest("checkpoint seq " + seq
                    + " is ahead of the durable event log (lastSeq " + durableSeq
                    + "); append the events first");
        }

        String json = normalizeState(run.getRunId(), seq, cmd.getState());
        int maxBytes = properties.getHost().getMaxCheckpointBytes();
        if (maxBytes > 0 && json != null
                && json.getBytes(java.nio.charset.StandardCharsets.UTF_8).length > maxBytes) {
            throw HostException.badRequest("checkpoint state exceeds " + maxBytes
                    + " bytes; compact the transcript before saving");
        }
        long now = System.currentTimeMillis();

        int updated = checkpointMapper.updateIfNotNewer(run.getRunId(), seq, json, now);
        if (updated == 0) {
            int inserted = checkpointMapper.insertIfAbsent(run.getRunId(), seq, json, now);
            if (inserted == 0) {
                // Either a concurrent insert landed, or an older snapshot is still
                // in place. Retry the monotonic update once, then report the truth.
                updated = checkpointMapper.updateIfNotNewer(run.getRunId(), seq, json, now);
                if (updated == 0) {
                    AgentRunCheckpointEntity current =
                            checkpointMapper.selectByRunId(run.getRunId());
                    long currentSeq = current != null && current.getSeq() != null
                            ? current.getSeq().longValue() : 0L;
                    log.debug("Checkpoint for run {} refused: seq {} is older than {}",
                            run.getRunId(), seq, currentSeq);
                    PutOutcome stale = new PutOutcome();
                    stale.setSeq(currentSeq);
                    stale.setApplied(false);
                    stale.setReason("stale_seq");
                    return stale;
                }
            }
        }

        PutOutcome outcome = new PutOutcome();
        outcome.setSeq(seq);
        outcome.setApplied(true);
        return outcome;
    }

    /**
     * Store a Java-shaped checkpoint canonically; anything else verbatim.
     *
     * <p>The {@code messages} probe is deliberate: only a state that carries the
     * conversation can be projected into the session log later, and normalizing
     * it here keeps {@code runId}/{@code seq} consistent with the columns.
     */
    private String normalizeState(String runId, long seq, Object state) {
        if (state instanceof Map) {
            Map<?, ?> map = (Map<?, ?>) state;
            // A client engine state is identified by its own schema version and
            // is stored verbatim: converting it to the Java Checkpoint would drop
            // the fields the client needs to resume (schemaVersion, appliedInputIds,
            // maxSteps…). It still carries `messages` + `inputMessageCount`, so the
            // lenient Checkpoint codec can read it for transcript projection.
            if (map.get("schemaVersion") instanceof Number) {
                try {
                    return lenientMapper.writeValueAsString(state);
                } catch (Exception e) {
                    throw HostException.badRequest("state is not serializable: " + e.getMessage());
                }
            }
            if (map.get("messages") instanceof java.util.List) {
                try {
                    Checkpoint checkpoint = lenientMapper.convertValue(state, Checkpoint.class);
                    checkpoint.setRunId(runId);
                    checkpoint.setSeq(seq);
                    return codec.toJson(checkpoint);
                } catch (Exception e) {
                    log.warn("Checkpoint for run {} is not a Java Checkpoint ({}); storing verbatim",
                            runId, e.toString());
                }
            }
        }
        try {
            return lenientMapper.writeValueAsString(state);
        } catch (Exception e) {
            throw HostException.badRequest("state is not serializable: " + e.getMessage());
        }
    }

    /** Wire shape of {@code PUT /runs/:id/checkpoint} minus the owner (JWT). */
    @Data
    public static class PutCommand {
        private String hostId;
        private Long fencingToken;
        private Long seq;
        private Integer schemaVersion;
        private Object state;
        private Long ttlMs;
    }

    @Data
    public static class PutOutcome {
        private long seq;
        private boolean applied;
        private String reason;
    }
}
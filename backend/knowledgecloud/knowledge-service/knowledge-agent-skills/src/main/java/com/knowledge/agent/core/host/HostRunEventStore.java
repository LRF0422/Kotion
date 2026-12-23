package com.knowledge.agent.core.host;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.knowledge.agent.core.config.AgentCoreProperties;
import com.knowledge.agent.core.entity.AgentHostLeaseEntity;
import com.knowledge.agent.core.entity.AgentRunEntity;
import com.knowledge.agent.core.entity.AgentRunEventBatchEntity;
import com.knowledge.agent.core.entity.AgentRunEventEntity;
import com.knowledge.agent.core.event.RunEvents;
import com.knowledge.agent.core.mapper.AgentRunEventBatchMapper;
import com.knowledge.agent.core.mapper.AgentRunEventMapper;
import com.knowledge.agent.core.mapper.AgentRunMapper;
import lombok.Data;
import lombok.extern.slf4j.Slf4j;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.stereotype.Component;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Client-numbered event append — the only write path into a client-hosted run's
 * event log.
 *
 * <p>Three guarantees, each with a specific mechanism:
 *
 * <ul>
 *   <li><b>no holes</b> — a batch is accepted wholesale or not at all, and
 *       {@code baseSeq} must equal the server's {@code lastSeq} (CAS). A host
 *       never "skips ahead": a gap would silently invalidate every transcript
 *       projection downstream.</li>
 *   <li><b>no duplicates</b> — {@code batchId} is the idempotency key of the
 *       whole batch. A lost response is the normal case on mobile networks, and
 *       without this the retry would look exactly like a stale {@code baseSeq}:
 *       the client would renumber and write the same text twice.</li>
 *   <li><b>no resurrection</b> — a terminal event is absorbed into
 *       {@code agent_run.status} and every later batch is rejected
 *       ({@code AGENT_RUN_TERMINAL}), including one from a host whose token is
 *       still current.</li>
 * </ul>
 *
 * <p>Nothing here starts, resumes or drives a loop: the server stores events, it
 * does not run them.
 */
@Slf4j
@Component
public class HostRunEventStore {

    /** Written on every client-authored row, so a mixed log stays diagnosable. */
    public static final String ORIGIN_CLIENT = "client";

    private static final int MAX_ERROR_CHARS = 4000;
    private static final int MAX_FINISH_REASON_CHARS = 64;

    /** Every durable event type the protocol knows; anything else is a typo, not a new event. */
    private static final Set<String> ALLOWED_TYPES = Collections.unmodifiableSet(
            new HashSet<String>(Arrays.asList(
                    RunEvents.RUN_CREATED, RunEvents.STEP_STARTED, RunEvents.TEXT_DELTA,
                    RunEvents.REASONING_DELTA, RunEvents.TOOL_REQUESTED, RunEvents.TOOL_COMPLETED,
                    RunEvents.SUB_SPAWNED, RunEvents.SUB_COMPLETED, RunEvents.SUB_FAILED,
                    RunEvents.PLAN_PROPOSED, RunEvents.TODO_UPDATED, RunEvents.RUN_SUSPENDED,
                    RunEvents.RUN_COMPLETED, RunEvents.RUN_FAILED, RunEvents.RUN_CANCELLED,
                    RunEvents.USER_MESSAGE)));

    private static final Set<String> TERMINAL_TYPES = Collections.unmodifiableSet(
            new HashSet<String>(Arrays.asList(
                    RunEvents.RUN_COMPLETED, RunEvents.RUN_FAILED, RunEvents.RUN_CANCELLED)));

    private final RunEventAppendTx appendTx;
    private final AgentRunEventBatchMapper batchMapper;
    private final AgentRunEventMapper eventMapper;
    private final AgentRunMapper runMapper;
    private final HostLeaseStore leaseStore;
    private final AgentCoreProperties properties;
    private final ObjectMapper objectMapper;

    public HostRunEventStore(RunEventAppendTx appendTx,
                             AgentRunEventBatchMapper batchMapper,
                             AgentRunEventMapper eventMapper,
                             AgentRunMapper runMapper,
                             HostLeaseStore leaseStore,
                             AgentCoreProperties properties,
                             ObjectMapper objectMapper) {
        this.appendTx = appendTx;
        this.batchMapper = batchMapper;
        this.eventMapper = eventMapper;
        this.runMapper = runMapper;
        this.leaseStore = leaseStore;
        this.properties = properties != null ? properties : new AgentCoreProperties();
        this.objectMapper = objectMapper != null ? objectMapper : new ObjectMapper();
    }

    public AppendOutcome append(AgentRunEntity run, AppendCommand cmd) {
        if (!properties.getHost().isEnabled()) {
            throw new HostException(HostException.HOST_DISABLED, 503,
                    "client-host state API is disabled (agent.host.enabled=false)");
        }
        if (cmd == null) {
            throw HostException.badRequest("request body is required");
        }
        String hostId = HostRuns.requireText(cmd.getHostId(), 128, "hostId");
        if (cmd.getFencingToken() == null) {
            throw HostException.badRequest("fencingToken is required");
        }
        long fencingToken = cmd.getFencingToken().longValue();
        String batchId = HostRuns.requireText(cmd.getBatchId(), 64, "batchId");
        long baseSeq = cmd.getBaseSeq() == null ? 0L : cmd.getBaseSeq().longValue();
        if (baseSeq < 0) {
            throw HostException.badRequest("baseSeq must be >= 0");
        }
        List<Map<String, Object>> events = cmd.getEvents();
        if (events == null || events.isEmpty()) {
            throw HostException.badRequest("events must not be empty");
        }
        int count = events.size();
        if (count > properties.getHost().getMaxEventsPerBatch()) {
            throw HostException.badRequest("at most " + properties.getHost().getMaxEventsPerBatch()
                    + " events are accepted per batch (got " + count + ")");
        }

        // Fast path: this exact batch is already durable. Answering from the
        // stored row (instead of treating baseSeq as stale) is the whole point of
        // the batch table — the client must not renumber, or it duplicates text.
        AppendOutcome replayed = replayOf(run.getRunId(), batchId);
        if (replayed != null) {
            return replayed;
        }

        long now = System.currentTimeMillis();
        int maxBatchBytes = properties.getHost().getMaxBatchBytes();
        long batchBytes = 0L;
        List<AgentRunEventEntity> rows = new ArrayList<AgentRunEventEntity>(count);
        RunEventAppendTx.TerminalSignal terminal = null;
        for (int i = 0; i < count; i++) {
            Map<String, Object> event = events.get(i);
            if (event == null) {
                throw HostException.badRequest("event " + i + " is null");
            }
            Object rawType = event.get("type");
            String type = rawType == null ? null : String.valueOf(rawType);
            if (HostRuns.isBlank(type)) {
                throw HostException.badRequest("event " + i + " has no type");
            }
            if ("control.error".equals(type)) {
                throw HostException.badRequest(
                        "control.error is an out-of-band transport signal, never a durable event");
            }
            if (!ALLOWED_TYPES.contains(type)) {
                throw HostException.badRequest("unknown event type: " + type);
            }
            boolean isTerminal = TERMINAL_TYPES.contains(type);
            if (isTerminal && i != count - 1) {
                // Invariant I3: nothing may follow a terminal event, and "same
                // batch, different terminal" is the shape two hosts fight over.
                throw HostException.badRequest(
                        "a terminal event must be the last event of its batch");
            }

            long seq = baseSeq + i + 1;
            String payload = payloadJson(event);
            int maxPayload = properties.getHost().getMaxEventPayloadChars();
            if (maxPayload > 0 && payload != null && payload.length() > maxPayload) {
                throw HostException.badRequest("event " + i + " payload exceeds "
                        + maxPayload + " characters");
            }
            if (payload != null) {
                batchBytes += payload.getBytes(StandardCharsets.UTF_8).length;
                if (maxBatchBytes > 0 && batchBytes > maxBatchBytes) {
                    throw HostException.badRequest("event batch exceeds "
                            + maxBatchBytes + " bytes; split it into smaller batches");
                }
            }
            AgentRunEventEntity row = new AgentRunEventEntity();
            row.setRunId(run.getRunId());
            row.setSeq(Long.valueOf(seq));
            row.setEventType(type);
            row.setPayload(payload);
            row.setOrigin(ORIGIN_CLIENT);
            row.setIdempotencyKey(eventKey(cmd.getClientEventIds(), i, batchId, seq));
            row.setCreateTime(now);
            rows.add(row);

            if (isTerminal) {
                terminal = terminalSignal(type, event);
            }
        }

        AppendOutcome outcome;
        try {
            RunEventAppendTx.Accepted accepted = appendTx.append(run, hostId, fencingToken,
                    batchId, baseSeq, rows, terminal);
            outcome = new AppendOutcome();
            outcome.setFirstSeq(accepted.getFirstSeq());
            outcome.setLastSeq(accepted.getLastSeq());
            outcome.setAccepted(accepted.getAccepted());
            outcome.setReplayed(false);
        } catch (RunEventAppendTx.Rejected e) {
            // The CAS lost. Before calling it a conflict, rule out "an identical
            // batch committed a moment ago" — otherwise a lost response is
            // reported as a conflict and the client duplicates its events.
            AppendOutcome raced = replayOf(run.getRunId(), batchId);
            if (raced != null) {
                return raced;
            }
            throw diagnose(run.getRunId(), hostId, fencingToken, baseSeq, count);
        } catch (DuplicateKeyException e) {
            AppendOutcome raced = replayOf(run.getRunId(), batchId);
            if (raced != null) {
                return raced;
            }
            // A different batch already owns this range. That is a lost CAS,
            // not a malformed request: report the current lastSeq so the client
            // can re-read, renumber and retry instead of retrying a 400 forever.
            throw diagnose(run.getRunId(), hostId, fencingToken, baseSeq, count);
        }

        // Write-through renewal: a busy host renews by writing, which is the only
        // liveness signal a throttled background tab actually produces.
        leaseStore.touchQuietly(run.getRunId(), hostId, fencingToken, cmd.getTtlMs());
        log.debug("Run {} appended {} client event(s) as seq {}-{} (batch {})", run.getRunId(),
                outcome.getAccepted(), outcome.getFirstSeq(), outcome.getLastSeq(), batchId);
        return outcome;
    }

    // ==================== internals ====================

    /** Read a page of durable events for reattach/replay (client protocol read route). */
    public List<Map<String, Object>> readEvents(String runId, long afterSeq, int limit) {
        int bounded = Math.max(1, Math.min(limit, 1000));
        List<AgentRunEventEntity> rows = eventMapper.selectAfterSeq(runId,
                Math.max(0L, afterSeq), bounded);
        if (rows == null || rows.isEmpty()) {
            return Collections.emptyList();
        }
        List<Map<String, Object>> events = new ArrayList<Map<String, Object>>(rows.size());
        for (AgentRunEventEntity row : rows) {
            if (row == null) {
                continue;
            }
            Map<String, Object> event = new LinkedHashMap<String, Object>();
            if (row.getPayload() != null && !row.getPayload().trim().isEmpty()) {
                try {
                    Object parsed = objectMapper.readValue(row.getPayload(), Object.class);
                    if (parsed instanceof Map) {
                        for (Map.Entry<?, ?> entry : ((Map<?, ?>) parsed).entrySet()) {
                            if (entry.getKey() != null) {
                                event.put(String.valueOf(entry.getKey()), entry.getValue());
                            }
                        }
                    }
                } catch (Exception e) {
                    // A malformed row must not hide the rest of the replay; keep
                    // the type/seq header so the client can see the gap explicitly.
                    log.warn("Run {} event seq {} payload unreadable: {}",
                            runId, row.getSeq(), e.getMessage());
                }
            }
            event.put("type", row.getEventType());
            event.put("seq", row.getSeq());
            events.add(event);
        }
        return events;
    }

    private AppendOutcome replayOf(String runId, String batchId) {
        AgentRunEventBatchEntity batch = batchMapper.selectByBatch(runId, batchId);
        if (batch == null) {
            return null;
        }
        AppendOutcome outcome = new AppendOutcome();
        outcome.setFirstSeq(batch.getFirstSeq() == null ? 0L : batch.getFirstSeq().longValue());
        outcome.setLastSeq(batch.getLastSeq() == null ? 0L : batch.getLastSeq().longValue());
        outcome.setAccepted(batch.getEventCount() == null ? 0 : batch.getEventCount().intValue());
        outcome.setReplayed(true);
        return outcome;
    }

    /**
     * Translate a lost CAS into the one code the client must branch on. Order
     * matters: terminal beats seq-conflict (a terminal run's lastSeq is not a
     * renumber target), and a dead fence beats a seq conflict (the client has to
     * re-claim before any renumber is meaningful).
     */
    private HostException diagnose(String runId, String hostId, long fencingToken,
                                   long baseSeq, int count) {
        // Re-read both: the entity the caller passed may be older than the batch
        // that just won, and the lease may have moved to another host.
        AgentRunEntity current = runMapper.selectByRunId(runId);
        if (HostRuns.terminal(current)) {
            return HostException.runTerminal(runId, current.getStatus());
        }
        AgentHostLeaseEntity lease = leaseStore.current(runId);
        long now = System.currentTimeMillis();
        if (lease == null || !hostId.equals(lease.getHostId())
                || lease.getFencingToken() == null
                || lease.getFencingToken().longValue() != fencingToken
                || lease.getExpiresAt() == null || lease.getExpiresAt().longValue() <= now) {
            return HostException.leaseLost("fence " + fencingToken + " is not the live lease for run "
                    + runId + " (presented by host " + hostId + "); re-claim before appending");
        }
        long currentSeq = HostRuns.lastSeqOf(current);
        return HostException.seqConflict("baseSeq " + baseSeq + " does not match the run's lastSeq "
                + currentSeq + " (batch of " + count + " event(s) rejected); re-read the tail, "
                + "renumber and retry", currentSeq);
    }

    /** Serialize the event body without the two fields the row already carries. */
    private String payloadJson(Map<String, Object> event) {
        Map<String, Object> body = new LinkedHashMap<String, Object>(event);
        body.remove("type");
        body.remove("seq");
        try {
            return objectMapper.writeValueAsString(body);
        } catch (Exception e) {
            throw HostException.badRequest("event payload is not serializable: " + e.getMessage());
        }
    }

    private String eventKey(List<String> clientEventIds, int index, String batchId, long seq) {
        if (clientEventIds != null && index < clientEventIds.size()) {
            String id = HostRuns.trimToNull(clientEventIds.get(index), 128);
            if (id != null) {
                return id;
            }
        }
        return HostRuns.truncate(batchId + ":" + seq, 128);
    }

    private RunEventAppendTx.TerminalSignal terminalSignal(String type, Map<String, Object> event) {
        RunEventAppendTx.TerminalSignal signal = new RunEventAppendTx.TerminalSignal();
        if (RunEvents.RUN_COMPLETED.equals(type)) {
            signal.setStatus("COMPLETED");
            signal.setFinishReason(HostRuns.trimToNull(stringOf(event.get("finishReason")),
                    MAX_FINISH_REASON_CHARS));
        } else if (RunEvents.RUN_FAILED.equals(type)) {
            signal.setStatus("FAILED");
            signal.setErrorCode(HostRuns.trimToNull(stringOf(event.get("code")), 64));
            signal.setErrorMessage(HostRuns.truncate(stringOf(event.get("error")), MAX_ERROR_CHARS));
        } else {
            signal.setStatus("CANCELLED");
        }
        Object usage = event.get("usage");
        if (usage instanceof Map) {
            Map<?, ?> map = (Map<?, ?>) usage;
            signal.setPromptTokens(numberOf(map.get("promptTokens")));
            signal.setCompletionTokens(numberOf(map.get("completionTokens")));
            signal.setCachedPromptTokens(numberOf(map.get("cachedPromptTokens")));
        }
        return signal;
    }

    private static String stringOf(Object value) {
        return value == null ? null : String.valueOf(value);
    }

    /** Wire numbers may arrive as JSON strings (the platform serializes long as string). */
    private static Long numberOf(Object value) {
        if (value == null) {
            return null;
        }
        if (value instanceof Number) {
            return Long.valueOf(((Number) value).longValue());
        }
        try {
            return Long.valueOf(Long.parseLong(String.valueOf(value).trim()));
        } catch (Exception e) {
            return null;
        }
    }

    /** Wire shape of {@code AgentEventAppendRequest} minus the owner (JWT). */
    @Data
    public static class AppendCommand {
        private String hostId;
        private Long fencingToken;
        private String batchId;
        private Long baseSeq;
        private List<Map<String, Object>> events;
        private List<String> clientEventIds;
        private Long ttlMs;
    }

    /** Wire shape of {@code AgentEventAppendResult}. */
    @Data
    public static class AppendOutcome {
        private long firstSeq;
        private long lastSeq;
        private int accepted;
        private boolean replayed;
    }
}

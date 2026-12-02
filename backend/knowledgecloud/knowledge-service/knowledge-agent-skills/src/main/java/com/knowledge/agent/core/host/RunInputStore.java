package com.knowledge.agent.core.host;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.knowledge.agent.core.config.AgentCoreProperties;
import com.knowledge.agent.core.entity.AgentRunEntity;
import com.knowledge.agent.core.entity.AgentRunInputEntity;
import com.knowledge.agent.core.mapper.AgentRunInputMapper;
import lombok.Data;
import lombok.extern.slf4j.Slf4j;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.stereotype.Component;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

/**
 * Durable user intent for a run: the input inbox.
 *
 * <p>The boundary this class draws is the important part. Writing an input is a
 * <b>user action</b>, so it is authorised by ownership and may come from any
 * device the user is signed in on — no fence. Writing run <em>state</em>
 * (events, checkpoint) is the <em>executor's</em> job and needs the lease.
 * Merging the two into one permission model is what made
 * {@code POST /resume} "200 accepted but the payload was lost": the request was
 * accepted by a node that owned nothing.
 *
 * <p>Ordering at the consumer: consume an input at a safe boundary → append the
 * event → <b>then</b> ack. Reversed, a crash between the two loses a decision the
 * user already made.
 */
@Slf4j
@Component
public class RunInputStore {

    public static final String KIND_USER_MESSAGE = "user_message";
    public static final String KIND_TOOL_RESULTS = "tool_results";
    public static final String KIND_PLAN_DECISION = "plan_decision";
    public static final String KIND_BUDGET_DECISION = "budget_decision";

    public static final String STATUS_PENDING = "pending";
    public static final String STATUS_CONSUMED = "consumed";

    private static final Set<String> KINDS = Collections.unmodifiableSet(
            new HashSet<String>(Arrays.asList(KIND_USER_MESSAGE, KIND_TOOL_RESULTS,
                    KIND_PLAN_DECISION, KIND_BUDGET_DECISION)));

    private final AgentRunInputMapper inputMapper;
    private final HostLeaseStore leaseStore;
    private final AgentCoreProperties properties;
    private final ObjectMapper objectMapper;

    public RunInputStore(AgentRunInputMapper inputMapper,
                         HostLeaseStore leaseStore,
                         AgentCoreProperties properties,
                         ObjectMapper objectMapper) {
        this.inputMapper = inputMapper;
        this.leaseStore = leaseStore;
        this.properties = properties != null ? properties : new AgentCoreProperties();
        this.objectMapper = objectMapper != null ? objectMapper : new ObjectMapper();
    }

    /**
     * Append one input. A repeated {@code idempotencyKey} is not an error: the
     * stored row is returned with {@code duplicate=true} so a client that lost
     * the response can conclude "it is there" without a second write.
     */
    public AgentRunInputEntity append(AgentRunEntity run, AppendCommand cmd) {
        if (!properties.getHost().isEnabled()) {
            throw new HostException(HostException.HOST_DISABLED, 503,
                    "client-host state API is disabled (agent.host.enabled=false)");
        }
        if (cmd == null) {
            throw HostException.badRequest("request body is required");
        }
        String kind = HostRuns.requireText(cmd.getKind(), 24, "kind");
        if (!KINDS.contains(kind)) {
            throw HostException.badRequest("unknown input kind: " + kind
                    + " (expected user_message|tool_results|plan_decision|budget_decision)");
        }
        String idempotencyKey = HostRuns.requireText(cmd.getIdempotencyKey(), 128, "idempotencyKey");
        validatePayload(kind, cmd.getPayload());
        String inputId = HostRuns.trimToNull(cmd.getInputId(), 64);
        if (inputId == null) {
            inputId = "in_" + UUID.randomUUID().toString().replace("-", "");
        }

        long now = System.currentTimeMillis();
        AgentRunInputEntity entity = new AgentRunInputEntity();
        entity.setInputId(inputId);
        entity.setRunId(run.getRunId());
        entity.setTenantId(run.getTenantId());
        entity.setUserId(run.getUserId());
        entity.setKind(kind);
        String json = payloadJson(kind, cmd.getPayload());
        int maxPayload = properties.getHost().getMaxInputPayloadChars();
        if (maxPayload > 0 && json != null && json.length() > maxPayload) {
            throw HostException.badRequest("input payload exceeds " + maxPayload + " characters");
        }
        entity.setPayloadJson(json);
        entity.setIdempotencyKey(idempotencyKey);
        entity.setStatus(STATUS_PENDING);
        entity.setCreateTime(now);

        // A finished run may still receive a late input (the user pressed approve
        // just as the run ended). Keeping it is harmless and lets the UI see "it
        // arrived too late"; no host will ever consume it.
        try {
            inputMapper.insert(entity);
            return entity;
        } catch (DuplicateKeyException e) {
            AgentRunInputEntity existing = inputMapper.selectByKey(run.getRunId(), idempotencyKey);
            if (existing == null) {
                existing = inputMapper.selectByInputId(run.getRunId(), inputId);
            }
            if (existing == null) {
                throw HostException.badRequest("inputId " + inputId + " is already used");
            }
            existing.setDuplicate(true);
            return existing;
        } catch (org.springframework.dao.DataAccessException e) {
            throw new HostException(HostException.BAD_REQUEST, 500,
                    "failed to persist input: " + e.getMessage());
        }
    }

    /** Pending (or consumed) inputs, oldest first — the list claim hands to a new owner. */
    public List<AgentRunInputEntity> list(String runId, String status, int limit) {
        if (!properties.getHost().isEnabled()) {
            throw new HostException(HostException.HOST_DISABLED, 503,
                    "client-host state API is disabled (agent.host.enabled=false)");
        }
        int max = Math.max(1, properties.getHost().getMaxPendingInputs());
        int effective = limit <= 0 ? max : Math.min(limit, max);
        String filter = HostRuns.trimToNull(status, 16);
        if (filter == null) {
            filter = STATUS_PENDING;
        }
        List<AgentRunInputEntity> rows = inputMapper.selectByStatus(runId, filter, effective);
        return rows != null ? rows : Collections.<AgentRunInputEntity>emptyList();
    }

    public long countPending(String runId) {
        try {
            return inputMapper.countPending(runId);
        } catch (Exception e) {
            return 0L;
        }
    }

    /**
     * Mark inputs consumed. Must be called <b>after</b> the events that folded
     * them in are durable; the {@code status='pending'} guard makes a retry a
     * no-op instead of moving the timestamp.
     */
    public int ack(AgentRunEntity run, AckCommand cmd) {
        if (!properties.getHost().isEnabled()) {
            throw new HostException(HostException.HOST_DISABLED, 503,
                    "client-host state API is disabled (agent.host.enabled=false)");
        }
        if (cmd == null || cmd.getInputIds() == null || cmd.getInputIds().isEmpty()) {
            throw HostException.badRequest("inputIds must not be empty");
        }
        if (cmd.getFencingToken() == null) {
            throw HostException.badRequest("fencingToken is required");
        }
        String hostId = HostRuns.requireText(cmd.getHostId(), 128, "hostId");
        List<String> ids = new ArrayList<String>(cmd.getInputIds().size());
        for (String id : cmd.getInputIds()) {
            String trimmed = HostRuns.trimToNull(id, 64);
            if (trimmed != null) {
                ids.add(trimmed);
            }
        }
        if (ids.isEmpty()) {
            throw HostException.badRequest("inputIds must not be empty");
        }
        leaseStore.renewOrThrow(run, hostId, cmd.getFencingToken().longValue(), cmd.getTtlMs());
        return inputMapper.ack(run.getRunId(), ids, System.currentTimeMillis());
    }

    /**
     * Reject a malformed union member at the boundary. The engine parses this
     * payload as an {@code AgentRunInput}; a missing {@code content}/{@code results}
     * or a stringly-typed flag would otherwise fail the loop after the client
     * already got a 200.
     */
    private void validatePayload(String kind, Object payload) {
        if (payload == null) {
            throw HostException.badRequest("input payload is required for " + kind);
        }
        if (!(payload instanceof Map)) {
            throw HostException.badRequest("input payload must be an object");
        }
        Map<?, ?> body = (Map<?, ?>) payload;
        if (KIND_USER_MESSAGE.equals(kind)) {
            if (!(body.get("content") instanceof String)) {
                throw HostException.badRequest("user_message.content must be a string");
            }
            return;
        }
        if (KIND_TOOL_RESULTS.equals(kind)) {
            Object raw = body.get("results");
            if (!(raw instanceof List) || ((List<?>) raw).isEmpty()) {
                throw HostException.badRequest("tool_results.results must be a non-empty array");
            }
            List<?> results = (List<?>) raw;
            if (results.size() > 200) {
                throw HostException.badRequest("tool_results.results accepts at most 200 items");
            }
            for (int i = 0; i < results.size(); i++) {
                Object item = results.get(i);
                if (!(item instanceof Map)) {
                    throw HostException.badRequest("tool_results.results[" + i + "] must be an object");
                }
                Map<?, ?> result = (Map<?, ?>) item;
                if (HostRuns.isBlank(result.get("callId") == null ? null : String.valueOf(result.get("callId")))) {
                    throw HostException.badRequest("tool_results.results[" + i + "].callId is required");
                }
                if (!(result.get("ok") instanceof Boolean)) {
                    throw HostException.badRequest("tool_results.results[" + i + "].ok must be a boolean");
                }
            }
            return;
        }
        if (KIND_PLAN_DECISION.equals(kind)) {
            if (!(body.get("approved") instanceof Boolean)) {
                throw HostException.badRequest("plan_decision.approved must be a boolean");
            }
            return;
        }
        if (KIND_BUDGET_DECISION.equals(kind)) {
            if (!(body.get("granted") instanceof Boolean)) {
                throw HostException.badRequest("budget_decision.granted must be a boolean");
            }
        }
    }

    /**
     * Store the whole {@code AgentRunInput} union member: {@code {kind, ...body}},
     * so a reader can hand the parsed object straight to the loop.
     */
    private String payloadJson(String kind, Object payload) {
        Map<String, Object> body = new LinkedHashMap<String, Object>();
        body.put("kind", kind);
        if (payload instanceof Map) {
            Map<?, ?> map = (Map<?, ?>) payload;
            for (Map.Entry<?, ?> entry : map.entrySet()) {
                if (entry.getKey() != null && !"kind".equals(String.valueOf(entry.getKey()))) {
                    body.put(String.valueOf(entry.getKey()), entry.getValue());
                }
            }
        } else if (payload != null) {
            body.put("payload", payload);
        }
        try {
            return objectMapper.writeValueAsString(body);
        } catch (Exception e) {
            throw HostException.badRequest("input payload is not serializable: " + e.getMessage());
        }
    }

    /** Wire shape of {@code POST /runs/:id/inputs}. */
    @Data
    public static class AppendCommand {
        private String inputId;
        private String kind;
        private Object payload;
        private String idempotencyKey;
    }

    /** Wire shape of {@code POST /runs/:id/inputs/ack}. */
    @Data
    public static class AckCommand {
        private String hostId;
        private Long fencingToken;
        private List<String> inputIds;
        private Long ttlMs;
    }
}
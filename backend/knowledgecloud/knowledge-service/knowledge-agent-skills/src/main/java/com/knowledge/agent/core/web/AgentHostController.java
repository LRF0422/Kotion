package com.knowledge.agent.core.web;

import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.knowledge.agent.core.checkpoint.Checkpoint;
import com.knowledge.agent.core.config.AgentCoreProperties;
import com.knowledge.agent.core.entity.AgentHostLeaseEntity;
import com.knowledge.agent.core.entity.AgentRunCheckpointEntity;
import com.knowledge.agent.core.entity.AgentRunEntity;
import com.knowledge.agent.core.entity.AgentRunEnvelopeEntity;
import com.knowledge.agent.core.entity.AgentRunInputEntity;
import com.knowledge.agent.core.host.HostCheckpointStore;
import com.knowledge.agent.core.host.HostException;
import com.knowledge.agent.core.host.HostLeaseStore;
import com.knowledge.agent.core.host.HostRunEventStore;
import com.knowledge.agent.core.host.HostRuns;
import com.knowledge.agent.core.host.RunInputStore;
import com.knowledge.agent.core.host.RunTerminalStore;
import com.knowledge.agent.core.mapper.AgentHostLeaseMapper;
import com.knowledge.agent.core.mapper.AgentRunCheckpointMapper;
import com.knowledge.agent.core.mapper.AgentRunEnvelopeMapper;
import com.knowledge.agent.core.run.RunCancelFlag;
import com.knowledge.agent.core.run.TodoItem;
import com.knowledge.agent.core.task.SessionTaskStore;
import com.knowledge.agent.core.web.dto.AgentHostDtos;
import com.knowledge.core.tool.api.R;
import io.swagger.annotations.Api;
import io.swagger.annotations.ApiOperation;
import lombok.extern.slf4j.Slf4j;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Client-hosted run state API — "the server stores, the client computes".
 *
 * <pre>
 * POST /api/agent/v1/runs/{runId}/claim          become the writer (lease + fence)
 * POST /api/agent/v1/runs/{runId}/heartbeat      renew + control plane
 * POST /api/agent/v1/runs/{runId}/release        give the lease up
 * POST /api/agent/v1/runs/{runId}/events         append client-numbered events
 * GET  /api/agent/v1/runs/{runId}/events         read durable events after a seq
 * PUT  /api/agent/v1/runs/{runId}/checkpoint     monotonic snapshot write
 * POST /api/agent/v1/runs/{runId}/finalize       terminal hand-off (idempotent)
 * POST /api/agent/v1/runs/{runId}/inputs         user intent (no fence)
 * GET  /api/agent/v1/runs/{runId}/inputs         pending inputs
 * POST /api/agent/v1/runs/{runId}/inputs/ack     consume inputs (fence)
 * POST /api/agent/v1/runs/{runId}/todos          sync the session task index
 * GET  /api/agent/v1/runs/{runId}/state          one-round-trip recovery snapshot
 * </pre>
 *
 * <p>Paths match {@code AGENT_HOST_APIS} in `packages/common/src/ai/host/protocol.ts`
 * exactly, so there is one spelling of each route. Nothing here starts a loop:
 * {@code POST /runs} still creates-and-runs for {@code host=server} (the P2
 * switch is deliberately not part of this change).
 *
 * <p>Ownership always comes from the JWT — never from a body field. "Not found"
 * and "not yours" stay indistinguishable.
 */
@Api(tags = "Agent Host State (client-hosted runs)")
@Slf4j
@RestController
@RequestMapping("/api/agent/v1")
public class AgentHostController {

    private final HostRuns hostRuns;
    private final HostLeaseStore leaseStore;
    private final HostRunEventStore eventStore;
    private final HostCheckpointStore checkpointStore;
    private final RunInputStore inputStore;
    private final RunTerminalStore terminalStore;
    private final SessionTaskStore sessionTaskStore;
    private final AgentRunEnvelopeMapper envelopeMapper;
    private final RunCancelFlag cancelFlag;
    private final AgentRunCheckpointMapper checkpointMapper;
    private final AgentHostLeaseMapper leaseMapper;
    private final AgentCoreProperties properties;
    private final ObjectMapper objectMapper;
    private final ObjectMapper lenientMapper;

    public AgentHostController(HostRuns hostRuns,
                               HostLeaseStore leaseStore,
                               HostRunEventStore eventStore,
                               HostCheckpointStore checkpointStore,
                               RunInputStore inputStore,
                               RunTerminalStore terminalStore,
                               SessionTaskStore sessionTaskStore,
                               AgentRunEnvelopeMapper envelopeMapper,
                               RunCancelFlag cancelFlag,
                               AgentRunCheckpointMapper checkpointMapper,
                               AgentHostLeaseMapper leaseMapper,
                               AgentCoreProperties properties,
                               ObjectMapper objectMapper) {
        this.hostRuns = hostRuns;
        this.leaseStore = leaseStore;
        this.eventStore = eventStore;
        this.checkpointStore = checkpointStore;
        this.inputStore = inputStore;
        this.terminalStore = terminalStore;
        this.sessionTaskStore = sessionTaskStore;
        this.envelopeMapper = envelopeMapper;
        this.cancelFlag = cancelFlag;
        this.checkpointMapper = checkpointMapper;
        this.leaseMapper = leaseMapper;
        this.properties = properties != null ? properties : new AgentCoreProperties();
        this.objectMapper = objectMapper != null ? objectMapper : new ObjectMapper();
        this.lenientMapper = this.objectMapper.copy()
                .configure(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES, false);
    }

    // ==================== claim / heartbeat / release ====================

    @ApiOperation("Claim a run (lease + fence + full recovery material)")
    @PostMapping("/runs/{runId}/claim")
    public R<AgentHostDtos.ClaimResponse> claim(@PathVariable String runId,
                                                @RequestBody(required = false) AgentHostDtos.ClaimRequest request) {
        AgentStateIdentity.Identity identity = AgentStateIdentity.require();
        AgentRunEntity run = hostRuns.require(identity.tenantId, identity.userId, runId);
        HostLeaseStore.ClaimCommand cmd = new HostLeaseStore.ClaimCommand();
        if (request != null) {
            cmd.setHostId(request.getHostId());
            cmd.setDeviceId(request.getDeviceId());
            cmd.setTtlMs(request.getTtlMs());
            cmd.setAvailableTools(request.getAvailableTools());
            cmd.setProtocolVersion(request.getProtocolVersion());
            cmd.setTakeover(request.isTakeover());
            cmd.setPlatform(request.getPlatform());
            cmd.setAppVersion(request.getAppVersion());
        }
        HostLeaseStore.Lease lease = leaseStore.claim(run, cmd);

        AgentRunEntity fresh = hostRuns.reload(runId);
        AgentHostDtos.ClaimResponse response = new AgentHostDtos.ClaimResponse();
        response.setProtocolVersion(properties.getHost().getProtocolVersion());
        response.setLease(lease);
        response.setStatus(HostRuns.statusOf(fresh));
        response.setSuspendReason(fresh == null ? null : fresh.getSuspendReason());
        response.setLastSeq(HostRuns.lastSeqOf(fresh));
        AgentRunEnvelopeEntity envelope = envelopeMapper.selectByRunId(runId);
        AgentRunCheckpointEntity checkpoint = checkpointMapper.selectByRunId(runId);
        response.setCheckpoint(toCheckpointView(runId, checkpoint));
        if (envelope != null && envelope.getEnvelopeJson() != null) {
            response.setEnvelope(parseJson(envelope.getEnvelopeJson()));
            response.setEnvelopeSource("stored");
        } else {
            // A run created by the server-side path has no frozen envelope. Rebuild
            // the same shape from the run row + checkpoint so a host can still
            // adopt it (tool specs and messages are in the snapshot).
            response.setEnvelope(synthesizeEnvelope(fresh != null ? fresh : run, checkpoint));
            response.setEnvelopeSource("checkpoint");
        }
        response.setPendingInputs(toInputViews(inputStore.list(runId,
                RunInputStore.STATUS_PENDING, properties.getHost().getMaxPendingInputs())));
        return R.data(response);
    }

    @ApiOperation("Renew the run lease (also reports cancel / pending inputs / terminal)")
    @PostMapping("/runs/{runId}/heartbeat")
    public R<AgentHostDtos.HeartbeatResponse> heartbeat(
            @PathVariable String runId,
            @RequestBody(required = false) AgentHostDtos.HeartbeatRequest request) {
        AgentStateIdentity.Identity identity = AgentStateIdentity.require();
        AgentRunEntity run = hostRuns.require(identity.tenantId, identity.userId, runId);
        if (request == null || request.getFencingToken() == null) {
            throw HostException.badRequest("hostId and fencingToken are required");
        }
        HostLeaseStore.HeartbeatOutcome outcome = leaseStore.heartbeat(run,
                request.getHostId(), request.getFencingToken().longValue(), request.getTtlMs());
        AgentHostDtos.HeartbeatResponse response = new AgentHostDtos.HeartbeatResponse();
        response.setLease(outcome.getLease());
        // The legacy flag is how a cancel from another device reaches the
        // owning client without writing run state from the server.
        response.setCancelRequested(outcome.isCancelRequested() || cancelFlag.isMarked(runId));
        response.setPendingInputCount(outcome.getPendingInputCount());
        response.setTerminal(outcome.isTerminal());
        return R.data(response);
    }

    @ApiOperation("Release the run lease (idempotent)")
    @PostMapping("/runs/{runId}/release")
    public R<Map<String, Object>> release(@PathVariable String runId,
                                          @RequestBody(required = false) AgentHostDtos.ReleaseRequest request) {
        AgentStateIdentity.Identity identity = AgentStateIdentity.require();
        AgentRunEntity run = hostRuns.require(identity.tenantId, identity.userId, runId);
        if (request == null || request.getFencingToken() == null) {
            throw HostException.badRequest("hostId and fencingToken are required");
        }
        leaseStore.release(run, request.getHostId(), request.getFencingToken().longValue());
        Map<String, Object> data = new LinkedHashMap<String, Object>();
        data.put("runId", runId);
        data.put("released", true);
        return R.data(data);
    }

    // ==================== events / checkpoint ====================

    @ApiOperation("Append client-numbered run events (batch idempotent)")
    @PostMapping("/runs/{runId}/events")
    public R<AgentHostDtos.AppendEventsResponse> appendEvents(
            @PathVariable String runId,
            @RequestBody(required = false) AgentHostDtos.AppendEventsRequest request) {
        AgentStateIdentity.Identity identity = AgentStateIdentity.require();
        AgentRunEntity run = hostRuns.require(identity.tenantId, identity.userId, runId);
        if (request == null) {
            throw HostException.badRequest("request body is required");
        }
        HostRunEventStore.AppendCommand cmd = new HostRunEventStore.AppendCommand();
        cmd.setHostId(request.getHostId());
        cmd.setFencingToken(request.getFencingToken());
        cmd.setBatchId(request.getBatchId());
        cmd.setBaseSeq(request.getBaseSeq());
        cmd.setEvents(request.getEvents());
        cmd.setClientEventIds(request.getClientEventIds());
        cmd.setTtlMs(request.getTtlMs());
        HostRunEventStore.AppendOutcome outcome = eventStore.append(run, cmd);

        AgentHostDtos.AppendEventsResponse response = new AgentHostDtos.AppendEventsResponse();
        response.setFirstSeq(outcome.getFirstSeq());
        response.setLastSeq(outcome.getLastSeq());
        response.setAccepted(outcome.getAccepted());
        response.setReplayed(outcome.isReplayed());
        return R.data(response);
    }

    @ApiOperation("Read durable run events after a sequence (reattach replay)")
    @GetMapping("/runs/{runId}/events")
    public R<List<Map<String, Object>>> readEvents(
            @PathVariable String runId,
            @RequestParam(name = "afterSeq", defaultValue = "0") long afterSeq,
            @RequestParam(name = "limit", defaultValue = "500") int limit) {
        AgentStateIdentity.Identity identity = AgentStateIdentity.require();
        hostRuns.require(identity.tenantId, identity.userId, runId);
        return R.data(eventStore.readEvents(runId, afterSeq, limit));
    }

    @ApiOperation("Write a checkpoint (idempotent per (runId, seq), never regresses)")
    @PutMapping("/runs/{runId}/checkpoint")
    public R<AgentHostDtos.PutCheckpointResponse> putCheckpoint(
            @PathVariable String runId,
            @RequestBody(required = false) AgentHostDtos.PutCheckpointRequest request) {
        AgentStateIdentity.Identity identity = AgentStateIdentity.require();
        AgentRunEntity run = hostRuns.require(identity.tenantId, identity.userId, runId);
        if (request == null) {
            throw HostException.badRequest("request body is required");
        }
        HostCheckpointStore.PutCommand cmd = new HostCheckpointStore.PutCommand();
        cmd.setHostId(request.getHostId());
        cmd.setFencingToken(request.getFencingToken());
        cmd.setSeq(request.getSeq());
        cmd.setSchemaVersion(request.getSchemaVersion());
        cmd.setState(request.getState());
        cmd.setTtlMs(request.getTtlMs());
        HostCheckpointStore.PutOutcome outcome = checkpointStore.put(run, cmd);

        AgentHostDtos.PutCheckpointResponse response = new AgentHostDtos.PutCheckpointResponse();
        response.setSeq(outcome.getSeq());
        response.setApplied(outcome.isApplied());
        response.setReason(outcome.getReason());
        return R.data(response);
    }

    // ==================== finalize ====================

    @ApiOperation("Finalize a terminal run (idempotent: projects at most once)")
    @PostMapping("/runs/{runId}/finalize")
    public R<AgentHostDtos.FinalizeResponse> finalize(
            @PathVariable String runId,
            @RequestBody(required = false) AgentHostDtos.FinalizeRequest request) {
        AgentStateIdentity.Identity identity = AgentStateIdentity.require();
        AgentRunEntity run = hostRuns.require(identity.tenantId, identity.userId, runId);
        // A stale device must not project its own transcript over the canonical
        // session log. If a lease exists, the caller must still own it. A run
        // whose lease already expired (no row) may still finalize its terminal
        // event, so cleanup is never blocked.
        AgentHostLeaseEntity lease = leaseStore.current(runId);
        if (lease != null) {
            if (request == null || request.getHostId() == null
                    || request.getFencingToken() == null
                    || !request.getHostId().equals(lease.getHostId())
                    || request.getFencingToken().longValue() != lease.getFencingToken()) {
                throw new HostException(HostException.LEASE_LOST, 409,
                        "lease fence does not match the current owner of run " + runId);
            }
        }
        Checkpoint projection = null;
        if (request != null && request.getMessages() != null
                && !request.getMessages().isEmpty()) {
            projection = new Checkpoint();
            projection.setMessages(request.getMessages());
            projection.setInputMessageCount(request.getInputMessageCount() == null
                    ? 0 : request.getInputMessageCount().intValue());
            projection.setSchemaVersion(request.getSchemaVersion());
            // The client projection is the best source, but it must not become
            // an unbounded LONGTEXT write. Fall back to the stored (compacted)
            // checkpoint when the finalize payload itself is too large.
            try {
                int bytes = objectMapper.writeValueAsBytes(request.getMessages()).length;
                int max = properties.getHost().getMaxCheckpointBytes();
                if (max > 0 && bytes > max) {
                    log.warn("Finalize {}: dropping oversized client projection ({} bytes > {})",
                            runId, Integer.valueOf(bytes), Integer.valueOf(max));
                    projection = null;
                }
            } catch (Exception e) {
                log.warn("Finalize {}: could not size client projection: {}", runId, e.toString());
                projection = null;
            }
        }
        RunTerminalStore.FinalizeOutcome outcome = terminalStore.finalizeRun(run,
                request == null ? null : request.getBaseSeq(), projection);

        AgentHostDtos.FinalizeResponse response = new AgentHostDtos.FinalizeResponse();
        response.setFinalized(outcome.isFinalized());
        response.setProjected(outcome.isProjected());
        response.setStatus(outcome.getStatus());
        response.setTerminalSeq(outcome.getTerminalSeq());
        response.setReason(outcome.getReason());
        return R.data(response);
    }

    // ==================== inputs ====================

    @ApiOperation("Append a durable input (user intent; ownership, not lease)")
    @PostMapping("/runs/{runId}/inputs")
    public R<AgentHostDtos.InputView> appendInput(
            @PathVariable String runId,
            @RequestBody(required = false) AgentHostDtos.AppendInputRequest request) {
        AgentStateIdentity.Identity identity = AgentStateIdentity.require();
        AgentRunEntity run = hostRuns.require(identity.tenantId, identity.userId, runId);
        if (request == null) {
            throw HostException.badRequest("request body is required");
        }
        RunInputStore.AppendCommand cmd = new RunInputStore.AppendCommand();
        cmd.setInputId(request.getInputId());
        String kind = request.getKind();
        Object payload = request.getPayload();
        if (request.getInput() instanceof Map) {
            Map<?, ?> input = (Map<?, ?>) request.getInput();
            Object kindValue = input.get("kind");
            if (kindValue != null) {
                kind = String.valueOf(kindValue);
            }
            // Store the whole object; RunInputStore.payloadJson copies every
            // field except `kind`, so the contract shape round-trips.
            payload = input;
        }
        cmd.setKind(kind);
        cmd.setPayload(payload);
        cmd.setIdempotencyKey(request.getIdempotencyKey());
        return R.data(toInputView(inputStore.append(run, cmd)));
    }

    @ApiOperation("List a run's inputs (pending by default)")
    @GetMapping("/runs/{runId}/inputs")
    public R<List<AgentHostDtos.InputView>> listInputs(
            @PathVariable String runId,
            @RequestParam(name = "status", required = false) String status,
            @RequestParam(name = "limit", defaultValue = "0") int limit) {
        AgentStateIdentity.Identity identity = AgentStateIdentity.require();
        hostRuns.require(identity.tenantId, identity.userId, runId);
        return R.data(toInputViews(inputStore.list(runId, status, limit)));
    }

    @ApiOperation("Acknowledge inputs the host has already folded into events")
    @PostMapping("/runs/{runId}/inputs/ack")
    public R<AgentHostDtos.AckInputsResponse> ackInputs(
            @PathVariable String runId,
            @RequestBody(required = false) AgentHostDtos.AckInputsRequest request) {
        AgentStateIdentity.Identity identity = AgentStateIdentity.require();
        AgentRunEntity run = hostRuns.require(identity.tenantId, identity.userId, runId);
        if (request == null) {
            throw HostException.badRequest("request body is required");
        }
        RunInputStore.AckCommand cmd = new RunInputStore.AckCommand();
        cmd.setHostId(request.getHostId());
        cmd.setFencingToken(request.getFencingToken());
        cmd.setInputIds(request.getInputIds());
        cmd.setTtlMs(request.getTtlMs());
        AgentHostDtos.AckInputsResponse response = new AgentHostDtos.AckInputsResponse();
        response.setAcked(inputStore.ack(run, cmd));
        return R.data(response);
    }

    // ==================== todos ====================

    /**
     * Keep the cross-session task index in step with the client's
     * {@code update_todos}.
     *
     * <p>The fence is optional for backward compatibility but, when supplied,
     * it is validated and renews the lease ("a write is a heartbeat"): a tab
     * that lost the lease must not overwrite the live tab's task index. Storage
     * failure is still swallowed ({@code synced=false} + reason), because a
     * broken auxiliary index must never fail the run.
     */
    @ApiOperation("Sync the session task index from a client update_todos")
    @PostMapping("/runs/{runId}/todos")
    public R<AgentHostDtos.SyncTodosResponse> syncTodos(
            @PathVariable String runId,
            @RequestBody(required = false) AgentHostDtos.SyncTodosRequest request) {
        AgentStateIdentity.Identity identity = AgentStateIdentity.require();
        AgentRunEntity run = hostRuns.require(identity.tenantId, identity.userId, runId);

        if (request != null && request.getFencingToken() != null) {
            if (HostRuns.isBlank(request.getHostId())) {
                throw HostException.badRequest("hostId is required with fencingToken");
            }
            leaseStore.renewOrThrow(run, request.getHostId().trim(),
                    request.getFencingToken(), null);
        }

        AgentHostDtos.SyncTodosResponse response = new AgentHostDtos.SyncTodosResponse();
        response.setSessionId(run.getConversationId());
        List<TodoItem> items = new ArrayList<TodoItem>();
        if (request != null && request.getItems() != null) {
            int max = Math.max(1, properties.getHost().getMaxTodoItems());
            for (AgentHostDtos.TodoItemInput item : request.getItems()) {
                if (item == null || items.size() >= max) {
                    continue;
                }
                if (HostRuns.isBlank(item.getId()) || HostRuns.isBlank(item.getTitle())) {
                    continue;
                }
                items.add(TodoItem.of(item.getId().trim(),
                        HostRuns.truncate(item.getTitle().trim(), 512), item.getStatus()));
            }
        }
        try {
            sessionTaskStore.replaceSnapshot(identity.tenantId, identity.userId,
                    run.getConversationId(), run.getRunId(), items);
            response.setSynced(true);
            response.setCount(items.size());
        } catch (Exception e) {
            log.warn("Session task sync failed (run={}, session={}): {}",
                    runId, run.getConversationId(), e.toString());
            response.setSynced(false);
            response.setCount(items.size());
            response.setReason("storage_failed");
        }
        return R.data(response);
    }

    // ==================== state snapshot ====================

    @ApiOperation("One-round-trip recovery snapshot (run + lease + checkpoint + inputs)")
    @GetMapping("/runs/{runId}/state")
    public R<AgentHostDtos.RunStateSnapshot> state(@PathVariable String runId) {
        AgentStateIdentity.Identity identity = AgentStateIdentity.require();
        AgentRunEntity run = hostRuns.require(identity.tenantId, identity.userId, runId);
        AgentHostDtos.RunStateSnapshot snapshot = new AgentHostDtos.RunStateSnapshot();
        snapshot.setRunId(run.getRunId());
        snapshot.setConversationId(run.getConversationId());
        snapshot.setStatus(HostRuns.statusOf(run));
        snapshot.setSuspendReason(run.getSuspendReason());
        snapshot.setHost(run.getHost() == null ? HostRuns.HOST_CLIENT : run.getHost());
        snapshot.setLastSeq(HostRuns.lastSeqOf(run));
        snapshot.setCheckpoint(toCheckpointView(runId, checkpointMapper.selectByRunId(runId)));
        snapshot.setPendingInputs(toInputViews(inputStore.list(runId,
                RunInputStore.STATUS_PENDING, properties.getHost().getMaxPendingInputs())));
        com.knowledge.agent.core.entity.AgentHostLeaseEntity lease = leaseMapper.select("run", runId);
        if (lease != null && lease.getExpiresAt() != null
                && lease.getExpiresAt().longValue() > System.currentTimeMillis()) {
            HostLeaseStore.Lease view = new HostLeaseStore.Lease();
            view.setRunId(runId);
            view.setHostId(lease.getHostId());
            view.setDeviceId(lease.getDeviceId());
            view.setFencingToken(lease.getFencingToken() == null ? 0L : lease.getFencingToken().longValue());
            view.setTtlMs(properties.getHost().getTtlMs());
            view.setAcquiredAt(lease.getUpdateTime() == null ? 0L : lease.getUpdateTime().longValue());
            view.setExpiresAt(lease.getExpiresAt().longValue());
            snapshot.setLease(view);
        }
        return R.data(snapshot);
    }

    // ==================== internals ====================

    private AgentHostDtos.CheckpointView toCheckpointView(String runId,
                                                          AgentRunCheckpointEntity entity) {
        if (entity == null) {
            return null;
        }
        AgentHostDtos.CheckpointView view = new AgentHostDtos.CheckpointView();
        view.setRunId(runId);
        view.setSeq(entity.getSeq() == null ? 0L : entity.getSeq().longValue());
        Object state = parseJson(entity.getStateJson());
        int schemaVersion = 1;
        if (state instanceof Map) {
            Object version = ((Map<?, ?>) state).get("schemaVersion");
            if (version instanceof Number) {
                schemaVersion = ((Number) version).intValue();
            }
        }
        view.setSchemaVersion(schemaVersion);
        view.setState(state);
        view.setUpdatedAt(entity.getCreateTime());
        return view;
    }

    private List<AgentHostDtos.InputView> toInputViews(List<AgentRunInputEntity> rows) {
        List<AgentHostDtos.InputView> views = new ArrayList<AgentHostDtos.InputView>();
        if (rows != null) {
            for (AgentRunInputEntity row : rows) {
                if (row != null) {
                    views.add(toInputView(row));
                }
            }
        }
        return views;
    }

    private AgentHostDtos.InputView toInputView(AgentRunInputEntity row) {
        AgentHostDtos.InputView view = new AgentHostDtos.InputView();
        view.setId(row.getInputId());
        view.setRunId(row.getRunId());
        view.setKind(row.getKind());
        view.setInput(parseJson(row.getPayloadJson()));
        view.setIdempotencyKey(row.getIdempotencyKey());
        view.setStatus(row.getStatus());
        view.setCreatedAt(row.getCreateTime());
        view.setConsumedAt(row.getConsumedAt());
        view.setDuplicate(row.isDuplicate());
        return view;
    }

    private Object parseJson(String json) {
        if (json == null || json.trim().isEmpty()) {
            return null;
        }
        try {
            return lenientMapper.readValue(json, Object.class);
        } catch (Exception e) {
            return json;
        }
    }

    /** Best-effort AgentRunEnvelope for a run whose envelope was never frozen. */
    private Map<String, Object> synthesizeEnvelope(AgentRunEntity run,
                                                   AgentRunCheckpointEntity checkpointEntity) {
        Map<String, Object> envelope = new LinkedHashMap<String, Object>();
        envelope.put("runId", run.getRunId());
        envelope.put("conversationId", run.getConversationId());
        envelope.put("parentRunId", run.getParentRunId());
        envelope.put("host", run.getHost() == null ? HostRuns.HOST_CLIENT : run.getHost());
        envelope.put("model", run.getModel());
        envelope.put("mode", run.getMode() == null ? "execute" : run.getMode());
        envelope.put("spaceId", run.getSpaceId());
        envelope.put("pageId", run.getPageId());
        envelope.put("createdAt", run.getCreateTime());
        if (run.getHistoryInsertIndex() != null) {
            envelope.put("historyInsertIndex", run.getHistoryInsertIndex());
        }

        Checkpoint checkpoint = checkpointOf(checkpointEntity);
        if (checkpoint != null) {
            envelope.put("messages", checkpoint.getMessages());
            envelope.put("toolCatalog", checkpoint.getClientTools());
            envelope.put("deferredTools", checkpoint.getDeferredTools());
            envelope.put("temperature", checkpoint.getTemperature());
            envelope.put("maxTokens", checkpoint.getMaxTokens());
            envelope.put("maxSteps", checkpoint.getMaxSteps());
            envelope.put("noTools", checkpoint.isNoTools());
        } else {
            envelope.put("messages", new ArrayList<Object>());
            envelope.put("toolCatalog", new ArrayList<Object>());
        }
        envelope.put("skills", new ArrayList<Object>());
        return envelope;
    }

    /**
     * Only a Java-shaped checkpoint can supply an envelope (messages + tool
     * specs). Anything else yields {@code null} rather than a half envelope.
     */
    private Checkpoint checkpointOf(AgentRunCheckpointEntity entity) {
        if (entity == null || entity.getStateJson() == null) {
            return null;
        }
        try {
            Checkpoint checkpoint = lenientMapper.readValue(entity.getStateJson(), Checkpoint.class);
            if (checkpoint.getMessages() == null || checkpoint.getMessages().isEmpty()) {
                return null;
            }
            return checkpoint;
        } catch (Exception e) {
            return null;
        }
    }
}

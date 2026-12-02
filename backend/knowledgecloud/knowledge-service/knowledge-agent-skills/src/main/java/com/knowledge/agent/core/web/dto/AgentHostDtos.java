package com.knowledge.agent.core.web.dto;

import com.knowledge.agent.api.dto.ChatMessage;
import com.knowledge.agent.core.host.HostLeaseStore;
import lombok.Data;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * Wire contract of the client-host run state API
 * ({@code packages/common/src/ai/host/protocol.ts} + {@code AGENT_HOST_APIS}).
 *
 * <p>Shapes mirror the TypeScript interfaces one-to-one, because both sides are
 * written against the same document: {@code AgentRunClaimResult},
 * {@code AgentEventAppendRequest/Result}, {@code AgentHeartbeatResult},
 * {@code AgentRunCheckpoint}, {@code AgentRunInputRecord}.
 */
public final class AgentHostDtos {

    private AgentHostDtos() {
    }

    // ==================== claim ====================

    @Data
    public static class ClaimRequest {
        private String hostId;
        /** Same tab reloading: replace the old page's lease instead of being refused. */
        private boolean takeover;
        private String deviceId;
        private Long ttlMs;
        /** Tool names this host can actually execute (capability advertisement). */
        private List<String> availableTools;
        private Integer protocolVersion;
        /** web|desktop|mobile — recorded in agent_client. */
        private String platform;
        private String appVersion;
    }

    @Data
    public static class ClaimResponse {
        private int protocolVersion;
        private HostLeaseStore.Lease lease;
        /** Serialized AgentRunEnvelope: frozen at creation, or rebuilt from the checkpoint. */
        private Object envelope;
        /** stored|checkpoint — tells the client how much to trust the envelope. */
        private String envelopeSource;
        private String status;
        private String suspendReason;
        private long lastSeq;
        private CheckpointView checkpoint;
        private List<InputView> pendingInputs = new ArrayList<InputView>();
    }

    @Data
    public static class CheckpointView {
        private String runId;
        private long seq;
        private Integer schemaVersion;
        private Object state;
        private Long updatedAt;
    }

    // ==================== heartbeat / release ====================

    @Data
    public static class HeartbeatRequest {
        private String hostId;
        private Long fencingToken;
        private Long ttlMs;
        /** Optional progress report; informational only (the server owns lastSeq). */
        private Long lastSeq;
    }

    @Data
    public static class HeartbeatResponse {
        private HostLeaseStore.Lease lease;
        private boolean cancelRequested;
        private long pendingInputCount;
        private boolean terminal;
    }

    @Data
    public static class ReleaseRequest {
        private String hostId;
        private Long fencingToken;
        private String reason;
    }

    // ==================== events ====================

    @Data
    public static class AppendEventsRequest {
        private String hostId;
        private Long fencingToken;
        private String batchId;
        private Long baseSeq;
        /** Flat events ({@code {type, ...payload}}), exactly as streamed over SSE. */
        private List<Map<String, Object>> events;
        private List<String> clientEventIds;
        private Long ttlMs;
    }

    @Data
    public static class AppendEventsResponse {
        private long firstSeq;
        private long lastSeq;
        private int accepted;
        private boolean replayed;
    }

    // ==================== checkpoint ====================

    @Data
    public static class PutCheckpointRequest {
        private String hostId;
        private Long fencingToken;
        private Long seq;
        private Integer schemaVersion;
        private Object state;
        private Long ttlMs;
    }

    @Data
    public static class PutCheckpointResponse {
        private long seq;
        private boolean applied;
        private String reason;
    }

    // ==================== finalize ====================

    @Data
    public static class FinalizeRequest {
        /** Present on current clients; lets the server reject a fenced-off owner. */
        private String hostId;
        private Long fencingToken;
        private Long baseSeq;
        /**
         * The client's final transcript slice. When present the projector uses
         * it directly, so a refused/stale checkpoint cannot lose the answer.
         */
        private List<ChatMessage> messages;
        private Integer inputMessageCount;
        private Integer schemaVersion;
    }

    @Data
    public static class FinalizeResponse {
        private boolean finalized;
        private boolean projected;
        private String status;
        private long terminalSeq;
        private String reason;
    }

    // ==================== inputs ====================

    @Data
    public static class AppendInputRequest {
        private String inputId;
        /** Contract shape: the AgentRunInput object, including its {@code kind}. */
        private Object input;
        /** Legacy shape kept for compatibility: kind + payload separately. */
        private String kind;
        private Object payload;
        private String idempotencyKey;
    }

    @Data
    public static class InputView {
        /** Contract field name ({@code id}); {@code inputId} was the first draft. */
        private String id;
        private String runId;
        private String kind;
        private Object input;
        private String idempotencyKey;
        private String status;
        private Long createdAt;
        private Long consumedAt;
        private boolean duplicate;
    }

    @Data
    public static class AckInputsRequest {
        private String hostId;
        private Long fencingToken;
        private List<String> inputIds;
        private Long ttlMs;
    }

    @Data
    public static class AckInputsResponse {
        private int acked;
    }

    @Data
    public static class InputListView {
        private int count;
        private List<InputView> inputs = new ArrayList<InputView>();
    }

    // ==================== todos ====================

    @Data
    public static class TodoItemInput {
        private String id;
        private String title;
        private String status;
    }

    @Data
    public static class SyncTodosRequest {
        private List<TodoItemInput> items;
        /** Optional single-writer fence; when present it must match the live lease. */
        private String hostId;
        private Long fencingToken;
    }

    @Data
    public static class SyncTodosResponse {
        private boolean synced;
        private int count;
        private String sessionId;
        private String reason;
    }

    // ==================== state snapshot ====================

    @Data
    public static class RunStateSnapshot {
        private String runId;
        private String conversationId;
        private String status;
        private String suspendReason;
        private String host;
        private long lastSeq;
        private HostLeaseStore.Lease lease;
        private CheckpointView checkpoint;
        private List<InputView> pendingInputs = new ArrayList<InputView>();
    }
}
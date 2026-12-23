package com.knowledge.agent.core.supervisor;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.knowledge.agent.api.dto.ChatMessage;
import com.knowledge.agent.core.checkpoint.Checkpoint;
import com.knowledge.agent.core.checkpoint.CheckpointStore;
import com.knowledge.agent.core.config.AgentCoreProperties;
import com.knowledge.agent.core.context.ContextManager;
import com.knowledge.agent.core.entity.AgentRunEntity;
import com.knowledge.agent.core.entity.AgentRunEnvelopeEntity;
import com.knowledge.agent.core.entity.AgentThreadEntity;
import com.knowledge.agent.core.event.RunEventLog;
import com.knowledge.agent.core.host.HostRuns;
import com.knowledge.agent.core.mapper.AgentRunEnvelopeMapper;
import com.knowledge.agent.core.mapper.AgentRunMapper;
import com.knowledge.agent.core.memory.MemoryInjector;
import com.knowledge.agent.core.profile.ProfileInjector;
import com.knowledge.agent.core.run.AgentRun;
import com.knowledge.agent.core.run.PendingToolCall;
import com.knowledge.agent.core.run.RunCancelFlag;
import com.knowledge.agent.core.run.RunStatus;
import com.knowledge.agent.core.run.RunStore;
import com.knowledge.agent.core.run.RunView;
import com.knowledge.agent.core.savedskill.SavedSkillInjector;
import com.knowledge.agent.core.session.SessionTranscriptProjector;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;

/**
 * Durable run bookkeeping — and nothing else.
 *
 * <p>The execution loop used to live here. It now lives in the client
 * (`RunEngine`): this class only creates the run record, freezes the envelope a
 * client host needs to execute it, answers read queries, and records
 * cancellation. There is deliberately **no** `startLoop`, no lease renewal, no
 * reconcile and no executor: a run with no client attached simply stays
 * `QUEUED` until a host claims it.
 *
 * <p>Two creation paths remain because they differ in projection, not in
 * execution: a root run is projected into the session transcript, a child run
 * (team member / delegated work) is not.
 */
@Slf4j
@Component
public class DefaultRunSupervisor {

    private static final String HOST_CLIENT = "client";

    private final RunStore runStore;
    private final CheckpointStore checkpointStore;
    private final RunEventLog eventLog;
    private final RunQuota quota;
    private final AgentRunMapper runMapper;
    private final AgentRunEnvelopeMapper envelopeMapper;
    private final ThreadStore threadStore;
    private final ContextManager contextManager;
    private final MemoryInjector memoryInjector;
    private final SavedSkillInjector savedSkillInjector;
    private final ProfileInjector profileInjector;
    private final SessionTranscriptProjector transcriptProjector;
    private final RunCancelFlag cancelFlag;
    private final ObjectMapper objectMapper;
    private final AgentCoreProperties properties;

    public DefaultRunSupervisor(RunStore runStore,
                                CheckpointStore checkpointStore,
                                RunEventLog eventLog,
                                RunQuota quota,
                                AgentRunMapper runMapper,
                                AgentRunEnvelopeMapper envelopeMapper,
                                ThreadStore threadStore,
                                ContextManager contextManager,
                                MemoryInjector memoryInjector,
                                SavedSkillInjector savedSkillInjector,
                                ProfileInjector profileInjector,
                                SessionTranscriptProjector transcriptProjector,
                                RunCancelFlag cancelFlag,
                                ObjectMapper objectMapper,
                                AgentCoreProperties properties) {
        this.runStore = runStore;
        this.checkpointStore = checkpointStore;
        this.eventLog = eventLog;
        this.quota = quota;
        this.runMapper = runMapper;
        this.envelopeMapper = envelopeMapper;
        this.threadStore = threadStore;
        this.contextManager = contextManager;
        this.memoryInjector = memoryInjector;
        this.savedSkillInjector = savedSkillInjector;
        this.profileInjector = profileInjector;
        this.transcriptProjector = transcriptProjector;
        this.cancelFlag = cancelFlag;
        this.objectMapper = objectMapper;
        this.properties = properties != null ? properties : new AgentCoreProperties();
    }

    // ==================== create (record only) ====================

    /** Create a root run record. The client host claims and executes it. */
    @Transactional(isolation = Isolation.READ_COMMITTED)
    public RunView create(CreateRunCommand cmd) {
        return createInternal(cmd, null, 0, false);
    }

    /**
     * Create a delegated child run. Same record-only semantics, but the child
     * gets its own chat session (its run id is the session id) parented by the
     * session the parent was talking in, so delegated agents are navigable as
     * conversations instead of living only inside the parent's sub-agent tree.
     */
    @Transactional(isolation = Isolation.READ_COMMITTED)
    public RunView createChild(CreateRunCommand cmd, String parentRunId, int delegateDepth) {
        return createInternal(cmd, parentRunId, delegateDepth, true);
    }

    private RunView createInternal(CreateRunCommand cmd, String parentRunId, int delegateDepth,
                                   boolean childSession) {
        if (cmd.getConversationId() == null || cmd.getConversationId().trim().isEmpty()) {
            throw new IllegalArgumentException("conversationId is required");
        }
        // Retrying a create must return the run the first attempt made, not
        // charge quota twice and leave a second QUEUED run behind.
        String clientRequestId = HostRuns.trimToNull(cmd.getClientRequestId(), 128);
        if (clientRequestId != null) {
            AgentRun existing = runStore.loadByClientRequestId(cmd.getUserId(), clientRequestId);
            if (existing != null) {
                return RunView.of(existing);
            }
        }
        AgentRunEntity parentRun = null;
        if (parentRunId != null) {
            parentRunId = parentRunId.trim();
            if (parentRunId.isEmpty()) {
                throw new IllegalArgumentException("parentRunId 无效");
            }
            parentRun = enforceDelegateLimits(parentRunId, cmd);
        }
        quota.checkCreateAllowed(cmd.getUserId(), cmd.getTenantId());
        String runId = UUID.randomUUID().toString();
        String parentSessionId = null;
        if (childSession) {
            // The run id doubles as the child session id: the client already
            // knows it as "subRunId", so the UI can map a delegation row to the
            // child conversation without an extra lookup.
            parentSessionId = parentRun != null
                    ? parentRun.getConversationId() : cmd.getConversationId();
            cmd.setConversationId(runId);
        }
        boolean root = !childSession && parentRunId == null && delegateDepth <= 0;
        if (root && cmd.isCancelActive()) {
            cancelActiveByConversation(cmd.getConversationId(), cmd.getUserId(), cmd.getTenantId());
        }
        if (root) {
            // Retrieval failures fail open: a memory outage must not block chat.
            cmd.setMemoryLines(memoryInjector.buildLines(cmd.getUserId(), cmd.getSpaceId(), cmd.getPageId()));
            cmd.setProfileLines(profileInjector.buildLines(cmd.getTenantId(), cmd.getUserId()));
            savedSkillInjector.inject(cmd);
        }

        AgentRun run = AgentRun.create(runId, cmd.getConversationId(),
                cmd.getUserId(), cmd.getTenantId(), cmd.getModel(), cmd.getMode(), System.currentTimeMillis());
        run.setParentRunId(parentRunId);
        run.setClientRequestId(clientRequestId);
        run.setNextStep(1);
        run.setSpaceId(cmd.getSpaceId());
        run.setPageId(cmd.getPageId());
        run.setToken(cmd.getToken());
        cancelFlag.clear(run.getRunId());
        runStore.persist(run);
        // `agent_run.host` is what reconcile/claim/cancel branch on. Written
        // once, before anything can read the row back as a server run.
        runMapper.updateHost(run.getRunId(), HOST_CLIENT, System.currentTimeMillis());
        runStore.saveHot(run);

        List<ChatMessage> history;
        if (root) {
            threadStore.upsertActive(run.getConversationId(), run.getUserId(), run.getTenantId(), run.getRunId());
            AgentThreadEntity thread = threadStore.get(run.getConversationId());
            if (thread != null && thread.getSummary() != null && !thread.getSummary().trim().isEmpty()) {
                cmd.setThreadSummary(thread.getSummary().trim());
            }
            String title = com.knowledge.agent.core.memory.ThreadSummarizer.titleFrom(cmd.getMessages());
            if (title != null && (thread == null || thread.getTitle() == null || thread.getTitle().trim().isEmpty())) {
                threadStore.updateMeta(run.getConversationId(), title, null);
            }
            // Root runs rebuild history from the engine-owned session log.
            ChatMessage stableSkills = contextManager.buildStableContextMessage(
                    contextManager.buildSkillsContext(cmd.getSkillFragments()));
            ChatMessage stableTools = contextManager.buildDeferredToolsContextMessage(
                    contextManager.buildDeferredToolsContext(cmd.getSkillTools()));
            ChatMessage perTurnContext = contextManager.buildInjectedContextMessage(
                    contextManager.buildPerTurnContext(cmd.getMemoryLines(), cmd.getProfileLines(),
                            cmd.getThreadSummary(), cmd.getContextNote()));
            history = transcriptProjector.prepareHistory(
                    run, cmd.getMessages(), stableSkills, stableTools, perTurnContext);
            cmd.setContextInHistory(containsInjectedContext(history));
        } else {
            history = new ArrayList<>();
            if (cmd.getSystemPrompt() != null && !cmd.getSystemPrompt().trim().isEmpty()) {
                // Delegated persona override: the parent named the child's role.
                history.add(ChatMessage.builder().role("system")
                        .content(cmd.getSystemPrompt().trim()).build());
            } else {
                history.add(cmd.isNoTools()
                        ? ContextManager.buildPlainTextSystemMessage(cmd.getInstruction())
                        : contextManager.buildSystemMessage(run, true));
            }
            if (cmd.getMessages() != null) {
                history.addAll(cmd.getMessages());
            }
            cmd.setContextInHistory(false);
        }
        if (childSession) {
            try {
                transcriptProjector.projectChildSessionStart(run, parentSessionId,
                        cmd.getAgentName(), history);
            } catch (Exception e) {
                // The run is still valid without its read model; never fail the
                // delegation because the sidebar projection could not be written.
                log.warn("Sub-agent session start projection failed for {}: {}",
                        run.getRunId(), e.getMessage());
            }
        }

        // Keep the full canonical history in the session but bound what the
        // envelope carries. The client-facing window is only for transport;
        // finalize inserts this run's produced turns at the full-log index.
        List<ChatMessage> envelopeHistory = history;
        Integer historyInsertIndex = null;
        if (root) {
            historyInsertIndex = Integer.valueOf(history.size());
            envelopeHistory = transcriptProjector.envelopeHistory(history);
            run.setHistoryInsertIndex(historyInsertIndex);
            run.setHistoryAnchor(transcriptProjector.historyAnchor(history));
            runStore.persist(run);
        }

        AgentRunEnvelopeEntity entity = new AgentRunEnvelopeEntity();
        entity.setRunId(run.getRunId());
        entity.setEnvelopeJson(envelopeJson(run, cmd, envelopeHistory, historyInsertIndex));
        entity.setCreateTime(System.currentTimeMillis());
        envelopeMapper.insertIfAbsent(entity);

        log.info("Run {} created for client host (conversation {}, parent {}, {} messages, envelope {})",
                run.getRunId(), run.getConversationId(), parentRunId, history.size(),
                envelopeHistory.size());
        return RunView.of(run);
    }

    /**
     * Freeze everything a client needs to execute without the server: the
     * projected history (system + memory + user turn) and the tool catalog
     * (specs only, no implementations). Write-once.
     */
    private String envelopeJson(AgentRun run, CreateRunCommand cmd, List<ChatMessage> history,
                                Integer historyInsertIndex) {
        Map<String, Object> envelope = new LinkedHashMap<String, Object>();
        envelope.put("runId", run.getRunId());
        envelope.put("conversationId", run.getConversationId());
        envelope.put("parentRunId", run.getParentRunId());
        envelope.put("host", HOST_CLIENT);
        envelope.put("model", run.getModel());
        envelope.put("mode", run.getMode());
        envelope.put("spaceId", run.getSpaceId());
        envelope.put("pageId", run.getPageId());
        envelope.put("messages", history);
        if (historyInsertIndex != null) {
            envelope.put("historyInsertIndex", historyInsertIndex);
        }
        envelope.put("toolCatalog", cmd.getTools());
        envelope.put("deferredTools", cmd.getSkillTools());
        envelope.put("contextNote", cmd.getContextNote());
        envelope.put("instruction", cmd.getInstruction());
        envelope.put("temperature", cmd.getTemperature());
        envelope.put("maxTokens", cmd.getMaxTokens());
        envelope.put("maxSteps", cmd.getMaxSteps() != null
                ? cmd.getMaxSteps() : properties.getRun().getMaxSteps());
        envelope.put("safetyMaxSteps", properties.getRun().getSafetyMaxSteps());
        envelope.put("noTools", cmd.isNoTools());
        envelope.put("teamRun", cmd.isTeamRun());
        envelope.put("createdAt", run.getCreateTime());
        try {
            return objectMapper.writeValueAsString(envelope);
        } catch (Exception e) {
            throw new IllegalStateException("无法冻结客户端运行输入：" + e.getMessage(), e);
        }
    }

    private boolean containsInjectedContext(List<ChatMessage> history) {
        if (history == null) {
            return false;
        }
        for (ChatMessage message : history) {
            if (message != null && message.getContent() != null
                    && message.getContent().indexOf("<context>") >= 0) {
                return true;
            }
        }
        return false;
    }

    /**
     * Delegation is model-initiated, so the server must own the fan-out and
     * depth limits. `delegateDepth` from the HTTP caller is not trustworthy
     * (the client loop only passes 1); walk the durable parent chain instead.
     */
    private AgentRunEntity enforceDelegateLimits(String parentRunId, CreateRunCommand cmd) {
        // The row lock serializes concurrent fan-out checks for this parent;
        // without it two creates could both observe N-1 active children and
        // both insert the last slot.
        AgentRunEntity parent = runMapper.selectByRunIdForUpdate(parentRunId);
        if (parent == null
                || !Objects.equals(parent.getUserId(), cmd.getUserId())
                || !Objects.equals(parent.getTenantId(), cmd.getTenantId())) {
            throw new IllegalArgumentException("父 run 不存在或不属于当前用户");
        }
        if (parent.getStatus() != null) {
            RunStatus status;
            try {
                status = RunStatus.valueOf(parent.getStatus());
            } catch (IllegalArgumentException invalid) {
                throw new IllegalArgumentException("父 run 状态无效");
            }
            if (status.isTerminal()) {
                throw new IllegalArgumentException("父 run 已结束，不能再创建子 Agent");
            }
        }
        int maxDepth = properties.getRun().getMaxDelegateDepth();
        int depth = delegateDepthOf(parent);
        if (depth > maxDepth) {
            throw new IllegalArgumentException("子 Agent 嵌套超过上限（" + maxDepth + " 层）");
        }
        int maxChildren = properties.getRun().getMaxChildrenPerRun();
        if (maxChildren > 0
                && runMapper.countActiveByParentRunId(parentRunId) >= maxChildren) {
            throw new IllegalArgumentException("单个 run 最多创建 " + maxChildren + " 个子 Agent");
        }
        return parent;
    }

    private int delegateDepthOf(AgentRunEntity parent) {
        int depth = 1;
        String cursor = parent.getParentRunId();
        Set<String> seen = new HashSet<String>();
        while (cursor != null && seen.add(cursor)) {
            depth++;
            if (depth > properties.getRun().getMaxDelegateDepth()) {
                break;
            }
            AgentRun ancestor = runStore.load(cursor);
            if (ancestor == null) {
                break;
            }
            cursor = ancestor.getParentRunId();
        }
        return depth;
    }

    // ==================== query ====================

    public RunView get(String runId) {
        AgentRun run = runStore.load(runId);
        if (run == null) {
            return null;
        }
        RunView view = RunView.of(run);
        view.setReplayThroughSeq(eventLog.lastSeq(runId));
        // JDBC cold state carries no pendingTools/assistantText; merge the
        // checkpoint so a reconnecting host can rebuild the wait.
        Checkpoint checkpoint = checkpointStore.load(runId);
        if (checkpoint != null) {
            if ((view.getAssistantText() == null || view.getAssistantText().isEmpty())
                    && checkpoint.getAssistantText() != null) {
                view.setAssistantText(checkpoint.getAssistantText());
            }
            if (view.getPendingTools().isEmpty()
                    && checkpoint.getPendingToolCalls() != null
                    && !checkpoint.getPendingToolCalls().isEmpty()) {
                view.getPendingTools().addAll(checkpoint.getPendingToolCalls());
            }
            if (RunStatus.SUSPENDED.name().equals(run.getStatus())
                    && "plan_approval".equals(run.getSuspendReason())
                    && checkpoint.getPendingPlanCalls() != null
                    && !checkpoint.getPendingPlanCalls().isEmpty()) {
                PendingToolCall pendingPlan = checkpoint.getPendingPlanCalls().get(0);
                view.setPendingPlanCallId(pendingPlan.getCallId());
                view.setPendingPlan(pendingPlan.getArgsJson());
            }
        }
        return view;
    }

    public List<RunView> children(String parentRunId, Long userId, Long tenantId) {
        requireOwned(parentRunId, userId, tenantId);
        List<RunView> views = new ArrayList<>();
        List<AgentRunEntity> rows = runMapper.selectByParentRunId(parentRunId);
        if (rows != null) {
            for (AgentRunEntity row : rows) {
                AgentRun child = runStore.load(row.getRunId());
                if (child != null) {
                    views.add(RunView.of(child));
                }
            }
        }
        return views;
    }

    /** Ownership check — "not found" and "not yours" are indistinguishable. */
    public AgentRun requireOwned(String runId, Long userId, Long tenantId) {
        AgentRun run = runStore.load(runId);
        if (run == null) {
            throw new IllegalArgumentException("RUN_NOT_FOUND");
        }
        if (userId == null || run.getUserId() == null || !userId.equals(run.getUserId())) {
            throw new IllegalArgumentException("RUN_NOT_FOUND");
        }
        if (tenantId == null || run.getTenantId() == null || !tenantId.equals(run.getTenantId())) {
            throw new IllegalArgumentException("RUN_NOT_FOUND");
        }
        return run;
    }

    // ==================== cancel ====================

    /**
     * Cancel is a durable signal, not a status write: the owning host observes
     * it on its next heartbeat and appends the terminal event itself. Writing
     * CANCELLED here would fence the host's terminal append.
     */
    public void cancel(String runId) {
        AgentRunEntity run = runMapper.selectByRunId(runId);
        if (run == null) {
            return;
        }
        cancelFlag.mark(runId);
        try {
            for (AgentRunEntity child : runMapper.selectByParentRunId(runId)) {
                cancel(child.getRunId());
            }
        } catch (Exception e) {
            log.warn("Child cascade failed for {}: {}", runId, e.getMessage());
        }
    }

    public void cancelActiveByConversation(String conversationId, Long userId, Long tenantId) {
        try {
            List<AgentRunEntity> active = runMapper.selectActiveByConversation(conversationId, userId, tenantId, 10);
            for (AgentRunEntity entity : active) {
                cancel(entity.getRunId());
            }
        } catch (Exception e) {
            log.warn("cancelActiveByConversation failed for {}: {}", conversationId, e.getMessage());
        }
    }
}

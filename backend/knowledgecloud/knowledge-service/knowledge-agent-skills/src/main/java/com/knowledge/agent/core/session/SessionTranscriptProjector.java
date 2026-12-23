package com.knowledge.agent.core.session;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.NullNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.fasterxml.jackson.databind.node.TextNode;
import com.knowledge.agent.api.dto.ChatMessage;
import com.knowledge.agent.core.checkpoint.Checkpoint;
import com.knowledge.agent.core.checkpoint.CheckpointStore;
import com.knowledge.agent.core.context.ContextManager;
import com.knowledge.agent.core.entity.AgentChatSessionEntity;
import com.knowledge.agent.core.memory.ThreadSummarizer;
import com.knowledge.agent.core.run.AgentRun;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Component;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * Engine-owned session state for the AI side panel — the Kotion analogue of
 * DSH's session log + projection split.
 *
 * <p>The durable truth is the run log ({@code agent_run_checkpoint} = the
 * model-visible conversation per run, {@code agent_run_event} = append-only
 * execution events). From it this component maintains the canonical
 * <b>model log</b> on {@code agent_chat_session.model_messages_json}: the exact
 * message sequence (with per-message timestamps) the engine feeds back into
 * {@code ContextManager}. The client no longer resends history;
 * {@link #prepareHistory} accumulates the new user turn and
 * {@link #onRunTerminal} appends the assistant/tool turns a run produced.
 *
 * <p>The stored model log is an array of {@code {m, t}} envelopes
 * ({@code m} = {@link ChatMessage}, {@code t} = epoch millis) so the UI
 * projection can round-trip timestamps. The UI transcript
 * ({@code messages_json}) is a <b>pure projection</b> of the canonical log,
 * re-derived on every write so the two can never diverge.
 *
 * <p>Ordering: a client may start the next run as soon as it sees
 * {@code run.completed}, before the previous run's terminal hook finishes. Each
 * projection write therefore runs under a per-conversation lock and inserts a
 * run's produced turns at the position the run's history started
 * ({@code inputMessageCount - 1}), never blindly appending to the tail.
 */
@Slf4j
@Component
public class SessionTranscriptProjector {

    /** agent_chat_session.session_kind for a delegated sub-agent conversation. */
    public static final String SESSION_KIND_SUBAGENT = "subagent";

    /**
     * Mirrors the client's deterministic child names (SubAgentTree): when the
     * model did not name a delegate, the sidebar shows the same name as the
     * parent's sub-agent row because both derive it from the child run id.
     */
    private static final String[] SUB_AGENT_NAMES = {
            "Nova", "Atlas", "Iris", "Orion", "Luna", "Vega", "Milo", "Ivy",
            "Juno", "Remy", "Aria", "Kai", "Sage", "Leo", "Nina", "Theo",
            "Cora", "Ezra", "Maya", "Finn", "Rowan", "Lena", "Ash", "Noa"
    };

    private static final int SCHEMA_VERSION = 3;
    private static final int MAX_CONTENT_CHARS = 20000;
    /**
     * User and assistant text is the conversation record. Keep it far above the
     * tool-output cap so pasted documents / long answers are not permanently
     * clipped on every reload; the client context compactor still windows them
     * per request. Tool results stay bounded here because they are operational
     * output and the dominant source of session size.
     */
    private static final int MAX_DIALOGUE_CHARS = 1_000_000;
    /**
     * The engine-injected per-turn context carries every skill fragment plus the
     * whole deferred-tool directory, and it is persisted so the next turn's
     * request stays a byte-prefix extension. The generic 20k cap silently cut
     * its tail — which is exactly where the deferred-tool directory lives — and
     * made every deferred tool uncallable (the model saw the skill text but no
     * tool to call). It gets its own, much larger budget.
     */
    private static final int MAX_INJECTED_CONTEXT_CHARS = 200_000;
    private static final int MAX_REASONING_CHARS = 20000;
    /** Cap on persisted base64 image data per message (chars). */
    private static final int MAX_IMAGE_PART_CHARS = 4_000_000;
    /**
     * Transport window for the history frozen into a run envelope. The full
     * canonical log stays in the session; older turns are folded into a digest
     * only for the client-facing run view. Bounding the window keeps envelopes,
     * checkpoints and finalize payloads from growing with the whole session.
     */
    private static final int MAX_ENVELOPE_MESSAGES = 400;
    private static final long MAX_ENVELOPE_HISTORY_BYTES = 2_000_000L;
    private static final int HISTORY_ANCHOR_MESSAGES = 8;
    private static final String FOLDED_HISTORY_NAME = "__folded_history__";
    private static final String FOLDED_HISTORY_PREFIX = "[较早对话已折叠]";
    private static final int FOLD_DIGEST_MAX_CHARS = 2000;
    private static final int FOLD_INTENT_MAX_CHARS = 120;
    /** Bounded compare-and-swap retries before giving up on a transcript write. */
    private static final int MAX_CAS_ATTEMPTS = 5;

    /**
     * Durable record that a run ended because the user stopped it (or a newer
     * instruction superseded it). A cancelled run still projects its partial
     * work — assistant text, the tool calls that ran, the todo list it wrote — and
     * the next run reads that as an unfinished plan: stop, then ask something
     * else, used to continue the abandoned task.
     *
     * <p>The client sends the same note immediately as per-turn context (it may
     * start the next run before this projection lands), so the projection skips
     * its copy when the transcript already carries one near the boundary. The
     * marker prefix is the contract between the two; keep the wording in
     * {@code packages/common/src/ai/agent/stopped-turn.ts} in step.
     */
    private static final String STOPPED_TURN_MARKER = "【上一轮已被中止】";
    private static final String STOPPED_TURN_NOTE = STOPPED_TURN_MARKER + "\n"
            + "上一轮运行被主动停止（用户点了「停止」，或新指令取代了它）：那一轮不是失败，也不算完成。\n"
            + "那一轮留下的任务清单、未执行的工具调用和没写完的步骤都不是待办，不要自动接着做，也不要为了“收尾”再改文档或再跑工具。\n"
            + "只处理用户本轮的新指令；只有用户本轮明确要求继续上一轮的工作时，才接着上一轮做。";
    /** How far back a client-sent copy of the note may sit when deduping. */
    private static final int STOPPED_NOTE_DEDUPE_WINDOW = 10;

    private final ChatSessionStore store;
    private final CheckpointStore checkpointStore;
    private final ObjectMapper objectMapper;
    private final SubAgentProjection subAgentProjection;

    /**
     * Fixed lock stripes, keyed by conversation hash. A per-conversation map
     * grew without bound (one entry per conversation, forever); a fixed pool
     * bounds memory while still serializing all writes for a given conversation.
     * Unrelated conversations occasionally share a stripe, which is harmless.
     */
    private static final int LOCK_STRIPES = 64;
    private final Object[] locks = createLocks();

    private static Object[] createLocks() {
        Object[] pool = new Object[LOCK_STRIPES];
        for (int i = 0; i < pool.length; i++) {
            pool[i] = new Object();
        }
        return pool;
    }

    public SessionTranscriptProjector(ChatSessionStore store,
                                      CheckpointStore checkpointStore,
                                      ObjectMapper objectMapper,
                                      SubAgentProjection subAgentProjection) {
        this.store = store;
        this.checkpointStore = checkpointStore;
        this.objectMapper = objectMapper;
        this.subAgentProjection = subAgentProjection;
    }

    /** Accumulate the caller's new turn and return the full context history. */
    public List<ChatMessage> prepareHistory(AgentRun run, List<ChatMessage> input) {
        return prepareHistory(run, input, null);
    }

    /**
     * As {@link #prepareHistory(AgentRun, List)}, but appends one engine-injected
     * context block (when present) immediately before the new user turn.
     */
    public List<ChatMessage> prepareHistory(AgentRun run, List<ChatMessage> input,
                                            ChatMessage contextMessage) {
        return prepareHistory(run, input, null, contextMessage);
    }

    /**
     * As above, with the STABLE and PER-TURN context blocks kept separate.
     *
     * <p>The stable block (eager skill fragments + the skill index) is large and
     * independent of the current turn, so it is appended only when its content
     * actually changes — repeating it every turn would grow the model log without
     * bound. The per-turn block (memory / profile / summary / page note) is
     * appended each turn. Both are persisted so the next request stays a
     * byte-prefix extension of the previous one (provider prefix cache);
     * {@link #toUi} skips them so they never render as user bubbles.
     *
     * <p>The deferred-tool directory rides a third, separately-keyed block: it is
     * the one stable-ish block that changes whenever the model loads a skill, and
     * folding it into the skill block re-appended the whole catalogue per load.
     */
    public List<ChatMessage> prepareHistory(AgentRun run, List<ChatMessage> input,
                                            ChatMessage stableContext, ChatMessage perTurnContext) {
        return prepareHistory(run, input, stableContext, null, perTurnContext);
    }

    /**
     * Full form: the stable skill block, the stable deferred-tool directory block,
     * and the per-turn block. Each is de-duplicated against the last block carrying
     * its own marker, so a load (which changes only the directory) does not
     * re-append the catalogue.
     */
    public List<ChatMessage> prepareHistory(AgentRun run, List<ChatMessage> input,
                                            ChatMessage stableContext, ChatMessage toolsContext,
                                            ChatMessage perTurnContext) {
        if (!eligible(run)) {
            return input != null ? input : new ArrayList<ChatMessage>();
        }
        synchronized (lockFor(run.getConversationId())) {
            List<ChatMessage> history = input != null ? input : new ArrayList<ChatMessage>();
            for (int attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
                try {
                    AgentChatSessionEntity existing =
                            store.get(run.getTenantId(), run.getUserId(), run.getConversationId());
                    State state = readState(existing != null ? existing.getModelMessagesJson() : null);
                    if (state.messages.isEmpty()) {
                        ArrayNode ui = readUi(existing != null ? existing.getMessagesJson() : null);
                        if (ui.size() > 0) {
                            state = fromUi(ui);
                        }
                    }
                    // Close a turn an abandoned/suspended run left unpaired before
                    // the canonical log becomes the next run's context.
                    repairToolPairing(state.messages, state::insertAt);
                    if (state.messages.isEmpty()) {
                        appendContext(state, stableContext, ContextManager.STABLE_CONTEXT_NAME);
                        appendContext(state, toolsContext, ContextManager.STABLE_TOOLS_CONTEXT_NAME);
                        appendContext(state, perTurnContext, ContextManager.INJECTED_CONTEXT_NAME);
                        appendInput(state, input);
                    } else {
                        ChatMessage newUser = lastUser(input);
                        // Each create is one explicit user turn. A trailing
                        // same-text message is a legitimate retry (e.g. the
                        // previous run failed with no output); the run-create
                        // clientRequestId already dedupes transport retries.
                        if (newUser != null) {
                            appendContext(state, stableContext, ContextManager.STABLE_CONTEXT_NAME);
                            appendContext(state, toolsContext, ContextManager.STABLE_TOOLS_CONTEXT_NAME);
                            appendContext(state, perTurnContext, ContextManager.INJECTED_CONTEXT_NAME);
                            state.add(forLog(newUser));
                        }
                    }
                    dropLeadingOrphanTools(state);
                    history = state.messages;
                    if (persist(run, existing, state, titleOf(existing, input), run.getLastSeq(), null)) {
                        return history;
                    }
                    // Another instance wrote first: re-read and recompute.
                } catch (Exception e) {
                    log.warn("Session history prepare failed for {}: {}",
                            run.getConversationId(), e.getMessage());
                    // Fail the run-creation transaction instead of starting a
                    // run whose user turn was never persisted. Continuing here
                    // lost that turn and also shifted the finalize boundary, so
                    // the answer could be inserted without its question.
                    throw new IllegalStateException(
                            "session history prepare failed for " + run.getConversationId(), e);
                }
            }
            log.warn("Session history prepare CAS exhausted for {}", run.getConversationId());
            throw new IllegalStateException(
                    "session history prepare CAS exhausted for " + run.getConversationId());
        }
    }

    /**
     * Seed the child session when a delegated run is created.
     *
     * <p>A delegated child now owns its conversation (its run id is the session
     * id). Its run history is already written into the session's model log here
     * (system persona + task) so the terminal projection only appends the turns
     * the child produced, and the sidebar can show the task while the child is
     * still running. The parent keeps its own transcript; the child's in-flight
     * sub-agent tree remains a summary on the parent.
     */
    public void projectChildSessionStart(AgentRun run, String parentSessionId,
                                         String agentName, List<ChatMessage> history) {
        if (run == null || parentSessionId == null || parentSessionId.trim().isEmpty()
                || run.getUserId() == null || run.getTenantId() == null
                || run.getConversationId() == null || run.getConversationId().trim().isEmpty()) {
            return;
        }
        synchronized (lockFor(run.getConversationId())) {
            State state = new State();
            if (history != null) {
                for (ChatMessage message : history) {
                    if (message != null) {
                        state.add(forLog(message));
                    }
                }
            }
            ArrayNode ui = toUi(state);
            long now = System.currentTimeMillis();
            String name = agentName == null ? null : agentName.trim();
            if (name == null || name.isEmpty()) {
                name = subAgentName(run.getRunId());
            }
            String title = ThreadSummarizer.titleFrom(history);
            if (title == null || title.trim().isEmpty()) {
                title = name;
            }
            // Metadata first: upsertAgentMeta owns the tree/agent columns; the
            // transcript write below preserves them.
            AgentChatSessionEntity meta = new AgentChatSessionEntity();
            meta.setSessionId(run.getConversationId());
            meta.setTenantId(run.getTenantId());
            meta.setUserId(run.getUserId());
            meta.setTitle(title);
            meta.setParentSessionId(parentSessionId.trim());
            meta.setSessionKind(SESSION_KIND_SUBAGENT);
            meta.setAgentName(name);
            meta.setMessageCount(0);
            meta.setCreateTime(now);
            meta.setUpdateTime(now);
            store.upsertAgentMeta(meta);

            AgentChatSessionEntity transcript = new AgentChatSessionEntity();
            transcript.setSessionId(run.getConversationId());
            transcript.setTenantId(run.getTenantId());
            transcript.setUserId(run.getUserId());
            transcript.setTitle(title);
            transcript.setMessagesJson(writeUi(ui));
            transcript.setModelMessagesJson(writeState(state));
            transcript.setMessageCount(ui.size());
            transcript.setSchemaVersion(SCHEMA_VERSION);
            transcript.setAsOfSeq(0L);
            transcript.setCreateTime(now);
            transcript.setUpdateTime(now);
            store.saveTranscript(transcript);
        }
    }

    /** Java twin of the client's {@code subAgentDisplayName} fallback. */
    static String subAgentName(String runId) {
        if (runId == null) {
            return SUB_AGENT_NAMES[0];
        }
        int hash = 0;
        for (int i = 0; i < runId.length(); i++) {
            hash = hash * 31 + runId.charAt(i);
        }
        long unsigned = hash & 0xffffffffL;
        return SUB_AGENT_NAMES[(int) (unsigned % SUB_AGENT_NAMES.length)];
    }

    /** Insert the assistant/tool turns produced by a terminal run. */
    public boolean onRunTerminal(AgentRun run) {
        return onRunTerminal(run, null);
    }

    /**
     * Same, with the final snapshot supplied by the finalize request.
     *
     * <p>The checkpoint write is best-effort (a refused/stale snapshot must not
     * lose the answer); the client sends the same {@code messages} +
     * {@code inputMessageCount} in finalize, and projection uses that copy.
     */
    public boolean onRunTerminal(AgentRun run, Checkpoint providedCheckpoint) {
        if (!eligible(run)) {
            return false;
        }
        synchronized (lockFor(run.getConversationId())) {
            for (int attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
                try {
                    AgentChatSessionEntity existing =
                            store.get(run.getTenantId(), run.getUserId(), run.getConversationId());
                    // Idempotent per run: the cancel path and a live loop's exit can
                    // both project the same terminal run. Provenance records whether
                    // this run's terminal write already landed.
                    // A finalize payload is the host's explicit "project this
                    // turn" request; the terminal row already makes finalize
                    // once-only, so the legacy seq guard must not veto it.
                    if (providedCheckpoint == null && alreadyProjectedTerminal(existing, run)) {
                        return true;
                    }
                    State state = readState(existing != null ? existing.getModelMessagesJson() : null);

                    Checkpoint checkpoint = providedCheckpoint != null
                            ? providedCheckpoint
                            : checkpointStore.load(run.getRunId());
                    if (checkpoint != null && checkpoint.getMessages() != null) {
                        int size = checkpoint.getMessages().size();
                        int from = Math.min(Math.max(checkpoint.getInputMessageCount(), 0), size);
                        List<ChatMessage> produced = new ArrayList<>();
                        for (ChatMessage message : checkpoint.getMessages().subList(from, size)) {
                            if (message == null) {
                                continue;
                            }
                            String role = role(message);
                            if ("system".equals(role)) {
                                continue;
                            }
                            // User turns adopted mid-run ARE conversation and must
                            // land in the log; the engine's own user turns (the
                            // injected context block, the truncation nudge and the
                            // mid-run steering note) are prompt scaffolding and
                            // never context.
                            if ("user".equals(role)
                                    && ContextManager.isEngineAuthoredUserTurn(message)) {
                                continue;
                            }
                            produced.add(forLog(message));
                        }
                        // Repair dangling assistant tool_calls (cancel/failure while
                        // waiting for a tool) before they become the next run's
                        // model context.
                        repairToolPairing(produced, produced::add);
                        // A newer run may already have appended its user turn; insert
                        // this run's output where its own history ended.
                        //
                        // Java checkpoints count the system prefix, so their
                        // canonical index is inputMessageCount - 1. Client
                        // checkpoints have no system message (schemaVersion >= 1),
                        // so their boundary is exactly inputMessageCount.
                        Integer explicitInsertIndex = checkpoint.getHistoryInsertIndex();
                        String historyAnchor = checkpoint.getHistoryAnchor();
                        int insertAt;
                        if (explicitInsertIndex != null) {
                            if (historyAnchor != null && !historyAnchor.isEmpty()) {
                                insertAt = locateHistoryInsertIndex(
                                        state, explicitInsertIndex.intValue(), historyAnchor);
                            } else {
                                insertAt = explicitInsertIndex.intValue();
                                if (insertAt < 0 || insertAt > state.messages.size()) {
                                    throw new IllegalStateException(
                                            "history insert index " + insertAt
                                                    + " outside canonical log size " + state.messages.size());
                                }
                            }
                        } else {
                            int boundary = checkpoint.getSchemaVersion() != null
                                    && checkpoint.getSchemaVersion().intValue() > 0
                                    ? checkpoint.getInputMessageCount()
                                    : checkpoint.getInputMessageCount() - 1;
                            insertAt = Math.min(Math.max(boundary, 0), state.messages.size());
                        }
                        // A stop is a fact the transcript has to keep, or a
                        // reload makes the abandoned turn look like work in
                        // progress and the next run resumes it. Even a run that
                        // produced nothing stopped the user's turn.
                        if (userStopped(run) && !hasStoppedNoteNear(state, insertAt)) {
                            produced.add(ContextManager.injectedContextMessage(STOPPED_TURN_NOTE));
                        }
                        state.insertAll(insertAt, produced);
                    }
                    dropLeadingOrphanTools(state);
                    // Reduce this run's delegated children from the durable log so
                    // the reloaded panel comes from the DB, not a client cache. A
                    // projection failure must never cost us the transcript itself.
                    SubAgentProjection.Projection fresh = null;
                    try {
                        fresh = subAgentProjection.project(run.getRunId());
                    } catch (Exception projectionError) {
                        log.warn("Sub-agent projection failed for run {}: {}",
                                run.getRunId(), projectionError.getMessage());
                    }
                    if (persist(run, existing, state, titleOf(existing, null), run.getLastSeq(), fresh)) {
                        return true;
                    }
                    // Another instance wrote first: re-read and recompute.
                } catch (Exception e) {
                    log.warn("Session projection failed for {}: {}", run.getConversationId(), e.getMessage());
                    // Propagate: the caller (RunTerminalStore) owns the
                    // idempotency row. Swallowing here made finalize report
                    // success and permanently dropped this run's answer.
                    throw new IllegalStateException(
                            "session projection failed for " + run.getConversationId(), e);
                }
            }
            log.warn("Session projection CAS exhausted for {}", run.getConversationId());
            throw new IllegalStateException(
                    "session projection CAS exhausted for " + run.getConversationId());
        }
    }

    /**
     * Ensure every assistant message carrying tool_calls is followed by a tool
     * message for each call id. A run cancelled/failed while waiting for a
     * frontend tool otherwise leaves a structurally invalid turn in the
     * canonical log.
     */
    @FunctionalInterface
    private interface MessageInserter {
        void insert(int index, ChatMessage message);
    }

    private void repairToolPairing(List<ChatMessage> produced, MessageInserter inserter) {
        for (int i = 0; i < produced.size(); i++) {
            ChatMessage message = produced.get(i);
            if (!"assistant".equals(role(message))
                    || message.getToolCalls() == null || message.getToolCalls().isEmpty()) {
                continue;
            }
            Set<String> expected = new LinkedHashSet<>();
            java.util.Map<String, String> names = new java.util.HashMap<>();
            for (ChatMessage.ToolCallInfo call : message.getToolCalls()) {
                if (call != null && call.getId() != null) {
                    expected.add(call.getId());
                    if (call.getFunction() != null && call.getFunction().getName() != null) {
                        names.put(call.getId(), call.getFunction().getName());
                    }
                }
            }
            Set<String> found = new HashSet<>();
            int j = i + 1;
            while (j < produced.size() && "tool".equals(role(produced.get(j)))) {
                if (produced.get(j).getToolCallId() != null) {
                    found.add(produced.get(j).getToolCallId());
                }
                j++;
            }
            for (String missingId : expected) {
                if (!found.contains(missingId)) {
                    inserter.insert(j, ChatMessage.builder()
                            .role("tool")
                            .toolCallId(missingId)
                            .name(names.get(missingId))
                            .content("{\"error\":\"运行结束前未返回工具结果\"}")
                            .build());
                    j++;
                }
            }
        }
    }

    // ==================== canonical ====================

    /** A run the user brought to a stop: not a failure, not a completion. */
    private static boolean userStopped(AgentRun run) {
        return run != null && "CANCELLED".equalsIgnoreCase(run.getStatus());
    }

    /**
     * The client already sent this stop's note as per-turn context (it may start
     * the next run before this projection lands), so do not tell the model twice.
     * Only the messages from the run's own boundary on are considered: a stop in
     * an earlier turn must not suppress this one.
     */
    private static boolean hasStoppedNoteNear(State state, int fromIndex) {
        int start = Math.max(fromIndex, state.messages.size() - STOPPED_NOTE_DEDUPE_WINDOW);
        for (int i = state.messages.size() - 1; i >= start; i--) {
            ChatMessage message = state.messages.get(i);
            if (message != null && message.getContent() != null
                    && message.getContent().contains(STOPPED_TURN_MARKER)) {
                return true;
            }
        }
        return false;
    }

    private void appendInput(State state, List<ChatMessage> input) {
        if (input == null) {
            return;
        }
        for (ChatMessage message : input) {
            if (message == null) {
                continue;
            }
            String role = role(message);
            if ("system".equals(role) || role.isEmpty()) {
                continue;
            }
            state.add(forLog(message));
        }
    }

    private ChatMessage forLog(ChatMessage message) {
        boolean injected = ContextManager.isInjectedContext(message);
        String role = role(message);
        int contentLimit = injected
                ? MAX_INJECTED_CONTEXT_CHARS
                : ("user".equals(role) || "assistant".equals(role))
                    ? MAX_DIALOGUE_CHARS
                    : MAX_CONTENT_CHARS;
        if (injected && message.getContent() != null
                && message.getContent().length() > MAX_INJECTED_CONTEXT_CHARS) {
            log.warn("Injected context exceeds {} chars ({}); the deferred-tool directory may be cut",
                    MAX_INJECTED_CONTEXT_CHARS, message.getContent().length());
        }
        return ChatMessage.builder()
                .role(message.getRole())
                .content(truncate(message.getContent(), contentLimit))
                .contentParts(persistedContentParts(message))
                .toolCallId(message.getToolCallId())
                .name(message.getName())
                .toolCalls(message.getToolCalls())
                .reasoningContent(truncate(message.getReasoningContent(), MAX_REASONING_CHARS))
                .build();
    }

    /**
     * Content parts persisted in the canonical log. Only user attachments are
     * kept (so the UI can re-render them and the next run still sees the image);
     * agent-injected vision turns are skipped upstream. A hard size cap keeps a
     * pathological upload from bloating {@code model_messages_json}.
     */
    private List<Object> persistedContentParts(ChatMessage message) {
        List<Object> parts = message.getContentParts();
        if (parts == null || parts.isEmpty() || !"user".equals(role(message))) {
            return null;
        }
        long total = 0;
        List<Object> kept = new ArrayList<>();
        for (Object part : parts) {
            if (part instanceof java.util.Map) {
                java.util.Map<?, ?> map = (java.util.Map<?, ?>) part;
                if ("image_url".equals(map.get("type"))) {
                    String url = imageUrlOf(map);
                    total += url.length();
                    if (total > MAX_IMAGE_PART_CHARS) {
                        continue;
                    }
                }
            }
            kept.add(part);
        }
        return kept.isEmpty() ? null : kept;
    }

    @SuppressWarnings("unchecked")
    private String imageUrlOf(java.util.Map<?, ?> part) {
        Object imageUrl = part.get("image_url");
        if (imageUrl instanceof java.util.Map) {
            Object url = ((java.util.Map<String, Object>) imageUrl).get("url");
            return url == null ? "" : String.valueOf(url);
        }
        return "";
    }

    /** Data URLs of a message's image parts (for the UI projection). */
    private ArrayNode imageDataUrls(ChatMessage message) {
        ArrayNode images = objectMapper.createArrayNode();
        if (message.getContentParts() == null) {
            return images;
        }
        for (Object part : message.getContentParts()) {
            if (part instanceof java.util.Map
                    && "image_url".equals(((java.util.Map<?, ?>) part).get("type"))) {
                String url = imageUrlOf((java.util.Map<?, ?>) part);
                if (!url.isEmpty()) {
                    images.add(url);
                }
            }
        }
        return images;
    }

    /** Rebuild multimodal parts from a projected `images` array (legacy read). */
    private List<Object> contentPartsFromUi(JsonNode images) {
        if (images == null || !images.isArray() || images.size() == 0) {
            return null;
        }
        List<Object> parts = new ArrayList<>();
        for (JsonNode image : images) {
            String url = image.asText("");
            if (url.isEmpty()) {
                continue;
            }
            java.util.Map<String, Object> imageUrl = new java.util.LinkedHashMap<>();
            imageUrl.put("url", url);
            java.util.Map<String, Object> part = new java.util.LinkedHashMap<>();
            part.put("type", "image_url");
            part.put("image_url", imageUrl);
            parts.add(part);
        }
        return parts.isEmpty() ? null : parts;
    }

    /**
     * The model log is retained in full: the client-side context compactor is
     * the only window, and its result is never written back (see
     * {@code context-compaction.ts}). Dropping history here used to shrink the
     * UI projection too, because {@code toUi} skips the system digest that
     * replaced it — long conversations silently lost old turns.
     *
     * <p>The only remaining cleanup is an orphan tool result at the head (it
     * has no preceding assistant call, so providers reject the request). Such a
     * message is not renderable as a turn anyway.
     */
    private void dropLeadingOrphanTools(State state) {
        while (!state.messages.isEmpty() && "tool".equals(role(state.messages.get(0)))) {
            state.removeFirst();
        }
    }

    /** Hash of the last few history messages, used to relocate a drifted index. */
    public String historyAnchor(List<ChatMessage> history) {
        if (history == null || history.isEmpty()) {
            return null;
        }
        int start = Math.max(0, history.size() - HISTORY_ANCHOR_MESSAGES);
        return anchorOf(history.subList(start, history.size()));
    }

    /**
     * Bounded client-facing view of the canonical log.
     *
     * <p>The full log remains the source for the UI. Only the run envelope gets
     * this window (plus a deterministic digest of the dropped user asks), and
     * the caller records the full-log length as the insertion point for
     * finalize. That keeps long conversations from being copied into every
     * envelope, checkpoint and finalize payload.
     */
    public List<ChatMessage> envelopeHistory(List<ChatMessage> full) {
        if (full == null || full.isEmpty()) {
            return new ArrayList<ChatMessage>();
        }
        int start = full.size();
        int kept = 0;
        long bytes = 0L;
        // Keep at most the newest MAX messages within the byte budget. We may
        // keep MAX here and drop one later to make room for the digest; the
        // byte cap applies even when there are fewer than MAX messages.
        while (start > 0 && kept < MAX_ENVELOPE_MESSAGES) {
            ChatMessage candidate = full.get(start - 1);
            long cost = messageBytes(candidate);
            if (kept > 0 && bytes + cost > MAX_ENVELOPE_HISTORY_BYTES) {
                break;
            }
            bytes += cost;
            kept++;
            start--;
        }
        while (start < full.size() && "tool".equals(role(full.get(start)))) {
            start++;
        }
        if (start == 0) {
            return new ArrayList<ChatMessage>(full);
        }
        // Leave exactly one slot for the digest.
        if (full.size() - start >= MAX_ENVELOPE_MESSAGES) {
            start = full.size() - (MAX_ENVELOPE_MESSAGES - 1);
        }
        while (start < full.size() && "tool".equals(role(full.get(start)))) {
            start++;
        }
        if (start == 0) {
            return new ArrayList<ChatMessage>(full);
        }
        List<ChatMessage> folded = new ArrayList<ChatMessage>(full.subList(0, start));
        List<ChatMessage> out = new ArrayList<ChatMessage>(kept + 2);
        out.add(foldedHistory(folded));
        out.addAll(full.subList(start, full.size()));
        return out;
    }

    private long messageBytes(ChatMessage message) {
        if (message == null) {
            return 0L;
        }
        try {
            return objectMapper.writeValueAsString(message).getBytes(StandardCharsets.UTF_8).length;
        } catch (Exception e) {
            long chars = 512L;
            if (message.getContent() != null) chars += (long) message.getContent().length() * 3L;
            if (message.getReasoningContent() != null) {
                chars += (long) message.getReasoningContent().length() * 3L;
            }
            if (message.getToolCalls() != null) {
                for (ChatMessage.ToolCallInfo call : message.getToolCalls()) {
                    if (call != null && call.getFunction() != null
                            && call.getFunction().getArguments() != null) {
                        chars += (long) call.getFunction().getArguments().length() * 3L;
                    }
                }
            }
            return chars;
        }
    }

    private String anchorOf(List<ChatMessage> messages) {
        try {
            byte[] bytes = objectMapper.writeValueAsBytes(messages);
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            StringBuilder hex = new StringBuilder(64);
            for (byte value : digest.digest(bytes)) {
                hex.append(String.format("%02x", Integer.valueOf(value & 0xff)));
            }
            return hex.toString();
        } catch (Exception e) {
            throw new IllegalStateException("history anchor calculation failed", e);
        }
    }

    /**
     * Find where this run's history really ends. The stored index is a fast
     * path; the anchor lets the write survive head trims or concurrent inserts
     * around the boundary. Ambiguous matches fail instead of guessing.
     */
    private int locateHistoryInsertIndex(State state, int expected, String anchor) {
        int anchorCount = Math.min(HISTORY_ANCHOR_MESSAGES, Math.max(0, expected));
        if (anchorCount <= 0) {
            throw new IllegalStateException("history anchor without history");
        }
        if (expected >= anchorCount && expected <= state.messages.size()
                && anchor.equals(anchorOf(state.messages.subList(expected - anchorCount, expected)))) {
            return expected;
        }
        int chosen = -1;
        int bestDistance = Integer.MAX_VALUE;
        boolean ambiguous = false;
        for (int end = anchorCount; end <= state.messages.size(); end++) {
            if (!anchor.equals(anchorOf(state.messages.subList(end - anchorCount, end)))) {
                continue;
            }
            int distance = Math.abs(end - expected);
            if (distance < bestDistance) {
                bestDistance = distance;
                chosen = end;
                ambiguous = false;
            } else if (distance == bestDistance) {
                ambiguous = true;
            }
        }
        if (chosen < 0) {
            throw new IllegalStateException("history anchor not found in canonical log");
        }
        if (ambiguous) {
            throw new IllegalStateException("history anchor is ambiguous in canonical log");
        }
        return chosen;
    }

    /** Digest for the transport view: counts, plus the newest user asks that fit. */
    private ChatMessage foldedHistory(List<ChatMessage> dropped) {
        List<String> intents = new ArrayList<String>();
        int userTurns = 0;
        for (ChatMessage message : dropped) {
            if (message == null) continue;
            if (FOLDED_HISTORY_NAME.equals(message.getName())) {
                intents.addAll(previousIntents(message.getContent()));
                continue;
            }
            if (!"user".equals(role(message)) || ContextManager.isEngineAuthoredUserTurn(message)) {
                continue;
            }
            if (message.getContent() == null || message.getContent().trim().isEmpty()) {
                continue;
            }
            userTurns++;
            intents.add(intentLine(message.getContent()));
        }
        StringBuilder content = new StringBuilder(FOLDED_HISTORY_PREFIX)
                .append(' ').append(dropped.size()).append(" 条较早消息（含 ")
                .append(userTurns).append(" 个用户轮次）未带入本次模型上下文，仅保留诉求要点。");
        appendIntents(content, intents);
        content.append("\n（以工作记忆和已确认结论继续；只有确实缺少某个具体事实时才重读来源，")
                .append("不要重新调研或反复总结。）");
        return ChatMessage.builder()
                .role("system")
                .name(FOLDED_HISTORY_NAME)
                .content(content.toString())
                .build();
    }

    private void appendIntents(StringBuilder content, List<String> intents) {
        List<String> kept = new ArrayList<String>();
        int used = 0;
        for (int i = intents.size() - 1; i >= 0; i--) {
            String line = intents.get(i);
            if (used + line.length() > FOLD_DIGEST_MAX_CHARS) {
                break;
            }
            kept.add(0, line);
            used += line.length();
        }
        if (kept.isEmpty()) {
            return;
        }
        content.append("\n用户早前的诉求（较早在前，已截断）：");
        for (String line : kept) {
            content.append("\n- ").append(line);
        }
    }

    private static String intentLine(String text) {
        String flat = text.replaceAll("\\s+", " ").trim();
        return flat.length() > FOLD_INTENT_MAX_CHARS
                ? flat.substring(0, FOLD_INTENT_MAX_CHARS) + "…" : flat;
    }

    private static List<String> previousIntents(String content) {
        List<String> lines = new ArrayList<String>();
        if (content == null) {
            return lines;
        }
        for (String line : content.split("\n")) {
            String trimmed = line.trim();
            if (trimmed.startsWith("- ")) {
                lines.add(trimmed.substring(2));
            }
        }
        return lines;
    }

    // ==================== UI projection (pure fold) ====================

    private ArrayNode toUi(State state) {
        ArrayNode out = objectMapper.createArrayNode();
        // One assistant node per user turn. The live client keeps a whole run —
        // its reasoning turns and every tool call — inside a single Message, so a
        // projection that emitted one node per model turn made a restored run
        // shatter into one disconnected mini-timeline per turn.
        ObjectNode run = null;
        ArrayNode runSteps = null;
        ArrayNode runActivity = null;
        StringBuilder runReasoning = new StringBuilder();
        String answerStepId = null;
        String answerText = null;
        int turnStep = 0;
        // Synthesized ordering keys. The model log carries no event seq, so an
        // increasing counter reproduces the live interleaving (a turn's reasoning
        // precedes the tools it requested, which precede the next turn).
        long sequence = 0;
        for (int index = 0; index < state.messages.size(); index++) {
            ChatMessage message = state.messages.get(index);
            if (message == null) {
                continue;
            }
            long timestamp = state.timeAt(index);
            String role = role(message);
            if ("user".equals(role)) {
                if (ContextManager.isEngineAuthoredUserTurn(message)) {
                    // Engine-authored user turn (per-turn context block or the
                    // truncation nudge): part of the model log (and therefore of
                    // the cacheable prefix) but never a user-visible turn.
                    continue;
                }
                finalizeRun(run, runActivity, runSteps, answerStepId, answerText, runReasoning);
                run = null;
                runSteps = null;
                runActivity = null;
                runReasoning = new StringBuilder();
                answerStepId = null;
                answerText = null;
                turnStep = 0;
                sequence = 0;

                ObjectNode node = entry("u-" + index, "user", timestamp);
                node.put("content", message.getContent() == null ? "" : message.getContent());
                ArrayNode images = imageDataUrls(message);
                if (images.size() > 0) {
                    node.set("images", images);
                }
                out.add(node);
            } else if ("assistant".equals(role)) {
                boolean hasContent = message.getContent() != null && !message.getContent().isEmpty();
                boolean hasCalls = message.getToolCalls() != null && !message.getToolCalls().isEmpty();
                if (!hasContent && !hasCalls) {
                    continue;
                }
                if (run == null) {
                    run = entry("a-" + index, "ai", timestamp);
                    runSteps = objectMapper.createArrayNode();
                    runActivity = objectMapper.createArrayNode();
                    out.add(run);
                }
                // The latest turn in the run is the visible timestamp/answer.
                run.put("timestamp", timestamp > 0 ? timestamp : System.currentTimeMillis());

                turnStep++;
                String stepId = "step-" + index;
                String text = message.getContent() == null ? "" : message.getContent();
                String reasoning = message.getReasoningContent() == null ? "" : message.getReasoningContent();
                ObjectNode activity = objectMapper.createObjectNode();
                activity.put("id", stepId);
                activity.put("step", turnStep);
                activity.put("startedSeq", sequence++);
                activity.put("reasoning", reasoning);
                activity.put("text", text);
                runActivity.add(activity);
                if (reasoning.length() > 0) {
                    if (runReasoning.length() > 0) {
                        runReasoning.append("\n\n");
                    }
                    runReasoning.append(reasoning);
                }
                // The last assistant turn that produced text is the answer, exactly
                // like the live reducer's resolveAnswerStepId (reverse scan).
                if (hasContent) {
                    answerStepId = stepId;
                    answerText = text;
                }
                if (hasCalls) {
                    for (ChatMessage.ToolCallInfo call : message.getToolCalls()) {
                        if (call == null || call.getFunction() == null) {
                            continue;
                        }
                        ObjectNode step = objectMapper.createObjectNode();
                        step.put("id", call.getId());
                        step.put("callId", call.getId());
                        step.put("toolName", call.getFunction().getName());
                        step.set("args", parseJson(call.getFunction().getArguments()));
                        step.put("status", "success");
                        step.put("timestamp", timestamp);
                        step.put("step", turnStep);
                        step.put("stepId", stepId);
                        step.put("sequence", sequence++);
                        runSteps.add(step);
                    }
                }
            } else if ("tool".equals(role) && runSteps != null) {
                for (JsonNode stepNode : runSteps) {
                    ObjectNode step = (ObjectNode) stepNode;
                    if (message.getToolCallId() == null
                            || !message.getToolCallId().equals(step.path("callId").asText())) {
                        continue;
                    }
                    step.set("result", parseJson(message.getContent()));
                    break;
                }
            }
        }
        finalizeRun(run, runActivity, runSteps, answerStepId, answerText, runReasoning);
        return out;
    }

    /**
     * Close a folded run node: attach the synthesized timeline and tool tape and
     * pick the visible answer, mirroring what the live client's Message carries.
     */
    private void finalizeRun(ObjectNode run, ArrayNode activity, ArrayNode steps,
                             String answerStepId, String answerText, StringBuilder reasoning) {
        if (run == null) {
            return;
        }
        if (activity != null && activity.size() > 0) {
            run.set("activitySteps", activity);
        }
        if (steps != null && steps.size() > 0) {
            run.set("steps", steps);
        }
        JsonNode todos = lastTodoList(steps);
        if (todos != null && todos.size() > 0) {
            run.set("todos", todos);
        }
        if (answerText != null && !answerText.isEmpty()) {
            run.put("content", answerText);
        }
        if (answerStepId != null) {
            run.put("answerStepId", answerStepId);
        }
        if (reasoning != null && reasoning.length() > 0) {
            run.put("reasoningContent", reasoning.toString());
        }
    }

    /**
     * The run's final task list: the whole-list snapshot carried by the LAST
     * successful {@code update_todos} tool result. A turn that never called the
     * tool contributes nothing, so the panel simply does not exist for it — the
     * projection never invents a list.
     */
    private JsonNode lastTodoList(ArrayNode steps) {
        if (steps == null) {
            return null;
        }
        JsonNode latest = null;
        for (JsonNode stepNode : steps) {
            if (!"update_todos".equals(stepNode.path("toolName").asText())) {
                continue;
            }
            JsonNode items = stepNode.path("result").path("items");
            if (items.isArray()) {
                latest = items;
            }
        }
        return latest;
    }

    /** Rebuild canonical state from a pre-refactor UI projection. */
    private State fromUi(ArrayNode ui) {
        State state = new State();
        for (JsonNode node : ui) {
            long timestamp = node.path("timestamp").asLong(0);
            if (timestamp <= 0) {
                timestamp = System.currentTimeMillis();
            }
            String sender = node.path("sender").asText();
            if ("user".equals(sender)) {
                state.add(ChatMessage.builder()
                        .role("user")
                        .content(node.path("content").asText(""))
                        .contentParts(contentPartsFromUi(node.path("images")))
                        .build());
                state.setLastTime(timestamp);
                continue;
            }
            List<ChatMessage.ToolCallInfo> calls = new ArrayList<>();
            List<ChatMessage> toolMessages = new ArrayList<>();
            JsonNode steps = node.path("steps");
            if (steps.isArray()) {
                for (JsonNode step : steps) {
                    String callId = step.path("callId").asText("");
                    if (callId.isEmpty()) {
                        continue;
                    }
                    String tool = step.path("toolName").asText("tool");
                    String args = step.path("args").isMissingNode() ? "{}" : step.path("args").toString();
                    calls.add(new ChatMessage.ToolCallInfo(callId, "function",
                            new ChatMessage.ToolCallInfo.FunctionInfo(tool, args)));
                    JsonNode result = step.path("result");
                    String resultText = result.isMissingNode() ? ""
                            : (result.isTextual() ? result.asText() : result.toString());
                    toolMessages.add(ChatMessage.builder().role("tool").toolCallId(callId).name(tool)
                            .content(resultText).build());
                }
            }
            state.add(ChatMessage.builder()
                    .role("assistant")
                    .content(node.path("content").asText(null))
                    .reasoningContent(node.path("reasoningContent").asText(null))
                    .toolCalls(calls.isEmpty() ? null : calls)
                    .build());
            state.setLastTime(timestamp);
            for (ChatMessage toolMessage : toolMessages) {
                state.add(toolMessage);
                state.setLastTime(timestamp);
            }
        }
        return state;
    }

    // ==================== persistence ====================

    private boolean persist(AgentRun run, AgentChatSessionEntity existing, State state,
                            String title, long asOfSeq, SubAgentProjection.Projection fresh) {
        ArrayNode ui = toUi(state);
        try {
            overlaySubAgents(ui, existing, fresh);
        } catch (Exception e) {
            // An overlay bug must not drop the transcript write.
            log.warn("Sub-agent overlay failed for {}: {}", run.getConversationId(), e.getMessage());
        }
        AgentChatSessionEntity entity = new AgentChatSessionEntity();
        entity.setSessionId(run.getConversationId());
        entity.setTenantId(run.getTenantId());
        entity.setUserId(run.getUserId());
        entity.setTitle(title);
        entity.setMessagesJson(writeUi(ui));
        entity.setModelMessagesJson(writeState(state));
        // message_count caches the UI projection length (the column contract),
        // not the canonical model-log length — the import guard compares UI sizes.
        entity.setMessageCount(ui.size());
        entity.setSchemaVersion(SCHEMA_VERSION);
        entity.setSourceRunId(run.getRunId());
        entity.setAsOfSeq(asOfSeq);
        // Expected version for the CAS: what we read, or 0 when the row is new.
        entity.setVersion(existing != null && existing.getVersion() != null
                ? existing.getVersion() : 0L);
        Long existingCreate = existing != null ? existing.getCreateTime() : null;
        entity.setCreateTime(existingCreate != null && existingCreate > 0
                ? existingCreate : System.currentTimeMillis());
        return store.saveTranscriptCas(entity);
    }

    /**
     * Overlay the sub-agent tree onto the engine projection.
     *
     * <p>The canonical model log has no sub-agent records (a child's steps and
     * tool calls belong to the CHILD run), so they are materialized from the run
     * logs and embedded in the UI JSON. Because {@link #toUi} is re-derived on
     * every write, the previous projection's records are carried over — keyed by
     * the stable delegate call id, since engine message ids are regenerated on
     * every projection.
     */
    private void overlaySubAgents(ArrayNode ui, AgentChatSessionEntity existing,
                                  SubAgentProjection.Projection fresh) {
        Map<String, ObjectNode> subRuns = carryOverSubRuns(existing);
        Map<String, ArrayNode> childSteps = carryOverChildSteps(existing, subRuns);
        if (fresh != null && !fresh.isEmpty()) {
            subRuns.putAll(fresh.subRuns());
            childSteps.putAll(fresh.toolSteps());
        }
        if (subRuns.isEmpty() && childSteps.isEmpty()) {
            return;
        }
        for (JsonNode node : ui) {
            if (!node.isObject() || !"ai".equals(node.path("sender").asText())) {
                continue;
            }
            ObjectNode assistant = (ObjectNode) node;
            if (!(assistant.get("steps") instanceof ArrayNode)) {
                continue;
            }
            ArrayNode steps = (ArrayNode) assistant.get("steps");
            ArrayNode attached = objectMapper.createArrayNode();
            ArrayNode extraSteps = objectMapper.createArrayNode();
            for (int i = 0; i < steps.size(); i++) {
                String callId = steps.get(i).path("callId").asText("");
                if (callId.isEmpty()) {
                    continue;
                }
                ObjectNode subRun = subRuns.get(callId);
                if (subRun != null) {
                    attached.add(subRun);
                }
                ArrayNode extra = childSteps.get(callId);
                if (extra != null) {
                    extraSteps.addAll(extra);
                }
            }
            if (attached.size() > 0) {
                assistant.set("subRuns", attached);
            }
            if (extraSteps.size() > 0) {
                steps.addAll(extraSteps);
            }
        }
    }

    /** Sub-agent records already materialized in the previous projection. */
    private Map<String, ObjectNode> carryOverSubRuns(AgentChatSessionEntity existing) {
        Map<String, ObjectNode> out = new LinkedHashMap<>();
        for (JsonNode node : readUi(existing != null ? existing.getMessagesJson() : null)) {
            JsonNode array = node.get("subRuns");
            if (array == null || !array.isArray()) {
                continue;
            }
            for (JsonNode subRun : array) {
                if (subRun instanceof ObjectNode) {
                    String callId = subRun.path("callId").asText("");
                    if (!callId.isEmpty()) {
                        out.putIfAbsent(callId, (ObjectNode) subRun);
                    }
                }
            }
        }
        return out;
    }

    /** Child tool steps already present in the previous projection. */
    private Map<String, ArrayNode> carryOverChildSteps(AgentChatSessionEntity existing,
                                                       Map<String, ObjectNode> subRuns) {
        Map<String, String> callIdBySubRun = new HashMap<>();
        for (Map.Entry<String, ObjectNode> entry : subRuns.entrySet()) {
            String subRunId = entry.getValue().path("subRunId").asText("");
            if (!subRunId.isEmpty()) {
                callIdBySubRun.put(subRunId, entry.getKey());
            }
        }
        Map<String, ArrayNode> out = new LinkedHashMap<>();
        if (callIdBySubRun.isEmpty()) {
            return out;
        }
        for (JsonNode node : readUi(existing != null ? existing.getMessagesJson() : null)) {
            JsonNode steps = node.get("steps");
            if (steps == null || !steps.isArray()) {
                continue;
            }
            for (JsonNode step : steps) {
                String subRunId = step.path("subRunId").asText("");
                if (subRunId.isEmpty()) {
                    continue;
                }
                String callId = callIdBySubRun.get(subRunId);
                if (callId == null) {
                    continue;
                }
                out.computeIfAbsent(callId, key -> objectMapper.createArrayNode()).add(step);
            }
        }
        return out;
    }

    private String titleOf(AgentChatSessionEntity existing, List<ChatMessage> input) {
        if (existing != null && existing.getTitle() != null && !existing.getTitle().trim().isEmpty()) {
            return existing.getTitle();
        }
        return input != null ? ThreadSummarizer.titleFrom(input) : null;
    }

    // ==================== json / misc ====================

    private State readState(String json) {
        State state = new State();
        if (json == null || json.trim().isEmpty()) {
            return state;
        }
        try {
            JsonNode root = objectMapper.readTree(json);
            if (root == null || !root.isArray()) {
                return state;
            }
            for (JsonNode node : root) {
                if (node == null || node.isNull()) {
                    continue;
                }
                if (node.has("m")) {
                    ChatMessage message = objectMapper.treeToValue(node.get("m"), ChatMessage.class);
                    state.messages.add(message);
                    state.times.add(node.path("t").asLong(System.currentTimeMillis()));
                } else {
                    // Legacy plain ChatMessage[] (V28 shape).
                    state.messages.add(objectMapper.treeToValue(node, ChatMessage.class));
                    state.times.add(System.currentTimeMillis());
                }
            }
        } catch (Exception e) {
            log.warn("Model log parse failed: {}", e.getMessage());
            return new State();
        }
        return state;
    }

    private String writeState(State state) {
        try {
            ArrayNode array = objectMapper.createArrayNode();
            for (int i = 0; i < state.messages.size(); i++) {
                ObjectNode node = objectMapper.createObjectNode();
                node.set("m", objectMapper.valueToTree(state.messages.get(i)));
                node.put("t", state.timeAt(i));
                array.add(node);
            }
            return objectMapper.writeValueAsString(array);
        } catch (Exception e) {
            return "[]";
        }
    }

    private ArrayNode readUi(String json) {
        if (json == null || json.trim().isEmpty()) {
            return objectMapper.createArrayNode();
        }
        try {
            JsonNode node = objectMapper.readTree(json);
            return node != null && node.isArray() ? (ArrayNode) node : objectMapper.createArrayNode();
        } catch (Exception e) {
            return objectMapper.createArrayNode();
        }
    }

    private String writeUi(ArrayNode transcript) {
        try {
            return objectMapper.writeValueAsString(transcript);
        } catch (Exception e) {
            return "[]";
        }
    }

    private JsonNode parseJson(String value) {
        if (value == null) {
            return NullNode.getInstance();
        }
        try {
            return objectMapper.readTree(value);
        } catch (Exception e) {
            return TextNode.valueOf(value);
        }
    }

    private ObjectNode entry(String id, String sender, long timestamp) {
        ObjectNode node = objectMapper.createObjectNode();
        node.put("id", id);
        node.put("sender", sender);
        node.put("timestamp", timestamp > 0 ? timestamp : System.currentTimeMillis());
        return node;
    }

    private String truncate(String value, int max) {
        if (value == null || value.length() <= max) {
            return value;
        }
        return value.substring(0, max) + "\n...[truncated]";
    }

    private ChatMessage lastUser(List<ChatMessage> input) {
        if (input == null) {
            return null;
        }
        ChatMessage last = null;
        for (ChatMessage message : input) {
            if (message != null && "user".equals(role(message))) {
                last = message;
            }
        }
        return last;
    }

    /**
     * Append one injected-context block unless the most recent block carrying
     * the same marker already has identical content. The stable block (skill
     * fragments + deferred-tool directory) rarely changes, so this stops it from
     * being duplicated on every turn.
     */
    private void appendContext(State state, ChatMessage context, String marker) {
        if (context == null || hasSameLastContext(state.messages, context, marker)) {
            return;
        }
        state.add(forLog(context));
    }

    private boolean hasSameLastContext(List<ChatMessage> canonical, ChatMessage candidate, String marker) {
        if (candidate.getContent() == null) {
            return false;
        }
        for (int i = canonical.size() - 1; i >= 0; i--) {
            ChatMessage message = canonical.get(i);
            if (marker.equals(message.getName())) {
                return candidate.getContent().equals(message.getContent());
            }
        }
        return false;
    }

    private Object lockFor(String conversationId) {
        return locks[Math.floorMod(conversationId.hashCode(), LOCK_STRIPES)];
    }

    /**
     * True when this exact run already wrote its terminal projection. Guards
     * against a duplicate terminal hook (e.g. an explicit cancel plus the loop's
     * own exit) re-inserting the same assistant/tool turns.
     */
    private boolean alreadyProjectedTerminal(AgentChatSessionEntity existing, AgentRun run) {
        return existing != null
                && run.getRunId().equals(existing.getSourceRunId())
                && existing.getAsOfSeq() != null
                // A freshly prepared session records asOfSeq=0 for this run;
                // treating that as "already projected" skips the answer forever
                // when the hot run copy also reports lastSeq=0.
                && existing.getAsOfSeq() > 0
                && existing.getAsOfSeq() >= run.getLastSeq();
    }

    private boolean eligible(AgentRun run) {
        if (run == null || run.getUserId() == null || run.getTenantId() == null
                || run.getConversationId() == null
                || run.getConversationId().trim().isEmpty()) {
            return false;
        }
        if (run.getParentRunId() == null) {
            return true;
        }
        // A delegated child owns a subagent conversation; plain children
        // (legacy/workspace work) still only live in the parent's tree.
        AgentChatSessionEntity session;
        try {
            session = store.get(run.getTenantId(), run.getUserId(),
                    run.getConversationId());
        } catch (Exception e) {
            // A lookup failure is not "no target": keep the terminal hand-off
            // retryable instead of silently marking the projection settled.
            throw new IllegalStateException(
                    "subagent session lookup failed for " + run.getConversationId(), e);
        }
        return session != null
                && SESSION_KIND_SUBAGENT.equals(session.getSessionKind());
    }

    private String role(ChatMessage message) {
        return message.getRole() == null ? "" : message.getRole().toLowerCase(Locale.ROOT);
    }

    /** Canonical messages aligned 1:1 with their timestamps. */
    private static final class State {
        private final List<ChatMessage> messages = new ArrayList<>();
        private final List<Long> times = new ArrayList<>();

        private void add(ChatMessage message) {
            messages.add(message);
            times.add(System.currentTimeMillis());
        }

        /** Insert one message, keeping the parallel timestamp list aligned. */
        private void insertAt(int index, ChatMessage message) {
            messages.add(index, message);
            times.add(index, System.currentTimeMillis());
        }

        private void insertAll(int index, List<ChatMessage> additions) {
            messages.addAll(index, additions);
            for (int i = 0; i < additions.size(); i++) {
                times.add(index + i, System.currentTimeMillis());
            }
        }

        private void removeFirst() {
            if (!messages.isEmpty()) {
                messages.remove(0);
            }
            if (!times.isEmpty()) {
                times.remove(0);
            }
        }

        private long timeAt(int index) {
            return index >= 0 && index < times.size() && times.get(index) != null
                    ? times.get(index) : System.currentTimeMillis();
        }

        private void setLastTime(long timestamp) {
            if (!times.isEmpty()) {
                times.set(times.size() - 1, timestamp);
            }
        }
    }
}

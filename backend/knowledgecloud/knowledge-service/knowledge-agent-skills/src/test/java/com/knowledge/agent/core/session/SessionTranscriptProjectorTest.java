package com.knowledge.agent.core.session;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.knowledge.agent.api.dto.ChatMessage;
import com.knowledge.agent.core.checkpoint.Checkpoint;
import com.knowledge.agent.core.checkpoint.CheckpointStore;
import com.knowledge.agent.core.context.ContextManager;
import com.knowledge.agent.core.entity.AgentChatSessionEntity;
import com.knowledge.agent.core.run.AgentRun;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class SessionTranscriptProjectorTest {

    private final ChatSessionStore store = mock(ChatSessionStore.class);
    private final CheckpointStore checkpointStore = mock(CheckpointStore.class);
    private final SubAgentProjection subAgentProjection = mock(SubAgentProjection.class);
    private final ObjectMapper mapper = new ObjectMapper();
    private final SessionTranscriptProjector projector =
            new SessionTranscriptProjector(store, checkpointStore, mapper, subAgentProjection);

    @BeforeEach
    void stubCasWrite() {
        when(store.saveTranscriptCas(any(AgentChatSessionEntity.class))).thenReturn(true);
    }

    @Test
    void prepareHistorySeedsUserTurnAndModelLog() throws Exception {
        when(store.get(1L, 2L, "conv-1")).thenReturn(null);

        AgentRun run = run("run-1");
        List<ChatMessage> history = projector.prepareHistory(run, Collections.singletonList(user("你好")));

        assertEquals(1, history.size());
        assertEquals("你好", history.get(0).getContent());

        AgentChatSessionEntity saved = captureSaved();
        JsonNode model = mapper.readTree(saved.getModelMessagesJson());
        assertEquals(1, model.size());
        assertEquals("user", model.get(0).path("m").path("role").asText());
        JsonNode ui = mapper.readTree(saved.getMessagesJson());
        assertEquals("user", ui.get(0).path("sender").asText());
    }

    @Test
    void prepareHistoryAppendsOnlyTheNewUserTurn() throws Exception {
        AgentChatSessionEntity existing = new AgentChatSessionEntity();
        existing.setSessionId("conv-1");
        existing.setTitle("hi");
        existing.setModelMessagesJson("[{\"role\":\"user\",\"content\":\"hi\"},"
                + "{\"role\":\"assistant\",\"content\":\"hello\"}]");
        when(store.get(1L, 2L, "conv-1")).thenReturn(existing);

        List<ChatMessage> history = projector.prepareHistory(run("run-2"),
                Collections.singletonList(user("next")));

        assertEquals(3, history.size());
        assertEquals("next", history.get(2).getContent());
        AgentChatSessionEntity saved = captureSaved();
        JsonNode model = mapper.readTree(saved.getModelMessagesJson());
        assertEquals(3, model.size());
    }

    @Test
    void terminalRunInsertsAssistantAndToolStepsAtItsOwnBoundary() throws Exception {
        AgentChatSessionEntity existing = new AgentChatSessionEntity();
        existing.setSessionId("conv-1");
        existing.setTenantId(1L);
        existing.setUserId(2L);
        existing.setTitle("hi");
        existing.setCreateTime(100L);
        existing.setModelMessagesJson("[{\"role\":\"user\",\"content\":\"hi\"}]");
        when(store.get(1L, 2L, "conv-1")).thenReturn(existing);

        Checkpoint checkpoint = new Checkpoint();
        checkpoint.setRunId("run-1");
        checkpoint.setInputMessageCount(2);
        checkpoint.setMessages(new ArrayList<>(Arrays.asList(
                ChatMessage.builder().role("system").content("sys").build(),
                ChatMessage.builder().role("user").content("hi").build(),
                ChatMessage.builder().role("assistant").content("let me check")
                        .toolCalls(Collections.singletonList(toolCall("call-1"))).build(),
                ChatMessage.builder().role("tool").toolCallId("call-1").name("search")
                        .content("{\"found\":true}").build(),
                ChatMessage.builder().role("assistant").content("done").build()
        )));
        when(checkpointStore.load("run-1")).thenReturn(checkpoint);

        projector.onRunTerminal(run("run-1"));

        AgentChatSessionEntity saved = captureSaved();
        JsonNode model = mapper.readTree(saved.getModelMessagesJson());
        // user + assistant(tool_calls) + tool + assistant(text)
        assertEquals(4, model.size());
        JsonNode ui = mapper.readTree(saved.getMessagesJson());
        // One user node + ONE folded assistant run: the tool turn and the final
        // text turn must not become separate timelines after a reload.
        assertEquals(2, ui.size());
        // message_count caches the UI projection length, not the model-log length.
        assertEquals(2, saved.getMessageCount());
        JsonNode assistant = ui.get(1);
        assertEquals("ai", assistant.path("sender").asText());
        JsonNode step = assistant.path("steps").get(0);
        assertEquals("search", step.path("toolName").asText());
        assertEquals("success", step.path("status").asText());
        assertTrue(step.path("result").path("found").asBoolean());
        assertEquals("done", assistant.path("content").asText());
        // The folded timeline keeps every model turn and interleaves its tools.
        JsonNode activity = assistant.path("activitySteps");
        assertEquals(2, activity.size());
        assertEquals("let me check", activity.get(0).path("text").asText());
        assertEquals("done", activity.get(1).path("text").asText());
        assertEquals(activity.get(1).path("id").asText(), assistant.path("answerStepId").asText());
        assertTrue(activity.get(0).path("startedSeq").asLong() < step.path("sequence").asLong());
        assertTrue(step.path("sequence").asLong() < activity.get(1).path("startedSeq").asLong());
        // A turn that never planned has no task list — the projector never
        // invents a panel for it.
        assertFalse(assistant.has("todos"));
    }

    @Test
    void cancelledRunRecordsADurableStopNote() throws Exception {
        // The user stopped the run after it produced a partial answer. The
        // transcript must keep that fact, or a reload makes the abandoned turn
        // look like work in progress and the next run resumes it.
        AgentChatSessionEntity existing = new AgentChatSessionEntity();
        existing.setSessionId("conv-1");
        existing.setTenantId(1L);
        existing.setUserId(2L);
        existing.setTitle("hi");
        existing.setCreateTime(100L);
        existing.setModelMessagesJson("[{\"role\":\"user\",\"content\":\"hi\"}]");
        when(store.get(1L, 2L, "conv-1")).thenReturn(existing);

        Checkpoint checkpoint = new Checkpoint();
        checkpoint.setRunId("run-1");
        checkpoint.setInputMessageCount(2);
        checkpoint.setMessages(new ArrayList<>(Arrays.asList(
                ChatMessage.builder().role("system").content("sys").build(),
                ChatMessage.builder().role("user").content("hi").build(),
                ChatMessage.builder().role("assistant").content("started the task").build()
        )));
        when(checkpointStore.load("run-1")).thenReturn(checkpoint);

        AgentRun cancelled = run("run-1");
        cancelled.setStatus("CANCELLED");
        projector.onRunTerminal(cancelled);

        AgentChatSessionEntity saved = captureSaved();
        JsonNode model = mapper.readTree(saved.getModelMessagesJson());
        assertEquals(3, model.size(), "user + partial assistant + stop note");
        JsonNode note = model.get(2).path("m");
        assertEquals("user", note.path("role").asText());
        assertEquals("__context__", note.path("name").asText());
        String noteText = note.path("content").asText();
        assertTrue(noteText.contains("【上一轮已被中止】"), noteText);
        assertTrue(noteText.contains("不是待办"), noteText);
        // Hidden from the UI projection — it is model context, not a bubble.
        JsonNode ui = mapper.readTree(saved.getMessagesJson());
        assertEquals(2, ui.size());
    }

    @Test
    void stopNoteIsNotDuplicatedWhenTheClientAlreadySentIt() throws Exception {
        // The client sends the same note immediately with the next turn (it may
        // start before this projection lands); the durable copy must not repeat
        // it in the model log.
        AgentChatSessionEntity existing = new AgentChatSessionEntity();
        existing.setSessionId("conv-1");
        existing.setTenantId(1L);
        existing.setUserId(2L);
        existing.setTitle("hi");
        existing.setCreateTime(100L);
        existing.setModelMessagesJson("[{\"role\":\"user\",\"content\":\"hi\"},"
                + "{\"role\":\"user\",\"name\":\"__context__\","
                + "\"content\":\"<context>\\n【上一轮已被中止】\\n那一轮不是失败。\\n</context>\"}]");
        when(store.get(1L, 2L, "conv-1")).thenReturn(existing);

        Checkpoint checkpoint = new Checkpoint();
        checkpoint.setRunId("run-1");
        checkpoint.setInputMessageCount(2);
        checkpoint.setMessages(new ArrayList<>(Arrays.asList(
                ChatMessage.builder().role("system").content("sys").build(),
                ChatMessage.builder().role("user").content("hi").build(),
                ChatMessage.builder().role("assistant").content("started the task").build()
        )));
        when(checkpointStore.load("run-1")).thenReturn(checkpoint);

        AgentRun cancelled = run("run-1");
        cancelled.setStatus("CANCELLED");
        projector.onRunTerminal(cancelled);

        AgentChatSessionEntity saved = captureSaved();
        JsonNode model = mapper.readTree(saved.getModelMessagesJson());
        int notes = 0;
        for (JsonNode node : model) {
            if (node.path("m").path("content").asText("").contains("【上一轮已被中止】")) {
                notes++;
            }
        }
        assertEquals(1, notes, "the client copy already told the model");
    }

    @Test
    void completedRunHasNoStopNote() throws Exception {
        AgentChatSessionEntity existing = new AgentChatSessionEntity();
        existing.setSessionId("conv-1");
        existing.setTenantId(1L);
        existing.setUserId(2L);
        existing.setTitle("hi");
        existing.setCreateTime(100L);
        existing.setModelMessagesJson("[{\"role\":\"user\",\"content\":\"hi\"}]");
        when(store.get(1L, 2L, "conv-1")).thenReturn(existing);

        Checkpoint checkpoint = new Checkpoint();
        checkpoint.setRunId("run-1");
        checkpoint.setInputMessageCount(2);
        checkpoint.setMessages(new ArrayList<>(Arrays.asList(
                ChatMessage.builder().role("system").content("sys").build(),
                ChatMessage.builder().role("user").content("hi").build(),
                ChatMessage.builder().role("assistant").content("done").build()
        )));
        when(checkpointStore.load("run-1")).thenReturn(checkpoint);

        AgentRun completed = run("run-1");
        completed.setStatus("COMPLETED");
        projector.onRunTerminal(completed);

        JsonNode model = mapper.readTree(captureSaved().getModelMessagesJson());
        assertEquals(2, model.size());
    }

    @Test
    void terminalRunInsertsBeforeANewerTurnsUser() throws Exception {
        // A newer run already appended its user turn at index 1.
        AgentChatSessionEntity existing = new AgentChatSessionEntity();
        existing.setModelMessagesJson("[{\"role\":\"user\",\"content\":\"hi\"},"
                + "{\"role\":\"user\",\"content\":\"next\"}]");
        when(store.get(1L, 2L, "conv-1")).thenReturn(existing);

        Checkpoint checkpoint = new Checkpoint();
        checkpoint.setRunId("run-1");
        checkpoint.setInputMessageCount(2); // this run's history ended at canonical index 1
        checkpoint.setMessages(new ArrayList<>(Arrays.asList(
                ChatMessage.builder().role("system").content("sys").build(),
                ChatMessage.builder().role("user").content("hi").build(),
                ChatMessage.builder().role("assistant").content("answer-1").build()
        )));
        when(checkpointStore.load("run-1")).thenReturn(checkpoint);

        projector.onRunTerminal(run("run-1"));

        JsonNode model = mapper.readTree(captureSaved().getModelMessagesJson());
        assertEquals(3, model.size());
        assertEquals("answer-1", model.get(1).path("m").path("content").asText());
        assertEquals("next", model.get(2).path("m").path("content").asText());
    }

    @Test
    void preparedSessionWithZeroAsOfSeqIsNotTreatedAsProjected() throws Exception {
        // prepareHistory records asOfSeq=0 for the run it just opened. If that
        // were read as "already projected", the finalize would skip the answer
        // forever (and a stale hot run copy can report lastSeq=0 too).
        AgentChatSessionEntity existing = new AgentChatSessionEntity();
        existing.setSourceRunId("run-1");
        existing.setAsOfSeq(0L);
        existing.setModelMessagesJson("[{\"role\":\"user\",\"content\":\"hi\"}]");
        when(store.get(1L, 2L, "conv-1")).thenReturn(existing);

        Checkpoint checkpoint = new Checkpoint();
        checkpoint.setRunId("run-1");
        checkpoint.setSchemaVersion(1);
        checkpoint.setInputMessageCount(1);
        checkpoint.setMessages(new ArrayList<>(Arrays.asList(
                ChatMessage.builder().role("user").content("hi").build(),
                ChatMessage.builder().role("assistant").content("answer-1").build()
        )));
        when(checkpointStore.load("run-1")).thenReturn(checkpoint);

        projector.onRunTerminal(run("run-1"));

        JsonNode model = mapper.readTree(captureSaved().getModelMessagesJson());
        assertEquals(2, model.size());
        assertEquals("answer-1", model.get(1).path("m").path("content").asText());
    }

    @Test
    void terminalRunHandlesClientCheckpointWithoutSystemPrompt() throws Exception {
        // Client engine checkpoints (schemaVersion=1) do not store the system
        // prompt. Their boundary is inputMessageCount, not inputMessageCount-1;
        // using the Java offset here writes the answer BEFORE the question and
        // makes the model re-answer the previous turn.
        AgentChatSessionEntity existing = new AgentChatSessionEntity();
        existing.setModelMessagesJson("[{\"role\":\"user\",\"content\":\"hi\"},"
                + "{\"role\":\"user\",\"content\":\"next\"}]");
        when(store.get(1L, 2L, "conv-1")).thenReturn(existing);

        Checkpoint checkpoint = new Checkpoint();
        checkpoint.setRunId("run-1");
        checkpoint.setSchemaVersion(1);
        checkpoint.setInputMessageCount(1); // history = [hi]; output starts at 1
        checkpoint.setMessages(new ArrayList<>(Arrays.asList(
                ChatMessage.builder().role("user").content("hi").build(),
                ChatMessage.builder().role("assistant").content("answer-1").build()
        )));
        when(checkpointStore.load("run-1")).thenReturn(checkpoint);

        projector.onRunTerminal(run("run-1"));

        JsonNode model = mapper.readTree(captureSaved().getModelMessagesJson());
        assertEquals(3, model.size());
        assertEquals("hi", model.get(0).path("m").path("content").asText());
        assertEquals("answer-1", model.get(1).path("m").path("content").asText());
        assertEquals("next", model.get(2).path("m").path("content").asText());
    }

    @Test
    void terminalRunProjectsTheLastTaskListSnapshot() throws Exception {
        // The panel is re-derived on every write, so the run node must carry the
        // LAST whole-list snapshot the model sent: a resumed/re-projected turn
        // may not merge two lists.
        AgentChatSessionEntity existing = new AgentChatSessionEntity();
        existing.setSessionId("conv-1");
        existing.setTitle("hi");
        existing.setModelMessagesJson("[{\"role\":\"user\",\"content\":\"hi\"}]");
        when(store.get(1L, 2L, "conv-1")).thenReturn(existing);

        Checkpoint checkpoint = new Checkpoint();
        checkpoint.setRunId("run-1");
        checkpoint.setInputMessageCount(2);
        checkpoint.setMessages(new ArrayList<>(Arrays.asList(
                ChatMessage.builder().role("system").content("sys").build(),
                ChatMessage.builder().role("user").content("hi").build(),
                ChatMessage.builder().role("assistant").content("第一步")
                        .toolCalls(Collections.singletonList(namedToolCall("call-1", "update_todos"))).build(),
                ChatMessage.builder().role("tool").toolCallId("call-1").name("update_todos")
                        .content("{\"ok\":true,\"count\":1,\"items\":[{\"id\":\"t1\",\"title\":\"读现状\","
                                + "\"status\":\"completed\"}]}").build(),
                ChatMessage.builder().role("assistant").content("第二步")
                        .toolCalls(Collections.singletonList(namedToolCall("call-2", "update_todos"))).build(),
                ChatMessage.builder().role("tool").toolCallId("call-2").name("update_todos")
                        .content("{\"ok\":true,\"count\":2,\"items\":[{\"id\":\"t1\",\"title\":\"读现状\","
                                + "\"status\":\"completed\"},{\"id\":\"t2\",\"title\":\"改代码\","
                                + "\"status\":\"in_progress\"}]}").build(),
                ChatMessage.builder().role("assistant").content("done").build()
        )));
        when(checkpointStore.load("run-1")).thenReturn(checkpoint);

        projector.onRunTerminal(run("run-1"));

        JsonNode assistant = mapper.readTree(captureSaved().getMessagesJson()).get(1);
        JsonNode todos = assistant.path("todos");
        assertEquals(2, todos.size(), "the last snapshot wins, never a merged diff");
        assertEquals("读现状", todos.get(0).path("title").asText());
        assertEquals("completed", todos.get(0).path("status").asText());
        assertEquals("in_progress", todos.get(1).path("status").asText());
    }

    @Test
    void terminalProjectionIsSkippedWhenThisRunAlreadyProjected() {
        // A cancel path and a loop-exit path can both call onRunTerminal for the
        // same run; the second must be a no-op (provenance already records it).
        AgentChatSessionEntity existing = new AgentChatSessionEntity();
        existing.setSourceRunId("run-1");
        existing.setAsOfSeq(9L);
        when(store.get(1L, 2L, "conv-1")).thenReturn(existing);

        projector.onRunTerminal(run("run-1"));

        verify(store, never()).saveTranscriptCas(any(AgentChatSessionEntity.class));
    }

    @Test
    void childRunsAreNotProjected() {
        AgentRun run = run("run-child");
        run.setParentRunId("parent");
        projector.onRunTerminal(run);
        verify(store, never()).saveTranscriptCas(any(AgentChatSessionEntity.class));
    }

    @Test
    void prepareHistoryPersistsInjectedContextBeforeTheUserTurnAndHidesItFromUi() throws Exception {
        when(store.get(1L, 2L, "conv-1")).thenReturn(null);
        ContextManager contextManager = new ContextManager();
        ChatMessage injected = contextManager.buildInjectedContextMessage(
                "【关于用户的长期记忆】\n- 用户偏好中文");

        List<ChatMessage> history = projector.prepareHistory(run("run-1"),
                Collections.singletonList(user("你好")), injected);

        assertEquals(2, history.size());
        assertEquals("user", history.get(0).getRole());
        assertEquals(ContextManager.INJECTED_CONTEXT_NAME, history.get(0).getName());
        assertEquals("你好", history.get(1).getContent());

        AgentChatSessionEntity saved = captureSaved();
        JsonNode model = mapper.readTree(saved.getModelMessagesJson());
        assertEquals(2, model.size());
        assertEquals(ContextManager.INJECTED_CONTEXT_NAME,
                model.get(0).path("m").path("name").asText());
        assertTrue(model.get(0).path("m").path("content").asText().startsWith("<context>"));
        assertEquals("你好", model.get(1).path("m").path("content").asText());

        JsonNode ui = mapper.readTree(saved.getMessagesJson());
        assertEquals(1, ui.size(),
                "the injected context block must never render as a user bubble");
        assertEquals("user", ui.get(0).path("sender").asText());
        assertEquals("你好", ui.get(0).path("content").asText());
    }

    @Test
    void stableContextIsPersistedOnceWhilePerTurnContextAppends() throws Exception {
        ContextManager contextManager = new ContextManager();
        when(store.get(1L, 2L, "conv-1")).thenReturn(null);
        List<ChatMessage> turn1 = projector.prepareHistory(run("run-1"),
                Collections.singletonList(user("第一轮")),
                contextManager.buildStableContextMessage("【按需工具】目录"),
                contextManager.buildInjectedContextMessage("【关于用户的长期记忆】A"));
        // [stable, perTurn, user]
        assertEquals(3, turn1.size());

        // Turn 2: identical stable block (must NOT be duplicated) + changed
        // per-turn block (must be appended before the new user turn).
        AgentChatSessionEntity existing = new AgentChatSessionEntity();
        existing.setModelMessagesJson("[{\"m\":" + mapper.writeValueAsString(turn1.get(0)) + ",\"t\":1},"
                + "{\"m\":" + mapper.writeValueAsString(turn1.get(1)) + ",\"t\":2},"
                + "{\"m\":{\"role\":\"user\",\"content\":\"第一轮\"},\"t\":3}]");
        when(store.get(1L, 2L, "conv-1")).thenReturn(existing);

        List<ChatMessage> turn2 = projector.prepareHistory(run("run-2"),
                Collections.singletonList(user("第二轮")),
                contextManager.buildStableContextMessage("【按需工具】目录"),
                contextManager.buildInjectedContextMessage("【关于用户的长期记忆】B"));

        // [stable, perTurnA, user1, perTurnB, user2] — exactly one stable block.
        assertEquals(5, turn2.size());
        assertEquals(ContextManager.STABLE_CONTEXT_NAME, turn2.get(0).getName());
        assertEquals(ContextManager.INJECTED_CONTEXT_NAME, turn2.get(1).getName());
        assertEquals("第一轮", turn2.get(2).getContent());
        assertEquals(ContextManager.INJECTED_CONTEXT_NAME, turn2.get(3).getName());
        assertEquals("第二轮", turn2.get(4).getContent());
    }

    /**
     * Loading a skill changes the deferred-tool directory, not the skill catalogue.
     * The projector must append the (small) directory block and NOT repeat the
     * catalogue-sized skill block: re-appending the whole thing on every load is what
     * grew the model log by a full copy of the skill catalogue each time.
     */
    @Test
    void aChangedToolDirectoryDoesNotRepeatTheStableSkillBlock() throws Exception {
        ContextManager contextManager = new ContextManager();
        when(store.get(1L, 2L, "conv-1")).thenReturn(null);
        List<ChatMessage> turn1 = projector.prepareHistory(run("run-1"),
                Collections.singletonList(user("第一轮")),
                contextManager.buildStableContextMessage("【场景规范】技能说明"),
                contextManager.buildDeferredToolsContextMessage("【按需工具】第一版"),
                contextManager.buildInjectedContextMessage("记忆 A"));
        // [skills, tools, perTurn, user]
        assertEquals(4, turn1.size());
        assertEquals(ContextManager.STABLE_CONTEXT_NAME, turn1.get(0).getName());
        assertEquals(ContextManager.STABLE_TOOLS_CONTEXT_NAME, turn1.get(1).getName());

        StringBuilder persisted = new StringBuilder("[");
        for (int i = 0; i < turn1.size(); i++) {
            if (i > 0) {
                persisted.append(',');
            }
            persisted.append("{\"m\":").append(mapper.writeValueAsString(turn1.get(i)))
                    .append(",\"t\":").append(i + 1).append('}');
        }
        persisted.append(']');
        AgentChatSessionEntity existing = new AgentChatSessionEntity();
        existing.setModelMessagesJson(persisted.toString());
        when(store.get(1L, 2L, "conv-1")).thenReturn(existing);

        // Turn 2: the SAME skill block (must not be duplicated) and a directory that
        // changed because a skill was loaded in between.
        List<ChatMessage> turn2 = projector.prepareHistory(run("run-2"),
                Collections.singletonList(user("第二轮")),
                contextManager.buildStableContextMessage("【场景规范】技能说明"),
                contextManager.buildDeferredToolsContextMessage("【按需工具】第二版"),
                contextManager.buildInjectedContextMessage("记忆 B"));

        // [skills, tools1, perTurnA, user1, tools2, perTurnB, user2]
        assertEquals(7, turn2.size());
        assertEquals(ContextManager.STABLE_CONTEXT_NAME, turn2.get(0).getName());
        assertEquals(ContextManager.STABLE_TOOLS_CONTEXT_NAME, turn2.get(1).getName());
        assertEquals("第一轮", turn2.get(3).getContent());
        assertEquals(ContextManager.STABLE_TOOLS_CONTEXT_NAME, turn2.get(4).getName(),
                "a loaded skill appends only the directory block");
        assertTrue(turn2.get(4).getContent().contains("【按需工具】第二版"));
        assertEquals(1, turn2.stream()
                        .filter(message -> ContextManager.STABLE_CONTEXT_NAME.equals(message.getName()))
                        .count(),
                "the catalogue-sized skill block must stay a single copy");
    }

    @Test
    void injectedContextIsPersistedWithoutTheGenericContentCap() throws Exception {
        when(store.get(1L, 2L, "conv-1")).thenReturn(null);
        ContextManager contextManager = new ContextManager();
        StringBuilder body = new StringBuilder("【按需工具】");
        for (int i = 0; i < 60000; i++) {
            body.append('x');
        }
        ChatMessage injected = contextManager.buildInjectedContextMessage(body.toString());

        projector.prepareHistory(run("run-1"),
                Collections.singletonList(user("你好")), injected);

        JsonNode model = mapper.readTree(captureSaved().getModelMessagesJson());
        String content = model.get(0).path("m").path("content").asText();
        assertTrue(content.length() > 20000,
                "the deferred-tool directory must survive persistence (was cut at 20k)");
        assertTrue(content.contains("【按需工具】"));
    }

    @Test
    void injectedContextKeepsTheConversationLogAppendOnly() throws Exception {
        ContextManager contextManager = new ContextManager();
        when(store.get(1L, 2L, "conv-1")).thenReturn(null);

        List<ChatMessage> turn1 = projector.prepareHistory(run("run-1"),
                Collections.singletonList(user("第一轮")),
                contextManager.buildInjectedContextMessage("记忆 A"));
        assertEquals(2, turn1.size());

        // The engine already persisted turn 1's produced answer.
        AgentChatSessionEntity existing = new AgentChatSessionEntity();
        existing.setModelMessagesJson("[{\"m\":" + mapper.writeValueAsString(turn1.get(0)) + ",\"t\":1},"
                + "{\"m\":{\"role\":\"user\",\"content\":\"第一轮\"},\"t\":2},"
                + "{\"m\":{\"role\":\"assistant\",\"content\":\"好的\"},\"t\":3}]");
        when(store.get(1L, 2L, "conv-1")).thenReturn(existing);

        List<ChatMessage> turn2 = projector.prepareHistory(run("run-2"),
                Collections.singletonList(user("第二轮")),
                contextManager.buildInjectedContextMessage("记忆 B"));

        // turn2 = [ctx1, user1, assistant, ctx2, user2]: the previous turn's
        // exact bytes survive at their original indices, so the next model
        // request is a genuine prefix extension and the provider cache hits.
        assertEquals(5, turn2.size());
        assertEquals(turn1.get(0).getContent(), turn2.get(0).getContent());
        assertEquals("第一轮", turn2.get(1).getContent());
        assertEquals("好的", turn2.get(2).getContent());
        assertEquals(ContextManager.INJECTED_CONTEXT_NAME, turn2.get(3).getName());
        assertEquals("第二轮", turn2.get(4).getContent());
    }

    @Test
    void prepareHistoryRetriesWhenTheCasWriteConflicts() {
        when(store.get(1L, 2L, "conv-1")).thenReturn(null);
        when(store.saveTranscriptCas(any(AgentChatSessionEntity.class))).thenReturn(false, true);

        List<ChatMessage> history = projector.prepareHistory(run("run-1"),
                Collections.singletonList(user("hi")));

        assertEquals(1, history.size());
        verify(store, times(2)).saveTranscriptCas(any(AgentChatSessionEntity.class));
    }

    @Test
    void prepareHistoryClosesADanglingToolCallFromAnAbandonedRun() throws Exception {
        // A run that suspended on a frontend tool and was never resumed leaves an
        // assistant tool_calls turn without results. The next run must repair the
        // pairing before appending its own user turn.
        AgentChatSessionEntity existing = new AgentChatSessionEntity();
        ChatMessage assistant = ChatMessage.builder()
                .role("assistant")
                .toolCalls(Collections.singletonList(toolCall("call-1")))
                .build();
        existing.setModelMessagesJson("[{\"m\":{\"role\":\"user\",\"content\":\"hi\"},\"t\":1},"
                + "{\"m\":" + mapper.writeValueAsString(assistant) + ",\"t\":2}]");
        when(store.get(1L, 2L, "conv-1")).thenReturn(existing);

        List<ChatMessage> history = projector.prepareHistory(run("run-2"),
                Collections.singletonList(user("next")));

        assertEquals(4, history.size());
        assertEquals("assistant", history.get(1).getRole());
        assertEquals("tool", history.get(2).getRole());
        assertEquals("call-1", history.get(2).getToolCallId());
        assertEquals("next", history.get(3).getContent());
    }

    @Test
    void userImageAttachmentIsProjectedAndPersisted() throws Exception {
        when(store.get(1L, 2L, "conv-1")).thenReturn(null);
        Map<String, Object> imageUrl = new LinkedHashMap<>();
        imageUrl.put("url", "data:image/png;base64,AAAA");
        Map<String, Object> part = new LinkedHashMap<>();
        part.put("type", "image_url");
        part.put("image_url", imageUrl);
        ChatMessage imageMessage = ChatMessage.builder()
                .role("user")
                .content("see this")
                .contentParts(new ArrayList<>(Collections.singletonList(part)))
                .build();

        projector.prepareHistory(run("run-1"), Collections.singletonList(imageMessage));

        AgentChatSessionEntity saved = captureSaved();
        JsonNode model = mapper.readTree(saved.getModelMessagesJson());
        assertEquals(1, model.get(0).path("m").path("contentParts").size());
        JsonNode ui = mapper.readTree(saved.getMessagesJson());
        assertEquals("data:image/png;base64,AAAA", ui.get(0).path("images").get(0).asText());
    }

    @Test
    void delegatedChildrenAreProjectedIntoTheAssistantNode() throws Exception {
        AgentChatSessionEntity existing = new AgentChatSessionEntity();
        existing.setSessionId("conv-1");
        existing.setTenantId(1L);
        existing.setUserId(2L);
        existing.setTitle("hi");
        existing.setModelMessagesJson("[{\"role\":\"user\",\"content\":\"hi\"}]");
        when(store.get(1L, 2L, "conv-1")).thenReturn(existing);

        SubAgentProjection.Projection projection = new SubAgentProjection.Projection();
        com.fasterxml.jackson.databind.node.ObjectNode sub = mapper.createObjectNode();
        sub.put("callId", "call-1");
        sub.put("subRunId", "child-1");
        sub.put("task", "research");
        sub.put("status", "completed");
        projection.subRuns().put("call-1", sub);
        com.fasterxml.jackson.databind.node.ArrayNode childStep = mapper.createArrayNode();
        com.fasterxml.jackson.databind.node.ObjectNode step = mapper.createObjectNode();
        step.put("id", "c9");
        step.put("callId", "c9");
        step.put("toolName", "search");
        step.put("status", "success");
        step.put("subRunId", "child-1");
        childStep.add(step);
        projection.toolSteps().put("call-1", childStep);
        when(subAgentProjection.project("run-1")).thenReturn(projection);

        Checkpoint checkpoint = new Checkpoint();
        checkpoint.setRunId("run-1");
        checkpoint.setInputMessageCount(2);
        checkpoint.setMessages(new ArrayList<>(Arrays.asList(
                ChatMessage.builder().role("system").content("sys").build(),
                ChatMessage.builder().role("user").content("hi").build(),
                ChatMessage.builder().role("assistant").content("delegating")
                        .toolCalls(Collections.singletonList(new ChatMessage.ToolCallInfo(
                                "call-1", "function",
                                new ChatMessage.ToolCallInfo.FunctionInfo("delegate", "{\"task\":\"research\"}"))))
                        .build()
        )));
        when(checkpointStore.load("run-1")).thenReturn(checkpoint);

        projector.onRunTerminal(run("run-1"));

        JsonNode ui = mapper.readTree(captureSaved().getMessagesJson());
        JsonNode assistant = ui.get(1);
        assertEquals("child-1", assistant.path("subRuns").get(0).path("subRunId").asText());
        assertEquals("research", assistant.path("subRuns").get(0).path("task").asText());
        boolean childToolStepProjected = false;
        for (JsonNode s : assistant.path("steps")) {
            if ("c9".equals(s.path("callId").asText()) && "child-1".equals(s.path("subRunId").asText())) {
                childToolStepProjected = true;
            }
        }
        assertTrue(childToolStepProjected, "the child's tool call must be projected with its subRunId");
    }

    @Test
    void terminalRunPersistsMidRunUserTurnsButNeverTheEngineNudge() throws Exception {
        // Mid-run steering: the user keeps talking while the run executes. Those
        // turns are real conversation and must survive a reload; the engine's own
        // user-role scaffolding (the truncation nudge) must not.
        AgentChatSessionEntity existing = new AgentChatSessionEntity();
        existing.setSessionId("conv-1");
        existing.setTenantId(1L);
        existing.setUserId(2L);
        existing.setTitle("hi");
        existing.setModelMessagesJson("[{\"role\":\"user\",\"content\":\"hi\"}]");
        when(store.get(1L, 2L, "conv-1")).thenReturn(existing);

        Checkpoint checkpoint = new Checkpoint();
        checkpoint.setRunId("run-1");
        checkpoint.setInputMessageCount(2);
        checkpoint.setMessages(new ArrayList<>(Arrays.asList(
                ChatMessage.builder().role("system").content("sys").build(),
                ChatMessage.builder().role("user").content("hi").build(),
                ChatMessage.builder().role("assistant").content("working").build(),
                ChatMessage.builder().role("user").content("also add a table").build(),
                ChatMessage.builder().role("assistant").content("done").build(),
                ChatMessage.builder().role("user").name(ContextManager.SYSTEM_NUDGE_NAME)
                        .content("[系统] 继续").build()
        )));
        when(checkpointStore.load("run-1")).thenReturn(checkpoint);

        projector.onRunTerminal(run("run-1"));

        AgentChatSessionEntity saved = captureSaved();
        JsonNode model = mapper.readTree(saved.getModelMessagesJson());
        // user + assistant + user(steer) + assistant — the nudge is dropped.
        assertEquals(4, model.size());
        assertEquals("working", model.get(1).path("m").path("content").asText());
        assertEquals("also add a table", model.get(2).path("m").path("content").asText());
        assertEquals("done", model.get(3).path("m").path("content").asText());

        JsonNode ui = mapper.readTree(saved.getMessagesJson());
        // The steered turn becomes its own user bubble between the two answers.
        assertEquals(4, ui.size());
        assertEquals("user", ui.get(2).path("sender").asText());
        assertEquals("also add a table", ui.get(2).path("content").asText());
    }

    /**
     * The persisted model log is the session record. Window management belongs to
     * the request-side context compactor, which never writes its folded view back;
     * folding the stored log made the UI lose every turn older than the window
     * because toUi skips the system digest that replaced them.
     */
    @Test
    void longModelLogIsRetainedForTheTranscriptInsteadOfBeingFoldedAway() throws Exception {
        ArrayNode seeded = mapper.createArrayNode();
        for (int i = 0; i < 404; i++) {
            ObjectNode node = mapper.createObjectNode();
            node.put("role", i % 2 == 0 ? "user" : "assistant");
            node.put("content", "msg-" + i);
            seeded.add(node);
        }

        AgentChatSessionEntity existing = new AgentChatSessionEntity();
        existing.setSessionId("conv-1");
        existing.setTenantId(1L);
        existing.setUserId(2L);
        existing.setTitle("hi");
        existing.setModelMessagesJson(mapper.writeValueAsString(seeded));
        when(store.get(1L, 2L, "conv-1")).thenReturn(existing);

        projector.prepareHistory(run("run-2"), Collections.singletonList(user("新问题")));

        AgentChatSessionEntity saved = captureSaved();
        JsonNode model = mapper.readTree(saved.getModelMessagesJson());
        assertEquals(405, model.size(), "the complete conversation must be kept");
        assertEquals("msg-0", model.get(0).path("m").path("content").asText());
        assertEquals("新问题", model.get(404).path("m").path("content").asText());

        JsonNode ui = mapper.readTree(saved.getMessagesJson());
        assertEquals("user", ui.get(0).path("sender").asText());
        assertEquals("msg-0", ui.get(0).path("content").asText());
        assertEquals("ai", ui.get(1).path("sender").asText());
        assertEquals("msg-1", ui.get(1).path("content").asText());
        assertEquals("新问题", ui.get(ui.size() - 1).path("content").asText());
    }

    @Test
    void identicalTrailingUserTurnIsAppendedAsANewTurn() throws Exception {
        AgentChatSessionEntity existing = new AgentChatSessionEntity();
        existing.setSessionId("conv-1");
        existing.setTenantId(1L);
        existing.setUserId(2L);
        existing.setTitle("hi");
        existing.setModelMessagesJson("[{\"m\":{\"role\":\"user\",\"content\":\"继续\"},\"t\":1}]");
        when(store.get(1L, 2L, "conv-1")).thenReturn(existing);

        List<ChatMessage> history = projector.prepareHistory(run("run-2"),
                Collections.singletonList(user("继续")));

        assertEquals(2, history.size(), "a retried same-text turn is still a new turn");
        JsonNode model = mapper.readTree(captureSaved().getModelMessagesJson());
        assertEquals(2, model.size());
    }

    @Test
    void prepareHistoryFailsWhenTheUserTurnCannotBePersisted() {
        when(store.get(1L, 2L, "conv-1")).thenReturn(null);
        when(store.saveTranscriptCas(any(AgentChatSessionEntity.class))).thenReturn(false);

        assertThrows(IllegalStateException.class, () -> projector.prepareHistory(
                run("run-1"), Collections.singletonList(user("hi"))));
        verify(store, times(5)).saveTranscriptCas(any(AgentChatSessionEntity.class));
    }

    @Test
    void longUserTextIsKeptBeyondTheToolOutputCap() throws Exception {
        when(store.get(1L, 2L, "conv-1")).thenReturn(null);
        String pasted = new String(new char[30_000]).replace('\0', 'x');

        projector.prepareHistory(run("run-1"), Collections.singletonList(user(pasted)));

        JsonNode model = mapper.readTree(captureSaved().getModelMessagesJson());
        assertEquals(30_000, model.get(0).path("m").path("content").asText().length());
    }

    @Test
    void envelopeHistoryFoldsOldTurnsWithoutTouchingTheCanonicalLog() {
        List<ChatMessage> full = new ArrayList<>();
        for (int i = 0; i < 450; i++) {
            full.add(ChatMessage.builder()
                    .role(i % 2 == 0 ? "user" : "assistant")
                    .content("msg-" + i)
                    .build());
        }

        List<ChatMessage> view = projector.envelopeHistory(full);

        assertEquals(450, full.size(), "the canonical log must not be mutated");
        assertTrue(view.size() <= 400, "the envelope window is bounded: " + view.size());
        assertEquals("system", view.get(0).getRole());
        assertEquals("__folded_history__", view.get(0).getName());
        assertEquals("msg-449", view.get(view.size() - 1).getContent());
    }

    @Test
    void envelopeHistoryHonoursTheByteBudgetForFewLargeMessages() {
        List<ChatMessage> full = new ArrayList<>();
        for (int i = 0; i < 50; i++) {
            full.add(ChatMessage.builder()
                    .role("user")
                    .content("x".repeat(100_000))
                    .build());
        }

        List<ChatMessage> view = projector.envelopeHistory(full);

        assertEquals(50, full.size(), "the canonical log must not be mutated");
        assertTrue(view.size() < 50,
                "a handful of huge messages must still hit the envelope byte cap");
        assertEquals("system", view.get(0).getRole());
        assertTrue(view.get(0).getContent().contains("较早消息"));
    }

    @Test
    void explicitHistoryInsertIndexOverridesTheWindowBoundary() throws Exception {
        AgentChatSessionEntity existing = new AgentChatSessionEntity();
        existing.setSessionId("conv-1");
        existing.setTenantId(1L);
        existing.setUserId(2L);
        existing.setTitle("hi");
        existing.setModelMessagesJson(
                "[{\"m\":{\"role\":\"user\",\"content\":\"old-0\"},\"t\":1},"
                + "{\"m\":{\"role\":\"assistant\",\"content\":\"old-1\"},\"t\":2}]");
        when(store.get(1L, 2L, "conv-1")).thenReturn(existing);

        Checkpoint checkpoint = new Checkpoint();
        checkpoint.setRunId("run-2");
        checkpoint.setSchemaVersion(1);
        checkpoint.setInputMessageCount(1);
        checkpoint.setHistoryInsertIndex(2);
        checkpoint.setMessages(new ArrayList<>(Arrays.asList(
                ChatMessage.builder().role("user").content("window").build(),
                ChatMessage.builder().role("assistant").content("new-answer").build()
        )));

        projector.onRunTerminal(run("run-2"), checkpoint);

        JsonNode model = mapper.readTree(captureSaved().getModelMessagesJson());
        assertEquals(3, model.size());
        assertEquals("old-1", model.get(1).path("m").path("content").asText());
        assertEquals("new-answer", model.get(2).path("m").path("content").asText(),
                "the produced turn lands at the full-log index, not the window boundary");
    }

    @Test
    void refusesAHistoryInsertIndexBeyondTheCanonicalLog() throws Exception {
        AgentChatSessionEntity existing = new AgentChatSessionEntity();
        existing.setSessionId("conv-1");
        existing.setTenantId(1L);
        existing.setUserId(2L);
        existing.setTitle("hi");
        existing.setModelMessagesJson(
                "[{\"m\":{\"role\":\"user\",\"content\":\"old-0\"},\"t\":1},"
                + "{\"m\":{\"role\":\"assistant\",\"content\":\"old-1\"},\"t\":2}]");
        when(store.get(1L, 2L, "conv-1")).thenReturn(existing);

        Checkpoint checkpoint = new Checkpoint();
        checkpoint.setRunId("run-2");
        checkpoint.setSchemaVersion(1);
        checkpoint.setInputMessageCount(1);
        checkpoint.setHistoryInsertIndex(99);
        checkpoint.setMessages(new ArrayList<>(Arrays.asList(
                ChatMessage.builder().role("user").content("window").build(),
                ChatMessage.builder().role("assistant").content("new-answer").build()
        )));

        assertThrows(IllegalStateException.class,
                () -> projector.onRunTerminal(run("run-2"), checkpoint));
    }

    @Test
    void historyAnchorRelocatesTheInsertionWhenTheCanonicalHeadMoved() throws Exception {
        ChatMessage oldUser = user("old");
        ChatMessage oldAnswer = ChatMessage.builder().role("assistant").content("old answer").build();
        ChatMessage contextTurn = user("context");
        ChatMessage newUser = user("new turn");
        List<ChatMessage> original = Arrays.asList(oldUser, oldAnswer, contextTurn, newUser);
        List<ChatMessage> canonical = new ArrayList<>();
        canonical.add(user("prefix"));
        canonical.addAll(original);

        AgentChatSessionEntity existing = new AgentChatSessionEntity();
        existing.setSessionId("conv-1");
        existing.setTenantId(1L);
        existing.setUserId(2L);
        existing.setTitle("hi");
        existing.setModelMessagesJson(modelLogJson(canonical));
        when(store.get(1L, 2L, "conv-1")).thenReturn(existing);

        Checkpoint checkpoint = new Checkpoint();
        checkpoint.setRunId("run-2");
        checkpoint.setSchemaVersion(1);
        checkpoint.setInputMessageCount(original.size());
        checkpoint.setHistoryInsertIndex(original.size());
        checkpoint.setHistoryAnchor(projector.historyAnchor(original));
        checkpoint.setMessages(new ArrayList<>(Arrays.asList(
                oldUser, oldAnswer, contextTurn, newUser,
                ChatMessage.builder().role("assistant").content("new answer").build()
        )));

        projector.onRunTerminal(run("run-2"), checkpoint);

        JsonNode model = mapper.readTree(captureSaved().getModelMessagesJson());
        assertEquals(6, model.size());
        assertEquals("new turn", model.get(4).path("m").path("content").asText());
        assertEquals("new answer", model.get(5).path("m").path("content").asText());
    }

    @Test
    void terminalProjectionFailurePropagatesInsteadOfReportingSuccess() {
        when(store.get(1L, 2L, "conv-1")).thenReturn(null);
        when(store.saveTranscriptCas(any(AgentChatSessionEntity.class))).thenReturn(false);
        Checkpoint checkpoint = new Checkpoint();
        checkpoint.setRunId("run-1");
        checkpoint.setInputMessageCount(2);
        checkpoint.setMessages(new ArrayList<>(Arrays.asList(
                ChatMessage.builder().role("system").content("sys").build(),
                ChatMessage.builder().role("user").content("hi").build(),
                ChatMessage.builder().role("assistant").content("done").build()
        )));
        when(checkpointStore.load("run-1")).thenReturn(checkpoint);

        assertThrows(IllegalStateException.class, () -> projector.onRunTerminal(run("run-1")));
        verify(store, times(5)).saveTranscriptCas(any(AgentChatSessionEntity.class));
    }

    private AgentChatSessionEntity captureSaved() {
        ArgumentCaptor<AgentChatSessionEntity> captor = ArgumentCaptor.forClass(AgentChatSessionEntity.class);
        verify(store).saveTranscriptCas(captor.capture());
        return captor.getValue();
    }

    @Test
    void subAgentStartSeedsAChildSessionWithParentAndDerivedName() throws Exception {
        AgentRun run = run("child-run-1");
        run.setConversationId("child-run-1");
        run.setParentRunId("parent-run-1");
        List<ChatMessage> history = new ArrayList<>(Arrays.asList(
                ChatMessage.builder().role("system").content("child persona").build(),
                user("调研 2025 年数据")
        ));

        projector.projectChildSessionStart(run, "parent-session-1", null, history);

        ArgumentCaptor<AgentChatSessionEntity> meta =
                ArgumentCaptor.forClass(AgentChatSessionEntity.class);
        verify(store).upsertAgentMeta(meta.capture());
        assertEquals("child-run-1", meta.getValue().getSessionId());
        assertEquals("parent-session-1", meta.getValue().getParentSessionId());
        assertEquals(SessionTranscriptProjector.SESSION_KIND_SUBAGENT,
                meta.getValue().getSessionKind());
        assertEquals(SessionTranscriptProjector.subAgentName("child-run-1"),
                meta.getValue().getAgentName());
        assertTrue(meta.getValue().getTitle().contains("调研"));

        ArgumentCaptor<AgentChatSessionEntity> transcript =
                ArgumentCaptor.forClass(AgentChatSessionEntity.class);
        verify(store).saveTranscript(transcript.capture());
        JsonNode model = mapper.readTree(transcript.getValue().getModelMessagesJson());
        assertEquals(2, model.size());
        assertEquals("system", model.get(0).path("m").path("role").asText());
        assertEquals("user", model.get(1).path("m").path("role").asText());
        JsonNode ui = mapper.readTree(transcript.getValue().getMessagesJson());
        assertEquals(1, ui.size());
        assertEquals("调研 2025 年数据", ui.get(0).path("content").asText());
    }

    @Test
    void childRunTerminalIsProjectedIntoItsOwnSubAgentSession() throws Exception {
        AgentChatSessionEntity existing = new AgentChatSessionEntity();
        existing.setSessionId("child-run-1");
        existing.setTenantId(1L);
        existing.setUserId(2L);
        existing.setTitle("调研");
        existing.setSessionKind(SessionTranscriptProjector.SESSION_KIND_SUBAGENT);
        existing.setModelMessagesJson("[{\"m\":{\"role\":\"system\",\"content\":\"sys\"},"
                + "\"t\":1},{\"m\":{\"role\":\"user\",\"content\":\"任务\"},\"t\":2}]");
        when(store.get(1L, 2L, "child-run-1")).thenReturn(existing);
        Checkpoint checkpoint = new Checkpoint();
        checkpoint.setRunId("child-run-1");
        checkpoint.setInputMessageCount(2);
        checkpoint.setSchemaVersion(1);
        checkpoint.setMessages(new ArrayList<>(Arrays.asList(
                ChatMessage.builder().role("system").content("sys").build(),
                ChatMessage.builder().role("user").content("任务").build(),
                ChatMessage.builder().role("assistant").content("完成").build()
        )));
        when(checkpointStore.load("child-run-1")).thenReturn(checkpoint);
        AgentRun child = run("child-run-1");
        child.setConversationId("child-run-1");
        child.setParentRunId("parent-run-1");

        projector.onRunTerminal(child);

        AgentChatSessionEntity saved = captureSaved();
        JsonNode model = mapper.readTree(saved.getModelMessagesJson());
        assertEquals(3, model.size());
        JsonNode ui = mapper.readTree(saved.getMessagesJson());
        assertEquals(2, ui.size());
        assertEquals("任务", ui.get(0).path("content").asText());
        assertEquals("完成", ui.get(1).path("content").asText());
    }

    private AgentRun run(String runId) {
        AgentRun run = new AgentRun();
        run.setRunId(runId);
        run.setConversationId("conv-1");
        run.setUserId(2L);
        run.setTenantId(1L);
        run.setCreateTime(1000L);
        run.setLastSeq(9L);
        return run;
    }

    private ChatMessage user(String content) {
        return ChatMessage.builder().role("user").content(content).build();
    }

    private String modelLogJson(List<ChatMessage> messages) throws Exception {
        ArrayNode array = mapper.createArrayNode();
        for (ChatMessage message : messages) {
            ObjectNode entry = mapper.createObjectNode();
            entry.set("m", mapper.valueToTree(message));
            entry.put("t", 1L);
            array.add(entry);
        }
        return mapper.writeValueAsString(array);
    }

    private ChatMessage.ToolCallInfo toolCall(String id) {
        return new ChatMessage.ToolCallInfo(id, "function",
                new ChatMessage.ToolCallInfo.FunctionInfo("search", "{\"q\":\"x\"}"));
    }

    private ChatMessage.ToolCallInfo namedToolCall(String id, String name) {
        return new ChatMessage.ToolCallInfo(id, "function",
                new ChatMessage.ToolCallInfo.FunctionInfo(name, "{\"items\":[]}"));
    }
}

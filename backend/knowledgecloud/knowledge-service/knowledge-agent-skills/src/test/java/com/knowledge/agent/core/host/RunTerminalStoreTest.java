package com.knowledge.agent.core.host;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.knowledge.agent.core.checkpoint.Checkpoint;
import com.knowledge.agent.api.dto.ChatMessage;
import com.knowledge.agent.core.checkpoint.CheckpointStore;
import com.knowledge.agent.core.config.AgentCoreProperties;
import com.knowledge.agent.core.entity.AgentRunEntity;
import com.knowledge.agent.core.entity.AgentRunEnvelopeEntity;
import com.knowledge.agent.core.entity.AgentRunTerminalEntity;
import com.knowledge.agent.core.mapper.AgentRunEnvelopeMapper;
import com.knowledge.agent.core.mapper.AgentRunMapper;
import com.knowledge.agent.core.mapper.AgentRunTerminalMapper;
import com.knowledge.agent.core.run.RunStore;
import com.knowledge.agent.core.session.SessionTranscriptProjector;
import com.knowledge.agent.core.supervisor.ThreadStore;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

import java.util.ArrayList;
import java.util.Arrays;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class RunTerminalStoreTest {

    private AgentRunTerminalMapper terminalMapper;
    private AgentRunMapper runMapper;
    private AgentRunEnvelopeMapper envelopeMapper;
    private RunStore runStore;
    private CheckpointStore checkpointStore;
    private SessionTranscriptProjector projector;
    private ThreadStore threadStore;
    private RunTerminalStore store;

    @BeforeEach
    void setUp() {
        terminalMapper = mock(AgentRunTerminalMapper.class);
        runMapper = mock(AgentRunMapper.class);
        envelopeMapper = mock(AgentRunEnvelopeMapper.class);
        runStore = mock(RunStore.class);
        checkpointStore = mock(CheckpointStore.class);
        projector = mock(SessionTranscriptProjector.class);
        threadStore = mock(ThreadStore.class);
        store = new RunTerminalStore(terminalMapper, runMapper, envelopeMapper, runStore,
                checkpointStore, projector, threadStore, new ObjectMapper(), new AgentCoreProperties());
    }

    @Test
    void refusesToFinalizeALiveRun() {
        when(runMapper.selectByRunId("r1")).thenReturn(run("RUNNING"));
        HostException error = assertThrows(HostException.class, () -> store.finalizeRun(run("RUNNING"), 9L));
        assertEquals(HostException.RUN_NOT_TERMINAL, error.getCode());
        verify(terminalMapper, never()).insertIfAbsent(any());
    }

    @Test
    void secondFinalizeIsIdempotent() {
        when(runMapper.selectByRunId("r1")).thenReturn(run("COMPLETED"));
        when(terminalMapper.insertIfAbsent(any())).thenReturn(0);
        AgentRunTerminalEntity terminal = new AgentRunTerminalEntity();
        terminal.setProjected(Boolean.TRUE);
        when(terminalMapper.selectForUpdate("r1")).thenReturn(terminal);

        RunTerminalStore.FinalizeOutcome outcome = store.finalizeRun(run("COMPLETED"), 4L);

        assertTrue(outcome.isFinalized());
        assertTrue(outcome.isProjected());
        assertTrue(outcome.isProjectionSettled());
        assertEquals("already_finalized", outcome.getReason());
        verify(projector, never()).onRunTerminal(any(), any());
    }

    @Test
    void recoversTheProjectionBoundaryFromTheFrozenEnvelope() {
        when(runMapper.selectByRunId("r1")).thenReturn(run("COMPLETED"));
        when(terminalMapper.insertIfAbsent(any())).thenReturn(1);
        when(envelopeMapper.selectByRunId("r1")).thenReturn(envelope(
                "{\"messages\":[{\"role\":\"user\",\"content\":\"a\"},{\"role\":\"assistant\",\"content\":\"b\"}]}"));
        when(projector.onRunTerminal(any(), any())).thenReturn(true);
        Checkpoint checkpoint = checkpoint(Arrays.asList("a", "b", "c"), 0);

        RunTerminalStore.FinalizeOutcome outcome = store.finalizeRun(run("COMPLETED"), 7L, checkpoint);

        assertTrue(outcome.isProjected());
        ArgumentCaptor<Checkpoint> captor = ArgumentCaptor.forClass(Checkpoint.class);
        verify(projector).onRunTerminal(any(), captor.capture());
        assertEquals(2, captor.getValue().getInputMessageCount());
    }

    @Test
    void carriesTheEnvelopesFullHistoryIndexIntoTheProjection() {
        when(runMapper.selectByRunId("r1")).thenReturn(run("COMPLETED"));
        when(terminalMapper.insertIfAbsent(any())).thenReturn(1);
        when(envelopeMapper.selectByRunId("r1")).thenReturn(envelope(
                "{\"messages\":[{\"role\":\"user\"},{\"role\":\"assistant\"}],"
                + "\"historyInsertIndex\":7}"));
        when(projector.onRunTerminal(any(), any())).thenReturn(true);

        RunTerminalStore.FinalizeOutcome outcome = store.finalizeRun(run("COMPLETED"), 7L,
                checkpoint(Arrays.asList("window", "produced"), 0));

        assertTrue(outcome.isProjected());
        ArgumentCaptor<Checkpoint> captor = ArgumentCaptor.forClass(Checkpoint.class);
        verify(projector).onRunTerminal(any(), captor.capture());
        assertEquals(2, captor.getValue().getInputMessageCount());
        assertEquals(Integer.valueOf(7), captor.getValue().getHistoryInsertIndex());
    }

    @Test
    void prefersTheRunsPersistedHistoryIndexOverTheEnvelope() {
        when(runMapper.selectByRunId("r1")).thenReturn(runWithHistoryIndex(9));
        when(terminalMapper.insertIfAbsent(any())).thenReturn(1);
        when(envelopeMapper.selectByRunId("r1"))
                .thenThrow(new IllegalStateException("envelope store unavailable"));
        when(projector.onRunTerminal(any(), any())).thenReturn(true);

        RunTerminalStore.FinalizeOutcome outcome = store.finalizeRun(run("COMPLETED"), 7L,
                checkpoint(Arrays.asList("window", "produced"), 2));

        assertTrue(outcome.isProjected());
        ArgumentCaptor<Checkpoint> captor = ArgumentCaptor.forClass(Checkpoint.class);
        verify(projector).onRunTerminal(any(), captor.capture());
        assertEquals(Integer.valueOf(9), captor.getValue().getHistoryInsertIndex());
        verify(envelopeMapper, never()).selectByRunId("r1");
    }

    @Test
    void skipsProjectionWhenNoBoundaryCanBeEstablished() {
        when(runMapper.selectByRunId("r1")).thenReturn(run("FAILED"));
        when(terminalMapper.insertIfAbsent(any())).thenReturn(1);
        when(envelopeMapper.selectByRunId("r1")).thenReturn(null);

        RunTerminalStore.FinalizeOutcome outcome = store.finalizeRun(run("FAILED"), 3L,
                checkpoint(Arrays.asList("a"), 0));

        assertFalse(outcome.isProjected());
        assertEquals("input_message_count_missing", outcome.getReason());
        assertFalse(outcome.isProjectionSettled());
        verify(projector, never()).onRunTerminal(any(), any());
        verify(terminalMapper, never()).markProjected("r1");
    }

    @Test
    void aLaterFinalizeCanFinishAnUnprojectedTerminalRow() {
        when(runMapper.selectByRunId("r1")).thenReturn(run("COMPLETED"));
        when(terminalMapper.insertIfAbsent(any())).thenReturn(0);
        AgentRunTerminalEntity terminal = new AgentRunTerminalEntity();
        terminal.setProjected(Boolean.FALSE);
        when(terminalMapper.selectForUpdate("r1")).thenReturn(terminal);
        when(projector.onRunTerminal(any(), any())).thenReturn(true);

        RunTerminalStore.FinalizeOutcome outcome = store.finalizeRun(run("COMPLETED"), 7L,
                checkpoint(Arrays.asList("window", "produced"), 2));

        assertTrue(outcome.isProjected());
        assertTrue(outcome.isProjectionSettled());
        verify(terminalMapper).markProjected("r1");
    }

    @Test
    void aDefinitiveNoTargetProjectionSettlesWithoutClaimingItWrote() {
        when(runMapper.selectByRunId("r1")).thenReturn(run("COMPLETED"));
        when(terminalMapper.insertIfAbsent(any())).thenReturn(1);
        when(projector.onRunTerminal(any(), any())).thenReturn(false);

        RunTerminalStore.FinalizeOutcome outcome = store.finalizeRun(run("COMPLETED"), 7L,
                checkpoint(Arrays.asList("window", "produced"), 2));

        assertFalse(outcome.isProjected());
        assertTrue(outcome.isProjectionSettled());
        assertEquals("not_eligible", outcome.getReason());
        verify(terminalMapper).markProjected("r1");
    }

    @Test
    void aProjectionFailureDeletesTheIdempotencyRow() {
        when(runMapper.selectByRunId("r1")).thenReturn(run("COMPLETED"));
        when(terminalMapper.insertIfAbsent(any())).thenReturn(1);
        org.mockito.Mockito.doThrow(new IllegalStateException("db down"))
                .when(projector).onRunTerminal(any(), any());

        HostException error = assertThrows(HostException.class, () -> store.finalizeRun(run("COMPLETED"), 3L,
                checkpoint(Arrays.asList("a", "b"), 1)));

        assertEquals(HostException.PROJECTION_FAILED, error.getCode());
        verify(terminalMapper).deleteByRunId(eq("r1"));
    }

    private static AgentRunEntity run(String status) {
        AgentRunEntity run = new AgentRunEntity();
        run.setRunId("r1");
        run.setConversationId("c1");
        run.setUserId(Long.valueOf(1L));
        run.setTenantId(Long.valueOf(2L));
        run.setStatus(status);
        run.setLastSeq(Long.valueOf(3L));
        return run;
    }

    private static AgentRunEntity runWithHistoryIndex(int index) {
        AgentRunEntity run = run("COMPLETED");
        run.setHistoryInsertIndex(Integer.valueOf(index));
        return run;
    }

    private static AgentRunEnvelopeEntity envelope(String json) {
        AgentRunEnvelopeEntity envelope = new AgentRunEnvelopeEntity();
        envelope.setRunId("r1");
        envelope.setEnvelopeJson(json);
        return envelope;
    }

    private static Checkpoint checkpoint(java.util.List<String> messages, int inputMessageCount) {
        Checkpoint checkpoint = new Checkpoint();
        checkpoint.setRunId("r1");
        checkpoint.setSeq(Long.valueOf(3L));
        ArrayList<ChatMessage> rows = new ArrayList<ChatMessage>();
        for (String content : messages) {
            rows.add(ChatMessage.builder().role("user").content(content).build());
        }
        checkpoint.setMessages(rows);
        checkpoint.setInputMessageCount(inputMessageCount);
        return checkpoint;
    }
}

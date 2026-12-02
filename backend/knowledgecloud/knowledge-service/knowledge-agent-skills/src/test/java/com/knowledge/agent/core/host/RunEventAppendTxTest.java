package com.knowledge.agent.core.host;

import com.knowledge.agent.core.entity.AgentRunEntity;
import com.knowledge.agent.core.event.RunEvents;
import com.knowledge.agent.core.entity.AgentRunEventBatchEntity;
import com.knowledge.agent.core.entity.AgentRunEventEntity;
import com.knowledge.agent.core.mapper.AgentRunEventBatchMapper;
import com.knowledge.agent.core.mapper.AgentRunEventMapper;
import com.knowledge.agent.core.mapper.AgentRunMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.mockito.InOrder;
import org.springframework.dao.DuplicateKeyException;

import java.util.Arrays;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.inOrder;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

/**
 * Transaction ordering of one client event append. The batch row is the
 * idempotency arbiter and is inserted first, the lastSeq CAS decides the range,
 * and only then may event rows exist — so no event can be durable outside a
 * granted range.
 */
class RunEventAppendTxTest {

    private static final String RUN_ID = "r1";
    private static final String HOST = "h1";
    private static final String BATCH = "b1";

    private AgentRunEventBatchMapper batchMapper;
    private AgentRunEventMapper eventMapper;
    private AgentRunMapper runMapper;
    private RunEventAppendTx tx;

    @BeforeEach
    void setUp() {
        batchMapper = mock(AgentRunEventBatchMapper.class);
        eventMapper = mock(AgentRunEventMapper.class);
        runMapper = mock(AgentRunMapper.class);
        tx = new RunEventAppendTx(batchMapper, eventMapper, runMapper);
    }

    @Test
    void writesBatchRowThenCasThenEventRowsAndReportsTheRange() {
        when(batchMapper.insert(any(AgentRunEventBatchEntity.class))).thenReturn(1);
        when(runMapper.casLastSeq(anyString(), anyLong(), anyLong(), anyString(), anyLong(),
                anyLong())).thenReturn(1);
        List<AgentRunEventEntity> rows = Arrays.asList(row(11L), row(12L), row(13L));

        RunEventAppendTx.Accepted accepted = tx.append(run(), HOST, 5L, BATCH, 10L, rows, null);

        assertEquals(11L, accepted.getFirstSeq());
        assertEquals(13L, accepted.getLastSeq());
        assertEquals(3, accepted.getAccepted());

        InOrder order = inOrder(batchMapper, runMapper, eventMapper);
        order.verify(batchMapper).insert(any(AgentRunEventBatchEntity.class));
        order.verify(runMapper).casLastSeq(eq(RUN_ID), eq(10L), eq(13L), eq(HOST), eq(5L),
                anyLong());
        order.verify(eventMapper).insertClientBatch(rows);

        ArgumentCaptor<AgentRunEventBatchEntity> batch =
                ArgumentCaptor.forClass(AgentRunEventBatchEntity.class);
        verify(batchMapper).insert(batch.capture());
        assertEquals("b1", batch.getValue().getBatchId());
        assertEquals(Long.valueOf(11L), batch.getValue().getFirstSeq());
        assertEquals(Long.valueOf(13L), batch.getValue().getLastSeq());
        assertEquals(Integer.valueOf(3), batch.getValue().getEventCount());
        verify(runMapper).updateStatusIfActive(eq(RUN_ID), eq("RUNNING"), anyLong());
        verify(runMapper, never()).markTerminalIfActive(anyString(), anyString(), any(), any(),
                any(), any(), any(), any(), anyLong());
    }

    @Test
    void aLostCasThrowsRejectedAndNeverWritesEventRows() {
        when(batchMapper.insert(any(AgentRunEventBatchEntity.class))).thenReturn(1);
        when(runMapper.casLastSeq(anyString(), anyLong(), anyLong(), anyString(), anyLong(),
                anyLong())).thenReturn(0);

        assertThrows(RunEventAppendTx.Rejected.class,
                () -> tx.append(run(), HOST, 5L, BATCH, 10L, Arrays.asList(row(11L)), null));

        verify(eventMapper, never()).insertClientBatch(any());
        verify(runMapper, never()).updateStatusIfActive(anyString(), anyString(), anyLong());
        verify(runMapper, never()).markTerminalIfActive(anyString(), anyString(), any(), any(),
                any(), any(), any(), any(), anyLong());
    }

    @Test
    void aDuplicateBatchIdAbortsBeforeTheCasAndBeforeEventRows() {
        // The PK (run_id, batch_id) is the arbiter: the facade translates this
        // duplicate into a replay, so the transaction must not have moved lastSeq
        // or written rows by the time it throws.
        when(batchMapper.insert(any(AgentRunEventBatchEntity.class)))
                .thenThrow(new DuplicateKeyException("uk_agent_run_event_batch"));

        assertThrows(DuplicateKeyException.class,
                () -> tx.append(run(), HOST, 5L, BATCH, 10L, Arrays.asList(row(11L)), null));

        verifyNoInteractions(runMapper, eventMapper);
    }

    @Test
    void aTerminalSignalProjectsTheRunExactlyOnce() {
        when(batchMapper.insert(any(AgentRunEventBatchEntity.class))).thenReturn(1);
        when(runMapper.casLastSeq(anyString(), anyLong(), anyLong(), anyString(), anyLong(),
                anyLong())).thenReturn(1);
        RunEventAppendTx.TerminalSignal terminal = new RunEventAppendTx.TerminalSignal();
        terminal.setStatus("FAILED");
        terminal.setErrorCode("LLM_TIMEOUT");
        terminal.setErrorMessage("upstream timed out");
        terminal.setPromptTokens(Long.valueOf(120L));
        terminal.setCompletionTokens(Long.valueOf(30L));

        tx.append(run(), HOST, 5L, BATCH, 10L, Arrays.asList(row(11L)), terminal);

        verify(runMapper).markTerminalIfActive(eq(RUN_ID), eq("FAILED"), any(), eq("LLM_TIMEOUT"),
                eq("upstream timed out"), eq(Long.valueOf(120L)), eq(Long.valueOf(30L)), any(),
                anyLong());
        // The terminal UPDATE owns the status; the RUNNING bump must not fight it.
        verify(runMapper, never()).updateStatusIfActive(anyString(), anyString(), anyLong());
    }

    @Test
    void aPlainBatchMovesAQueuedRunToRunning() {
        when(batchMapper.insert(any(AgentRunEventBatchEntity.class))).thenReturn(1);
        when(runMapper.casLastSeq(anyString(), anyLong(), anyLong(), anyString(), anyLong(),
                anyLong())).thenReturn(1);

        tx.append(run(), HOST, 5L, BATCH, 0L, Arrays.asList(row(1L)), null);

        verify(runMapper).updateStatusIfActive(eq(RUN_ID), eq("RUNNING"), anyLong());
        verify(runMapper, never()).markTerminalIfActive(anyString(), anyString(), any(), any(),
                any(), any(), any(), any(), anyLong());
    }

    @Test
    void aPlanApprovalSuspensionIsNotMistakenForWaitingTools() {
        when(batchMapper.insert(any(AgentRunEventBatchEntity.class))).thenReturn(1);
        when(runMapper.casLastSeq(anyString(), anyLong(), anyLong(), anyString(), anyLong(),
                anyLong())).thenReturn(1);
        AgentRunEventEntity suspended = row(1L);
        suspended.setEventType(RunEvents.RUN_SUSPENDED);
        suspended.setPayload("{\"reason\":\"plan_approval\"}");

        tx.append(run(), HOST, 5L, BATCH, 0L, Arrays.asList(suspended), null);

        verify(runMapper).updateStatusIfActive(eq(RUN_ID), eq("SUSPENDED"), anyLong());
    }

    @Test
    void aToolSuspensionMovesTheRunToWaitingTools() {
        when(batchMapper.insert(any(AgentRunEventBatchEntity.class))).thenReturn(1);
        when(runMapper.casLastSeq(anyString(), anyLong(), anyLong(), anyString(), anyLong(),
                anyLong())).thenReturn(1);
        AgentRunEventEntity suspended = row(1L);
        suspended.setEventType(RunEvents.RUN_SUSPENDED);
        suspended.setPayload("{\"reason\":\"tool\"}");

        tx.append(run(), HOST, 5L, BATCH, 0L, Arrays.asList(suspended), null);

        verify(runMapper).updateStatusIfActive(eq(RUN_ID), eq("WAITING_TOOLS"), anyLong());
    }

    private static AgentRunEventEntity row(long seq) {
        AgentRunEventEntity row = new AgentRunEventEntity();
        row.setRunId(RUN_ID);
        row.setSeq(Long.valueOf(seq));
        row.setEventType(RunEvents.TEXT_DELTA);
        row.setPayload("{\"text\":\"hi\"}");
        row.setOrigin(HostRunEventStore.ORIGIN_CLIENT);
        return row;
    }

    private static AgentRunEntity run() {
        AgentRunEntity run = new AgentRunEntity();
        run.setRunId(RUN_ID);
        run.setStatus("QUEUED");
        return run;
    }
}
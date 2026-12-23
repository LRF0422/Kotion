package com.knowledge.agent.core.host;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.knowledge.agent.core.config.AgentCoreProperties;
import com.knowledge.agent.core.event.RunEvents;
import com.knowledge.agent.core.entity.AgentHostLeaseEntity;
import com.knowledge.agent.core.entity.AgentRunEntity;
import com.knowledge.agent.core.entity.AgentRunEventBatchEntity;
import com.knowledge.agent.core.entity.AgentRunEventEntity;
import com.knowledge.agent.core.mapper.AgentRunEventBatchMapper;
import com.knowledge.agent.core.mapper.AgentRunEventMapper;
import com.knowledge.agent.core.mapper.AgentRunMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.dao.DuplicateKeyException;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

/**
 * Wire-level contract of {@code POST /runs/:id/events}: replay by batchId,
 * translation of a lost CAS into SEQ_CONFLICT / LEASE_LOST / RUN_TERMINAL,
 * seq numbering and the terminal mapping.
 */
class HostRunEventStoreTest {

    private static final String RUN_ID = "r1";
    private static final String HOST = "h1";
    private static final String BATCH = "b1";

    private RunEventAppendTx appendTx;
    private AgentRunEventBatchMapper batchMapper;
    private AgentRunEventMapper eventMapper;
    private AgentRunMapper runMapper;
    private HostLeaseStore leaseStore;
    private AgentCoreProperties properties;
    private ObjectMapper objectMapper;
    private HostRunEventStore store;

    @BeforeEach
    void setUp() {
        appendTx = mock(RunEventAppendTx.class);
        batchMapper = mock(AgentRunEventBatchMapper.class);
        eventMapper = mock(AgentRunEventMapper.class);
        runMapper = mock(AgentRunMapper.class);
        leaseStore = mock(HostLeaseStore.class);
        properties = new AgentCoreProperties();
        objectMapper = new ObjectMapper();
        store = new HostRunEventStore(appendTx, batchMapper, eventMapper, runMapper, leaseStore,
                properties, objectMapper);
    }

    @Test
    void readEventsRestoresPayloadTypeAndSeqForReplay() {
        AgentRunEventEntity row = new AgentRunEventEntity();
        row.setSeq(7L);
        row.setEventType(RunEvents.TEXT_DELTA);
        row.setPayload("{\"content\":\"hi\"}");
        when(eventMapper.selectAfterSeq(RUN_ID, 5L, 500))
                .thenReturn(new ArrayList<>(Arrays.asList(row)));

        List<Map<String, Object>> events = store.readEvents(RUN_ID, 5L, 500);

        assertEquals(1, events.size());
        Map<String, Object> event = events.get(0);
        assertEquals("text.delta", event.get("type"));
        assertEquals(7L, event.get("seq"));
        assertEquals("hi", event.get("content"));
    }

    @Test
    void aKnownBatchIdIsReplayedWithoutTouchingTheLog() {
        when(batchMapper.selectByBatch(RUN_ID, BATCH)).thenReturn(batch(3L, 5L, 3));

        HostRunEventStore.AppendOutcome outcome = store.append(run("RUNNING", 2L), append(2L,
                event(RunEvents.TEXT_DELTA, "text", "hi")));

        assertTrue(outcome.isReplayed());
        assertEquals(3L, outcome.getFirstSeq());
        assertEquals(5L, outcome.getLastSeq());
        assertEquals(3, outcome.getAccepted());
        verifyNoInteractions(appendTx);
    }

    @Test
    void aLostCasOnALiveLeaseReportsSeqConflictWithLastSeq() {
        when(batchMapper.selectByBatch(RUN_ID, BATCH)).thenReturn(null);
        when(appendTx.append(any(), anyString(), anyLong(), anyString(), anyLong(), any(),
                any())).thenThrow(new RunEventAppendTx.Rejected());
        when(runMapper.selectByRunId(RUN_ID)).thenReturn(run("RUNNING", 7L));
        when(leaseStore.current(RUN_ID)).thenReturn(lease(HOST, 5L,
                System.currentTimeMillis() + 30_000L));

        HostException error = assertThrows(HostException.class, () -> store.append(
                run("RUNNING", 4L), append(4L, event(RunEvents.TEXT_DELTA, "text", "hi"))));

        assertEquals(HostException.SEQ_CONFLICT, error.getCode());
        assertEquals(409, error.getStatus());
        assertEquals(Long.valueOf(7L), error.getLastSeq());
        assertTrue(error.getMessage().contains("lastSeq 7"));
        // A rejected batch must not renew the lease (no liveness signal on failure).
        verify(leaseStore, never()).touchQuietly(anyString(), anyString(), anyLong(), any());
    }

    @Test
    void aLostCasOnADeadFenceReportsLeaseLost() {
        when(batchMapper.selectByBatch(RUN_ID, BATCH)).thenReturn(null);
        when(appendTx.append(any(), anyString(), anyLong(), anyString(), anyLong(), any(),
                any())).thenThrow(new RunEventAppendTx.Rejected());
        when(runMapper.selectByRunId(RUN_ID)).thenReturn(run("RUNNING", 7L));
        when(leaseStore.current(RUN_ID)).thenReturn(lease(HOST, 5L,
                System.currentTimeMillis() - 1L));

        HostException error = assertThrows(HostException.class, () -> store.append(
                run("RUNNING", 4L), append(4L, event(RunEvents.TEXT_DELTA, "text", "hi"))));

        assertEquals(HostException.LEASE_LOST, error.getCode());
    }

    @Test
    void aLostCasOnATerminalRunReportsRunTerminal() {
        when(batchMapper.selectByBatch(RUN_ID, BATCH)).thenReturn(null);
        when(appendTx.append(any(), anyString(), anyLong(), anyString(), anyLong(), any(),
                any())).thenThrow(new RunEventAppendTx.Rejected());
        when(runMapper.selectByRunId(RUN_ID)).thenReturn(run("COMPLETED", 7L));

        HostException error = assertThrows(HostException.class, () -> store.append(
                run("RUNNING", 4L), append(4L, event(RunEvents.TEXT_DELTA, "text", "hi"))));

        assertEquals(HostException.RUN_TERMINAL, error.getCode());
    }

    @Test
    void aDuplicateKeyRaceIsReportedAsAReplayOfTheWinner() {
        // First lookup says "not there", the loser's insert then collides with the
        // winner's committed batch; the second lookup must surface the replay.
        when(batchMapper.selectByBatch(RUN_ID, BATCH)).thenReturn(null, batch(4L, 4L, 1));
        when(appendTx.append(any(), anyString(), anyLong(), anyString(), anyLong(), any(),
                any())).thenThrow(new DuplicateKeyException("uk_run_batch"));

        HostRunEventStore.AppendOutcome outcome = store.append(run("RUNNING", 3L),
                append(3L, event(RunEvents.TEXT_DELTA, "text", "hi")));

        assertTrue(outcome.isReplayed());
        assertEquals(4L, outcome.getFirstSeq());
        assertEquals(1, outcome.getAccepted());
    }

    @Test
    void eventsAreNumberedContiguouslyAndTheRowKeepsOnlyTheBody() throws Exception {
        RunEventAppendTx.Accepted accepted = accepted(11L, 12L, 2);
        when(batchMapper.selectByBatch(RUN_ID, BATCH)).thenReturn(null);
        when(appendTx.append(any(), anyString(), anyLong(), anyString(), anyLong(), any(),
                any())).thenReturn(accepted);

        List<Map<String, Object>> events = new ArrayList<Map<String, Object>>();
        Map<String, Object> text = event(RunEvents.TEXT_DELTA, "text", "hi");
        text.put("seq", Integer.valueOf(999)); // client-side seq is advisory only
        events.add(text);
        events.add(event(RunEvents.TOOL_COMPLETED, "callId", "c1"));
        HostRunEventStore.AppendCommand cmd = append(10L, events.toArray(new Map[0]));
        cmd.setClientEventIds(Arrays.asList("evt-1", "evt-2"));

        HostRunEventStore.AppendOutcome outcome = store.append(run("RUNNING", 10L), cmd);

        assertFalse(outcome.isReplayed());
        assertEquals(11L, outcome.getFirstSeq());
        assertEquals(2, outcome.getAccepted());

        ArgumentCaptor<List> rowsCaptor = ArgumentCaptor.forClass(List.class);
        verify(appendTx).append(any(AgentRunEntity.class), anyString(), anyLong(), anyString(),
                anyLong(), rowsCaptor.capture(), any());
        List<?> rows = rowsCaptor.getValue();
        assertEquals(2, rows.size());
        AgentRunEventEntity first = (AgentRunEventEntity) rows.get(0);
        AgentRunEventEntity second = (AgentRunEventEntity) rows.get(1);
        assertEquals(Long.valueOf(11L), first.getSeq());
        assertEquals(Long.valueOf(12L), second.getSeq());
        assertFalse(first.getPayload().contains("\"type\""));
        // seq is a row column, never duplicated into the payload body.
        assertFalse(first.getPayload().contains("\"seq\""));
        assertEquals("evt-1", first.getIdempotencyKey());
        assertEquals(HostRunEventStore.ORIGIN_CLIENT, first.getOrigin());
        verify(leaseStore).touchQuietly(RUN_ID, HOST, 5L, null);
    }

    @Test
    void controlErrorIsNeverADurableEvent() {
        HostException error = assertThrows(HostException.class,
                () -> store.append(run("RUNNING", 0L),
                        append(0L, event("control.error", "error", "boom"))));

        assertEquals(HostException.BAD_REQUEST, error.getCode());
        assertTrue(error.getMessage().contains("control.error"));
        verifyNoInteractions(appendTx);
    }

    @Test
    void aTerminalEventMustBeTheLastOfItsBatch() {
        HostException error = assertThrows(HostException.class, () -> store.append(
                run("RUNNING", 0L), append(0L,
                        event(RunEvents.RUN_COMPLETED, "finishReason", "stop"),
                        event(RunEvents.TEXT_DELTA, "text", "late"))));

        assertEquals(HostException.BAD_REQUEST, error.getCode());
        assertTrue(error.getMessage().contains("terminal event must be the last"));
        verifyNoInteractions(appendTx);
    }

    @Test
    void anUnknownEventTypeIsRejected() {
        HostException error = assertThrows(HostException.class,
                () -> store.append(run("RUNNING", 0L), append(0L, event("made.up", "x", 1))));
        assertEquals(HostException.BAD_REQUEST, error.getCode());
    }

    @Test
    void aBatchLargerThanTheConfiguredMaximumIsRejected() {
        properties.getHost().setMaxEventsPerBatch(1);

        HostException error = assertThrows(HostException.class, () -> store.append(
                run("RUNNING", 0L), append(0L, event(RunEvents.TEXT_DELTA, "text", "a"),
                        event(RunEvents.TEXT_DELTA, "text", "b"))));

        assertEquals(HostException.BAD_REQUEST, error.getCode());
        assertTrue(error.getMessage().contains("at most 1"));
    }

    @Test
    void aCompletedEventMapsFinishReasonAndUsageOnce() {
        when(batchMapper.selectByBatch(RUN_ID, BATCH)).thenReturn(null);
        when(appendTx.append(any(), anyString(), anyLong(), anyString(), anyLong(), any(),
                any())).thenReturn(accepted());
        Map<String, Object> completed = event(RunEvents.RUN_COMPLETED, "finishReason", "stop");
        Map<String, Object> usage = new LinkedHashMap<String, Object>();
        usage.put("promptTokens", "120"); // platform serializes longs as strings
        usage.put("completionTokens", Integer.valueOf(30));
        completed.put("usage", usage);

        store.append(run("RUNNING", 0L), append(0L, completed));

        ArgumentCaptor<RunEventAppendTx.TerminalSignal> signal =
                ArgumentCaptor.forClass(RunEventAppendTx.TerminalSignal.class);
        verify(appendTx).append(any(AgentRunEntity.class), eq(HOST), eq(5L), eq(BATCH), eq(0L),
                any(), signal.capture());
        assertEquals("COMPLETED", signal.getValue().getStatus());
        assertEquals("stop", signal.getValue().getFinishReason());
        assertEquals(Long.valueOf(120L), signal.getValue().getPromptTokens());
        assertEquals(Long.valueOf(30L), signal.getValue().getCompletionTokens());
    }

    @Test
    void aFailedEventCarriesCodeAndTruncatedMessage() {
        when(batchMapper.selectByBatch(RUN_ID, BATCH)).thenReturn(null);
        when(appendTx.append(any(), anyString(), anyLong(), anyString(), anyLong(), any(),
                any())).thenReturn(accepted());
        Map<String, Object> failed = event(RunEvents.RUN_FAILED, "code", "LLM_TIMEOUT");
        failed.put("error", "upstream timed out");

        store.append(run("RUNNING", 0L), append(0L, failed));

        ArgumentCaptor<RunEventAppendTx.TerminalSignal> signal =
                ArgumentCaptor.forClass(RunEventAppendTx.TerminalSignal.class);
        verify(appendTx).append(any(AgentRunEntity.class), anyString(), anyLong(), anyString(),
                anyLong(), any(), signal.capture());
        assertEquals("FAILED", signal.getValue().getStatus());
        assertEquals("LLM_TIMEOUT", signal.getValue().getErrorCode());
        assertEquals("upstream timed out", signal.getValue().getErrorMessage());
        assertNull(signal.getValue().getFinishReason());
    }

    private static RunEventAppendTx.Accepted accepted() {
        return accepted(1L, 1L, 1);
    }

    private static RunEventAppendTx.Accepted accepted(long firstSeq, long lastSeq, int count) {
        RunEventAppendTx.Accepted accepted = new RunEventAppendTx.Accepted();
        accepted.setFirstSeq(firstSeq);
        accepted.setLastSeq(lastSeq);
        accepted.setAccepted(count);
        return accepted;
    }

    private static HostRunEventStore.AppendCommand append(long baseSeq, Map<String, Object>... events) {
        HostRunEventStore.AppendCommand cmd = new HostRunEventStore.AppendCommand();
        cmd.setHostId(HOST);
        cmd.setFencingToken(Long.valueOf(5L));
        cmd.setBatchId(BATCH);
        cmd.setBaseSeq(Long.valueOf(baseSeq));
        cmd.setEvents(Arrays.asList(events));
        return cmd;
    }

    private static AgentRunEventBatchEntity batch(long firstSeq, long lastSeq, int count) {
        AgentRunEventBatchEntity batch = new AgentRunEventBatchEntity();
        batch.setRunId(RUN_ID);
        batch.setBatchId(BATCH);
        batch.setFirstSeq(Long.valueOf(firstSeq));
        batch.setLastSeq(Long.valueOf(lastSeq));
        batch.setEventCount(Integer.valueOf(count));
        return batch;
    }

    private static AgentHostLeaseEntity lease(String hostId, long token, long expiresAt) {
        AgentHostLeaseEntity lease = new AgentHostLeaseEntity();
        lease.setResourceKind(HostLeaseStore.KIND_RUN);
        lease.setResourceId(RUN_ID);
        lease.setHostId(hostId);
        lease.setFencingToken(Long.valueOf(token));
        lease.setExpiresAt(Long.valueOf(expiresAt));
        return lease;
    }

    private static AgentRunEntity run(String status, long lastSeq) {
        AgentRunEntity run = new AgentRunEntity();
        run.setRunId(RUN_ID);
        run.setTenantId(Long.valueOf(1L));
        run.setUserId(Long.valueOf(2L));
        run.setStatus(status);
        run.setLastSeq(Long.valueOf(lastSeq));
        return run;
    }

    private static Map<String, Object> event(String type, String key, Object value) {
        Map<String, Object> event = new LinkedHashMap<String, Object>();
        event.put("type", type);
        event.put(key, value);
        return event;
    }
}

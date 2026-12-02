package com.knowledge.agent.core.host;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.knowledge.agent.core.checkpoint.Checkpoint;
import com.knowledge.agent.core.checkpoint.CheckpointCodec;
import com.knowledge.agent.core.config.AgentCoreProperties;
import com.knowledge.agent.core.entity.AgentRunCheckpointEntity;
import com.knowledge.agent.core.entity.AgentRunEntity;
import com.knowledge.agent.core.mapper.AgentRunCheckpointMapper;
import com.knowledge.agent.core.mapper.AgentRunMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

/**
 * Checkpoint monotonicity, size guard and lease fencing. The class has no read
 * API, so "no checkpoint yet" is observed through the stale fallback, which
 * reports seq 0 with applied=false rather than inventing a snapshot.
 */
class HostCheckpointStoreTest {

    private static final String RUN_ID = "r1";
    private static final String HOST = "h1";

    private AgentRunCheckpointMapper checkpointMapper;
    private AgentRunMapper runMapper;
    private HostLeaseStore leaseStore;
    private CheckpointCodec codec;
    private AgentCoreProperties properties;
    private HostCheckpointStore store;

    @BeforeEach
    void setUp() {
        checkpointMapper = mock(AgentRunCheckpointMapper.class);
        runMapper = mock(AgentRunMapper.class);
        leaseStore = mock(HostLeaseStore.class);
        codec = mock(CheckpointCodec.class);
        properties = new AgentCoreProperties();
        store = new HostCheckpointStore(checkpointMapper, runMapper, leaseStore, codec,
                properties, new ObjectMapper());
    }

    @Test
    void persistsACheckpointAtASeqAlreadyCoveredByTheLog() {
        when(runMapper.selectByRunId(RUN_ID)).thenReturn(run(10L));
        when(checkpointMapper.updateIfNotNewer(eq(RUN_ID), eq(10L), anyString(), anyLong()))
                .thenReturn(1);
        Map<String, Object> state = state();
        state.put("step", Integer.valueOf(4));

        HostCheckpointStore.PutOutcome outcome = store.put(runEntity(), put(10L, state));

        assertTrue(outcome.isApplied());
        assertEquals(10L, outcome.getSeq());
        ArgumentCaptor<String> json = ArgumentCaptor.forClass(String.class);
        verify(checkpointMapper).updateIfNotNewer(eq(RUN_ID), eq(10L), json.capture(), anyLong());
        assertTrue(json.getValue().contains("\"step\":4"));
        // Same seq is the retry-after-lost-response case: it rewrites in place.
        verify(checkpointMapper, never()).insertIfAbsent(anyString(), anyLong(), anyString(),
                anyLong());
    }

    @Test
    void aCheckpointAheadOfTheDurableEventLogIsRefused() {
        when(runMapper.selectByRunId(RUN_ID)).thenReturn(run(5L));

        HostException error = assertThrows(HostException.class,
                () -> store.put(runEntity(), put(6L, state())));

        assertEquals(HostException.BAD_REQUEST, error.getCode());
        assertTrue(error.getMessage().contains("ahead of the durable event log"));
        verifyNoInteractions(checkpointMapper);
    }

    @Test
    void aStaleCheckpointIsReportedWithTheCurrentSeqInsteadOfOverwriting() {
        when(runMapper.selectByRunId(RUN_ID)).thenReturn(run(9L));
        when(checkpointMapper.updateIfNotNewer(anyString(), anyLong(), anyString(), anyLong()))
                .thenReturn(0);
        when(checkpointMapper.insertIfAbsent(anyString(), anyLong(), anyString(), anyLong()))
                .thenReturn(0);
        AgentRunCheckpointEntity current = new AgentRunCheckpointEntity();
        current.setRunId(RUN_ID);
        current.setSeq(Long.valueOf(9L));
        when(checkpointMapper.selectByRunId(RUN_ID)).thenReturn(current);

        HostCheckpointStore.PutOutcome outcome = store.put(runEntity(), put(3L, state()));

        assertFalse(outcome.isApplied());
        assertEquals(9L, outcome.getSeq());
        assertEquals("stale_seq", outcome.getReason());
        // update -> insert -> update fallback: the retry must not be skipped when
        // a concurrent insert makes both attempts look like a losing race.
        verify(checkpointMapper, times(2)).updateIfNotNewer(eq(RUN_ID), eq(3L), anyString(),
                anyLong());
        verify(checkpointMapper).insertIfAbsent(eq(RUN_ID), eq(3L), anyString(), anyLong());
    }

    @Test
    void aFirstCheckpointIsInsertedWhenNothingExistsYet() {
        when(runMapper.selectByRunId(RUN_ID)).thenReturn(run(4L));
        when(checkpointMapper.updateIfNotNewer(anyString(), anyLong(), anyString(), anyLong()))
                .thenReturn(0);
        when(checkpointMapper.insertIfAbsent(eq(RUN_ID), eq(4L), anyString(), anyLong()))
                .thenReturn(1);

        HostCheckpointStore.PutOutcome outcome = store.put(runEntity(), put(4L, state()));

        assertTrue(outcome.isApplied());
        assertEquals(4L, outcome.getSeq());
        verify(checkpointMapper).insertIfAbsent(eq(RUN_ID), eq(4L), anyString(), anyLong());
    }

    @Test
    void anAbsentCheckpointReadsBackAsBaselineSeqZero() {
        when(runMapper.selectByRunId(RUN_ID)).thenReturn(run(9L));
        when(checkpointMapper.updateIfNotNewer(anyString(), anyLong(), anyString(), anyLong()))
                .thenReturn(0);
        when(checkpointMapper.insertIfAbsent(anyString(), anyLong(), anyString(), anyLong()))
                .thenReturn(0);
        when(checkpointMapper.selectByRunId(RUN_ID)).thenReturn(null);

        HostCheckpointStore.PutOutcome outcome = store.put(runEntity(), put(2L, state()));

        assertFalse(outcome.isApplied());
        assertEquals(0L, outcome.getSeq());
        assertEquals("stale_seq", outcome.getReason());
    }

    @Test
    void aCheckpointOverTheConfiguredByteLimitIsRejected() {
        properties.getHost().setMaxCheckpointBytes(32);
        when(runMapper.selectByRunId(RUN_ID)).thenReturn(run(1L));
        Map<String, Object> state = state();
        StringBuilder big = new StringBuilder();
        for (int i = 0; i < 100; i++) {
            big.append('x');
        }
        state.put("transcript", big.toString());

        HostException error = assertThrows(HostException.class,
                () -> store.put(runEntity(), put(1L, state)));

        assertEquals(HostException.BAD_REQUEST, error.getCode());
        assertTrue(error.getMessage().contains("exceeds"));
        verifyNoInteractions(checkpointMapper);
    }

    @Test
    void theFenceIsCheckedBeforeTheSeq() {
        doThrow(HostException.leaseLost("stale fence"))
                .when(leaseStore).renewOrThrow(any(AgentRunEntity.class), anyString(), anyLong(),
                        any());

        HostException error = assertThrows(HostException.class,
                () -> store.put(runEntity(), put(1L, state())));

        assertEquals(HostException.LEASE_LOST, error.getCode());
        verifyNoInteractions(runMapper, checkpointMapper);
    }

    @Test
    void aMissingSeqIsRejected() {
        HostException error = assertThrows(HostException.class,
                () -> store.put(runEntity(), put(null, state())));
        assertEquals(HostException.BAD_REQUEST, error.getCode());
    }

    @Test
    void aMissingStateIsRejected() {
        HostException error = assertThrows(HostException.class,
                () -> store.put(runEntity(), put(1L, null)));
        assertEquals(HostException.BAD_REQUEST, error.getCode());
    }

    @Test
    void aDisabledHostSwitchRejectsCheckpointWrites() {
        properties.getHost().setEnabled(false);

        HostException error = assertThrows(HostException.class,
                () -> store.put(runEntity(), put(1L, state())));

        assertEquals(HostException.HOST_DISABLED, error.getCode());
    }

    @Test
    void aJavaShapedCheckpointIsNormalizedThroughTheCodec() {
        when(runMapper.selectByRunId(RUN_ID)).thenReturn(run(3L));
        when(checkpointMapper.updateIfNotNewer(anyString(), anyLong(), anyString(), anyLong()))
                .thenReturn(1);
        when(codec.toJson(any(Checkpoint.class))).thenReturn("{\"normalized\":true}");
        Map<String, Object> state = state();
        state.put("messages", new ArrayList<Object>());

        HostCheckpointStore.PutOutcome outcome = store.put(runEntity(), put(3L, state));

        assertTrue(outcome.isApplied());
        ArgumentCaptor<Checkpoint> checkpoint = ArgumentCaptor.forClass(Checkpoint.class);
        verify(codec).toJson(checkpoint.capture());
        assertEquals(RUN_ID, checkpoint.getValue().getRunId());
        assertEquals(3L, checkpoint.getValue().getSeq());
        verify(checkpointMapper).updateIfNotNewer(eq(RUN_ID), eq(3L),
                eq("{\"normalized\":true}"), anyLong());
    }

    @Test
    void aClientEngineCheckpointIsStoredVerbatim() {
        when(runMapper.selectByRunId(RUN_ID)).thenReturn(run(3L));
        when(checkpointMapper.updateIfNotNewer(anyString(), anyLong(), anyString(), anyLong()))
                .thenReturn(1);
        Map<String, Object> state = state();
        state.put("schemaVersion", Integer.valueOf(3));
        state.put("messages", new ArrayList<Object>());
        state.put("appliedInputIds", new ArrayList<Object>());

        store.put(runEntity(), put(3L, state));

        ArgumentCaptor<String> json = ArgumentCaptor.forClass(String.class);
        verify(checkpointMapper).updateIfNotNewer(eq(RUN_ID), eq(3L), json.capture(), anyLong());
        // Converting to the Java Checkpoint would drop the client's resume fields.
        assertTrue(json.getValue().contains("\"schemaVersion\":3"));
        assertTrue(json.getValue().contains("\"appliedInputIds\""));
        verify(codec, never()).toJson(any(Checkpoint.class));
    }

    private static Map<String, Object> state() {
        return new LinkedHashMap<String, Object>();
    }

    private static HostCheckpointStore.PutCommand put(Long seq, Object state) {
        HostCheckpointStore.PutCommand cmd = new HostCheckpointStore.PutCommand();
        cmd.setHostId(HOST);
        cmd.setFencingToken(Long.valueOf(5L));
        cmd.setSeq(seq);
        cmd.setState(state);
        return cmd;
    }

    private static AgentRunEntity run(long lastSeq) {
        AgentRunEntity run = new AgentRunEntity();
        run.setRunId(RUN_ID);
        run.setLastSeq(Long.valueOf(lastSeq));
        return run;
    }

    private static AgentRunEntity runEntity() {
        return run(0L);
    }
}
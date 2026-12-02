package com.knowledge.agent.core.host;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.knowledge.agent.core.config.AgentCoreProperties;
import com.knowledge.agent.core.entity.AgentRunEntity;
import com.knowledge.agent.core.entity.AgentRunInputEntity;
import com.knowledge.agent.core.mapper.AgentRunInputMapper;
import com.knowledge.agent.core.mapper.AgentRunMapper;
import org.junit.jupiter.api.Test;
import org.springframework.dao.DuplicateKeyException;

import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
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

class RunInputStoreTest {

    @Test
    void rejectsAUserMessageWithoutContent() {
        RunInputStore store = store();
        RunInputStore.AppendCommand cmd = command("user_message", map());
        HostException error = assertThrows(HostException.class, () -> store.append(run(), cmd));
        assertEquals(HostException.BAD_REQUEST, error.getCode());
    }

    @Test
    void rejectsAStringlyTypedPlanDecision() {
        RunInputStore store = store();
        Map<String, Object> payload = map();
        payload.put("approved", "yes");
        HostException error = assertThrows(HostException.class,
                () -> store.append(run(), command("plan_decision", payload)));
        assertEquals(HostException.BAD_REQUEST, error.getCode());
    }

    @Test
    void acceptsAWellFormedToolResultBatch() {
        AgentRunInputMapper mapper = mock(AgentRunInputMapper.class);
        when(mapper.insert(any())).thenReturn(1);
        RunInputStore store = new RunInputStore(mapper, mock(HostLeaseStore.class),
                new AgentCoreProperties(), new ObjectMapper());
        Map<String, Object> payload = map();
        payload.put("results", Collections.singletonList(toolResult("call-1")));
        AgentRunInputEntity saved = store.append(run(), command("tool_results", payload));
        assertEquals("tool_results", saved.getKind());
    }

    @Test
    void aRepeatedIdempotencyKeyReturnsTheStoredRowWithoutASecondInsert() {
        AgentRunInputMapper mapper = mock(AgentRunInputMapper.class);
        AgentRunInputEntity stored = input("in_1");
        when(mapper.insert(any())).thenThrow(new DuplicateKeyException("uk_run_input_key"));
        when(mapper.selectByKey("r1", "key-1")).thenReturn(stored);
        RunInputStore store = new RunInputStore(mapper, mock(HostLeaseStore.class),
                new AgentCoreProperties(), new ObjectMapper());

        AgentRunInputEntity result = store.append(run(), command("user_message", message("hi")));

        assertEquals("in_1", result.getInputId());
        assertTrue(result.isDuplicate());
        assertEquals("pending", result.getStatus());
        verify(mapper, times(1)).insert(any(AgentRunInputEntity.class));
        verify(mapper, never()).selectByInputId(anyString(), anyString());
    }

    @Test
    void aReusedInputIdWithANewIdempotencyKeyIsReportedAsDuplicate() {
        AgentRunInputMapper mapper = mock(AgentRunInputMapper.class);
        when(mapper.insert(any())).thenThrow(new DuplicateKeyException("uk_run_input_id"));
        when(mapper.selectByKey("r1", "key-1")).thenReturn(null);
        when(mapper.selectByInputId("r1", "in_fixed")).thenReturn(input("in_fixed"));
        RunInputStore store = new RunInputStore(mapper, mock(HostLeaseStore.class),
                new AgentCoreProperties(), new ObjectMapper());
        RunInputStore.AppendCommand cmd = command("user_message", message("hi"));
        cmd.setInputId("in_fixed");

        AgentRunInputEntity result = store.append(run(), cmd);

        assertTrue(result.isDuplicate());
        assertEquals("in_fixed", result.getInputId());
    }

    @Test
    void aDuplicateThatCannotBeResolvedIsABadRequest() {
        AgentRunInputMapper mapper = mock(AgentRunInputMapper.class);
        when(mapper.insert(any())).thenThrow(new DuplicateKeyException("uk"));
        RunInputStore store = new RunInputStore(mapper, mock(HostLeaseStore.class),
                new AgentCoreProperties(), new ObjectMapper());

        HostException error = assertThrows(HostException.class,
                () -> store.append(run(), command("user_message", message("hi"))));

        assertEquals(HostException.BAD_REQUEST, error.getCode());
        assertTrue(error.getMessage().contains("already used"));
    }

    @Test
    void anUnknownKindIsRejectedBeforeAnyWrite() {
        AgentRunInputMapper mapper = mock(AgentRunInputMapper.class);
        RunInputStore store = new RunInputStore(mapper, mock(HostLeaseStore.class),
                new AgentCoreProperties(), new ObjectMapper());

        HostException error = assertThrows(HostException.class,
                () -> store.append(run(), command("steering", message("hi"))));

        assertEquals(HostException.BAD_REQUEST, error.getCode());
        assertTrue(error.getMessage().contains("unknown input kind"));
        verifyNoInteractions(mapper);
    }

    @Test
    void aBlankIdempotencyKeyIsRejected() {
        RunInputStore.AppendCommand cmd = command("user_message", message("hi"));
        cmd.setIdempotencyKey("  ");
        HostException error = assertThrows(HostException.class, () -> store().append(run(), cmd));
        assertEquals(HostException.BAD_REQUEST, error.getCode());
    }

    @Test
    void aPayloadOverTheConfiguredLimitIsRejectedBeforeInsert() {
        AgentRunInputMapper mapper = mock(AgentRunInputMapper.class);
        AgentCoreProperties properties = new AgentCoreProperties();
        properties.getHost().setMaxInputPayloadChars(16);
        RunInputStore store = new RunInputStore(mapper, mock(HostLeaseStore.class), properties,
                new ObjectMapper());
        Map<String, Object> payload = message("this message is definitely longer than sixteen chars");

        HostException error = assertThrows(HostException.class,
                () -> store.append(run(), command("user_message", payload)));

        assertEquals(HostException.BAD_REQUEST, error.getCode());
        verifyNoInteractions(mapper);
    }

    @Test
    void theStoredRowTakesOwnershipAndStatusFromTheRunNotThePayload() {
        AgentRunInputMapper mapper = mock(AgentRunInputMapper.class);
        when(mapper.insert(any())).thenReturn(1);
        RunInputStore store = new RunInputStore(mapper, mock(HostLeaseStore.class),
                new AgentCoreProperties(), new ObjectMapper());

        AgentRunInputEntity saved = store.append(run(), command("user_message", message("hi")));

        assertNotNull(saved.getInputId());
        assertTrue(saved.getInputId().startsWith("in_"));
        assertEquals("r1", saved.getRunId());
        assertEquals(Long.valueOf(1L), saved.getTenantId());
        assertEquals(Long.valueOf(2L), saved.getUserId());
        assertEquals("pending", saved.getStatus());
        assertEquals("key-1", saved.getIdempotencyKey());
        assertFalse(saved.isDuplicate());
        assertTrue(saved.getPayloadJson().contains("\"kind\":\"user_message\""));
        assertTrue(saved.getPayloadJson().contains("\"content\":\"hi\""));
        verify(mapper).insert(any(AgentRunInputEntity.class));
    }

    @Test
    void ownershipIsResolvedBeforeAppendAndDoesNotLeakExistence() {
        // The endpoint loads the run through HostRuns.require() first; a missing
        // run and someone else's run must be indistinguishable to the caller.
        AgentRunMapper runMapper = mock(AgentRunMapper.class);
        AgentRunEntity other = run();
        other.setTenantId(Long.valueOf(9L));
        when(runMapper.selectByRunId("r1")).thenReturn(other);
        HostRuns runs = new HostRuns(runMapper);

        HostException notMine = assertThrows(HostException.class,
                () -> runs.require(Long.valueOf(1L), Long.valueOf(2L), "r1"));
        assertEquals(HostException.RUN_NOT_FOUND, notMine.getCode());
        assertEquals(404, notMine.getStatus());

        when(runMapper.selectByRunId("r1")).thenReturn(null);
        HostException missing = assertThrows(HostException.class,
                () -> runs.require(Long.valueOf(1L), Long.valueOf(2L), "r1"));

        assertEquals(HostException.RUN_NOT_FOUND, missing.getCode());
        assertEquals(missing.getMessage(), notMine.getMessage());
    }

    @Test
    void ackValidatesTheFenceBeforeMarkingRowsConsumed() {
        AgentRunInputMapper mapper = mock(AgentRunInputMapper.class);
        HostLeaseStore leaseStore = mock(HostLeaseStore.class);
        doThrow(HostException.leaseLost("stale fence")).when(leaseStore)
                .renewOrThrow(any(AgentRunEntity.class), anyString(), anyLong(), any());
        RunInputStore store = new RunInputStore(mapper, leaseStore, new AgentCoreProperties(),
                new ObjectMapper());
        RunInputStore.AckCommand cmd = new RunInputStore.AckCommand();
        cmd.setHostId("h1");
        cmd.setFencingToken(Long.valueOf(4L));
        cmd.setInputIds(Arrays.asList("in_1"));

        HostException error = assertThrows(HostException.class, () -> store.ack(run(), cmd));

        assertEquals(HostException.LEASE_LOST, error.getCode());
        verifyNoInteractions(mapper);
    }

    private static RunInputStore store() {
        return new RunInputStore(mock(AgentRunInputMapper.class), mock(HostLeaseStore.class),
                new AgentCoreProperties(), new ObjectMapper());
    }

    private static RunInputStore.AppendCommand command(String kind, Object payload) {
        RunInputStore.AppendCommand cmd = new RunInputStore.AppendCommand();
        cmd.setKind(kind);
        cmd.setPayload(payload);
        cmd.setIdempotencyKey("key-1");
        return cmd;
    }

    private static AgentRunEntity run() {
        AgentRunEntity run = new AgentRunEntity();
        run.setRunId("r1");
        run.setTenantId(Long.valueOf(1L));
        run.setUserId(Long.valueOf(2L));
        return run;
    }

    private static AgentRunInputEntity input(String inputId) {
        AgentRunInputEntity entity = new AgentRunInputEntity();
        entity.setInputId(inputId);
        entity.setRunId("r1");
        entity.setTenantId(Long.valueOf(1L));
        entity.setUserId(Long.valueOf(2L));
        entity.setKind("user_message");
        entity.setStatus("pending");
        entity.setIdempotencyKey("key-1");
        return entity;
    }

    private static Map<String, Object> message(String content) {
        Map<String, Object> payload = map();
        payload.put("content", content);
        return payload;
    }

    private static Map<String, Object> toolResult(String callId) {
        Map<String, Object> result = map();
        result.put("callId", callId);
        result.put("ok", Boolean.TRUE);
        result.put("result", "done");
        return result;
    }

    private static Map<String, Object> map() {
        return new LinkedHashMap<String, Object>();
    }
}
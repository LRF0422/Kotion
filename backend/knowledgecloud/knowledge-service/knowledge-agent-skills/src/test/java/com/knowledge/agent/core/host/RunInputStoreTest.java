package com.knowledge.agent.core.host;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.knowledge.agent.core.config.AgentCoreProperties;
import com.knowledge.agent.core.entity.AgentRunEntity;
import com.knowledge.agent.core.entity.AgentRunInputEntity;
import com.knowledge.agent.core.mapper.AgentRunInputMapper;
import org.junit.jupiter.api.Test;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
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

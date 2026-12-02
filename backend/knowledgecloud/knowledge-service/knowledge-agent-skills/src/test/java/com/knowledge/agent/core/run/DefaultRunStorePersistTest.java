package com.knowledge.agent.core.run;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.knowledge.agent.core.mapper.AgentRunMapper;
import com.knowledge.agent.core.savedskill.SecretRedactor;
import org.junit.jupiter.api.Test;
import org.springframework.data.redis.core.StringRedisTemplate;

import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.doThrow;

/** A run that cannot be written must not be returned as if it existed. */
class DefaultRunStorePersistTest {

    @Test
    void persistSurfacesDatabaseFailure() {
        AgentRunMapper mapper = mock(AgentRunMapper.class);
        doThrow(new RuntimeException("Unknown column 'client_request_id'"))
                .when(mapper).upsertByRunId(any());
        DefaultRunStore store = new DefaultRunStore(
                mock(StringRedisTemplate.class), new ObjectMapper(), mapper, mock(SecretRedactor.class));
        AgentRun run = AgentRun.create("run-1", "conv-1", 7L, 1L, "model", "chat", 1L);

        IllegalStateException error = assertThrows(IllegalStateException.class, () -> store.persist(run));

        assertTrue(error.getMessage().contains("run-1"));
    }
}

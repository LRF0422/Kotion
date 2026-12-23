package com.knowledge.agent.core.supervisor;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.knowledge.agent.core.checkpoint.CheckpointStore;
import com.knowledge.agent.core.config.AgentCoreProperties;
import com.knowledge.agent.core.context.ContextManager;
import com.knowledge.agent.core.entity.AgentRunEntity;
import com.knowledge.agent.core.event.RunEventLog;
import com.knowledge.agent.core.mapper.AgentRunEnvelopeMapper;
import com.knowledge.agent.core.mapper.AgentRunMapper;
import com.knowledge.agent.core.memory.MemoryInjector;
import com.knowledge.agent.core.profile.ProfileInjector;
import com.knowledge.agent.core.run.AgentRun;
import com.knowledge.agent.core.run.RunCancelFlag;
import com.knowledge.agent.core.run.RunStore;
import com.knowledge.agent.core.savedskill.SavedSkillInjector;
import com.knowledge.agent.core.session.SessionTranscriptProjector;
import org.junit.jupiter.api.Test;

import java.util.ArrayList;

import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class DefaultRunSupervisorDelegateLimitTest {

    private final RunStore runStore = mock(RunStore.class);
    private final AgentRunMapper runMapper = mock(AgentRunMapper.class);
    private final DefaultRunSupervisor supervisor;

    DefaultRunSupervisorDelegateLimitTest() {
        AgentCoreProperties properties = new AgentCoreProperties();
        supervisor = new DefaultRunSupervisor(
                runStore,
                mock(CheckpointStore.class),
                mock(RunEventLog.class),
                mock(RunQuota.class),
                runMapper,
                mock(AgentRunEnvelopeMapper.class),
                mock(ThreadStore.class),
                mock(ContextManager.class),
                mock(MemoryInjector.class),
                mock(SavedSkillInjector.class),
                mock(ProfileInjector.class),
                mock(SessionTranscriptProjector.class),
                mock(RunCancelFlag.class),
                new ObjectMapper(),
                properties);
    }

    @Test
    void rejectsADelegateBeyondTheNestingLimit() {
        when(runMapper.selectByRunIdForUpdate("p3")).thenReturn(entity("p3", "p2"));
        when(runStore.load("p2")).thenReturn(run("p2", "p1"));

        IllegalArgumentException error = assertThrows(IllegalArgumentException.class,
                () -> supervisor.createChild(childCommand(), "p3", 1));

        assertTrue(error.getMessage().contains("嵌套"));
        verify(runStore, never()).persist(any(AgentRun.class));
    }

    @Test
    void rejectsWhenTheParentAlreadyHasEnoughActiveChildren() {
        when(runMapper.selectByRunIdForUpdate("p1")).thenReturn(entity("p1", null));
        when(runMapper.countActiveByParentRunId("p1")).thenReturn(16L);

        IllegalArgumentException error = assertThrows(IllegalArgumentException.class,
                () -> supervisor.createChild(childCommand(), "p1", 1));

        assertTrue(error.getMessage().contains("子 Agent"));
        verify(runStore, never()).persist(any(AgentRun.class));
    }

    @Test
    void rejectsAParentOwnedByAnotherUser() {
        AgentRunEntity foreign = entity("p1", null);
        foreign.setUserId(99L);
        when(runMapper.selectByRunIdForUpdate("p1")).thenReturn(foreign);

        IllegalArgumentException error = assertThrows(IllegalArgumentException.class,
                () -> supervisor.createChild(childCommand(), "p1", 1));

        assertTrue(error.getMessage().contains("不属于当前用户"));
        verify(runStore, never()).persist(any(AgentRun.class));
    }

    @Test
    void rejectsADelegateUnderATerminalParent() {
        AgentRunEntity terminal = entity("p1", null);
        terminal.setStatus("COMPLETED");
        when(runMapper.selectByRunIdForUpdate("p1")).thenReturn(terminal);

        IllegalArgumentException error = assertThrows(IllegalArgumentException.class,
                () -> supervisor.createChild(childCommand(), "p1", 1));

        assertTrue(error.getMessage().contains("已结束"));
        verify(runStore, never()).persist(any(AgentRun.class));
    }

    @Test
    void rejectsABlankParentRunId() {
        assertThrows(IllegalArgumentException.class,
                () -> supervisor.createChild(childCommand(), "   ", 1));
        verify(runStore, never()).persist(any(AgentRun.class));
    }

    private static AgentRun run(String runId, String parentRunId) {
        AgentRun run = new AgentRun();
        run.setRunId(runId);
        run.setParentRunId(parentRunId);
        run.setUserId(1L);
        run.setTenantId(2L);
        return run;
    }

    private static AgentRunEntity entity(
            String runId, String parentRunId) {
        AgentRunEntity entity = new AgentRunEntity();
        entity.setRunId(runId);
        entity.setParentRunId(parentRunId);
        entity.setUserId(1L);
        entity.setTenantId(2L);
        entity.setStatus("RUNNING");
        entity.setConversationId("conv-parent");
        return entity;
    }

    private static CreateRunCommand childCommand() {
        CreateRunCommand command = new CreateRunCommand();
        command.setConversationId("conv-parent");
        command.setUserId(1L);
        command.setTenantId(2L);
        command.setMessages(new ArrayList<>());
        return command;
    }
}

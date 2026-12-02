package com.knowledge.agent.core.web;

import com.knowledge.agent.core.entity.AgentThreadEntity;
import com.knowledge.agent.core.memory.MemoryStore;
import com.knowledge.agent.core.run.RunView;
import com.knowledge.agent.core.supervisor.DefaultRunSupervisor;
import com.knowledge.agent.core.supervisor.ThreadStore;
import com.knowledge.agent.core.team.TeamService;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/** A thread pointer must never outlive the run it names. */
class EditorAgentControllerStaleRunTest {

    private final DefaultRunSupervisor supervisor = mock(DefaultRunSupervisor.class);
    private final ThreadStore threadStore = mock(ThreadStore.class);
    private final EditorAgentController controller = new EditorAgentController(
            supervisor, threadStore, mock(MemoryStore.class), mock(TeamService.class));

    @Test
    void clearsPointerWhenRunRowIsGone() {
        AgentThreadEntity thread = thread("t1", "run-gone");
        when(supervisor.get("run-gone")).thenReturn(null);

        controller.clearStaleActiveRun(thread);

        verify(threadStore).clearActive("t1", "run-gone");
        assertNull(thread.getActiveRunId());
    }

    @Test
    void clearsPointerWhenRunAlreadyTerminal() {
        AgentThreadEntity thread = thread("t2", "run-done");
        RunView view = new RunView();
        view.setStatus("COMPLETED");
        when(supervisor.get("run-done")).thenReturn(view);

        controller.clearStaleActiveRun(thread);

        verify(threadStore).clearActive("t2", "run-done");
        assertNull(thread.getActiveRunId());
    }

    @Test
    void keepsPointerForLiveRun() {
        AgentThreadEntity thread = thread("t3", "run-live");
        RunView view = new RunView();
        view.setStatus("RUNNING");
        when(supervisor.get("run-live")).thenReturn(view);

        controller.clearStaleActiveRun(thread);

        verify(threadStore, never()).clearActive("t3", "run-live");
        assertEquals("run-live", thread.getActiveRunId());
    }

    @Test
    void ignoresLookupFailure() {
        AgentThreadEntity thread = thread("t4", "run-err");
        when(supervisor.get("run-err")).thenThrow(new IllegalStateException("redis down"));

        controller.clearStaleActiveRun(thread);

        verify(threadStore, never()).clearActive("t4", "run-err");
        assertEquals("run-err", thread.getActiveRunId());
    }

    private static AgentThreadEntity thread(String id, String runId) {
        AgentThreadEntity thread = new AgentThreadEntity();
        thread.setThreadId(id);
        thread.setActiveRunId(runId);
        return thread;
    }
}

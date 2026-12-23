package com.knowledge.agent.core.host;

import com.knowledge.agent.core.entity.AgentHostLeaseEntity;
import com.knowledge.agent.core.entity.AgentRunEntity;
import com.knowledge.agent.core.mapper.AgentRunMapper;
import com.knowledge.agent.core.supervisor.ThreadStore;
import org.junit.jupiter.api.Test;

import java.util.Collections;

import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class ClientRunReaperTest {

    @Test
    void reapsAnExpiredClientRunAndClearsTheActivePointer() {
        AgentRunMapper mapper = mock(AgentRunMapper.class);
        HostLeaseStore leases = mock(HostLeaseStore.class);
        RunTerminalStore terminals = mock(RunTerminalStore.class);
        ThreadStore threads = mock(ThreadStore.class);
        ClientRunReaper reaper = new ClientRunReaper(mapper, leases, terminals, threads);

        AgentRunEntity stale = run("r1", "c1");
        when(mapper.selectStaleClientActive(anyLong(), anyLong(), eq(50)))
                .thenReturn(Collections.singletonList(stale));
        AgentHostLeaseEntity lease = new AgentHostLeaseEntity();
        lease.setExpiresAt(Long.valueOf(System.currentTimeMillis() - 60_000L));
        when(leases.current("r1")).thenReturn(lease);
        when(mapper.markTerminalIfActive(eq("r1"), eq("FAILED"), eq("client_offline"),
                eq("AGENT_CLIENT_OFFLINE"), anyString(), any(), any(), any(), anyLong()))
                .thenReturn(1);
        when(mapper.selectByRunId("r1")).thenReturn(stale);

        reaper.sweep();

        verify(threads).clearActive("c1", "r1");
        verify(terminals).finalizeRun(stale, null);
    }

    @Test
    void aLiveLeaseWinsOverAge() {
        AgentRunMapper mapper = mock(AgentRunMapper.class);
        HostLeaseStore leases = mock(HostLeaseStore.class);
        RunTerminalStore terminals = mock(RunTerminalStore.class);
        ThreadStore threads = mock(ThreadStore.class);
        ClientRunReaper reaper = new ClientRunReaper(mapper, leases, terminals, threads);

        when(mapper.selectStaleClientActive(anyLong(), anyLong(), eq(50)))
                .thenReturn(Collections.singletonList(run("r2", "c2")));
        AgentHostLeaseEntity lease = new AgentHostLeaseEntity();
        lease.setExpiresAt(Long.valueOf(System.currentTimeMillis() + 120_000L));
        when(leases.current("r2")).thenReturn(lease);

        reaper.sweep();

        verify(mapper, never()).markTerminalIfActive(anyString(), anyString(), anyString(),
                anyString(), anyString(), any(), any(), any(), anyLong());
        verify(threads, never()).clearActive(anyString(), anyString());
    }

    @Test
    void retriesATerminalRunWhoseProjectionNeverCommitted() {
        AgentRunMapper mapper = mock(AgentRunMapper.class);
        HostLeaseStore leases = mock(HostLeaseStore.class);
        RunTerminalStore terminals = mock(RunTerminalStore.class);
        ThreadStore threads = mock(ThreadStore.class);
        ClientRunReaper reaper = new ClientRunReaper(mapper, leases, terminals, threads);

        AgentRunEntity terminal = run("r3", "c3");
        terminal.setStatus("COMPLETED");
        when(mapper.selectTerminalUnprojected(anyLong(), anyLong(), anyLong(), eq(20)))
                .thenReturn(Collections.singletonList(terminal));

        reaper.repairUnprojectedTerminals();

        verify(terminals).finalizeRun(terminal, null);
        verify(mapper).clearProjectionFailure("r3");
    }

    @Test
    void backsOffAfterAProjectionRepairFailure() {
        AgentRunMapper mapper = mock(AgentRunMapper.class);
        HostLeaseStore leases = mock(HostLeaseStore.class);
        RunTerminalStore terminals = mock(RunTerminalStore.class);
        ThreadStore threads = mock(ThreadStore.class);
        ClientRunReaper reaper = new ClientRunReaper(mapper, leases, terminals, threads);

        AgentRunEntity terminal = run("r4", "c4");
        terminal.setStatus("COMPLETED");
        terminal.setProjectionAttempts(Integer.valueOf(1));
        when(mapper.selectTerminalUnprojected(anyLong(), anyLong(), anyLong(), eq(20)))
                .thenReturn(Collections.singletonList(terminal));
        doThrow(new IllegalStateException("db down"))
                .when(terminals).finalizeRun(terminal, null);

        reaper.repairUnprojectedTerminals();

        verify(mapper).recordProjectionFailure(eq("r4"), eq(2), anyLong(), anyString());
        verify(mapper, never()).clearProjectionFailure("r4");
    }

    @Test
    void recordsAnAttemptWhenFinalizeLeavesTheProjectionUnsettled() {
        AgentRunMapper mapper = mock(AgentRunMapper.class);
        HostLeaseStore leases = mock(HostLeaseStore.class);
        RunTerminalStore terminals = mock(RunTerminalStore.class);
        ThreadStore threads = mock(ThreadStore.class);
        ClientRunReaper reaper = new ClientRunReaper(mapper, leases, terminals, threads);

        AgentRunEntity terminal = run("r5", "c5");
        terminal.setStatus("COMPLETED");
        when(mapper.selectTerminalUnprojected(anyLong(), anyLong(), anyLong(), eq(20)))
                .thenReturn(Collections.singletonList(terminal));
        RunTerminalStore.FinalizeOutcome outcome = new RunTerminalStore.FinalizeOutcome();
        outcome.setFinalized(true);
        outcome.setProjectionSettled(false);
        outcome.setReason("no_java_checkpoint");
        when(terminals.finalizeRun(terminal, null)).thenReturn(outcome);

        reaper.repairUnprojectedTerminals();

        verify(mapper).recordProjectionFailure(eq("r5"), eq(1), anyLong(),
                eq("projection unsettled: no_java_checkpoint"));
        verify(mapper, never()).clearProjectionFailure("r5");
    }

    private static AgentRunEntity run(String runId, String conversationId) {
        AgentRunEntity run = new AgentRunEntity();
        run.setRunId(runId);
        run.setConversationId(conversationId);
        run.setHost("client");
        run.setStatus("RUNNING");
        return run;
    }
}

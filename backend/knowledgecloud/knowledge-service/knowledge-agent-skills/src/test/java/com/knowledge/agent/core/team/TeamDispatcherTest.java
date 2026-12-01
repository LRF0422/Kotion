package com.knowledge.agent.core.team;

import com.knowledge.agent.core.config.AgentCoreProperties;
import com.knowledge.agent.core.entity.AgentTeamEntity;
import com.knowledge.agent.core.entity.AgentTeamEventEntity;
import com.knowledge.agent.core.entity.AgentTeamMemberEntity;
import com.knowledge.agent.core.entity.AgentTeamRunEntity;
import com.knowledge.agent.core.run.AgentRun;
import com.knowledge.agent.core.run.RunStatus;
import com.knowledge.agent.core.run.RunStore;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.util.Arrays;
import java.util.Collections;

import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

/** The clock wakes idle members, queues busy ones, and never dispatches paused teams. */
class TeamDispatcherTest {

    private static final long TENANT = 1L;
    private static final long USER = 2L;
    private static final String TEAM = "t_1";
    private static final String COORDINATOR = "m_c";
    private static final String RESEARCHER = "m_r";
    private static final String RUN = "r_1";

    private final TeamStore store = mock(TeamStore.class);
    private final TeamService service = mock(TeamService.class);
    private final RunStore runStore = mock(RunStore.class);

    private AgentCoreProperties properties;
    private TeamDispatcher dispatcher;

    @BeforeEach
    void setUp() {
        properties = new AgentCoreProperties();
        properties.getTeam().setEnabled(true);
        properties.getTeam().setBatchSize(20);
        properties.getTeam().setMaxEventsPerRun(10);
        dispatcher = new TeamDispatcher(store, service, runStore, properties);
        when(store.runningRuns(anyInt())).thenReturn(Collections.<AgentTeamRunEntity>emptyList());
        when(store.dispatchable(anyInt())).thenReturn(Collections.<AgentTeamEntity>emptyList());
    }

    @Test
    void disabledDispatcherDoesNothing() {
        properties.getTeam().setEnabled(false);

        dispatcher.sweep();

        verifyNoInteractions(store, service, runStore);
    }

    @Test
    void idleCoordinatorIsWokenWithPendingEvents() {
        AgentTeamEntity team = team();
        AgentTeamMemberEntity coordinator = coordinator();
        AgentTeamEventEntity event = event();
        when(store.dispatchable(anyInt())).thenReturn(Collections.singletonList(team));
        when(store.claimDispatch(eq(TEAM), anyLong())).thenReturn(true);
        when(store.byId(TEAM)).thenReturn(team);
        when(store.member(COORDINATOR)).thenReturn(coordinator);
        when(store.members(TEAM)).thenReturn(Collections.singletonList(coordinator));
        when(store.countRunningForMember(TEAM, COORDINATOR)).thenReturn(0);
        when(store.pendingForCoordinator(eq(TEAM), eq(COORDINATOR), anyLong(), anyInt()))
                .thenReturn(Collections.singletonList(event));

        dispatcher.sweep();

        verify(service).startWake(eq(team), eq(coordinator),
                eq(Collections.singletonList(event)), isNull(), eq(0));
        verify(store).releaseDispatch(eq(TEAM), anyLong());
    }

    @Test
    void busyCoordinatorIsLeftAlone() {
        AgentTeamEntity team = team();
        AgentTeamMemberEntity coordinator = coordinator();
        when(store.dispatchable(anyInt())).thenReturn(Collections.singletonList(team));
        when(store.claimDispatch(eq(TEAM), anyLong())).thenReturn(true);
        when(store.byId(TEAM)).thenReturn(team);
        when(store.member(COORDINATOR)).thenReturn(coordinator);
        when(store.members(TEAM)).thenReturn(Collections.singletonList(coordinator));
        when(store.countRunningForMember(TEAM, COORDINATOR)).thenReturn(1);

        dispatcher.sweep();

        verify(service, never()).startWake(any(AgentTeamEntity.class),
                any(AgentTeamMemberEntity.class), any(), any(), anyInt());
    }

    @Test
    void memberIsWokenForEventsAddressedToIt() {
        AgentTeamEntity team = team();
        AgentTeamMemberEntity coordinator = coordinator();
        AgentTeamMemberEntity researcher = researcher();
        AgentTeamEventEntity event = event();
        when(store.dispatchable(anyInt())).thenReturn(Collections.singletonList(team));
        when(store.claimDispatch(eq(TEAM), anyLong())).thenReturn(true);
        when(store.byId(TEAM)).thenReturn(team);
        when(store.member(COORDINATOR)).thenReturn(coordinator);
        when(store.members(TEAM)).thenReturn(Arrays.asList(coordinator, researcher));
        when(store.pendingForCoordinator(eq(TEAM), eq(COORDINATOR), anyLong(), anyInt()))
                .thenReturn(Collections.<AgentTeamEventEntity>emptyList());
        when(store.countRunningForMember(TEAM, RESEARCHER)).thenReturn(0);
        when(store.pendingForMember(eq(TEAM), eq(RESEARCHER), anyLong(), anyInt()))
                .thenReturn(Collections.singletonList(event));

        dispatcher.sweep();

        verify(service).startWake(eq(team), eq(researcher),
                eq(Collections.singletonList(event)), isNull(), eq(1));
    }

    @Test
    void pausedTeamIsNotDispatched() {
        AgentTeamEntity team = team();
        team.setPaused(1);
        when(store.dispatchable(anyInt())).thenReturn(Collections.singletonList(team));
        when(store.claimDispatch(eq(TEAM), anyLong())).thenReturn(true);
        when(store.byId(TEAM)).thenReturn(team);

        dispatcher.sweep();

        verify(service, never()).startWake(any(AgentTeamEntity.class),
                any(AgentTeamMemberEntity.class), any(), any(), anyInt());
    }

    @Test
    void terminalMemberRunIsSettled() {
        AgentTeamRunEntity binding = new AgentTeamRunEntity();
        binding.setTeamId(TEAM);
        binding.setMemberId(RESEARCHER);
        binding.setRunId(RUN);
        binding.setStatus(TeamStore.RUN_RUNNING);
        when(store.runningRuns(anyInt())).thenReturn(Collections.singletonList(binding));
        AgentRun run = AgentRun.create(RUN, "team_t_1", USER, TENANT, "m", "execute",
                System.currentTimeMillis());
        run.setStatus(RunStatus.COMPLETED.name());
        when(runStore.load(RUN)).thenReturn(run);

        dispatcher.sweep();

        verify(service).onRunTerminal(binding, run);
    }

    @Test
    void stalledSuspendedRunIsCancelledAndSettled() {
        AgentTeamRunEntity binding = new AgentTeamRunEntity();
        binding.setTeamId(TEAM);
        binding.setMemberId(RESEARCHER);
        binding.setRunId(RUN);
        binding.setStatus(TeamStore.RUN_RUNNING);
        when(store.runningRuns(anyInt())).thenReturn(Collections.singletonList(binding));
        AgentRun suspended = AgentRun.create(RUN, "team_t_1", USER, TENANT, "m", "execute",
                System.currentTimeMillis());
        suspended.setStatus(RunStatus.SUSPENDED.name());
        suspended.setUpdateTime(System.currentTimeMillis()
                - properties.getTeam().getSuspendTimeoutSeconds() * 1000L - 5_000L);
        AgentRun cancelled = AgentRun.create(RUN, "team_t_1", USER, TENANT, "m", "execute",
                System.currentTimeMillis());
        cancelled.setStatus(RunStatus.CANCELLED.name());
        when(runStore.load(RUN)).thenReturn(suspended, cancelled);

        dispatcher.sweep();

        verify(service).cancelStalled(RUN);
        verify(service).onRunTerminal(binding, cancelled);
    }

    @Test
    void dispatchFailureBacksOffInsteadOfSpinning() {
        AgentTeamEntity team = team();
        AgentTeamMemberEntity coordinator = coordinator();
        AgentTeamEventEntity event = event();
        when(store.dispatchable(anyInt())).thenReturn(Collections.singletonList(team));
        when(store.claimDispatch(eq(TEAM), anyLong())).thenReturn(true);
        when(store.byId(TEAM)).thenReturn(team);
        when(store.member(COORDINATOR)).thenReturn(coordinator);
        when(store.members(TEAM)).thenReturn(Collections.singletonList(coordinator));
        when(store.pendingForCoordinator(eq(TEAM), eq(COORDINATOR), anyLong(), anyInt()))
                .thenReturn(Collections.singletonList(event));
        when(service.startWake(any(AgentTeamEntity.class), any(AgentTeamMemberEntity.class),
                any(), any(), anyInt())).thenThrow(new IllegalStateException("quota"));

        dispatcher.sweep();

        verify(store).markAttempt(eq(event.getEventId()), eq(1), anyLong(), anyString(), anyLong());
        verify(store, never()).failEvent(anyString(), anyString(), anyLong());
    }

    // ==================== fixtures ====================

    private AgentTeamEntity team() {
        AgentTeamEntity team = new AgentTeamEntity();
        team.setTeamId(TEAM);
        team.setTenantId(TENANT);
        team.setUserId(USER);
        team.setName("团队");
        team.setConversationId("team_t_1");
        team.setCoordinatorMemberId(COORDINATOR);
        team.setStatus(TeamStore.TEAM_ACTIVE);
        team.setPaused(0);
        return team;
    }

    private AgentTeamMemberEntity coordinator() {
        return member(COORDINATOR, "coordinator", "主 Agent");
    }

    private AgentTeamMemberEntity researcher() {
        return member(RESEARCHER, "researcher", "researcher");
    }

    private AgentTeamMemberEntity member(String id, String role, String name) {
        AgentTeamMemberEntity member = new AgentTeamMemberEntity();
        member.setMemberId(id);
        member.setTeamId(TEAM);
        member.setTenantId(TENANT);
        member.setUserId(USER);
        member.setRole(role);
        member.setName(name);
        member.setStatus(TeamStore.MEMBER_ACTIVE);
        return member;
    }

    private AgentTeamEventEntity event() {
        AgentTeamEventEntity event = new AgentTeamEventEntity();
        event.setEventId("ev_1");
        event.setTeamId(TEAM);
        event.setTenantId(TENANT);
        event.setUserId(USER);
        event.setFromMember("external:github");
        event.setToMember(COORDINATOR);
        event.setType("inbound.git_issue");
        event.setStatus(TeamStore.EVENT_PENDING);
        event.setAttempts(0);
        return event;
    }
}
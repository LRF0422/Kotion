package com.knowledge.agent.core.goal;

import com.knowledge.agent.core.config.AgentCoreProperties;
import com.knowledge.agent.core.entity.AgentGoalEntity;
import com.knowledge.agent.core.entity.AgentGoalEventEntity;
import com.knowledge.agent.core.entity.AgentRunEntity;
import com.knowledge.agent.core.mapper.AgentRunMapper;
import com.knowledge.agent.core.run.AgentRun;
import com.knowledge.agent.core.run.RunStatus;
import com.knowledge.agent.core.run.RunStore;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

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

/** The sweep must never dispatch twice, never kill a live chat, never hang. */
class GoalDispatcherTest {

    private static final long TENANT = 1L;
    private static final long USER = 2L;
    private static final String GOAL = "g_1";
    private static final String RUN = "r_1";

    private final GoalStore store = mock(GoalStore.class);
    private final GoalService service = mock(GoalService.class);
    private final RunStore runStore = mock(RunStore.class);
    private final AgentRunMapper runMapper = mock(AgentRunMapper.class);

    private AgentCoreProperties properties;
    private GoalDispatcher dispatcher;

    @BeforeEach
    void setUp() {
        properties = new AgentCoreProperties();
        properties.getGoal().setEnabled(true);
        properties.getGoal().setBatchSize(20);
        dispatcher = new GoalDispatcher(store, service, runStore, runMapper, properties);
        when(store.byStatus(eq(GoalStore.STATUS_RUNNING), anyInt()))
                .thenReturn(Collections.<AgentGoalEntity>emptyList());
        when(store.due(anyLong(), anyInt())).thenReturn(Collections.<AgentGoalEntity>emptyList());
    }

    @Test
    void disabledDispatcherDoesNothing() {
        properties.getGoal().setEnabled(false);

        dispatcher.sweep();

        verifyNoInteractions(store, service, runStore, runMapper);
    }

    @Test
    void dueGoalIsDispatchedWhenTheConversationIsIdle() {
        when(store.due(anyLong(), anyInt())).thenReturn(Collections.singletonList(goal()));
        when(store.claimDue(eq(GOAL), anyLong())).thenReturn(true);
        when(runMapper.selectActiveByConversation(anyString(), anyLong(), anyLong(), anyInt()))
                .thenReturn(Collections.<AgentRunEntity>emptyList());

        dispatcher.sweep();

        verify(service).dispatch(any(AgentGoalEntity.class), anyLong());
        verify(store, never()).releaseDispatch(anyString(), any(), anyInt(), anyString(), anyLong());
    }

    @Test
    void dueGoalIsDeferredWhenTheUserIsChattingInThatConversation() {
        when(store.due(anyLong(), anyInt())).thenReturn(Collections.singletonList(goal()));
        when(store.claimDue(eq(GOAL), anyLong())).thenReturn(true);
        when(runMapper.selectActiveByConversation(anyString(), anyLong(), anyLong(), anyInt()))
                .thenReturn(Collections.singletonList(new AgentRunEntity()));

        dispatcher.sweep();

        verify(service, never()).dispatch(any(AgentGoalEntity.class), anyLong());
        verify(store).releaseDispatch(eq(GOAL), anyLong(), eq(0), anyString(), anyLong());
    }

    @Test
    void terminalRunIsSettled() {
        AgentGoalEntity goal = goal();
        when(store.byStatus(eq(GoalStore.STATUS_RUNNING), anyInt()))
                .thenReturn(Collections.singletonList(goal));
        AgentRun run = AgentRun.create(RUN, "c_1", USER, TENANT, "m", "execute",
                System.currentTimeMillis());
        run.setStatus(RunStatus.COMPLETED.name());
        when(runStore.load(RUN)).thenReturn(run);
        when(store.claimSettle(eq(GOAL), anyLong())).thenReturn(true);

        dispatcher.sweep();

        verify(service).settle(any(AgentGoalEntity.class), anyLong());
    }

    @Test
    void hungSuspendedRunBlocksInsteadOfWaitingForever() {
        AgentGoalEntity goal = goal();
        when(store.byStatus(eq(GoalStore.STATUS_RUNNING), anyInt()))
                .thenReturn(Collections.singletonList(goal));
        AgentRun run = AgentRun.create(RUN, "c_1", USER, TENANT, "m", "execute",
                System.currentTimeMillis());
        run.setStatus(RunStatus.SUSPENDED.name());
        run.setUpdateTime(System.currentTimeMillis()
                - properties.getGoal().getSuspendTimeoutSeconds() * 1000L - 5_000L);
        when(runStore.load(RUN)).thenReturn(run);
        when(store.claimSettle(eq(GOAL), anyLong())).thenReturn(true);

        dispatcher.sweep();

        verify(service).blockSuspended(eq(goal), eq(run), anyLong());
        verify(service, never()).settle(any(AgentGoalEntity.class), anyLong());
    }

    @Test
    void positiveButShortSuspensionIsLeftAlone() {
        AgentGoalEntity goal = goal();
        when(store.byStatus(eq(GoalStore.STATUS_RUNNING), anyInt()))
                .thenReturn(Collections.singletonList(goal));
        AgentRun run = AgentRun.create(RUN, "c_1", USER, TENANT, "m", "execute",
                System.currentTimeMillis());
        run.setStatus(RunStatus.SUSPENDED.name());
        run.setUpdateTime(System.currentTimeMillis());
        when(runStore.load(RUN)).thenReturn(run);

        dispatcher.sweep();

        verify(store, never()).claimSettle(anyString(), anyLong());
    }

    @Test
    void expiredDeadlineBlocksBeforeCreatingARun() {
        AgentGoalEntity goal = goal();
        goal.setDeadlineAt(System.currentTimeMillis() - 1_000L);
        when(store.due(anyLong(), anyInt())).thenReturn(Collections.singletonList(goal));
        when(store.claimDue(eq(GOAL), anyLong())).thenReturn(true);

        dispatcher.sweep();

        verify(store).blockDispatch(eq(GOAL), eq(0), anyString(), anyLong());
        verify(service, never()).dispatch(any(AgentGoalEntity.class), anyLong());
    }

    // ==================== event inbox ====================

    @Test
    void dueEventDispatchesWhenTheGoalIsIdle() {
        AgentGoalEventEntity event = event();
        when(store.dueEvents(anyLong(), anyInt()))
                .thenReturn(Collections.singletonList(event));
        when(store.claimEvent(eq("e_1"), anyLong())).thenReturn(true);
        AgentGoalEntity idle = goal();
        idle.setStatus(GoalStore.STATUS_ACTIVE);
        when(store.get(TENANT, USER, GOAL)).thenReturn(idle);
        when(store.claimEventDispatch(eq(GOAL), anyLong())).thenReturn(true);
        when(runMapper.selectActiveByConversation(anyString(), anyLong(), anyLong(), anyInt()))
                .thenReturn(Collections.<AgentRunEntity>emptyList());

        dispatcher.sweep();

        verify(service).dispatchEvent(any(AgentGoalEntity.class), any(AgentGoalEventEntity.class),
                anyLong());
    }

    @Test
    void eventQueuesBehindARunningGoal() {
        AgentGoalEventEntity event = event();
        when(store.dueEvents(anyLong(), anyInt()))
                .thenReturn(Collections.singletonList(event));
        when(store.claimEvent(eq("e_1"), anyLong())).thenReturn(true);
        AgentGoalEntity running = goal();
        running.setStatus(GoalStore.STATUS_RUNNING);
        when(store.get(TENANT, USER, GOAL)).thenReturn(running);

        dispatcher.sweep();

        verify(store).releaseEvent(eq("e_1"), anyLong(), anyString(), anyLong());
        verify(service, never()).dispatchEvent(any(AgentGoalEntity.class),
                any(AgentGoalEventEntity.class), anyLong());
        verify(store, never()).claimEventDispatch(anyString(), anyLong());
    }

    @Test
    void pausedGoalDefersItsEvents() {
        AgentGoalEventEntity event = event();
        when(store.dueEvents(anyLong(), anyInt()))
                .thenReturn(Collections.singletonList(event));
        when(store.claimEvent(eq("e_1"), anyLong())).thenReturn(true);
        AgentGoalEntity paused = goal();
        paused.setPaused(1);
        when(store.get(TENANT, USER, GOAL)).thenReturn(paused);

        dispatcher.sweep();

        verify(store).releaseEvent(eq("e_1"), anyLong(), anyString(), anyLong());
        verify(service, never()).dispatchEvent(any(AgentGoalEntity.class),
                any(AgentGoalEventEntity.class), anyLong());
    }

    @Test
    void cancelledGoalIgnoresQueuedEvents() {
        AgentGoalEventEntity event = event();
        when(store.dueEvents(anyLong(), anyInt()))
                .thenReturn(Collections.singletonList(event));
        when(store.claimEvent(eq("e_1"), anyLong())).thenReturn(true);
        AgentGoalEntity cancelled = goal();
        cancelled.setStatus(GoalStore.STATUS_CANCELLED);
        when(store.get(TENANT, USER, GOAL)).thenReturn(cancelled);

        dispatcher.sweep();

        verify(store).finishEvent(eq("e_1"), eq(GoalStore.EVENT_IGNORED), eq(1), anyLong(),
                isNull(), anyString(), anyLong());
        verify(service, never()).dispatchEvent(any(AgentGoalEntity.class),
                any(AgentGoalEventEntity.class), anyLong());
    }

    @Test
    void missingGoalIgnoresItsQueuedEvent() {
        AgentGoalEventEntity event = event();
        when(store.dueEvents(anyLong(), anyInt()))
                .thenReturn(Collections.singletonList(event));
        when(store.claimEvent(eq("e_1"), anyLong())).thenReturn(true);
        when(store.get(TENANT, USER, GOAL)).thenReturn(null);

        dispatcher.sweep();

        verify(store).finishEvent(eq("e_1"), eq(GoalStore.EVENT_IGNORED), eq(1), anyLong(),
                isNull(), anyString(), anyLong());
    }

    private AgentGoalEventEntity event() {
        AgentGoalEventEntity event = new AgentGoalEventEntity();
        event.setEventId("e_1");
        event.setGoalId(GOAL);
        event.setTenantId(TENANT);
        event.setUserId(USER);
        event.setSource("wiki");
        event.setType("page.updated");
        event.setDedupeKey("d_1");
        event.setStatus(GoalStore.EVENT_PENDING);
        event.setAttempt(1);
        event.setNextAttemptAt(System.currentTimeMillis());
        return event;
    }

    private AgentGoalEntity goal() {
        AgentGoalEntity goal = new AgentGoalEntity();
        goal.setGoalId(GOAL);
        goal.setTenantId(TENANT);
        goal.setUserId(USER);
        goal.setConversationId("c_1");
        goal.setStatus(GoalStore.STATUS_RUNNING);
        goal.setPaused(0);
        goal.setAttempt(0);
        goal.setMaxAttempts(3);
        goal.setLastRunId(RUN);
        return goal;
    }
}
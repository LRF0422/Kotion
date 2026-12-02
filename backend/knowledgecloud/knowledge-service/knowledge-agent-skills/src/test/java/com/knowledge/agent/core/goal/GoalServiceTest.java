package com.knowledge.agent.core.goal;

import com.knowledge.agent.core.config.AgentCoreProperties;
import com.knowledge.agent.core.entity.AgentChatSessionEntity;
import com.knowledge.agent.core.entity.AgentGoalEntity;
import com.knowledge.agent.core.entity.AgentGoalEventEntity;
import com.knowledge.agent.core.run.AgentRun;
import com.knowledge.agent.core.run.RunStatus;
import com.knowledge.agent.core.run.RunStore;
import com.knowledge.agent.core.run.RunView;
import com.knowledge.agent.core.session.ChatSessionStore;
import com.knowledge.agent.core.supervisor.CreateRunCommand;
import com.knowledge.agent.core.supervisor.DefaultRunSupervisor;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/** Goal lifecycle: create validates, dispatch binds, settle decides. */
class GoalServiceTest {

    private static final long TENANT = 1L;
    private static final long USER = 2L;
    private static final long NOW = 1_700_000_000_000L;
    private static final String GOAL = "g_1";
    private static final String RUN = "r_1";

    private final GoalStore store = mock(GoalStore.class);
    private final ChatSessionStore sessions = mock(ChatSessionStore.class);
    private final DefaultRunSupervisor supervisor = mock(DefaultRunSupervisor.class);
    private final RunStore runStore = mock(RunStore.class);
    private final GoalEvaluator evaluator = mock(GoalEvaluator.class);

    private AgentCoreProperties properties;
    private GoalService service;

    @BeforeEach
    void setUp() {
        properties = new AgentCoreProperties();
        service = new GoalService(store, sessions, supervisor, runStore, evaluator,
                properties, () -> NOW);
        when(sessions.get(TENANT, USER, "c_1")).thenReturn(new AgentChatSessionEntity());
        when(store.countActive(TENANT, USER)).thenReturn(0);
    }

    @Test
    void createDefaultsToOnceInFiveSecondsAndRunCompleted() {
        GoalService.CreateCommand cmd = new GoalService.CreateCommand();
        cmd.setConversationId("c_1");
        cmd.setObjective("汇总本周会议页");

        service.create(TENANT, USER, cmd);

        ArgumentCaptor<AgentGoalEntity> captor = ArgumentCaptor.forClass(AgentGoalEntity.class);
        verify(store).create(captor.capture());
        AgentGoalEntity goal = captor.getValue();
        assertNotNull(goal.getGoalId());
        assertTrue(goal.getGoalId().startsWith("g_"));
        assertEquals(GoalStore.STATUS_ACTIVE, goal.getStatus());
        assertEquals("client", goal.getHost());
        assertEquals(GoalSchedule.ONCE, goal.getScheduleKind());
        assertEquals(NOW + 5_000L, goal.getNextRunAt().longValue());
        assertEquals(GoalCriteria.DEFAULT_JSON, goal.getCriteriaJson());
        assertEquals(3, goal.getMaxAttempts().intValue());
        assertEquals(100, goal.getMaxSteps().intValue());
    }

    @Test
    void createRejectsAForeignConversation() {
        when(sessions.get(TENANT, USER, "c_1")).thenReturn(null);

        GoalException error = assertThrows(GoalException.class,
                () -> service.create(TENANT, USER, command("c_1")));
        assertEquals("GOAL_CONVERSATION_NOT_FOUND", error.getCode());
        verify(store, never()).create(any(AgentGoalEntity.class));
    }

    @Test
    void createAcceptsClientHost() {
        GoalService.CreateCommand cmd = command("c_1");
        cmd.setHost("client");
        GoalView view = service.create(TENANT, USER, cmd);
        assertNotNull(view.getGoalId());
        assertEquals("client", view.getHost());
    }

    @Test
    void createMapsLegacyServerHostToClient() {
        GoalService.CreateCommand cmd = command("c_1");
        cmd.setHost("server");
        GoalView view = service.create(TENANT, USER, cmd);
        assertEquals("client", view.getHost());
    }

    @Test
    void createRejectsAnUnknownHost() {
        GoalService.CreateCommand cmd = command("c_1");
        cmd.setHost("edge");
        GoalException error = assertThrows(GoalException.class,
                () -> service.create(TENANT, USER, cmd));
        assertEquals("GOAL_HOST_UNSUPPORTED", error.getCode());
    }

    @Test
    void createTreatsZeroMaxActiveAsUnlimited() {
        properties.getGoal().setMaxActivePerUser(0);
        when(store.countActive(TENANT, USER)).thenReturn(999);

        GoalView view = service.create(TENANT, USER, command("c_1"));
        assertNotNull(view.getGoalId());
    }

    @Test
    void createCronComputesTheNextOccurrence() {
        GoalService.CreateCommand cmd = command("c_1");
        cmd.setScheduleKind("cron");
        cmd.setScheduleExpr("0 0 9 * * ?");

        service.create(TENANT, USER, cmd);

        ArgumentCaptor<AgentGoalEntity> captor = ArgumentCaptor.forClass(AgentGoalEntity.class);
        verify(store).create(captor.capture());
        assertTrue(captor.getValue().getNextRunAt() > NOW);
    }

    @Test
    void dispatchCreatesABackendOnlyRunAndBindsTheAttempt() {
        AgentGoalEntity goal = goal(0, 3);
        RunView view = new RunView();
        view.setRunId(RUN);
        when(supervisor.create(any(CreateRunCommand.class))).thenReturn(view);
        when(store.markRunning(GOAL, RUN, 1, NOW)).thenReturn(true);

        service.dispatch(goal, NOW);

        ArgumentCaptor<CreateRunCommand> captor = ArgumentCaptor.forClass(CreateRunCommand.class);
        verify(supervisor).create(captor.capture());
        CreateRunCommand cmd = captor.getValue();
        assertEquals("c_1", cmd.getConversationId());
        assertTrue(cmd.getTools().isEmpty(), "client-hosted goal must not inherit a client catalog at dispatch");
        assertFalse(cmd.isCancelActive(), "a goal must not cancel the user's live chat");
        assertTrue(cmd.getMessages().get(0).getContent().contains("汇总本周会议页"));
        verify(store).bindRun(GOAL, RUN, 1, NOW);
        verify(store).markRunning(GOAL, RUN, 1, NOW);
    }

    @Test
    void dispatchCancelsTheRunWhenTheGoalWasCancelledMidFlight() {
        AgentGoalEntity goal = goal(0, 3);
        RunView view = new RunView();
        view.setRunId(RUN);
        when(supervisor.create(any(CreateRunCommand.class))).thenReturn(view);
        when(store.markRunning(GOAL, RUN, 1, NOW)).thenReturn(false);

        service.dispatch(goal, NOW);

        verify(supervisor).cancel(RUN);
        verify(store).finishRun(eq(GOAL), eq(RUN), eq(GoalStore.RUN_CANCELLED), eq("[]"),
                anyString(), anyLong(), anyLong(), eq(NOW));
    }

    @Test
    void dispatchReleasesTheClaimWhenRunCreationFails() {
        AgentGoalEntity goal = goal(0, 3);
        when(supervisor.create(any(CreateRunCommand.class)))
                .thenThrow(new IllegalStateException("quota exceeded"));

        service.dispatch(goal, NOW);

        verify(store).releaseDispatch(eq(GOAL), anyLong(), eq(1), anyString(), eq(NOW));
        verify(store, never()).markRunning(anyString(), anyString(), anyInt(), anyLong());
    }

    @Test
    void dispatchBlocksWhenAttemptsAreExhaustedOnCreateFailure() {
        AgentGoalEntity goal = goal(2, 3);
        when(supervisor.create(any(CreateRunCommand.class)))
                .thenThrow(new IllegalStateException("quota exceeded"));

        service.dispatch(goal, NOW);

        verify(store).blockDispatch(eq(GOAL), eq(3), anyString(), eq(NOW));
    }

    @Test
    void successfulOnceGoalIsDone() {
        AgentGoalEntity goal = goal(1, 3);
        AgentRun run = completedRun();
        when(runStore.load(RUN)).thenReturn(run);
        when(evaluator.evaluate(goal, run))
                .thenReturn(new GoalEvaluator.Verdict(true, "[]", "ok"));
        when(store.settle(GOAL, GoalStore.STATUS_DONE, null, 1, null, NOW)).thenReturn(true);

        service.settle(goal, NOW);

        verify(store).finishRun(eq(GOAL), eq(RUN), eq(GoalStore.RUN_DONE), eq("[]"), eq("ok"),
                anyLong(), anyLong(), eq(NOW));
        verify(store).settle(GOAL, GoalStore.STATUS_DONE, null, 1, null, NOW);
    }

    @Test
    void successfulCronGoalReArmsAndResetsAttempts() {
        AgentGoalEntity goal = goal(1, 3);
        goal.setScheduleKind(GoalSchedule.CRON);
        goal.setScheduleExpr("0 0 9 * * ?");
        AgentRun run = completedRun();
        when(runStore.load(RUN)).thenReturn(run);
        when(evaluator.evaluate(goal, run))
                .thenReturn(new GoalEvaluator.Verdict(true, "[]", "ok"));
        when(store.settle(eq(GOAL), eq(GoalStore.STATUS_ACTIVE), anyLong(), eq(0), isNull(), eq(NOW)))
                .thenReturn(true);

        service.settle(goal, NOW);

        verify(store).settle(eq(GOAL), eq(GoalStore.STATUS_ACTIVE), anyLong(), eq(0), isNull(), eq(NOW));
    }

    @Test
    void failedRunRetriesWithBackoffWhileAttemptsRemain() {
        AgentGoalEntity goal = goal(1, 3);
        AgentRun run = completedRun();
        run.setStatus(RunStatus.FAILED.name());
        run.setErrorCode("llm_timeout");
        when(runStore.load(RUN)).thenReturn(run);

        service.settle(goal, NOW);

        verify(evaluator, never()).evaluate(any(AgentGoalEntity.class), any(AgentRun.class));
        verify(store).settle(eq(GOAL), eq(GoalStore.STATUS_ACTIVE), anyLong(), eq(1), anyString(), eq(NOW));
    }

    @Test
    void failedRunBlocksWhenAttemptsAreExhausted() {
        AgentGoalEntity goal = goal(3, 3);
        AgentRun run = completedRun();
        run.setStatus(RunStatus.FAILED.name());
        when(runStore.load(RUN)).thenReturn(run);

        service.settle(goal, NOW);

        verify(store).settle(eq(GOAL), eq(GoalStore.STATUS_BLOCKED), isNull(), eq(3), anyString(), eq(NOW));
    }

    @Test
    void settleHandsBackARunThatIsStillRunning() {
        AgentGoalEntity goal = goal(1, 3);
        AgentRun run = completedRun();
        run.setStatus(RunStatus.RUNNING.name());
        when(runStore.load(RUN)).thenReturn(run);

        service.settle(goal, NOW);

        verify(store).releaseSettle(GOAL, NOW);
        verify(store, never()).settle(anyString(), anyString(), any(), anyInt(), any(), anyLong());
    }

    // ==================== event goals ====================

    @Test
    void createEventGoalRequiresSourceOrType() {
        GoalService.CreateCommand cmd = command("c_1");
        cmd.setScheduleKind("event");
        GoalException error = assertThrows(GoalException.class,
                () -> service.create(TENANT, USER, cmd));
        assertEquals("GOAL_EVENT_TRIGGER_INVALID", error.getCode());
    }

    @Test
    void createEventGoalStoresFilterAndNoScheduleTime() {
        GoalService.CreateCommand cmd = command("c_1");
        cmd.setScheduleKind("event");
        cmd.setEventSource("wiki");
        cmd.setEventType("page.updated");
        cmd.setEventFilterJson("{\"spaceId\":\"s1\"}");

        service.create(TENANT, USER, cmd);

        ArgumentCaptor<AgentGoalEntity> captor = ArgumentCaptor.forClass(AgentGoalEntity.class);
        verify(store).create(captor.capture());
        AgentGoalEntity goal = captor.getValue();
        assertEquals(GoalSchedule.EVENT, goal.getScheduleKind());
        assertNull(goal.getNextRunAt());
        assertEquals("wiki", goal.getEventSource());
        assertEquals("page.updated", goal.getEventType());
        assertEquals("{\"spaceId\":\"s1\"}", goal.getEventFilterJson());
    }

    @Test
    void publishEventQueuesForMatchingSubscriptions() {
        AgentGoalEntity goal = eventGoal("g_1");
        when(store.eventGoals(TENANT, USER, "wiki", "page.updated", 50))
                .thenReturn(java.util.Collections.singletonList(goal));
        when(store.countPendingEvents("g_1")).thenReturn(0);
        when(store.upsertEvent(any(AgentGoalEventEntity.class))).thenReturn(1);

        GoalService.EventCommand cmd = new GoalService.EventCommand();
        cmd.setSource("wiki");
        cmd.setType("page.updated");
        cmd.setKey("p1:rev2");
        cmd.setPayload("{\"pageId\":\"p1\"}");

        GoalService.EventResult result = service.publishEvent(TENANT, USER, cmd);

        assertEquals(1, result.getQueued());
        assertEquals(1, result.getMatchedGoalIds().size());
        ArgumentCaptor<AgentGoalEventEntity> captor =
                ArgumentCaptor.forClass(AgentGoalEventEntity.class);
        verify(store).upsertEvent(captor.capture());
        AgentGoalEventEntity event = captor.getValue();
        assertEquals("g_1", event.getGoalId());
        assertEquals(GoalStore.EVENT_PENDING, event.getStatus());
        assertEquals(1, event.getAttempt().intValue());
        assertEquals(64, event.getDedupeKey().length());
        assertTrue(event.getPayloadJson().contains("p1"));
    }

    @Test
    void publishEventSkipsGoalsWhosePayloadFilterDoesNotMatch() {
        AgentGoalEntity goal = eventGoal("g_1");
        goal.setEventFilterJson("{\"pageId\":\"p1\"}");
        when(store.eventGoals(TENANT, USER, "wiki", "page.updated", 50))
                .thenReturn(java.util.Collections.singletonList(goal));

        GoalService.EventCommand cmd = new GoalService.EventCommand();
        cmd.setSource("wiki");
        cmd.setType("page.updated");
        cmd.setKey("p2:rev1");
        cmd.setPayload("{\"pageId\":\"p2\"}");

        GoalService.EventResult result = service.publishEvent(TENANT, USER, cmd);

        assertEquals(0, result.getQueued());
        assertTrue(result.getMatchedGoalIds().isEmpty());
        verify(store, never()).upsertEvent(any(AgentGoalEventEntity.class));
    }

    @Test
    void publishEventReportsBacklogWithoutDroppingTheSubscription() {
        AgentGoalEntity goal = eventGoal("g_1");
        when(store.eventGoals(TENANT, USER, "wiki", "page.updated", 50))
                .thenReturn(java.util.Collections.singletonList(goal));
        when(store.countPendingEvents("g_1")).thenReturn(50);

        GoalService.EventCommand cmd = new GoalService.EventCommand();
        cmd.setSource("wiki");
        cmd.setType("page.updated");
        cmd.setKey("p1:rev2");
        cmd.setPayload("{\"pageId\":\"p1\"}");

        GoalService.EventResult result = service.publishEvent(TENANT, USER, cmd);

        assertEquals(1, result.getBacklog());
        assertEquals(0, result.getQueued());
        verify(store, never()).upsertEvent(any(AgentGoalEventEntity.class));
    }

    @Test
    void successfulEventKeepsTheGoalSubscribed() {
        AgentGoalEntity goal = eventGoal(GOAL);
        goal.setStatus(GoalStore.STATUS_SETTLING);
        AgentRun run = completedRun();
        AgentGoalEventEntity event = event(1, GoalStore.EVENT_RUNNING);
        when(runStore.load(RUN)).thenReturn(run);
        when(store.eventByRunId(RUN)).thenReturn(event);
        when(evaluator.evaluate(goal, run))
                .thenReturn(new GoalEvaluator.Verdict(true, "[]", "ok"));
        when(store.settle(GOAL, GoalStore.STATUS_ACTIVE, null, 0, null, NOW)).thenReturn(true);

        service.settle(goal, NOW);

        verify(store).finishEvent(eq("e_1"), eq(GoalStore.EVENT_DONE), eq(1), eq(NOW),
                eq(RUN), isNull(), eq(NOW));
        verify(store).settle(GOAL, GoalStore.STATUS_ACTIVE, null, 0, null, NOW);
        verify(store, never()).settle(eq(GOAL), eq(GoalStore.STATUS_DONE), any(), anyInt(),
                any(), anyLong());
    }

    @Test
    void failedEventRetriesAndStaysSubscribed() {
        AgentGoalEntity goal = eventGoal(GOAL);
        goal.setAttempt(1);
        goal.setStatus(GoalStore.STATUS_SETTLING);
        AgentRun run = completedRun();
        AgentGoalEventEntity event = event(1, GoalStore.EVENT_RUNNING);
        when(runStore.load(RUN)).thenReturn(run);
        when(store.eventByRunId(RUN)).thenReturn(event);
        when(evaluator.evaluate(goal, run))
                .thenReturn(new GoalEvaluator.Verdict(false, "[]", "只有一条结论"));

        service.settle(goal, NOW);

        verify(store).finishEvent(eq("e_1"), eq(GoalStore.EVENT_RETRY), eq(2),
                eq(NOW + 30_000L), eq(RUN), anyString(), eq(NOW));
        verify(store).settle(eq(GOAL), eq(GoalStore.STATUS_ACTIVE), isNull(), eq(0),
                anyString(), eq(NOW));
    }

    @Test
    void exhaustedEventFailsButTheGoalStaysSubscribed() {
        AgentGoalEntity goal = eventGoal(GOAL);
        goal.setAttempt(3);
        goal.setStatus(GoalStore.STATUS_SETTLING);
        AgentRun run = completedRun();
        AgentGoalEventEntity event = event(3, GoalStore.EVENT_RUNNING);
        when(runStore.load(RUN)).thenReturn(run);
        when(store.eventByRunId(RUN)).thenReturn(event);
        when(evaluator.evaluate(goal, run))
                .thenReturn(new GoalEvaluator.Verdict(false, "[]", "还是不对"));

        service.settle(goal, NOW);

        verify(store).finishEvent(eq("e_1"), eq(GoalStore.EVENT_FAILED), eq(3), eq(NOW),
                eq(RUN), anyString(), eq(NOW));
        verify(store).settle(eq(GOAL), eq(GoalStore.STATUS_ACTIVE), isNull(), eq(0),
                anyString(), eq(NOW));
    }

    // ==================== fixtures ====================

    private GoalService.CreateCommand command(String conversationId) {
        GoalService.CreateCommand cmd = new GoalService.CreateCommand();
        cmd.setConversationId(conversationId);
        cmd.setObjective("汇总本周会议页");
        return cmd;
    }

    private AgentGoalEntity goal(int attempt, int maxAttempts) {
        AgentGoalEntity goal = new AgentGoalEntity();
        goal.setGoalId(GOAL);
        goal.setTenantId(TENANT);
        goal.setUserId(USER);
        goal.setConversationId("c_1");
        goal.setTitle("周报");
        goal.setObjective("汇总本周会议页");
        goal.setCriteriaJson(GoalCriteria.DEFAULT_JSON);
        goal.setHost("server");
        goal.setScheduleKind(GoalSchedule.ONCE);
        goal.setStatus(GoalStore.STATUS_RUNNING);
        goal.setPaused(0);
        goal.setAttempt(attempt);
        goal.setMaxAttempts(maxAttempts);
        goal.setMaxSteps(100);
        goal.setLastRunId(RUN);
        goal.setCreateTime(NOW);
        goal.setUpdateTime(NOW);
        return goal;
    }

    private AgentGoalEntity eventGoal(String goalId) {
        AgentGoalEntity goal = goal(0, 3);
        goal.setGoalId(goalId);
        goal.setScheduleKind(GoalSchedule.EVENT);
        goal.setScheduleExpr(null);
        goal.setEventSource("wiki");
        goal.setEventType("page.updated");
        goal.setStatus(GoalStore.STATUS_ACTIVE);
        return goal;
    }

    private AgentGoalEventEntity event(int attempt, String status) {
        AgentGoalEventEntity event = new AgentGoalEventEntity();
        event.setEventId("e_1");
        event.setGoalId(GOAL);
        event.setTenantId(TENANT);
        event.setUserId(USER);
        event.setSource("wiki");
        event.setType("page.updated");
        event.setEventKey("p1:rev2");
        event.setDedupeKey("d_1");
        event.setPayloadJson("{\"pageId\":\"p1\"}");
        event.setStatus(status);
        event.setAttempt(attempt);
        event.setNextAttemptAt(NOW);
        event.setRunId(RUN);
        event.setReceivedAt(NOW);
        event.setUpdatedAt(NOW);
        return event;
    }

    private AgentRun completedRun() {
        AgentRun run = AgentRun.create(RUN, "c_1", USER, TENANT, "m", "execute", NOW);
        run.setStatus(RunStatus.COMPLETED.name());
        run.setAssistantText("done");
        return run;
    }
}
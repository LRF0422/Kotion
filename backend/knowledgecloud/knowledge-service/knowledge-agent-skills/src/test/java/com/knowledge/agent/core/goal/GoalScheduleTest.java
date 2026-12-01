package com.knowledge.agent.core.goal;

import com.knowledge.agent.core.entity.AgentGoalEntity;
import org.junit.jupiter.api.Test;

import java.time.Instant;
import java.time.ZoneId;
import java.time.ZonedDateTime;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** Cron arithmetic is the only thing that decides when an unattended goal wakes. */
class GoalScheduleTest {

    private static final long NOW = 1_700_000_000_000L; // 2023-11-14T22:13:20Z

    @Test
    void onceDefaultsToNowPlusDelay() {
        Long next = GoalSchedule.initialNextRun(GoalSchedule.ONCE, null, null, NOW, 5_000L);
        assertEquals(NOW + 5_000L, next.longValue());
    }

    @Test
    void onceKeepsAFutureRequestedTime() {
        Long next = GoalSchedule.initialNextRun(GoalSchedule.ONCE, null, NOW + 60_000L, NOW, 5_000L);
        assertEquals(NOW + 60_000L, next.longValue());
    }

    @Test
    void manualHasNoAutomaticTrigger() {
        assertNull(GoalSchedule.initialNextRun(GoalSchedule.MANUAL, null, NOW + 60_000L, NOW, 5_000L));
    }

    @Test
    void cronPicksTheNextNineAmInServerZone() {
        long next = GoalSchedule.nextCron("0 0 9 * * ?", NOW);
        ZonedDateTime local = ZonedDateTime.ofInstant(Instant.ofEpochMilli(next), ZoneId.systemDefault());
        assertEquals(9, local.getHour());
        assertEquals(0, local.getMinute());
        assertTrue(next > NOW);
    }

    @Test
    void invalidCronIsRejectedWithAStableCode() {
        GoalException error = assertThrows(GoalException.class,
                () -> GoalSchedule.parseCron("not a cron"));
        assertEquals("GOAL_SCHEDULE_INVALID", error.getCode());
    }

    @Test
    void nextAfterSuccessOnlyExistsForCronGoals() {
        AgentGoalEntity goal = new AgentGoalEntity();
        goal.setScheduleKind(GoalSchedule.ONCE);
        assertNull(GoalSchedule.nextAfterSuccess(goal, NOW));

        goal.setScheduleKind(GoalSchedule.CRON);
        goal.setScheduleExpr("0 0 9 * * ?");
        Long next = GoalSchedule.nextAfterSuccess(goal, NOW);
        assertTrue(next != null && next > NOW);
    }

    @Test
    void normalizeKindRejectsUnknownValues() {
        assertEquals(GoalSchedule.CRON, GoalSchedule.normalizeKind(" CRON "));
        assertThrows(GoalException.class, () -> GoalSchedule.normalizeKind("daily"));
    }
}
package com.knowledge.agent.core.goal;

import com.knowledge.agent.core.entity.AgentGoalEntity;
import org.springframework.scheduling.support.CronExpression;

import java.time.Instant;
import java.time.ZoneId;
import java.time.ZonedDateTime;

/**
 * Schedule arithmetic for goals. Cron uses the server's zone (the same clock
 * the rest of the scheduler uses); a goal never fires twice for one occurrence
 * because the dispatcher only transitions a due row once.
 */
public final class GoalSchedule {

    public static final String ONCE = "once";
    public static final String CRON = "cron";
    public static final String MANUAL = "manual";
    public static final String EVENT = "event";

    private GoalSchedule() {
    }

    public static String normalizeKind(String raw) {
        String value = raw == null ? "" : raw.trim().toLowerCase(java.util.Locale.ROOT);
        if (value.isEmpty()) {
            return ONCE;
        }
        if (CRON.equals(value) || MANUAL.equals(value) || ONCE.equals(value)
                || EVENT.equals(value)) {
            return value;
        }
        throw new GoalException("GOAL_SCHEDULE_INVALID",
                "scheduleKind 只能是 once / cron / manual / event");
    }

    /** Validate a cron expression; throws {@link GoalException} when malformed. */
    public static CronExpression parseCron(String expression) {
        String value = expression == null ? "" : expression.trim();
        if (value.isEmpty()) {
            throw new GoalException("GOAL_SCHEDULE_INVALID", "cron 调度必须提供 scheduleExpr");
        }
        try {
            return CronExpression.parse(value);
        } catch (IllegalArgumentException e) {
            throw new GoalException("GOAL_SCHEDULE_INVALID", "cron 表达式无效：" + e.getMessage());
        }
    }

    /** First dispatch time for a new goal. */
    public static Long initialNextRun(String kind, String cronExpression, Long requestedNext,
                                      long now, long initialDelayMs) {
        if (MANUAL.equals(kind) || EVENT.equals(kind)) {
            return null;
        }
        if (CRON.equals(kind)) {
            return nextCron(cronExpression, now);
        }
        if (requestedNext != null && requestedNext > now) {
            return requestedNext;
        }
        return now + Math.max(0L, initialDelayMs);
    }

    /** Next occurrence strictly after {@code now}. */
    public static long nextCron(String expression, long now) {
        CronExpression cron = parseCron(expression);
        ZonedDateTime base = ZonedDateTime.ofInstant(Instant.ofEpochMilli(now), ZoneId.systemDefault());
        ZonedDateTime next = cron.next(base);
        if (next == null) {
            throw new GoalException("GOAL_SCHEDULE_INVALID", "cron 表达式没有下一次触发时间");
        }
        return next.toInstant().toEpochMilli();
    }

    /**
     * Next dispatch after a successful occurrence; null for one-shot and event
     * goals. Event goals stay subscribed — the next run comes from the inbox.
     */
    public static Long nextAfterSuccess(AgentGoalEntity goal, long now) {
        if (CRON.equals(goal.getScheduleKind())) {
            return nextCron(goal.getScheduleExpr(), now);
        }
        return null;
    }
}
package com.knowledge.agent.core.goal;

import com.knowledge.agent.core.entity.AgentGoalEntity;
import com.knowledge.agent.core.entity.AgentGoalEventEntity;
import com.knowledge.agent.core.entity.AgentGoalRunEntity;
import com.knowledge.agent.core.mapper.AgentGoalEventMapper;
import com.knowledge.agent.core.mapper.AgentGoalMapper;
import com.knowledge.agent.core.mapper.AgentGoalRunMapper;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Component;

import java.util.Collections;
import java.util.List;

/**
 * Durable goal state + the conditional transitions that make the dispatcher
 * safe with more than one application instance.
 *
 * <p>Every transition returns a boolean: {@code false} means another worker (or
 * a user action) already moved the row, and the caller must stop — never
 * "retry anyway", because that is how a goal gets two runs for one attempt.
 */
@Slf4j
@Component
public class GoalStore {

    public static final String STATUS_ACTIVE = "active";
    public static final String STATUS_DISPATCHING = "dispatching";
    public static final String STATUS_RUNNING = "running";
    public static final String STATUS_SETTLING = "settling";
    public static final String STATUS_BLOCKED = "blocked";
    public static final String STATUS_DONE = "done";
    public static final String STATUS_FAILED = "failed";
    public static final String STATUS_CANCELLED = "cancelled";

    public static final String EVENT_PENDING = "pending";
    public static final String EVENT_DISPATCHING = "dispatching";
    public static final String EVENT_RUNNING = "running";
    public static final String EVENT_RETRY = "retry";
    public static final String EVENT_DONE = "done";
    public static final String EVENT_FAILED = "failed";
    public static final String EVENT_IGNORED = "ignored";

    public static final String RUN_RUNNING = "running";
    public static final String RUN_DONE = "done";
    public static final String RUN_FAILED = "failed";
    public static final String RUN_BLOCKED = "blocked";
    public static final String RUN_CANCELLED = "cancelled";

    private final AgentGoalMapper goalMapper;
    private final AgentGoalRunMapper runMapper;
    private final AgentGoalEventMapper eventMapper;

    public GoalStore(AgentGoalMapper goalMapper, AgentGoalRunMapper runMapper,
                     AgentGoalEventMapper eventMapper) {
        this.goalMapper = goalMapper;
        this.runMapper = runMapper;
        this.eventMapper = eventMapper;
    }

    public void create(AgentGoalEntity goal) {
        goalMapper.insertGoal(goal);
    }

    public AgentGoalEntity get(Long tenantId, Long userId, String goalId) {
        if (tenantId == null || userId == null || goalId == null) {
            return null;
        }
        return goalMapper.selectByOwner(tenantId, userId, goalId);
    }

    public List<AgentGoalEntity> list(Long tenantId, Long userId, String status, int limit) {
        List<AgentGoalEntity> rows = goalMapper.selectOwned(tenantId, userId, status, clamp(limit));
        return rows != null ? rows : Collections.<AgentGoalEntity>emptyList();
    }

    /** Work queue: active + due, oldest first. */
    public List<AgentGoalEntity> due(long now, int limit) {
        List<AgentGoalEntity> rows = goalMapper.selectDue(now, clamp(limit));
        return rows != null ? rows : Collections.<AgentGoalEntity>emptyList();
    }

    public List<AgentGoalEntity> byStatus(String status, int limit) {
        List<AgentGoalEntity> rows = goalMapper.selectByStatus(status, clamp(limit));
        return rows != null ? rows : Collections.<AgentGoalEntity>emptyList();
    }

    /** Claim one due goal. The conditional update is the only guard we need. */
    public boolean claimDue(String goalId, long now) {
        return goalMapper.claimDue(goalId, now) == 1;
    }

    public boolean claimEventDispatch(String goalId, long now) {
        return goalMapper.claimEventDispatch(goalId, now) == 1;
    }

    public boolean releaseEventDispatch(String goalId, String error, long now) {
        return goalMapper.releaseEventDispatch(goalId, error, now) == 1;
    }

    public boolean markRunning(String goalId, String runId, int attempt, long now) {
        return goalMapper.markRunning(goalId, runId, attempt, now) == 1;
    }

    public boolean releaseDispatch(String goalId, Long nextRunAt, int attempt,
                                   String error, long now) {
        return goalMapper.releaseDispatch(goalId, nextRunAt, attempt, error, now) == 1;
    }

    public boolean blockDispatch(String goalId, int attempt, String error, long now) {
        return goalMapper.blockDispatch(goalId, attempt, error, now) == 1;
    }

    public boolean releaseSettle(String goalId, long now) {
        return goalMapper.releaseSettle(goalId, now) == 1;
    }

    public boolean claimSettle(String goalId, long now) {
        return goalMapper.claimSettle(goalId, now) == 1;
    }

    public boolean settle(String goalId, String status, Long nextRunAt, int attempt,
                          String lastError, long now) {
        return goalMapper.settle(goalId, status, nextRunAt, attempt, lastError, now) == 1;
    }

    public boolean pause(Long tenantId, Long userId, String goalId, long now) {
        return goalMapper.setPaused(tenantId, userId, goalId, 1, now) == 1;
    }

    public boolean resume(Long tenantId, Long userId, String goalId, long now) {
        return goalMapper.setPaused(tenantId, userId, goalId, 0, now) == 1;
    }

    /** Move a blocked/failed goal back into the queue, resetting the attempt counter. */
    public boolean requeue(Long tenantId, Long userId, String goalId, long now) {
        return goalMapper.requeue(tenantId, userId, goalId, 0, now) == 1;
    }

    public boolean cancel(Long tenantId, Long userId, String goalId, long now) {
        return goalMapper.cancel(tenantId, userId, goalId, now) == 1;
    }

    public int countActive(Long tenantId, Long userId) {
        return goalMapper.countActiveByOwner(tenantId, userId);
    }

    /**
     * Reclaim claims left behind by a crash. A {@code dispatching} row whose run
     * was never created goes back to the queue; a {@code settling} row is
     * returned to {@code running} so the next sweep evaluates it again.
     */
    public void recoverStale(long cutoff, long now) {
        int dispatched = goalMapper.recoverStaleDispatch(cutoff, now);
        int settled = goalMapper.recoverStaleSettle(cutoff, now);
        if (dispatched > 0 || settled > 0) {
            log.warn("goal recovery: {} stale dispatch claim(s), {} stale settle claim(s)",
                    dispatched, settled);
        }
    }

    // ==================== goal runs ====================

    public void bindRun(String goalId, String runId, int attempt, long now) {
        AgentGoalRunEntity row = new AgentGoalRunEntity();
        row.setGoalId(goalId);
        row.setRunId(runId);
        row.setAttempt(attempt);
        row.setStatus(RUN_RUNNING);
        row.setPromptTokens(0L);
        row.setCompletionTokens(0L);
        row.setStartedAt(now);
        runMapper.insertRun(row);
    }

    public List<AgentGoalRunEntity> runs(String goalId, int limit) {
        List<AgentGoalRunEntity> rows = runMapper.selectByGoal(goalId, clamp(limit));
        return rows != null ? rows : Collections.<AgentGoalRunEntity>emptyList();
    }

    public AgentGoalRunEntity runByRunId(String runId) {
        return runMapper.selectByRunId(runId);
    }

    public void finishRun(String goalId, String runId, String status, String verdictJson,
                          String error, long promptTokens, long completionTokens, long now) {
        runMapper.finish(goalId, runId, status, verdictJson, error,
                promptTokens, completionTokens, now);
    }

    private static int clamp(int limit) {
        if (limit <= 0) {
            return 50;
        }
        return Math.min(limit, 200);
    }

    // ==================== event inbox ====================

    /** Active event subscriptions for one owner (source/type already filtered). */
    public List<AgentGoalEntity> eventGoals(Long tenantId, Long userId, String source,
                                            String type, int limit) {
        List<AgentGoalEntity> rows = goalMapper.selectEventGoals(tenantId, userId, source, type,
                clamp(limit));
        return rows != null ? rows : Collections.<AgentGoalEntity>emptyList();
    }

    /** Upsert one inbox row; 1 = new, 2 = coalesced, 0 = ignored (already running/terminal). */
    public int upsertEvent(AgentGoalEventEntity event) {
        return eventMapper.upsert(event);
    }

    public List<AgentGoalEventEntity> dueEvents(long now, int limit) {
        List<AgentGoalEventEntity> rows = eventMapper.selectDue(now, clamp(limit));
        return rows != null ? rows : Collections.<AgentGoalEventEntity>emptyList();
    }

    public boolean claimEvent(String eventId, long now) {
        return eventMapper.claim(eventId, now) == 1;
    }

    public boolean releaseEvent(String eventId, long nextAttemptAt, String error, long now) {
        return eventMapper.release(eventId, nextAttemptAt, error, now) == 1;
    }

    public boolean markEventRunning(String eventId, String runId, long now) {
        return eventMapper.markRunning(eventId, runId, now) == 1;
    }

    public boolean finishEvent(String eventId, String status, int attempt, long nextAttemptAt,
                               String runId, String error, long now) {
        return eventMapper.finish(eventId, status, attempt, nextAttemptAt, runId, error, now) == 1;
    }

    public AgentGoalEventEntity eventByRunId(String runId) {
        return eventMapper.selectByRunId(runId);
    }

    public AgentGoalEventEntity eventByEventId(String eventId) {
        return eventMapper.selectByEventId(eventId);
    }

    public List<AgentGoalEventEntity> events(String goalId, int limit) {
        List<AgentGoalEventEntity> rows = eventMapper.selectByGoal(goalId, clamp(limit));
        return rows != null ? rows : Collections.<AgentGoalEventEntity>emptyList();
    }

    public int countPendingEvents(String goalId) {
        return eventMapper.countPendingByGoal(goalId);
    }

    public int ignorePendingEvents(String goalId, long now) {
        return eventMapper.ignorePending(goalId, now);
    }
}

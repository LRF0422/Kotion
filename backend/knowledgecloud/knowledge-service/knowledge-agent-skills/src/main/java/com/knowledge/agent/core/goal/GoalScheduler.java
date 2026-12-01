package com.knowledge.agent.core.goal;

import com.knowledge.agent.core.config.AgentCoreProperties;
import com.knowledge.agent.core.entity.AgentGoalEntity;
import com.knowledge.agent.core.entity.AgentGoalEventEntity;
import com.knowledge.agent.core.entity.AgentRunEntity;
import com.knowledge.agent.core.mapper.AgentRunMapper;
import com.knowledge.agent.core.run.AgentRun;
import com.knowledge.agent.core.run.RunStatus;
import com.knowledge.agent.core.run.RunStore;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Component;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Goal clock, driven by a client instead of a server scheduler.
 *
 * <p>This is deliberately a <b>single bounded tick</b>, not a loop: the client
 * asks "do one round for my goals" and gets back the runs that were created.
 * Every transition is still a conditional UPDATE in {@link GoalStore}, so two
 * clients ticking at once cannot double-dispatch.
 *
 * <p>What remains server-side is only the state machine: claim → create the run
 * record → bind → settle from the run outcome. The run itself executes on the
 * client that claims it.
 */
@Slf4j
@Component
public class GoalScheduler {

    private static final long BUSY_DEFER_MS = 30_000L;
    private static final long EVENT_BUSY_DEFER_MS = 5_000L;

    private final GoalStore store;
    private final GoalService service;
    private final RunStore runStore;
    private final AgentRunMapper runMapper;
    private final AgentCoreProperties properties;

    public GoalScheduler(GoalStore store, GoalService service, RunStore runStore,
                         AgentRunMapper runMapper, AgentCoreProperties properties) {
        this.store = store;
        this.service = service;
        this.runStore = runStore;
        this.runMapper = runMapper;
        this.properties = properties != null ? properties : new AgentCoreProperties();
    }

    /** One client-triggered round for this owner. */
    public Map<String, Object> tick(Long tenantId, Long userId, long now) {
        Map<String, Object> result = new LinkedHashMap<String, Object>();
        List<String> started = new ArrayList<String>();
        int settled = 0;
        int dispatched = 0;
        if (!properties.getGoal().isEnabled()) {
            result.put("enabled", false);
            result.put("dispatched", 0);
            result.put("settled", 0);
            result.put("startedRuns", started);
            return result;
        }
        int batch = Math.max(1, Math.min(100, properties.getGoal().getBatchSize() * 4));
        try {
            store.recoverStale(now - properties.getGoal().getStaleClaimSeconds() * 1000L, now);
        } catch (Exception e) {
            log.warn("goal recovery failed: {}", e.toString());
        }
        settled += settleRunning(tenantId, userId, now, batch);
        dispatched += dispatchDue(tenantId, userId, now, batch, started);
        dispatched += dispatchEvents(tenantId, userId, now, batch, started);
        result.put("enabled", true);
        result.put("dispatched", dispatched);
        result.put("settled", settled);
        result.put("startedRuns", started);
        return result;
    }

    private int settleRunning(Long tenantId, Long userId, long now, int batch) {
        int settled = 0;
        List<AgentGoalEntity> goals = store.list(tenantId, userId, null, batch);
        for (AgentGoalEntity goal : goals) {
            if (goal == null || !GoalStore.STATUS_RUNNING.equals(goal.getStatus())) {
                continue;
            }
            AgentRun run = goal.getLastRunId() == null ? null : runStore.load(goal.getLastRunId());
            boolean terminal = run != null && run.statusEnum().isTerminal();
            boolean hungSuspended = run != null && run.statusEnum() == RunStatus.SUSPENDED
                    && now - run.getUpdateTime() > properties.getGoal().getSuspendTimeoutSeconds() * 1000L;
            if (run != null && !terminal && !hungSuspended) {
                continue;
            }
            if (!store.claimSettle(goal.getGoalId(), now)) {
                continue;
            }
            try {
                if (hungSuspended) {
                    service.blockSuspended(goal, run, now);
                } else {
                    service.settle(goal, now);
                }
                settled++;
            } catch (Exception e) {
                log.warn("goal {} settle failed: {}", goal.getGoalId(), e.toString());
            }
        }
        return settled;
    }

    private int dispatchDue(Long tenantId, Long userId, long now, int batch, List<String> started) {
        int dispatched = 0;
        List<AgentGoalEntity> goals = store.list(tenantId, userId, null, batch);
        for (AgentGoalEntity goal : goals) {
            if (goal == null || !GoalStore.STATUS_ACTIVE.equals(goal.getStatus())
                    || (goal.getPaused() != null && goal.getPaused() != 0)
                    || goal.getNextRunAt() == null || goal.getNextRunAt().longValue() > now
                    || GoalSchedule.EVENT.equals(goal.getScheduleKind())) {
                continue;
            }
            int attempt = goal.getAttempt() == null ? 0 : goal.getAttempt();
            if (!store.claimDue(goal.getGoalId(), now)) {
                continue;
            }
            if (goal.getDeadlineAt() != null && now >= goal.getDeadlineAt().longValue()) {
                store.blockDispatch(goal.getGoalId(), attempt, "已过截止时间，未执行", now);
                continue;
            }
            try {
                if (hasActiveConversationRun(goal)) {
                    store.releaseDispatch(goal.getGoalId(), now + BUSY_DEFER_MS, attempt,
                            "会话有进行中的 run，稍后重试", now);
                    continue;
                }
                service.dispatch(goal, now);
                AgentGoalEntity fresh = store.get(tenantId, userId, goal.getGoalId());
                if (fresh != null && fresh.getLastRunId() != null) {
                    started.add(fresh.getLastRunId());
                    dispatched++;
                }
            } catch (Exception e) {
                log.warn("goal {} dispatch failed: {}", goal.getGoalId(), e.toString());
                int nextAttempt = attempt + 1;
                int maxAttempts = goal.getMaxAttempts() == null ? 1 : goal.getMaxAttempts();
                if (nextAttempt >= maxAttempts) {
                    store.blockDispatch(goal.getGoalId(), nextAttempt, "派发失败：" + shortMessage(e), now);
                } else {
                    store.releaseDispatch(goal.getGoalId(), now + BUSY_DEFER_MS, nextAttempt,
                            "派发失败：" + shortMessage(e), now);
                }
            }
        }
        return dispatched;
    }

    private int dispatchEvents(Long tenantId, Long userId, long now, int batch, List<String> started) {
        int dispatched = 0;
        List<AgentGoalEventEntity> due = store.dueEvents(now, batch);
        for (AgentGoalEventEntity event : due) {
            if (event == null || !equals(event.getTenantId(), tenantId)
                    || !equals(event.getUserId(), userId)) {
                continue;
            }
            if (!store.claimEvent(event.getEventId(), now)) {
                continue;
            }
            int attempt = event.getAttempt() == null ? 1 : event.getAttempt();
            AgentGoalEntity goal = store.get(tenantId, userId, event.getGoalId());
            if (goal == null || GoalStore.STATUS_CANCELLED.equals(goal.getStatus())
                    || GoalStore.STATUS_DONE.equals(goal.getStatus())) {
                store.finishEvent(event.getEventId(), GoalStore.EVENT_IGNORED, attempt, now,
                        null, "目标不存在或已结束", now);
                continue;
            }
            if (goal.getPaused() != null && goal.getPaused() != 0) {
                store.releaseEvent(event.getEventId(), now + BUSY_DEFER_MS, "目标已暂停", now);
                continue;
            }
            if (!GoalStore.STATUS_ACTIVE.equals(goal.getStatus())) {
                store.releaseEvent(event.getEventId(), now + EVENT_BUSY_DEFER_MS,
                        "目标正在处理上一个事件", now);
                continue;
            }
            if (!store.claimEventDispatch(goal.getGoalId(), now)) {
                store.releaseEvent(event.getEventId(), now + EVENT_BUSY_DEFER_MS,
                        "目标状态已变化", now);
                continue;
            }
            try {
                if (hasActiveConversationRun(goal)) {
                    store.releaseEvent(event.getEventId(), now + BUSY_DEFER_MS,
                            "会话有进行中的 run，稍后重试", now);
                    store.releaseEventDispatch(goal.getGoalId(), "会话有进行中的 run", now);
                    continue;
                }
                service.dispatchEvent(goal, event, now);
                AgentGoalEntity fresh = store.get(tenantId, userId, goal.getGoalId());
                if (fresh != null && fresh.getLastRunId() != null) {
                    started.add(fresh.getLastRunId());
                    dispatched++;
                }
            } catch (Exception e) {
                log.warn("goal {} event {} dispatch failed: {}", goal.getGoalId(),
                        event.getEventId(), e.toString());
                int nextAttempt = attempt + 1;
                int maxAttempts = goal.getMaxAttempts() == null ? 1 : goal.getMaxAttempts();
                if (nextAttempt <= maxAttempts) {
                    store.finishEvent(event.getEventId(), GoalStore.EVENT_RETRY, nextAttempt,
                            now + BUSY_DEFER_MS, null, shortMessage(e), now);
                } else {
                    store.finishEvent(event.getEventId(), GoalStore.EVENT_FAILED, attempt,
                            now, null, shortMessage(e), now);
                }
                store.releaseEventDispatch(goal.getGoalId(), shortMessage(e), now);
            }
        }
        return dispatched;
    }

    private boolean hasActiveConversationRun(AgentGoalEntity goal) {
        List<AgentRunEntity> active = runMapper.selectActiveByConversation(
                goal.getConversationId(), goal.getUserId(), goal.getTenantId(), 1);
        return active != null && !active.isEmpty();
    }

    private static boolean equals(Object a, Object b) {
        return a == null ? b == null : a.equals(b);
    }

    private static String shortMessage(Throwable error) {
        String message = error.getMessage();
        if (message == null || message.trim().isEmpty()) {
            return error.getClass().getSimpleName();
        }
        return message.length() > 300 ? message.substring(0, 300) : message;
    }
}

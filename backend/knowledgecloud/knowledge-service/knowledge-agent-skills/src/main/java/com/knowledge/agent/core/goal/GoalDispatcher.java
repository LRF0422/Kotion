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
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.util.List;

/**
 * The goal clock. Every tick it does three bounded things:
 *
 * <ol>
 *   <li>reclaim claims left by a crash;</li>
 *   <li>settle goals whose run reached a terminal state (or hung suspended);</li>
 *   <li>dispatch due goals as new runs.</li>
 * </ol>
 *
 * <p>Multi-instance safe by construction: every transition is a conditional
 * UPDATE, so losing the race means "skip", never "run twice". The dispatcher
 * deliberately does not hold a global lock — a slow judge call must not stall
 * unrelated goals longer than one tick.
 */
@Slf4j
@Component
public class GoalDispatcher {

    /** Defer a due goal when the conversation already has a live run. */
    private static final long BUSY_DEFER_MS = 30_000L;

    /** A queued event waits for the goal's current run to settle. */
    private static final long EVENT_BUSY_DEFER_MS = 5_000L;

    private final GoalStore store;
    private final GoalService service;
    private final RunStore runStore;
    private final AgentRunMapper runMapper;
    private final AgentCoreProperties properties;

    public GoalDispatcher(GoalStore store, GoalService service, RunStore runStore,
                          AgentRunMapper runMapper, AgentCoreProperties properties) {
        this.store = store;
        this.service = service;
        this.runStore = runStore;
        this.runMapper = runMapper;
        this.properties = properties;
    }

    @Scheduled(fixedDelayString = "${agent.goal.sweep-ms:5000}")
    public void sweep() {
        if (!properties.getGoal().isEnabled()) {
            return;
        }
        long now = System.currentTimeMillis();
        int batch = Math.max(1, properties.getGoal().getBatchSize());
        try {
            store.recoverStale(now - properties.getGoal().getStaleClaimSeconds() * 1000L, now);
        } catch (Exception e) {
            log.warn("goal recovery failed: {}", e.toString());
        }
        try {
            settleRunning(now, batch);
        } catch (Exception e) {
            log.warn("goal settle sweep failed: {}", e.toString());
        }
        try {
            dispatchDue(now, batch);
        } catch (Exception e) {
            log.warn("goal dispatch sweep failed: {}", e.toString());
        }
        try {
            dispatchEvents(now, batch);
        } catch (Exception e) {
            log.warn("goal event sweep failed: {}", e.toString());
        }
    }

    private void settleRunning(long now, int batch) {
        List<AgentGoalEntity> running = store.byStatus(GoalStore.STATUS_RUNNING, batch);
        for (AgentGoalEntity goal : running) {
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
            if (hungSuspended) {
                service.blockSuspended(goal, run, now);
            } else {
                service.settle(goal, now);
            }
        }
    }

    private void dispatchDue(long now, int batch) {
        List<AgentGoalEntity> due = store.due(now, batch);
        for (AgentGoalEntity goal : due) {
            int attempt = goal.getAttempt() == null ? 0 : goal.getAttempt();
            if (!store.claimDue(goal.getGoalId(), now)) {
                continue;
            }
            if (goal.getDeadlineAt() != null && now >= goal.getDeadlineAt()) {
                store.blockDispatch(goal.getGoalId(), attempt, "已过截止时间，未执行", now);
                continue;
            }
            try {
                List<AgentRunEntity> active = runMapper.selectActiveByConversation(
                        goal.getConversationId(), goal.getUserId(), goal.getTenantId(), 1);
                if (active != null && !active.isEmpty()) {
                    // Never cancel the user's live chat just to start a goal.
                    store.releaseDispatch(goal.getGoalId(), now + BUSY_DEFER_MS, attempt,
                            "会话有进行中的 run，稍后重试", now);
                    continue;
                }
                service.dispatch(goal, now);
            } catch (Exception e) {
                log.warn("goal {} dispatch failed unexpectedly: {}", goal.getGoalId(), e.toString());
                int nextAttempt = attempt + 1;
                int maxAttempts = goal.getMaxAttempts() == null ? 1 : goal.getMaxAttempts();
                if (nextAttempt >= maxAttempts) {
                    store.blockDispatch(goal.getGoalId(), nextAttempt,
                            "派发失败：" + shortMessage(e), now);
                } else {
                    store.releaseDispatch(goal.getGoalId(), now + BUSY_DEFER_MS, nextAttempt,
                            "派发失败：" + shortMessage(e), now);
                }
            }
        }
    }

    /**
     * Event inbox sweep. One event runs at a time per goal: while the goal is
     * dispatching/running/settling, the event stays queued (5s re-check) instead
     * of spawning a second concurrent run.
     */
    private void dispatchEvents(long now, int batch) {
        List<AgentGoalEventEntity> due = store.dueEvents(now, batch);
        for (AgentGoalEventEntity event : due) {
            if (!store.claimEvent(event.getEventId(), now)) {
                continue;
            }
            int attempt = event.getAttempt() == null ? 1 : event.getAttempt();
            AgentGoalEntity goal = store.get(event.getTenantId(), event.getUserId(),
                    event.getGoalId());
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
                // The previous event's run is still in flight: queue behind it.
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
                List<AgentRunEntity> active = runMapper.selectActiveByConversation(
                        goal.getConversationId(), goal.getUserId(), goal.getTenantId(), 1);
                if (active != null && !active.isEmpty()) {
                    store.releaseEvent(event.getEventId(), now + BUSY_DEFER_MS,
                            "会话有进行中的 run，稍后重试", now);
                    store.releaseEventDispatch(goal.getGoalId(), "会话有进行中的 run", now);
                    continue;
                }
                service.dispatchEvent(goal, event, now);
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
    }

    private static String shortMessage(Throwable error) {
        String message = error.getMessage();
        if (message == null || message.trim().isEmpty()) {
            return error.getClass().getSimpleName();
        }
        return message.length() > 300 ? message.substring(0, 300) : message;
    }
}
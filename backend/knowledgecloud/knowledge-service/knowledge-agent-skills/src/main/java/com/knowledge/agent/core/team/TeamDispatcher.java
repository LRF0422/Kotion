package com.knowledge.agent.core.team;

import com.knowledge.agent.core.config.AgentCoreProperties;
import com.knowledge.agent.core.entity.AgentTeamEntity;
import com.knowledge.agent.core.entity.AgentTeamEventEntity;
import com.knowledge.agent.core.entity.AgentTeamMemberEntity;
import com.knowledge.agent.core.entity.AgentTeamRunEntity;
import com.knowledge.agent.core.run.AgentRun;
import com.knowledge.agent.core.run.RunStore;
import lombok.extern.slf4j.Slf4j;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.util.List;

/**
 * The resident team clock. It does not keep an LLM thread alive; it watches the
 * durable team and starts finite runs when there is work:
 *
 * <ol>
 *   <li>settle member runs whose AgentRun is terminal (publish outcomes);</li>
 *   <li>wake an idle coordinator with its pending events;</li>
 *   <li>wake idle members with events addressed to them.</li>
 * </ol>
 *
 * <p>One team is claimed (active → dispatching) per tick, so two application
 * instances cannot deliver the same event twice.
 */
@Slf4j
@Component
public class TeamDispatcher {

    private final TeamStore store;
    private final TeamService service;
    private final RunStore runStore;
    private final AgentCoreProperties properties;

    public TeamDispatcher(TeamStore store, TeamService service, RunStore runStore,
                          AgentCoreProperties properties) {
        this.store = store;
        this.service = service;
        this.runStore = runStore;
        this.properties = properties;
    }

    @Scheduled(fixedDelayString = "${agent.team.sweep-ms:3000}")
    public void sweep() {
        if (!properties.getTeam().isEnabled()) {
            return;
        }
        long now = System.currentTimeMillis();
        int batch = Math.max(1, properties.getTeam().getBatchSize());
        try {
            store.recoverStale(now - properties.getTeam().getStaleClaimSeconds() * 1000L, now);
        } catch (Exception e) {
            log.warn("team recovery failed: {}", e.toString());
        }
        try {
            settleRuns(now, batch);
        } catch (Exception e) {
            log.warn("team settle sweep failed: {}", e.toString());
        }
        try {
            dispatchTeams(now, batch);
        } catch (Exception e) {
            log.warn("team dispatch sweep failed: {}", e.toString());
        }
    }

    private void settleRuns(long now, int batch) {
        List<AgentTeamRunEntity> running = store.runningRuns(batch);
        for (AgentTeamRunEntity binding : running) {
            AgentRun run = runStore.load(binding.getRunId());
            if (run == null) {
                // A lost run is only "failed" once the binding is old enough;
                // otherwise it may still be starting on another instance.
                if (now - safe(binding.getCreateTime()) > 30_000L) {
                    store.finishRun(binding.getRunId(), TeamStore.RUN_FAILED,
                            "run 不存在", now);
                    store.finishEvents(binding.getRunId(), TeamStore.EVENT_FAILED,
                            "run 不存在", now);
                }
                continue;
            }
            if (run.statusEnum() == com.knowledge.agent.core.run.RunStatus.SUSPENDED
                    && now - run.getUpdateTime()
                    > properties.getTeam().getSuspendTimeoutSeconds() * 1000L) {
                // Budget/approval suspension has no human in an unattended team:
                // cancel, then settle the failed run so the bus moves on.
                service.cancelStalled(run.getRunId());
                run = runStore.load(run.getRunId());
                if (run != null && run.statusEnum().isTerminal()) {
                    service.onRunTerminal(binding, run);
                }
                continue;
            }
            if (run.statusEnum().isTerminal()) {
                service.onRunTerminal(binding, run);
            }
        }
    }

    private void dispatchTeams(long now, int batch) {
        for (AgentTeamEntity team : store.dispatchable(batch)) {
            if (!store.claimDispatch(team.getTeamId(), now)) {
                continue;
            }
            try {
                dispatchTeam(team, now);
            } catch (Exception e) {
                log.warn("team {} dispatch failed: {}", team.getTeamId(), e.toString());
            } finally {
                store.releaseDispatch(team.getTeamId(), now);
            }
        }
    }

    private void dispatchTeam(AgentTeamEntity team, long now) {
        AgentTeamEntity fresh = store.byId(team.getTeamId());
        if (fresh == null || (fresh.getPaused() != null && fresh.getPaused() != 0)) {
            return;
        }
        AgentTeamMemberEntity coordinator = store.member(fresh.getCoordinatorMemberId());
        if (coordinator == null) {
            coordinator = store.coordinator(fresh.getTeamId());
        }
        if (coordinator == null) {
            log.warn("team {} has no coordinator; skipping", fresh.getTeamId());
            return;
        }
        int maxEvents = Math.max(1, properties.getTeam().getMaxEventsPerRun());
        dispatchCoordinator(fresh, coordinator, now, maxEvents);
        for (AgentTeamMemberEntity member : store.members(fresh.getTeamId())) {
            if (coordinator.getMemberId().equals(member.getMemberId())
                    || !TeamStore.MEMBER_ACTIVE.equals(member.getStatus())) {
                continue;
            }
            dispatchMember(fresh, member, now, maxEvents);
        }
    }

    private void dispatchCoordinator(AgentTeamEntity team, AgentTeamMemberEntity coordinator,
                                     long now, int maxEvents) {
        if (store.countRunningForMember(team.getTeamId(), coordinator.getMemberId()) > 0) {
            return;
        }
        List<AgentTeamEventEntity> events = store.pendingForCoordinator(
                team.getTeamId(), coordinator.getMemberId(), now, maxEvents);
        if (events.isEmpty()) {
            return;
        }
        try {
            service.startWake(team, coordinator, events, null, 0);
            log.info("team {} coordinator woken with {} event(s)", team.getTeamId(), events.size());
        } catch (Exception e) {
            log.warn("team {} coordinator wake failed: {}", team.getTeamId(), e.toString());
            markDispatchFailure(events, e, now);
        }
    }

    private void dispatchMember(AgentTeamEntity team, AgentTeamMemberEntity member,
                                long now, int maxEvents) {
        if (store.countRunningForMember(team.getTeamId(), member.getMemberId()) > 0) {
            return;
        }
        List<AgentTeamEventEntity> events = store.pendingForMember(
                team.getTeamId(), member.getMemberId(), now, maxEvents);
        if (events.isEmpty()) {
            return;
        }
        try {
            service.startWake(team, member, events, null, 1);
            log.info("team {} member {} woken with {} event(s)", team.getTeamId(),
                    member.getName(), events.size());
        } catch (Exception e) {
            log.warn("team {} member {} wake failed: {}", team.getTeamId(), member.getName(),
                    e.toString());
            markDispatchFailure(events, e, now);
        }
    }

    /**
     * Delivery failed before a run existed. Retry with linear backoff; after
     * max attempts the event is failed (visible in the timeline) instead of
     * being retried forever.
     */
    private void markDispatchFailure(List<AgentTeamEventEntity> events, Exception error,
                                     long now) {
        int maxAttempts = Math.max(1, properties.getTeam().getMaxEventAttempts());
        long base = Math.max(1L, properties.getTeam().getEventRetryBackoffSeconds()) * 1000L;
        String message = shortMessage(error);
        for (AgentTeamEventEntity event : events) {
            int attempts = (event.getAttempts() == null ? 0 : event.getAttempts()) + 1;
            if (attempts >= maxAttempts) {
                store.failEvent(event.getEventId(), message, now);
            } else {
                store.markAttempt(event.getEventId(), attempts, now + base * attempts,
                        message, now);
            }
        }
    }

    private static long safe(Long value) {
        return value == null ? 0L : value;
    }

    private static String shortMessage(Throwable error) {
        String message = error.getMessage();
        if (message == null || message.trim().isEmpty()) {
            return error.getClass().getSimpleName();
        }
        return message.length() > 300 ? message.substring(0, 300) : message;
    }
}
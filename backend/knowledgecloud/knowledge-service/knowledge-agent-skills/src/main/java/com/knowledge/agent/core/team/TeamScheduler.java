package com.knowledge.agent.core.team;

import com.knowledge.agent.core.config.AgentCoreProperties;
import com.knowledge.agent.core.entity.AgentTeamEntity;
import com.knowledge.agent.core.entity.AgentTeamEventEntity;
import com.knowledge.agent.core.entity.AgentTeamMemberEntity;
import com.knowledge.agent.core.entity.AgentTeamRunEntity;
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
 * Team clock, driven by a client instead of a server scheduler.
 *
 * <p>One bounded tick for one owner: settle member runs that reached a terminal
 * state, then wake an idle coordinator/member with its pending bus events. The
 * claims are still conditional UPDATEs, so two clients ticking at once cannot
 * deliver the same event twice.
 */
@Slf4j
@Component
public class TeamScheduler {

    private final TeamStore store;
    private final TeamService service;
    private final RunStore runStore;
    private final AgentCoreProperties properties;

    public TeamScheduler(TeamStore store, TeamService service, RunStore runStore,
                         AgentCoreProperties properties) {
        this.store = store;
        this.service = service;
        this.runStore = runStore;
        this.properties = properties != null ? properties : new AgentCoreProperties();
    }

    public Map<String, Object> tick(Long tenantId, Long userId, long now) {
        Map<String, Object> result = new LinkedHashMap<String, Object>();
        List<String> started = new ArrayList<String>();
        int settled = 0;
        int woken = 0;
        if (!properties.getTeam().isEnabled()) {
            result.put("enabled", false);
            result.put("settled", 0);
            result.put("woken", 0);
            result.put("startedRuns", started);
            return result;
        }
        int batch = Math.max(1, properties.getTeam().getBatchSize());
        AgentTeamEntity team = store.get(tenantId, userId);
        if (team == null) {
            result.put("enabled", true);
            result.put("settled", 0);
            result.put("woken", 0);
            result.put("startedRuns", started);
            return result;
        }
        try {
            store.recoverStale(now - properties.getTeam().getStaleClaimSeconds() * 1000L, now);
        } catch (Exception e) {
            log.warn("team recovery failed: {}", e.toString());
        }
        settled += settleRuns(team, now, batch);
        if (store.claimDispatch(team.getTeamId(), now)) {
            try {
                woken += dispatchTeam(team, now, started);
            } catch (Exception e) {
                log.warn("team {} dispatch failed: {}", team.getTeamId(), e.toString());
            } finally {
                store.releaseDispatch(team.getTeamId(), now);
            }
        }
        result.put("enabled", true);
        result.put("settled", settled);
        result.put("woken", woken);
        result.put("startedRuns", started);
        return result;
    }

    private int settleRuns(AgentTeamEntity team, long now, int batch) {
        int settled = 0;
        List<AgentTeamRunEntity> running = store.runningRuns(batch);
        for (AgentTeamRunEntity binding : running) {
            if (binding == null || !team.getTeamId().equals(binding.getTeamId())) {
                continue;
            }
            AgentRun run = runStore.load(binding.getRunId());
            if (run == null) {
                if (now - safe(binding.getCreateTime()) > 30_000L) {
                    store.finishRun(binding.getRunId(), TeamStore.RUN_FAILED, "run 不存在", now);
                    store.finishEvents(binding.getRunId(), TeamStore.EVENT_FAILED, "run 不存在", now);
                }
                continue;
            }
            if (run.statusEnum() == RunStatus.SUSPENDED
                    && now - run.getUpdateTime()
                    > properties.getTeam().getSuspendTimeoutSeconds() * 1000L) {
                service.cancelStalled(run.getRunId());
                AgentRun after = runStore.load(run.getRunId());
                if (after != null && after.statusEnum().isTerminal()) {
                    service.onRunTerminal(binding, after);
                    settled++;
                }
                continue;
            }
            if (run.statusEnum().isTerminal()) {
                service.onRunTerminal(binding, run);
                settled++;
            }
        }
        return settled;
    }

    private int dispatchTeam(AgentTeamEntity team, long now, List<String> started) {
        AgentTeamEntity fresh = store.byId(team.getTeamId());
        if (fresh == null || (fresh.getPaused() != null && fresh.getPaused() != 0)) {
            return 0;
        }
        AgentTeamMemberEntity coordinator = store.member(fresh.getCoordinatorMemberId());
        if (coordinator == null) {
            coordinator = store.coordinator(fresh.getTeamId());
        }
        if (coordinator == null) {
            log.warn("team {} has no coordinator; skipping", fresh.getTeamId());
            return 0;
        }
        int woken = 0;
        int maxEvents = Math.max(1, properties.getTeam().getMaxEventsPerRun());
        woken += wakeCoordinator(fresh, coordinator, now, maxEvents, started);
        for (AgentTeamMemberEntity member : store.members(fresh.getTeamId())) {
            if (coordinator.getMemberId().equals(member.getMemberId())
                    || !TeamStore.MEMBER_ACTIVE.equals(member.getStatus())) {
                continue;
            }
            woken += wakeMember(fresh, member, now, maxEvents, started);
        }
        return woken;
    }

    private int wakeCoordinator(AgentTeamEntity team, AgentTeamMemberEntity coordinator,
                                long now, int maxEvents, List<String> started) {
        if (store.countRunningForMember(team.getTeamId(), coordinator.getMemberId()) > 0) {
            return 0;
        }
        List<AgentTeamEventEntity> events = store.pendingForCoordinator(
                team.getTeamId(), coordinator.getMemberId(), now, maxEvents);
        if (events.isEmpty()) {
            return 0;
        }
        try {
            started.add(service.startWake(team, coordinator, events, null, 0).getRunId());
            return 1;
        } catch (Exception e) {
            log.warn("team {} coordinator wake failed: {}", team.getTeamId(), e.toString());
            markDispatchFailure(events, e, now);
            return 0;
        }
    }

    private int wakeMember(AgentTeamEntity team, AgentTeamMemberEntity member,
                           long now, int maxEvents, List<String> started) {
        if (store.countRunningForMember(team.getTeamId(), member.getMemberId()) > 0) {
            return 0;
        }
        List<AgentTeamEventEntity> events = store.pendingForMember(
                team.getTeamId(), member.getMemberId(), now, maxEvents);
        if (events.isEmpty()) {
            return 0;
        }
        try {
            started.add(service.startWake(team, member, events, null, 1).getRunId());
            return 1;
        } catch (Exception e) {
            log.warn("team {} member {} wake failed: {}", team.getTeamId(), member.getName(), e.toString());
            markDispatchFailure(events, e, now);
            return 0;
        }
    }

    private void markDispatchFailure(List<AgentTeamEventEntity> events, Exception error, long now) {
        int maxAttempts = Math.max(1, properties.getTeam().getMaxEventAttempts());
        long base = Math.max(1L, properties.getTeam().getEventRetryBackoffSeconds()) * 1000L;
        String message = shortMessage(error);
        for (AgentTeamEventEntity event : events) {
            int attempts = (event.getAttempts() == null ? 0 : event.getAttempts()) + 1;
            if (attempts >= maxAttempts) {
                store.failEvent(event.getEventId(), message, now);
            } else {
                store.markAttempt(event.getEventId(), attempts, now + base * attempts, message, now);
            }
        }
    }

    private static long safe(Long value) {
        return value == null ? 0L : value.longValue();
    }

    private static String shortMessage(Throwable error) {
        String message = error.getMessage();
        if (message == null || message.trim().isEmpty()) {
            return error.getClass().getSimpleName();
        }
        return message.length() > 300 ? message.substring(0, 300) : message;
    }
}

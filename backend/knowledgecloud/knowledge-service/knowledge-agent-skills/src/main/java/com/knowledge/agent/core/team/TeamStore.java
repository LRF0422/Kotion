package com.knowledge.agent.core.team;

import com.knowledge.agent.core.entity.AgentTeamConnectorEntity;
import com.knowledge.agent.core.entity.AgentTeamEntity;
import com.knowledge.agent.core.entity.AgentTeamEventEntity;
import com.knowledge.agent.core.entity.AgentTeamMemberEntity;
import com.knowledge.agent.core.entity.AgentTeamRunEntity;
import com.knowledge.agent.core.mapper.AgentTeamConnectorMapper;
import com.knowledge.agent.core.mapper.AgentTeamEventMapper;
import com.knowledge.agent.core.mapper.AgentTeamMapper;
import com.knowledge.agent.core.mapper.AgentTeamMemberMapper;
import com.knowledge.agent.core.mapper.AgentTeamRunMapper;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Component;

import java.util.Collections;
import java.util.List;

/**
 * Durable team state: team/member identity, bus rows, run bindings.
 *
 * <p>Delivery transitions are conditional; the dispatcher claims a team
 * ({@code active → dispatching}) before touching its bus, so two instances do
 * not deliver the same event.
 */
@Slf4j
@Component
public class TeamStore {

    public static final String TEAM_ACTIVE = "active";
    public static final String TEAM_DISPATCHING = "dispatching";
    public static final String TEAM_ARCHIVED = "archived";

    public static final String MEMBER_ACTIVE = "active";

    public static final String EVENT_PENDING = "pending";
    public static final String EVENT_PROCESSING = "processing";
    public static final String EVENT_DONE = "done";
    public static final String EVENT_FAILED = "failed";
    public static final String EVENT_IGNORED = "ignored";

    public static final String RUN_RUNNING = "running";
    public static final String RUN_COMPLETED = "completed";
    public static final String RUN_FAILED = "failed";
    public static final String RUN_CANCELLED = "cancelled";

    private final AgentTeamMapper teamMapper;
    private final AgentTeamMemberMapper memberMapper;
    private final AgentTeamEventMapper eventMapper;
    private final AgentTeamRunMapper runMapper;
    private final AgentTeamConnectorMapper connectorMapper;

    public TeamStore(AgentTeamMapper teamMapper, AgentTeamMemberMapper memberMapper,
                     AgentTeamEventMapper eventMapper, AgentTeamRunMapper runMapper,
                     AgentTeamConnectorMapper connectorMapper) {
        this.teamMapper = teamMapper;
        this.memberMapper = memberMapper;
        this.eventMapper = eventMapper;
        this.runMapper = runMapper;
        this.connectorMapper = connectorMapper;
    }

    // ==================== team ====================

    public AgentTeamEntity get(Long tenantId, Long userId) {
        if (tenantId == null || userId == null) {
            return null;
        }
        return teamMapper.selectByOwner(tenantId, userId);
    }

    public AgentTeamEntity byId(String teamId) {
        return teamId == null ? null : teamMapper.selectByTeamId(teamId);
    }

    public void create(AgentTeamEntity team) {
        teamMapper.insertTeam(team);
    }

    public List<AgentTeamEntity> dispatchable(int limit) {
        List<AgentTeamEntity> rows = teamMapper.selectDispatchable(clamp(limit));
        return rows != null ? rows : Collections.<AgentTeamEntity>emptyList();
    }

    public boolean claimDispatch(String teamId, long now) {
        return teamMapper.claimDispatch(teamId, now) == 1;
    }

    public boolean releaseDispatch(String teamId, long now) {
        return teamMapper.releaseDispatch(teamId, now) == 1;
    }

    public void recoverStale(long cutoff, long now) {
        int recovered = teamMapper.recoverStale(cutoff, now);
        if (recovered > 0) {
            log.warn("team recovery: {} stale dispatch claim(s)", recovered);
        }
    }

    public boolean pause(Long tenantId, Long userId, String teamId, long now) {
        return teamMapper.setPaused(tenantId, userId, teamId, 1, now) == 1;
    }

    public boolean resume(Long tenantId, Long userId, String teamId, long now) {
        return teamMapper.setPaused(tenantId, userId, teamId, 0, now) == 1;
    }

    public boolean updateConversation(String teamId, String conversationId, long now) {
        return teamMapper.updateConversation(teamId, conversationId, now) == 1;
    }

    public boolean updateIngestToken(Long tenantId, Long userId, String teamId, String hash,
                                     long now) {
        return teamMapper.updateIngestToken(tenantId, userId, teamId, hash, now) == 1;
    }

    // ==================== members ====================

    public List<AgentTeamMemberEntity> members(String teamId) {
        List<AgentTeamMemberEntity> rows = memberMapper.selectByTeam(teamId);
        return rows != null ? rows : Collections.<AgentTeamMemberEntity>emptyList();
    }

    public AgentTeamMemberEntity member(String memberId) {
        return memberId == null ? null : memberMapper.selectByMemberId(memberId);
    }

    public AgentTeamMemberEntity memberByName(String teamId, String name) {
        if (name == null || name.trim().isEmpty()) {
            return null;
        }
        return memberMapper.selectByTeamAndName(teamId, name.trim());
    }

    /** The member that owns a chat session, or null for a non-member session. */
    public AgentTeamMemberEntity memberBySession(String teamId, String sessionId) {
        if (teamId == null || sessionId == null || sessionId.trim().isEmpty()) {
            return null;
        }
        return memberMapper.selectByTeamAndSession(teamId, sessionId.trim());
    }

    public AgentTeamMemberEntity coordinator(String teamId) {
        return memberMapper.selectCoordinator(teamId);
    }

    public void createMember(AgentTeamMemberEntity member) {
        memberMapper.insertMember(member);
    }

    /** Bind the session id the first time the member is materialized. */
    public boolean bindMemberSession(String teamId, String memberId, String sessionId, long now) {
        return memberMapper.bindSession(teamId, memberId, sessionId, now) == 1;
    }

    // ==================== bus ====================

    /** @return true when the event was new; false when deduped. */
    public boolean insertEvent(AgentTeamEventEntity event) {
        return eventMapper.insertIgnore(event) == 1;
    }

    public AgentTeamEventEntity eventByDedupe(String teamId, String dedupeKey) {
        return eventMapper.selectByDedupe(teamId, dedupeKey);
    }

    public List<AgentTeamEventEntity> timeline(String teamId, long sinceId, int limit) {
        List<AgentTeamEventEntity> rows = eventMapper.selectByTeam(teamId, sinceId, clamp(limit));
        return rows != null ? rows : Collections.<AgentTeamEventEntity>emptyList();
    }

    public List<AgentTeamEventEntity> pendingForCoordinator(String teamId, String coordinatorId,
                                                            long now, int limit) {
        List<AgentTeamEventEntity> rows = eventMapper.selectPendingForCoordinator(
                teamId, coordinatorId, now, clamp(limit));
        return rows != null ? rows : Collections.<AgentTeamEventEntity>emptyList();
    }

    public List<AgentTeamEventEntity> pendingForMember(String teamId, String memberId,
                                                       long now, int limit) {
        List<AgentTeamEventEntity> rows = eventMapper.selectPendingForMember(
                teamId, memberId, now, clamp(limit));
        return rows != null ? rows : Collections.<AgentTeamEventEntity>emptyList();
    }

    public List<AgentTeamEventEntity> inbox(String teamId, String memberId, long sinceId,
                                            int limit) {
        List<AgentTeamEventEntity> rows = eventMapper.selectInbox(teamId, memberId, sinceId,
                clamp(limit));
        return rows != null ? rows : Collections.<AgentTeamEventEntity>emptyList();
    }

    public int countPending(String teamId) {
        return eventMapper.countPending(teamId);
    }

    public boolean markProcessing(String eventId, String runId, long now) {
        return eventMapper.markProcessing(eventId, runId, now) == 1;
    }

    public void finishEvents(String runId, String status, String error, long now) {
        eventMapper.finishByRun(runId, status, error, now);
    }

    public void markAttempt(String eventId, int attempts, long nextAttemptAt, String error,
                            long now) {
        eventMapper.markAttempt(eventId, attempts, nextAttemptAt, error, now);
    }

    public void failEvent(String eventId, String error, long now) {
        eventMapper.fail(eventId, error, now);
    }

    // ==================== runs ====================

    public void bindRun(AgentTeamRunEntity run) {
        runMapper.insertRun(run);
    }

    public AgentTeamRunEntity runByRunId(String runId) {
        return runId == null ? null : runMapper.selectByRunId(runId);
    }

    public List<AgentTeamRunEntity> runningRuns(int limit) {
        List<AgentTeamRunEntity> rows = runMapper.selectRunning(clamp(limit));
        return rows != null ? rows : Collections.<AgentTeamRunEntity>emptyList();
    }

    public int countRunningForMember(String teamId, String memberId) {
        return runMapper.countRunningForMember(teamId, memberId);
    }

    public List<AgentTeamRunEntity> runs(String teamId, int limit) {
        List<AgentTeamRunEntity> rows = runMapper.selectByTeam(teamId, clamp(limit));
        return rows != null ? rows : Collections.<AgentTeamRunEntity>emptyList();
    }

    public void finishRun(String runId, String status, String summary, long now) {
        runMapper.finish(runId, status, summary, now);
    }

    public void markRunAnnounced(String runId, long now) {
        runMapper.markAnnounced(runId, now);
    }

    private static int clamp(int limit) {
        if (limit <= 0) {
            return 50;
        }
        return Math.min(limit, 500);
    }

    // ==================== connectors (plugin-provided) ====================

    public List<AgentTeamConnectorEntity> connectors(String teamId) {
        List<AgentTeamConnectorEntity> rows = connectorMapper.selectByTeam(teamId);
        return rows != null ? rows : Collections.<AgentTeamConnectorEntity>emptyList();
    }

    public AgentTeamConnectorEntity connector(String teamId, String connectorKey) {
        return connectorMapper.selectByKey(teamId, connectorKey);
    }

    public void upsertConnector(AgentTeamConnectorEntity connector) {
        connectorMapper.upsert(connector);
    }

    public boolean setConnectorEnabled(String teamId, String connectorKey, boolean enabled,
                                       long now) {
        return connectorMapper.setEnabled(teamId, connectorKey, enabled ? 1 : 0, now) == 1;
    }

    public void touchConnector(String teamId, String connectorKey, long now) {
        if (connectorKey != null && !connectorKey.trim().isEmpty()) {
            connectorMapper.touch(teamId, connectorKey.trim(), now);
        }
    }
}

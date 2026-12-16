package com.knowledge.agent.core.team;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.knowledge.agent.api.dto.ChatMessage;
import com.knowledge.agent.core.config.AgentCoreProperties;
import com.knowledge.agent.core.entity.AgentChatSessionEntity;
import com.knowledge.agent.core.entity.AgentTeamConnectorEntity;
import com.knowledge.agent.core.entity.AgentTeamEntity;
import com.knowledge.agent.core.entity.AgentTeamEventEntity;
import com.knowledge.agent.core.entity.AgentTeamMemberEntity;
import com.knowledge.agent.core.entity.AgentTeamRunEntity;
import com.knowledge.agent.core.run.AgentRun;
import com.knowledge.agent.core.run.RunStatus;
import com.knowledge.agent.core.run.RunStore;
import com.knowledge.agent.core.run.RunView;
import com.knowledge.agent.core.session.ChatSessionStore;
import com.knowledge.agent.core.supervisor.CreateRunCommand;
import com.knowledge.agent.core.supervisor.DefaultRunSupervisor;
import com.knowledge.agent.core.tool.ToolSpec;
import lombok.Data;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.function.LongSupplier;

/**
 * Resident team lifecycle: ensure one team per user, ingest events, create
 * coordinator/member runs, and publish terminal outcomes back to the bus.
 *
 * <p>The team is the durable "always on" part; runs are finite workers. A run
 * finds its team/member through {@code agent_team_run} by runId, so tools need
 * no extra fields on the run or checkpoint.
 */
@Slf4j
@Service
public class TeamService {

    /** agent_chat_session.session_kind for a member-owned conversation. */
    public static final String SESSION_KIND_TEAM_MEMBER = "team_member";
    /** agent_chat_session.session_kind for a delegated sub-agent conversation. */
    public static final String SESSION_KIND_SUBAGENT = "subagent";

    private final TeamStore store;
    private final ChatSessionStore sessions;
    /**
     * Lazy: TeamService is reachable from ToolGateway (team tools), and the
     * supervisor owns ToolGateway. Resolving the supervisor at construction
     * would create a bean cycle; resolving it when a run is actually started
     * does not.
     */
    private final ObjectProvider<DefaultRunSupervisor> supervisorProvider;
    private final RunStore runStore;
    private final AgentCoreProperties properties;
    private final ObjectMapper objectMapper;
    private final LongSupplier clock;

    @Autowired
    public TeamService(TeamStore store, ChatSessionStore sessions,
                       ObjectProvider<DefaultRunSupervisor> supervisorProvider, RunStore runStore,
                       AgentCoreProperties properties, ObjectMapper objectMapper) {
        this(store, sessions, supervisorProvider, runStore, properties, objectMapper,
                System::currentTimeMillis);
    }

    /** Test seam: deterministic clock. */
    TeamService(TeamStore store, ChatSessionStore sessions,
                ObjectProvider<DefaultRunSupervisor> supervisorProvider,
                RunStore runStore, AgentCoreProperties properties, ObjectMapper objectMapper,
                LongSupplier clock) {
        this.store = store;
        this.sessions = sessions;
        this.supervisorProvider = supervisorProvider;
        this.runStore = runStore;
        this.properties = properties;
        this.objectMapper = objectMapper;
        this.clock = clock;
    }

    @Data
    public static class Bootstrap {
        private AgentTeamEntity team;
        private boolean created;
        /** Raw ingest token — returned only when the team is first created. */
        private String ingestToken;

        public Bootstrap(AgentTeamEntity team, boolean created, String ingestToken) {
            this.team = team;
            this.created = created;
            this.ingestToken = ingestToken;
        }
    }

    @Data
    public static class IngestResult {
        private String eventId;
        private boolean queued;

        public IngestResult(String eventId, boolean queued) {
            this.eventId = eventId;
            this.queued = queued;
        }
    }

    @Data
    public static class EventInput {
        private String source;
        private String type;
        private String key;
        private String dedupeKey;
        private Object payload;
        /** Which plugin-provided connector produced this event (optional). */
        private String connectorKey;
    }

    // ==================== team ====================

    /** One resident team per user; first access creates it (and its token). */
    public Bootstrap ensureTeam(Long tenantId, Long userId, String requestedName) {
        return ensureTeam(tenantId, userId, requestedName, null);
    }

    /**
     * As above, but binds the team's output conversation to the caller's
     * conversation (a chat session). Every new chat is a conversation with the
     * main agent, so event follow-ups land in the same session.
     */
    public Bootstrap ensureTeam(Long tenantId, Long userId, String requestedName,
                                String conversationId) {
        requireIdentity(tenantId, userId);
        String requestedConversation = trim(conversationId);
        AgentTeamEntity existing = store.get(tenantId, userId);
        if (existing != null) {
            if (requestedConversation != null
                    && !requestedConversation.equals(existing.getConversationId())) {
                store.updateConversation(existing.getTeamId(), requestedConversation,
                        clock.getAsLong());
                existing.setConversationId(requestedConversation);
            }
            return new Bootstrap(existing, false, null);
        }
        long now = clock.getAsLong();
        String teamId = "t_" + UUID.randomUUID().toString().replace("-", "");
        String coordinatorId = "m_" + UUID.randomUUID().toString().replace("-", "");
        String targetConversation = requestedConversation != null
                ? requestedConversation : "team_" + teamId;
        String name = trim(requestedName);
        if (name == null) {
            name = "主 Agent";
        }
        if (requestedConversation == null) {
            createTeamConversation(targetConversation, tenantId, userId, name, now);
        }
        String rawToken = TeamTokens.newToken();
        AgentTeamEntity team = new AgentTeamEntity();
        team.setTeamId(teamId);
        team.setTenantId(tenantId);
        team.setUserId(userId);
        team.setName(name);
        team.setConversationId(targetConversation);
        team.setCoordinatorMemberId(coordinatorId);
        team.setStatus(TeamStore.TEAM_ACTIVE);
        team.setPaused(0);
        team.setIngestTokenHash(TeamTokens.hash(rawToken));
        team.setCreateTime(now);
        team.setUpdateTime(now);
        AgentTeamMemberEntity coordinator = new AgentTeamMemberEntity();
        coordinator.setMemberId(coordinatorId);
        coordinator.setTeamId(teamId);
        coordinator.setTenantId(tenantId);
        coordinator.setUserId(userId);
        coordinator.setRole("coordinator");
        coordinator.setName("主 Agent");
        coordinator.setInstructions(TeamPrompts.coordinatorInstructions(team,
                Collections.<AgentTeamMemberEntity>emptyList()));
        coordinator.setStatus(TeamStore.MEMBER_ACTIVE);
        coordinator.setCreateTime(now);
        coordinator.setUpdateTime(now);
        // Member first: a team row without its coordinator is unusable, while an
        // orphan member row (team insert lost a race) is harmless.
        store.createMember(coordinator);
        try {
            store.create(team);
        } catch (Exception e) {
            // Lost a race against another request: return the winner.
            AgentTeamEntity winner = store.get(tenantId, userId);
            if (winner != null) {
                return new Bootstrap(winner, false, null);
            }
            throw e;
        }
        log.info("team created {} owner={}/{} conversation={}", teamId, tenantId, userId,
                targetConversation);
        return new Bootstrap(team, true, rawToken);
    }

    public AgentTeamEntity requireOwned(Long tenantId, Long userId, String teamId) {
        requireIdentity(tenantId, userId);
        AgentTeamEntity team = store.byId(teamId);
        if (team == null || !tenantId.equals(team.getTenantId())
                || !userId.equals(team.getUserId())) {
            throw new TeamException("TEAM_NOT_FOUND", "团队不存在或无权限");
        }
        return team;
    }

    public TeamView view(AgentTeamEntity team) {
        List<AgentTeamMemberEntity> members = store.members(team.getTeamId());
        int running = 0;
        for (AgentTeamRunEntity run : store.runs(team.getTeamId(), 100)) {
            if (TeamStore.RUN_RUNNING.equals(run.getStatus())) {
                running++;
            }
        }
        return TeamView.of(team, members, store.countPending(team.getTeamId()), running);
    }

    public TeamView.Timeline timeline(AgentTeamEntity team, long sinceId, int limit) {
        List<AgentTeamMemberEntity> members = store.members(team.getTeamId());
        List<AgentTeamEventEntity> events = store.timeline(team.getTeamId(), sinceId, limit);
        List<AgentTeamRunEntity> runs = store.runs(team.getTeamId(), 50);
        return new TeamView.Timeline(view(team), members, events, runs);
    }

    public TeamView pause(Long tenantId, Long userId, String teamId) {
        AgentTeamEntity team = requireOwned(tenantId, userId, teamId);
        store.pause(tenantId, userId, teamId, clock.getAsLong());
        return view(store.byId(team.getTeamId()));
    }

    public TeamView resume(Long tenantId, Long userId, String teamId) {
        AgentTeamEntity team = requireOwned(tenantId, userId, teamId);
        store.resume(tenantId, userId, teamId, clock.getAsLong());
        return view(store.byId(team.getTeamId()));
    }

    /** Rotate the ingest token; the raw value is returned once. */
    public String rotateIngestToken(Long tenantId, Long userId, String teamId) {
        AgentTeamEntity team = requireOwned(tenantId, userId, teamId);
        String raw = TeamTokens.newToken();
        store.updateIngestToken(tenantId, userId, teamId, TeamTokens.hash(raw),
                clock.getAsLong());
        log.info("team {} ingest token rotated (owner {}/{})", teamId, tenantId, userId);
        return raw;
    }

    public boolean verifyIngestToken(AgentTeamEntity team, String rawToken) {
        return team != null && TeamTokens.verify(rawToken, team.getIngestTokenHash());
    }

    /** Webhook path: the team token is the only credential. */
    public AgentTeamEntity requireByIngestToken(String teamId, String rawToken) {
        AgentTeamEntity team = store.byId(teamId);
        if (team == null || !verifyIngestToken(team, rawToken)) {
            throw new TeamException("TEAM_UNAUTHORIZED", "团队 token 无效");
        }
        return team;
    }

    // ==================== members ====================

    public AgentTeamMemberEntity ensureMember(AgentTeamEntity team, String role, String name) {
        return ensureMember(team, role, name, null);
    }

    /**
     * As above, but the newly materialized member session is parented by
     * {@code parentSessionId} (the session of the run that spawned it). An
     * existing member session is re-parented only when a spawn supplies a
     * parent; bus wakes pass none and keep the existing hierarchy.
     */
    public AgentTeamMemberEntity ensureMember(AgentTeamEntity team, String role, String name,
                                              String parentSessionId) {
        String normalizedRole = TeamPrompts.normalizeRole(role);
        String resolvedName = trim(name);
        if (resolvedName == null) {
            resolvedName = normalizedRole;
        }
        AgentTeamMemberEntity existing = store.memberByName(team.getTeamId(), resolvedName);
        if (existing != null) {
            if (!TeamPrompts.isCoordinator(existing)) {
                ensureMemberSession(team, existing, parentSessionId);
                moveMemberSession(team, existing, parentSessionId);
            }
            return existing;
        }
        int maxMembers = properties.getTeam().getMaxMembers();
        if (maxMembers > 0 && store.members(team.getTeamId()).size() >= maxMembers) {
            throw new TeamException("TEAM_MEMBER_LIMIT", "团队成员数量已达上限");
        }
        long now = clock.getAsLong();
        AgentTeamMemberEntity member = new AgentTeamMemberEntity();
        member.setMemberId("m_" + UUID.randomUUID().toString().replace("-", ""));
        member.setTeamId(team.getTeamId());
        member.setTenantId(team.getTenantId());
        member.setUserId(team.getUserId());
        member.setRole(normalizedRole);
        member.setName(resolvedName);
        // The coordinator has no separate session: it speaks in the team's
        // output conversation. Other members own a dedicated session.
        if (!TeamPrompts.isCoordinator(member)) {
            member.setSessionId(memberSessionId(member));
        }
        member.setInstructions(TeamPrompts.memberInstructions(normalizedRole, resolvedName));
        member.setStatus(TeamStore.MEMBER_ACTIVE);
        member.setCreateTime(now);
        member.setUpdateTime(now);
        try {
            store.createMember(member);
            if (!TeamPrompts.isCoordinator(member)) {
                ensureMemberSession(team, member, parentSessionId);
            }
            return member;
        } catch (Exception e) {
            AgentTeamMemberEntity winner = store.memberByName(team.getTeamId(), resolvedName);
            if (winner != null) {
                if (!TeamPrompts.isCoordinator(winner)) {
                    ensureMemberSession(team, winner, parentSessionId);
                    moveMemberSession(team, winner, parentSessionId);
                }
                return winner;
            }
            throw e;
        }
    }

    /**
     * Ensure the member's conversation exists and carries its tree/identity
     * metadata. Returns the session id. Coordinator returns the team output
     * conversation because it has no member session of its own.
     */
    public String ensureMemberSession(AgentTeamEntity team, AgentTeamMemberEntity member,
                                      String parentSessionId) {
        if (team == null || member == null) {
            return team != null ? team.getConversationId() : null;
        }
        if (TeamPrompts.isCoordinator(member)) {
            return team.getConversationId();
        }
        long now = clock.getAsLong();
        String sessionId = trim(member.getSessionId());
        if (sessionId == null) {
            sessionId = memberSessionId(member);
            member.setSessionId(sessionId);
            try {
                store.bindMemberSession(team.getTeamId(), member.getMemberId(), sessionId, now);
            } catch (Exception e) {
                log.warn("team {} member {} session bind failed: {}", team.getTeamId(),
                        member.getName(), e.toString());
            }
        }
        String parent = trim(parentSessionId);
        if (parent == null) {
            parent = team.getConversationId();
        }
        AgentChatSessionEntity session = new AgentChatSessionEntity();
        session.setSessionId(sessionId);
        session.setTenantId(team.getTenantId());
        session.setUserId(team.getUserId());
        session.setTitle(member.getName());
        session.setParentSessionId(parent);
        session.setSessionKind(SESSION_KIND_TEAM_MEMBER);
        session.setAgentName(member.getName());
        session.setAgentRole(member.getRole());
        session.setTeamId(team.getTeamId());
        session.setTeamMemberId(member.getMemberId());
        session.setMessageCount(0);
        session.setCreateTime(now);
        session.setUpdateTime(now);
        try {
            sessions.upsertAgentMeta(session);
        } catch (Exception e) {
            log.warn("team {} member {} session {} could not be created: {}", team.getTeamId(),
                    member.getName(), sessionId, e.toString());
        }
        return sessionId;
    }

    /** Deterministic, globally unique session id for a team member. */
    static String memberSessionId(AgentTeamMemberEntity member) {
        return "team_member_" + member.getMemberId();
    }

    /**
     * A re-spawned member follows the session that spawned it again, so the
     * current chat's tree shows the teammates it is working with. Wakes (no
     * parent supplied) never move an existing session.
     */
    private void moveMemberSession(AgentTeamEntity team, AgentTeamMemberEntity member,
                                   String parentSessionId) {
        if (team == null || member == null || parentSessionId == null
                || parentSessionId.trim().isEmpty()) {
            return;
        }
        String sessionId = trim(member.getSessionId());
        if (sessionId == null) {
            return;
        }
        try {
            sessions.moveSession(team.getTenantId(), team.getUserId(), sessionId,
                    parentSessionId.trim());
        } catch (Exception e) {
            log.warn("team {} member {} session {} reparent failed: {}", team.getTeamId(),
                    member.getName(), sessionId, e.toString());
        }
    }

    /** Per-run role context for a team member session (never user-visible). */
    private String memberNote(AgentTeamEntity team, AgentTeamMemberEntity member) {
        StringBuilder note = new StringBuilder();
        note.append("团队 ").append(team.getTeamId())
                .append(" / 成员 ").append(member.getName())
                .append("（").append(member.getRole()).append("）");
        String roleBlock = TeamPrompts.isCoordinator(member)
                ? TeamPrompts.coordinatorInstructions(team, store.members(team.getTeamId()))
                : member.getInstructions();
        if (roleBlock != null && !roleBlock.trim().isEmpty()) {
            note.append("\n\n").append(roleBlock.trim());
        }
        return note.toString();
    }

    private static void appendContextNote(CreateRunCommand cmd, String note) {
        if (note == null || note.trim().isEmpty()) {
            return;
        }
        String existing = cmd.getContextNote();
        cmd.setContextNote(existing == null || existing.trim().isEmpty()
                ? note.trim() : existing.trim() + "\n\n" + note.trim());
    }

    private DefaultRunSupervisor supervisor() {
        return supervisorProvider.getObject();
    }

    /**
     * Prepare one root-chat run for the team. A run in a team member's own
     * session speaks as that member; every other conversation speaks as the
     * coordinator (and becomes the team's output conversation).
     */
    public AgentTeamEntity prepareRootRun(CreateRunCommand cmd) {
        if (!properties.getTeam().isEnabled() || cmd == null || cmd.isNoTools()
                || cmd.getTenantId() == null || cmd.getUserId() == null) {
            return null;
        }
        String conversationId = trim(cmd.getConversationId());
        if (conversationId == null) {
            return null;
        }
        // A delegated sub-agent session is its own read-only conversation; a
        // root run there is not a team coordinator chat.
        AgentChatSessionEntity currentSession =
                sessions.get(cmd.getTenantId(), cmd.getUserId(), conversationId);
        if (currentSession != null
                && SESSION_KIND_SUBAGENT.equals(currentSession.getSessionKind())) {
            return null;
        }
        // A team member's session is a first-class conversation: continuing it
        // from the chat UI must run as that member, not as the coordinator and
        // must not steal the team's output conversation.
        AgentTeamEntity existingTeam = store.get(cmd.getTenantId(), cmd.getUserId());
        if (existingTeam != null) {
            AgentTeamMemberEntity member = store.memberBySession(
                    existingTeam.getTeamId(), conversationId);
            if (member != null) {
                cmd.setTeamRun(true);
                ensureMemberSession(existingTeam, member, existingTeam.getConversationId());
                appendContextNote(cmd, memberNote(existingTeam, member));
                return existingTeam;
            }
        }
        Bootstrap bootstrap = ensureTeam(cmd.getTenantId(), cmd.getUserId(), null,
                conversationId);
        AgentTeamEntity team = bootstrap.getTeam();
        cmd.setTeamRun(true);
        StringBuilder note = new StringBuilder();
        note.append("你是常驻主 Agent（团队「").append(team.getName()).append("」）。");
        note.append("可用 team_spawn / team_publish / team_inbox 协调成员；");
        List<AgentTeamMemberEntity> members = store.members(team.getTeamId());
        if (members.size() <= 1) {
            note.append("需要子任务时用 team_spawn 创建成员。");
        } else {
            note.append("成员：");
            boolean first = true;
            for (AgentTeamMemberEntity member : members) {
                if (member.getMemberId().equals(team.getCoordinatorMemberId())) {
                    continue;
                }
                if (!first) {
                    note.append("、");
                }
                note.append(member.getName()).append("(").append(member.getRole()).append(")");
                first = false;
            }
            note.append("。成员结果会以团队事件回到你。");
        }
        appendContextNote(cmd, note.toString());
        return team;
    }

    /**
     * Bind a root run created for a chat turn to the member that owns its
     * session, or to the coordinator for every ordinary chat.
     */
    public void bindRootRun(AgentTeamEntity team, String runId) {
        bindRootRun(team, runId, null);
    }

    /**
     * As above, with the run's conversation supplied by the caller. Passing it
     * makes the member binding independent of a just-created run being visible
     * through {@link RunStore#load(String)} already.
     */
    public void bindRootRun(AgentTeamEntity team, String runId, String conversationId) {
        if (team == null || runId == null) {
            return;
        }
        long now = clock.getAsLong();
        AgentRun live = runStore.load(runId);
        String memberId = team.getCoordinatorMemberId();
        String sessionId = trim(conversationId) != null
                ? trim(conversationId)
                : (live != null ? live.getConversationId() : null);
        if (sessionId != null) {
            AgentTeamMemberEntity member = store.memberBySession(
                    team.getTeamId(), sessionId);
            if (member != null) {
                memberId = member.getMemberId();
            }
        }
        AgentTeamRunEntity binding = new AgentTeamRunEntity();
        binding.setTeamId(team.getTeamId());
        binding.setMemberId(memberId);
        binding.setRunId(runId);
        binding.setStatus(TeamStore.RUN_RUNNING);
        binding.setAnnounced(0);
        binding.setCreateTime(now);
        binding.setUpdateTime(now);
        try {
            store.bindRun(binding);
        } catch (Exception e) {
            log.warn("team {} chat run {} bind failed: {}", team.getTeamId(), runId,
                    e.toString());
            return;
        }
        if (live != null && live.statusEnum().isTerminal()) {
            onRunTerminal(binding, live);
        }
    }

    // ==================== ingestion ====================

    public IngestResult ingestExternal(AgentTeamEntity team, EventInput input) {
        String source = requireField(input.getSource(), "source", 64);
        String type = requireField(input.getType(), "type", 48);
        String connectorKey = trim(input.getConnectorKey());
        if (connectorKey != null) {
            AgentTeamConnectorEntity connector = store.connector(team.getTeamId(), connectorKey);
            if (connector == null) {
                throw new TeamException("TEAM_CONNECTOR_NOT_FOUND", "连接器不存在：" + connectorKey);
            }
            if (connector.getEnabled() != null && connector.getEnabled() == 0) {
                throw new TeamException("TEAM_CONNECTOR_DISABLED", "连接器已停用");
            }
        }
        IngestResult result = addEvent(team, "external:" + source, "coordinator", type,
                input.getPayload(), input.getKey(), input.getDedupeKey(), true);
        store.touchConnector(team.getTeamId(), connectorKey, clock.getAsLong());
        return result;
    }

    /** Tool path: a team run publishes to a teammate (or the coordinator). */
    public IngestResult publishAgent(String runId, String to, String type, Object payload,
                                     String key) {
        AgentTeamRunEntity binding = store.runByRunId(runId);
        if (binding == null) {
            throw new TeamException("TEAM_RUN_NOT_FOUND", "当前 run 不属于任何团队");
        }
        AgentTeamEntity team = store.byId(binding.getTeamId());
        if (team == null) {
            throw new TeamException("TEAM_NOT_FOUND", "团队不存在");
        }
        AgentTeamMemberEntity from = store.member(binding.getMemberId());
        if (from == null) {
            throw new TeamException("TEAM_MEMBER_NOT_FOUND", "成员不存在");
        }
        String target = resolveTarget(team, to);
        String eventType = trim(type);
        if (eventType == null) {
            eventType = "agent.note";
        }
        if (eventType.length() > 48) {
            throw new TeamException("TEAM_EVENT_INVALID", "事件 type 过长");
        }
        return addEvent(team, from.getMemberId(), target, eventType, payload, key, null, true);
    }

    public IngestResult publishFromTool(String runId, String to, String type, Object payload,
                                        String key) {
        return publishAgent(runId, to, type, payload, key);
    }

    // ==================== runs ====================

    /** Dispatcher wake-up: one batch of bus events for a member. */
    public RunView startWake(AgentTeamEntity team, AgentTeamMemberEntity member,
                             List<AgentTeamEventEntity> events, String parentRunId,
                             int parentDepth) {
        String prompt = TeamPrompts.wakePrompt(team, member, events);
        return startRun(team, member, prompt, parentRunId, parentDepth, events, null);
    }

    /** Tool path: spawn a member for a self-contained task. */
    public RunView startTask(AgentTeamEntity team, AgentTeamMemberEntity member, String task,
                             String parentRunId, int parentDepth, Integer maxSteps) {
        String prompt = "【主 Agent 委派的任务】\n\n" + task;
        return startRun(team, member, prompt, parentRunId, parentDepth,
                Collections.<AgentTeamEventEntity>emptyList(), maxSteps);
    }

    private RunView startRun(AgentTeamEntity team, AgentTeamMemberEntity member, String prompt,
                             String parentRunId, int parentDepth,
                             List<AgentTeamEventEntity> events, Integer maxStepsOverride) {
        String conversationId;
        if (TeamPrompts.isCoordinator(member)) {
            // The coordinator always speaks in the team's output conversation.
            conversationId = team.getConversationId();
        } else {
            String parentSessionId = null;
            if (parentRunId != null) {
                AgentRun parent = runStore.load(parentRunId);
                if (parent != null) {
                    parentSessionId = parent.getConversationId();
                }
            }
            conversationId = ensureMemberSession(team, member, parentSessionId);
        }
        CreateRunCommand cmd = new CreateRunCommand();
        cmd.setConversationId(conversationId);
        cmd.setUserId(team.getUserId());
        cmd.setTenantId(team.getTenantId());
        cmd.setMode("execute");
        cmd.setMaxSteps(maxStepsOverride != null ? maxStepsOverride
                : TeamPrompts.isCoordinator(member)
                ? properties.getTeam().getCoordinatorMaxSteps()
                : properties.getTeam().getMemberMaxSteps());
        cmd.setMessages(new ArrayList<>(Collections.singletonList(
                ChatMessage.builder().role("user").content(prompt).build())));
        cmd.setTools(new ArrayList<ToolSpec>());
        cmd.setSkillTools(new ArrayList<ToolSpec>());
        cmd.setSkillFragments(new ArrayList<String>());
        cmd.setContextNote(memberNote(team, member));
        cmd.setCancelActive(false);
        cmd.setTeamRun(true);

        // Every team run is a root run in its own session: the coordinator in
        // the team output conversation, a member in the member's session. That
        // is what lets the normal transcript projector persist it and lets the
        // user open/continue the member conversation. Lineage for the team bus
        // is stored in agent_team_run.parentRunId (below), not as a child run.
        RunView view = supervisor().create(cmd);

        long now = clock.getAsLong();
        AgentTeamRunEntity run = new AgentTeamRunEntity();
        run.setTeamId(team.getTeamId());
        run.setMemberId(member.getMemberId());
        run.setRunId(view.getRunId());
        run.setTriggerEventId(events != null && !events.isEmpty()
                ? events.get(0).getEventId() : null);
        run.setParentRunId(parentRunId);
        run.setStatus(TeamStore.RUN_RUNNING);
        run.setAnnounced(0);
        run.setCreateTime(now);
        run.setUpdateTime(now);
        try {
            store.bindRun(run);
        } catch (Exception e) {
            log.warn("team {} run {} bind failed: {}", team.getTeamId(), view.getRunId(),
                    e.toString());
            supervisor().cancel(view.getRunId());
            throw new TeamException("TEAM_RUN_BIND_FAILED", "绑定团队 run 失败");
        }
        if (events != null) {
            for (AgentTeamEventEntity event : events) {
                store.markProcessing(event.getEventId(), view.getRunId(), now);
            }
        }
        // A very fast run may already be terminal before the binding landed.
        AgentRun live = runStore.load(view.getRunId());
        if (live != null && live.statusEnum().isTerminal()) {
            onRunTerminal(run, live);
        }
        return view;
    }

    /** Publish a member's terminal outcome back to the coordinator. */
    public void onRunTerminal(AgentTeamRunEntity binding, AgentRun run) {
        if (binding == null || run == null) {
            return;
        }
        long now = clock.getAsLong();
        AgentTeamEntity team = store.byId(binding.getTeamId());
        if (team == null) {
            return;
        }
        RunStatus status = run.statusEnum();
        boolean completed = status == RunStatus.COMPLETED;
        String runStatus = completed ? TeamStore.RUN_COMPLETED
                : status == RunStatus.CANCELLED ? TeamStore.RUN_CANCELLED : TeamStore.RUN_FAILED;
        String summary = summarize(run);
        store.finishRun(run.getRunId(), runStatus, summary, now);
        store.finishEvents(run.getRunId(), completed ? TeamStore.EVENT_DONE : TeamStore.EVENT_FAILED,
                completed ? null : summary, now);

        if (team.getCoordinatorMemberId().equals(binding.getMemberId())) {
            return; // the coordinator's final answer lives in the conversation
        }
        if (binding.getAnnounced() != null && binding.getAnnounced() != 0) {
            return;
        }
        AgentTeamMemberEntity member = store.member(binding.getMemberId());
        if (member == null) {
            return;
        }
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("runId", run.getRunId());
        payload.put("memberId", member.getMemberId());
        payload.put("member", member.getName());
        payload.put("role", member.getRole());
        payload.put("status", runStatus);
        payload.put("summary", summary);
        if (!completed && run.getErrorMessage() != null) {
            payload.put("error", run.getErrorMessage());
        }
        String type = completed ? "agent.run.completed" : "agent.run.failed";
        addEvent(team, member.getMemberId(), "coordinator", type, payload,
                null, "run:" + run.getRunId() + ":terminal", false);
        store.markRunAnnounced(run.getRunId(), now);
        log.info("team {} member {} run {} -> {} (event published)",
                team.getTeamId(), member.getName(), run.getRunId(), runStatus);
    }

    /** A hung run is cancelled so its events can settle and the team can move on. */
    public void cancelStalled(String runId) {
        try {
            supervisor().cancel(runId);
        } catch (Exception e) {
            log.warn("team run {} cancel failed: {}", runId, e.toString());
        }
    }

    // ==================== connectors (plugin-provided) ====================

    @Data
    public static class ConnectorCommand {
        private String connectorKey;
        private String pluginKey;
        private String name;
        private Object config;
    }

    public List<TeamView.ConnectorView> connectors(AgentTeamEntity team) {
        return TeamView.ConnectorView.of(store.connectors(team.getTeamId()));
    }

    /** A plugin registers/updates its source config. Secrets stay with the plugin. */
    public TeamView.ConnectorView registerConnector(AgentTeamEntity team,
                                                    ConnectorCommand cmd) {
        if (cmd == null) {
            throw new TeamException("TEAM_CONNECTOR_INVALID", "连接器配置不能为空");
        }
        String key = requireField(cmd.getConnectorKey(), "connectorKey", 64);
        String pluginKey = requireField(cmd.getPluginKey(), "pluginKey", 128);
        String name = trim(cmd.getName());
        if (name == null) {
            name = key;
        }
        if (name.length() > 128) {
            name = name.substring(0, 128);
        }
        String configJson = toJson(cmd.getConfig());
        if (configJson != null
                && configJson.length() > properties.getTeam().getMaxEventPayloadChars()) {
            throw new TeamException("TEAM_CONNECTOR_INVALID", "连接器配置过大");
        }
        long now = clock.getAsLong();
        AgentTeamConnectorEntity connector = new AgentTeamConnectorEntity();
        connector.setConnectorKey(key);
        connector.setTeamId(team.getTeamId());
        connector.setTenantId(team.getTenantId());
        connector.setUserId(team.getUserId());
        connector.setPluginKey(pluginKey);
        connector.setName(name);
        connector.setEnabled(1);
        connector.setConfigJson(configJson);
        connector.setCreateTime(now);
        connector.setUpdateTime(now);
        store.upsertConnector(connector);
        AgentTeamConnectorEntity saved = store.connector(team.getTeamId(), key);
        return TeamView.ConnectorView.of(saved != null ? saved : connector);
    }

    public TeamView.ConnectorView setConnectorEnabled(AgentTeamEntity team, String connectorKey,
                                                      boolean enabled) {
        long now = clock.getAsLong();
        if (!store.setConnectorEnabled(team.getTeamId(), connectorKey, enabled, now)) {
            throw new TeamException("TEAM_CONNECTOR_NOT_FOUND", "连接器不存在");
        }
        AgentTeamConnectorEntity saved = store.connector(team.getTeamId(), connectorKey);
        if (saved == null) {
            throw new TeamException("TEAM_CONNECTOR_NOT_FOUND", "连接器不存在");
        }
        return TeamView.ConnectorView.of(saved);
    }

    // ==================== internals ====================

    private IngestResult addEvent(AgentTeamEntity team, String from, String to, String type,
                                  Object payload, String key, String explicitDedupe,
                                  boolean enforceBacklog) {
        long now = clock.getAsLong();
        String payloadJson = toJson(payload);
        if (payloadJson != null
                && payloadJson.length() > properties.getTeam().getMaxEventPayloadChars()) {
            throw new TeamException("TEAM_EVENT_INVALID", "事件 payload 过大");
        }
        int maxPending = properties.getTeam().getMaxPendingEvents();
        if (enforceBacklog && maxPending > 0 && store.countPending(team.getTeamId()) >= maxPending) {
            throw new TeamException("TEAM_EVENT_BACKLOG", "团队事件队列已满，稍后再试");
        }
        String eventId = "ev_" + UUID.randomUUID().toString().replace("-", "");
        String dedupeKey = explicitDedupe != null
                ? TeamTokens.hash("k:" + explicitDedupe)
                : (key != null && !key.trim().isEmpty()
                ? TeamTokens.hash(from + "|" + to + "|" + type + "|" + key.trim())
                : "id:" + eventId);
        AgentTeamEventEntity existing = store.eventByDedupe(team.getTeamId(), dedupeKey);
        if (existing != null) {
            return new IngestResult(existing.getEventId(), false);
        }
        AgentTeamEventEntity event = new AgentTeamEventEntity();
        event.setEventId(eventId);
        event.setTeamId(team.getTeamId());
        event.setTenantId(team.getTenantId());
        event.setUserId(team.getUserId());
        event.setFromMember(from);
        event.setToMember(to);
        event.setType(type);
        event.setEventKey(trim(key));
        event.setDedupeKey(dedupeKey);
        event.setPayloadJson(payloadJson);
        event.setStatus(TeamStore.EVENT_PENDING);
        event.setAttempts(0);
        event.setNextAttemptAt(0L);
        event.setCreatedAt(now);
        event.setUpdatedAt(now);
        boolean queued = store.insertEvent(event);
        return new IngestResult(eventId, queued);
    }

    private String resolveTarget(AgentTeamEntity team, String to) {
        String value = trim(to);
        if (value == null || "coordinator".equalsIgnoreCase(value)) {
            // Stable role address, not a member id: external events and every
            // agent can address the coordinator without knowing which row it is.
            return "coordinator";
        }
        if ("*".equals(value) || "broadcast".equalsIgnoreCase(value)
                || "all".equalsIgnoreCase(value)) {
            return "*";
        }
        AgentTeamMemberEntity member = store.member(value);
        if (member == null || !team.getTeamId().equals(member.getTeamId())) {
            member = store.memberByName(team.getTeamId(), value);
        }
        if (member == null) {
            throw new TeamException("TEAM_MEMBER_NOT_FOUND", "找不到成员：" + value);
        }
        return member.getMemberId();
    }

    private void createTeamConversation(String conversationId, Long tenantId, Long userId,
                                        String name, long now) {
        AgentChatSessionEntity session = new AgentChatSessionEntity();
        session.setSessionId(conversationId);
        session.setTenantId(tenantId);
        session.setUserId(userId);
        session.setTitle("Agent Team · " + name);
        session.setMessageCount(0);
        session.setCreateTime(now);
        session.setUpdateTime(now);
        try {
            sessions.upsertMeta(session);
        } catch (Exception e) {
            log.warn("team conversation {} could not be created: {}", conversationId,
                    e.toString());
        }
    }

    private String summarize(AgentRun run) {
        String summary = run.getAssistantText();
        if (summary == null || summary.trim().isEmpty()) {
            summary = run.getErrorMessage();
        }
        if (summary == null) {
            summary = run.getStatus();
        }
        String trimmed = summary.trim();
        return trimmed.length() <= 2000 ? trimmed : trimmed.substring(0, 2000) + "…";
    }

    private String toJson(Object payload) {
        if (payload == null) {
            return null;
        }
        if (payload instanceof String) {
            String text = ((String) payload).trim();
            return text.isEmpty() ? null : text;
        }
        try {
            return objectMapper.writeValueAsString(payload);
        } catch (Exception e) {
            throw new TeamException("TEAM_EVENT_INVALID", "事件 payload 无法序列化");
        }
    }

    private static String requireField(String value, String name, int max) {
        String trimmed = trim(value);
        if (trimmed == null) {
            throw new TeamException("TEAM_EVENT_INVALID", name + " 必填");
        }
        if (trimmed.length() > max) {
            throw new TeamException("TEAM_EVENT_INVALID", name + " 过长");
        }
        return trimmed;
    }

    private static String trim(String value) {
        return value == null || value.trim().isEmpty() ? null : value.trim();
    }

    private static void requireIdentity(Long tenantId, Long userId) {
        if (tenantId == null || userId == null) {
            throw new TeamException("TEAM_IDENTITY_REQUIRED", "缺少租户或用户身份");
        }
    }
}

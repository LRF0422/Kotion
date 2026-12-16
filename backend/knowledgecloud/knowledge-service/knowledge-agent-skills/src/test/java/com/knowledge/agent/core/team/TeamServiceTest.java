package com.knowledge.agent.core.team;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.knowledge.agent.core.config.AgentCoreProperties;
import com.knowledge.agent.core.entity.AgentTeamConnectorEntity;
import com.knowledge.agent.core.entity.AgentChatSessionEntity;
import com.knowledge.agent.core.entity.AgentTeamEntity;
import com.knowledge.agent.core.entity.AgentTeamEventEntity;
import com.knowledge.agent.core.entity.AgentTeamMemberEntity;
import com.knowledge.agent.core.entity.AgentTeamRunEntity;
import com.knowledge.agent.core.run.AgentRun;
import com.knowledge.agent.core.run.RunView;
import com.knowledge.agent.core.run.RunStatus;
import com.knowledge.agent.core.run.RunStore;
import com.knowledge.agent.core.session.ChatSessionStore;
import com.knowledge.agent.core.supervisor.CreateRunCommand;
import com.knowledge.agent.core.supervisor.DefaultRunSupervisor;
import org.junit.jupiter.api.BeforeEach;
import org.springframework.beans.factory.ObjectProvider;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

import java.util.Collections;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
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

/** Team lifecycle: bootstrap, ingestion/dedupe, agent publishing, terminal fan-out. */
class TeamServiceTest {

    private static final long TENANT = 1L;
    private static final long USER = 2L;
    private static final long NOW = 1_700_000_000_000L;
    private static final String TEAM = "t_1";
    private static final String COORDINATOR = "m_c";
    private static final String MEMBER = "m_r";
    private static final String RUN = "r_1";

    private final TeamStore store = mock(TeamStore.class);
    private final ChatSessionStore sessions = mock(ChatSessionStore.class);
    private final DefaultRunSupervisor supervisor = mock(DefaultRunSupervisor.class);
    private final ObjectProvider<DefaultRunSupervisor> supervisorProvider =
            mock(ObjectProvider.class);
    private final RunStore runStore = mock(RunStore.class);

    private AgentCoreProperties properties;
    private TeamService service;

    @BeforeEach
    void setUp() {
        properties = new AgentCoreProperties();
        properties.getTeam().setMaxPendingEvents(500);
        when(supervisorProvider.getObject()).thenReturn(supervisor);
        service = new TeamService(store, sessions, supervisorProvider, runStore, properties,
                new ObjectMapper(), () -> NOW);
    }

    @Test
    void ensureTeamCreatesCoordinatorConversationAndToken() {
        when(store.get(TENANT, USER)).thenReturn(null);

        TeamService.Bootstrap bootstrap = service.ensureTeam(TENANT, USER, "工作团队");

        assertTrue(bootstrap.isCreated());
        assertNotNull(bootstrap.getIngestToken());
        assertNotNull(bootstrap.getTeam().getTeamId());
        assertEquals("工作团队", bootstrap.getTeam().getName());
        assertTrue(bootstrap.getTeam().getConversationId().startsWith("team_t_"));
        assertNotNull(bootstrap.getTeam().getIngestTokenHash());

        ArgumentCaptor<AgentTeamEntity> team = ArgumentCaptor.forClass(AgentTeamEntity.class);
        verify(store).create(team.capture());
        assertEquals(team.getValue().getCoordinatorMemberId(),
                bootstrap.getTeam().getCoordinatorMemberId());

        ArgumentCaptor<AgentTeamMemberEntity> member =
                ArgumentCaptor.forClass(AgentTeamMemberEntity.class);
        verify(store).createMember(member.capture());
        assertEquals("coordinator", member.getValue().getRole());
        assertEquals("主 Agent", member.getValue().getName());
        verify(sessions).upsertMeta(any());
    }

    @Test
    void ensureTeamReturnsTheExistingTeamWithoutANewToken() {
        AgentTeamEntity existing = team();
        when(store.get(TENANT, USER)).thenReturn(existing);

        TeamService.Bootstrap bootstrap = service.ensureTeam(TENANT, USER, null);

        assertFalse(bootstrap.isCreated());
        assertEquals(null, bootstrap.getIngestToken());
        verify(store, never()).create(any(AgentTeamEntity.class));
    }

    @Test
    void externalEventIsQueuedToTheCoordinator() {
        AgentTeamEntity team = team();
        when(store.eventByDedupe(eq(TEAM), anyString())).thenReturn(null);
        when(store.countPending(TEAM)).thenReturn(0);
        when(store.insertEvent(any(AgentTeamEventEntity.class))).thenReturn(true);

        TeamService.EventInput input = new TeamService.EventInput();
        input.setSource("github");
        input.setType("inbound.git_issue");
        input.setKey("repo#1:opened");
        input.setPayload("{\"number\":1}");

        TeamService.IngestResult result = service.ingestExternal(team, input);

        assertTrue(result.isQueued());
        ArgumentCaptor<AgentTeamEventEntity> captor =
                ArgumentCaptor.forClass(AgentTeamEventEntity.class);
        verify(store).insertEvent(captor.capture());
        AgentTeamEventEntity event = captor.getValue();
        assertEquals("external:github", event.getFromMember());
        assertEquals("coordinator", event.getToMember());
        assertEquals("inbound.git_issue", event.getType());
        assertEquals(TeamStore.EVENT_PENDING, event.getStatus());
        assertNotNull(event.getPayloadJson());
    }

    @Test
    void duplicateEventIsNotQueuedTwice() {
        AgentTeamEntity team = team();
        AgentTeamEventEntity existing = new AgentTeamEventEntity();
        existing.setEventId("ev_existing");
        when(store.eventByDedupe(eq(TEAM), anyString())).thenReturn(existing);

        TeamService.EventInput input = new TeamService.EventInput();
        input.setSource("github");
        input.setType("inbound.git_issue");
        input.setKey("repo#1:opened");

        TeamService.IngestResult result = service.ingestExternal(team, input);

        assertFalse(result.isQueued());
        assertEquals("ev_existing", result.getEventId());
        verify(store, never()).insertEvent(any(AgentTeamEventEntity.class));
    }

    @Test
    void backlogRejectsIngestionInsteadOfDroppingSilently() {
        AgentTeamEntity team = team();
        when(store.eventByDedupe(eq(TEAM), anyString())).thenReturn(null);
        when(store.countPending(TEAM)).thenReturn(500);

        TeamService.EventInput input = new TeamService.EventInput();
        input.setSource("webhook");
        input.setType("inbound.webhook");

        TeamException error = assertThrows(TeamException.class,
                () -> service.ingestExternal(team, input));
        assertEquals("TEAM_EVENT_BACKLOG", error.getCode());
        verify(store, never()).insertEvent(any(AgentTeamEventEntity.class));
    }

    @Test
    void agentPublishesToTheCoordinatorByDefault() {
        when(store.runByRunId(RUN)).thenReturn(binding());
        when(store.byId(TEAM)).thenReturn(team());
        when(store.member(MEMBER)).thenReturn(member());
        when(store.eventByDedupe(eq(TEAM), anyString())).thenReturn(null);
        when(store.countPending(TEAM)).thenReturn(0);
        when(store.insertEvent(any(AgentTeamEventEntity.class))).thenReturn(true);

        TeamService.IngestResult result = service.publishAgent(RUN, "coordinator",
                "agent.result", "{\"answer\":42}", null);

        assertTrue(result.isQueued());
        ArgumentCaptor<AgentTeamEventEntity> captor =
                ArgumentCaptor.forClass(AgentTeamEventEntity.class);
        verify(store).insertEvent(captor.capture());
        assertEquals(MEMBER, captor.getValue().getFromMember());
        assertEquals("coordinator", captor.getValue().getToMember());
        assertEquals("agent.result", captor.getValue().getType());
    }

    @Test
    void publishingFromANonTeamRunFails() {
        when(store.runByRunId("r_other")).thenReturn(null);

        TeamException error = assertThrows(TeamException.class,
                () -> service.publishAgent("r_other", null, "agent.note", null, null));
        assertEquals("TEAM_RUN_NOT_FOUND", error.getCode());
    }

    @Test
    void memberCompletionPublishesAnEventForTheCoordinator() {
        AgentTeamEntity team = team();
        AgentTeamRunEntity binding = binding();
        AgentRun run = AgentRun.create(RUN, team.getConversationId(), USER, TENANT, "m",
                "execute", NOW);
        run.setStatus(RunStatus.COMPLETED.name());
        run.setAssistantText("找到 3 条来源");
        when(store.byId(TEAM)).thenReturn(team);
        when(store.member(MEMBER)).thenReturn(member());
        when(store.eventByDedupe(eq(TEAM), anyString())).thenReturn(null);
        when(store.insertEvent(any(AgentTeamEventEntity.class))).thenReturn(true);

        service.onRunTerminal(binding, run);

        verify(store).finishRun(eq(RUN), eq(TeamStore.RUN_COMPLETED), eq("找到 3 条来源"), eq(NOW));
        verify(store).finishEvents(eq(RUN), eq(TeamStore.EVENT_DONE), isNull(), eq(NOW));
        ArgumentCaptor<AgentTeamEventEntity> captor =
                ArgumentCaptor.forClass(AgentTeamEventEntity.class);
        verify(store).insertEvent(captor.capture());
        AgentTeamEventEntity event = captor.getValue();
        assertEquals(MEMBER, event.getFromMember());
        assertEquals("coordinator", event.getToMember());
        assertEquals("agent.run.completed", event.getType());
        assertTrue(event.getPayloadJson().contains("找到 3 条来源"));
        verify(store).markRunAnnounced(RUN, NOW);
    }

    @Test
    void coordinatorCompletionDoesNotPublishASelfEvent() {
        AgentTeamEntity team = team();
        AgentTeamRunEntity binding = binding();
        binding.setMemberId(COORDINATOR);
        AgentRun run = AgentRun.create(RUN, team.getConversationId(), USER, TENANT, "m",
                "execute", NOW);
        run.setStatus(RunStatus.COMPLETED.name());
        run.setAssistantText("done");
        when(store.byId(TEAM)).thenReturn(team);

        service.onRunTerminal(binding, run);

        verify(store, never()).insertEvent(any(AgentTeamEventEntity.class));
        verify(store).finishRun(eq(RUN), eq(TeamStore.RUN_COMPLETED), eq("done"), eq(NOW));
    }

    // ==================== chat as main agent ====================

    @Test
    void rootRunIsBoundToTheCoordinatorAndGetsTeamTools() {
        properties.getTeam().setEnabled(true);
        when(store.get(TENANT, USER)).thenReturn(team());
        when(store.members(TEAM)).thenReturn(Collections.singletonList(coordinator()));
        CreateRunCommand cmd = new CreateRunCommand();
        cmd.setConversationId("chat_1");
        cmd.setTenantId(TENANT);
        cmd.setUserId(USER);

        AgentTeamEntity prepared = service.prepareRootRun(cmd);

        assertEquals(TEAM, prepared.getTeamId());
        assertTrue(cmd.isTeamRun());
        assertTrue(cmd.getContextNote().contains("常驻主 Agent"));
    }

    @Test
    void chatRunBindingUsesTheCoordinatorMember() {
        AgentTeamEntity team = team();
        service.bindRootRun(team, RUN);

        ArgumentCaptor<AgentTeamRunEntity> captor =
                ArgumentCaptor.forClass(AgentTeamRunEntity.class);
        verify(store).bindRun(captor.capture());
        assertEquals(COORDINATOR, captor.getValue().getMemberId());
        assertEquals(TeamStore.RUN_RUNNING, captor.getValue().getStatus());
        verify(runStore).load(RUN);
    }

    @Test
    void teamMemberGetsItsOwnChildSession() {
        AgentTeamEntity team = team();
        when(store.members(TEAM)).thenReturn(Collections.emptyList());

        AgentTeamMemberEntity member = service.ensureMember(
                team, "researcher", "researcher", "chat_root");

        assertNotNull(member.getSessionId());
        assertEquals("team_member_" + member.getMemberId(), member.getSessionId());
        ArgumentCaptor<AgentTeamMemberEntity> saved =
                ArgumentCaptor.forClass(AgentTeamMemberEntity.class);
        verify(store).createMember(saved.capture());
        assertEquals(member.getSessionId(), saved.getValue().getSessionId());

        ArgumentCaptor<AgentChatSessionEntity> session =
                ArgumentCaptor.forClass(AgentChatSessionEntity.class);
        verify(sessions).upsertAgentMeta(session.capture());
        assertEquals(member.getSessionId(), session.getValue().getSessionId());
        assertEquals("chat_root", session.getValue().getParentSessionId());
        assertEquals(TeamService.SESSION_KIND_TEAM_MEMBER, session.getValue().getSessionKind());
        assertEquals(TEAM, session.getValue().getTeamId());
        assertEquals(member.getMemberId(), session.getValue().getTeamMemberId());
        assertEquals("researcher", session.getValue().getAgentName());
    }

    @Test
    void respawningAnExistingMemberMovesItsSessionUnderTheCurrentChat() {
        AgentTeamEntity team = team();
        AgentTeamMemberEntity member = member();
        member.setSessionId("team_member_m_r");
        when(store.memberByName(TEAM, "researcher")).thenReturn(member);

        service.ensureMember(team, "researcher", "researcher", "chat_new");

        verify(sessions).upsertAgentMeta(any());
        verify(sessions).moveSession(TENANT, USER, "team_member_m_r", "chat_new");
    }

    @Test
    void continuingAMemberConversationRunsAsThatMember() {
        properties.getTeam().setEnabled(true);
        AgentTeamEntity team = team();
        AgentTeamMemberEntity member = member();
        member.setSessionId("team_member_m_r");
        when(store.get(TENANT, USER)).thenReturn(team);
        when(store.memberBySession(TEAM, "team_member_m_r")).thenReturn(member);
        CreateRunCommand cmd = new CreateRunCommand();
        cmd.setConversationId("team_member_m_r");
        cmd.setTenantId(TENANT);
        cmd.setUserId(USER);

        AgentTeamEntity prepared = service.prepareRootRun(cmd);

        assertEquals(TEAM, prepared.getTeamId());
        assertTrue(cmd.isTeamRun());
        assertTrue(cmd.getContextNote().contains("researcher"));
        verify(store, never()).updateConversation(eq(TEAM), anyString(), anyLong());
        verify(sessions).upsertAgentMeta(any());
    }

    @Test
    void memberRunIsRootInTheMembersOwnSession() {
        properties.getTeam().setEnabled(true);
        AgentTeamEntity team = team();
        AgentTeamMemberEntity member = member();
        member.setSessionId("team_member_m_r");
        RunView created = new RunView();
        created.setRunId("r_child");
        when(supervisor.create(any(CreateRunCommand.class))).thenReturn(created);

        service.startTask(team, member, "查资料", RUN, 1, 8);

        ArgumentCaptor<CreateRunCommand> command =
                ArgumentCaptor.forClass(CreateRunCommand.class);
        verify(supervisor).create(command.capture());
        assertEquals("team_member_m_r", command.getValue().getConversationId());
        assertTrue(command.getValue().isTeamRun());
        assertTrue(command.getValue().getContextNote().contains("researcher"));
        verify(sessions).upsertAgentMeta(any());
        verify(store).bindRun(any(AgentTeamRunEntity.class));
    }

    // ==================== connectors (plugin-provided) ====================

    @Test
    void pluginRegistersANonSecretConnectorConfig() {
        AgentTeamEntity team = team();
        AgentTeamConnectorEntity saved = new AgentTeamConnectorEntity();
        saved.setConnectorKey("imap-work");
        saved.setPluginKey("plugin-email");
        saved.setName("工作邮箱");
        saved.setEnabled(1);
        saved.setConfigJson("{\"host\":\"imap.example.com\",\"user\":\"a@b.c\"}");
        when(store.connector(TEAM, "imap-work")).thenReturn(saved);

        TeamService.ConnectorCommand cmd = new TeamService.ConnectorCommand();
        cmd.setConnectorKey("imap-work");
        cmd.setPluginKey("plugin-email");
        cmd.setName("工作邮箱");
        cmd.setConfig("{\"host\":\"imap.example.com\",\"user\":\"a@b.c\"}");

        TeamView.ConnectorView view = service.registerConnector(team, cmd);

        assertEquals("imap-work", view.getConnectorKey());
        assertEquals("plugin-email", view.getPluginKey());
        assertTrue(view.isEnabled());
        ArgumentCaptor<AgentTeamConnectorEntity> captor =
                ArgumentCaptor.forClass(AgentTeamConnectorEntity.class);
        verify(store).upsertConnector(captor.capture());
        assertTrue(captor.getValue().getConfigJson().contains("imap.example.com"));
    }

    @Test
    void connectorCanBeDisabledWithoutTouchingItsConfig() {
        AgentTeamEntity team = team();
        AgentTeamConnectorEntity saved = new AgentTeamConnectorEntity();
        saved.setConnectorKey("imap-work");
        saved.setPluginKey("plugin-email");
        saved.setName("工作邮箱");
        saved.setEnabled(0);
        when(store.setConnectorEnabled(TEAM, "imap-work", false, NOW)).thenReturn(true);
        when(store.connector(TEAM, "imap-work")).thenReturn(saved);

        TeamView.ConnectorView view = service.setConnectorEnabled(team, "imap-work", false);

        assertFalse(view.isEnabled());
        verify(store).setConnectorEnabled(TEAM, "imap-work", false, NOW);
    }

    // ==================== fixtures ====================

    private AgentTeamEntity team() {
        AgentTeamEntity team = new AgentTeamEntity();
        team.setTeamId(TEAM);
        team.setTenantId(TENANT);
        team.setUserId(USER);
        team.setName("团队");
        team.setConversationId("team_t_1");
        team.setCoordinatorMemberId(COORDINATOR);
        team.setStatus(TeamStore.TEAM_ACTIVE);
        team.setPaused(0);
        team.setIngestTokenHash("hash");
        team.setCreateTime(NOW);
        team.setUpdateTime(NOW);
        return team;
    }

    private AgentTeamMemberEntity coordinator() {
        AgentTeamMemberEntity member = new AgentTeamMemberEntity();
        member.setMemberId(COORDINATOR);
        member.setTeamId(TEAM);
        member.setTenantId(TENANT);
        member.setUserId(USER);
        member.setRole("coordinator");
        member.setName("主 Agent");
        member.setStatus(TeamStore.MEMBER_ACTIVE);
        return member;
    }

    private AgentTeamMemberEntity member() {
        AgentTeamMemberEntity member = new AgentTeamMemberEntity();
        member.setMemberId(MEMBER);
        member.setTeamId(TEAM);
        member.setTenantId(TENANT);
        member.setUserId(USER);
        member.setRole("researcher");
        member.setName("researcher");
        member.setStatus(TeamStore.MEMBER_ACTIVE);
        return member;
    }

    private AgentTeamRunEntity binding() {
        AgentTeamRunEntity run = new AgentTeamRunEntity();
        run.setTeamId(TEAM);
        run.setMemberId(MEMBER);
        run.setRunId(RUN);
        run.setStatus(TeamStore.RUN_RUNNING);
        run.setAnnounced(0);
        run.setCreateTime(NOW);
        return run;
    }
}

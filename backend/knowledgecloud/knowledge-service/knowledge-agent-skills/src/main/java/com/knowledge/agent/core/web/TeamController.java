package com.knowledge.agent.core.web;

import com.knowledge.agent.core.entity.AgentTeamEntity;
import com.knowledge.agent.core.team.TeamException;
import com.knowledge.agent.core.team.TeamService;
import com.knowledge.agent.core.team.TeamView;
import com.knowledge.agent.core.web.dto.TeamDtos;
import com.knowledge.core.secure.utils.SecurityContextUtil;
import com.knowledge.core.tool.api.R;
import io.swagger.annotations.Api;
import io.swagger.annotations.ApiOperation;
import lombok.extern.slf4j.Slf4j;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/**
 * Resident agent team API: one team per user, its event bus, and the ingestion
 * endpoint third-party connector plugins post normalized events to.
 *
 * <p>User endpoints use the JWT identity; ingestion accepts the team token in
 * {@code X-Team-Token}. The host stores connector configuration only — it does
 * not implement email/GitHub/IMAP sources (see {@code docs/AGENT_TEAM.md}).
 */
@Api("Agent team")
@Slf4j
@RestController
@RequestMapping("/api/agent/v1/teams")
public class TeamController {

    private final TeamService teamService;

    public TeamController(TeamService teamService) {
        this.teamService = teamService;
    }

    @ApiOperation("Get (or create) my resident team")
    @GetMapping
    public R<TeamDtos.TeamBootstrap> myTeam(
            @RequestParam(required = false) String name) {
        try {
            TeamService.Bootstrap bootstrap = teamService.ensureTeam(
                    tenantId(), userId(), name);
            return R.data(new TeamDtos.TeamBootstrap(
                    teamService.view(bootstrap.getTeam()),
                    bootstrap.isCreated(),
                    bootstrap.getIngestToken()));
        } catch (TeamException e) {
            return fail(e);
        }
    }

    @ApiOperation("Team detail")
    @GetMapping("/{teamId}")
    public R<TeamView> get(@PathVariable String teamId) {
        try {
            AgentTeamEntity team = teamService.requireOwned(tenantId(), userId(), teamId);
            return R.data(teamService.view(team));
        } catch (TeamException e) {
            return fail(e);
        }
    }

    @ApiOperation("Team timeline: events, members, runs")
    @GetMapping("/{teamId}/timeline")
    public R<TeamView.Timeline> timeline(@PathVariable String teamId,
                                         @RequestParam(defaultValue = "0") long sinceId,
                                         @RequestParam(defaultValue = "100") int limit) {
        try {
            AgentTeamEntity team = teamService.requireOwned(tenantId(), userId(), teamId);
            return R.data(teamService.timeline(team, sinceId, limit));
        } catch (TeamException e) {
            return fail(e);
        }
    }

    @ApiOperation("Pause the team (events keep queuing, nothing dispatches)")
    @PostMapping("/{teamId}/pause")
    public R<TeamView> pause(@PathVariable String teamId) {
        try {
            return R.data(teamService.pause(tenantId(), userId(), teamId));
        } catch (TeamException e) {
            return fail(e);
        }
    }

    @ApiOperation("Resume the team")
    @PostMapping("/{teamId}/resume")
    public R<TeamView> resume(@PathVariable String teamId) {
        try {
            return R.data(teamService.resume(tenantId(), userId(), teamId));
        } catch (TeamException e) {
            return fail(e);
        }
    }

    @ApiOperation("Rotate the team ingest token (returns the raw token once)")
    @PostMapping("/{teamId}/token/rotate")
    public R<TeamDtos.TokenView> rotateToken(@PathVariable String teamId) {
        try {
            return R.data(new TeamDtos.TokenView(
                    teamService.rotateIngestToken(tenantId(), userId(), teamId)));
        } catch (TeamException e) {
            return fail(e);
        }
    }

    @ApiOperation("Ingest an event (JWT or X-Team-Token)")
    @PostMapping("/{teamId}/events")
    public R<TeamDtos.IngestView> ingest(
            @PathVariable String teamId,
            @RequestHeader(value = "X-Team-Token", required = false) String teamToken,
            @RequestBody TeamDtos.EventRequest request) {
        try {
            AgentTeamEntity team = authenticate(teamId, teamToken);
            TeamService.EventInput input = new TeamService.EventInput();
            input.setSource(request.getSource());
            input.setType(request.getType());
            input.setKey(request.getKey());
            input.setPayload(request.getPayload());
            input.setDedupeKey(request.getDedupeKey());
            input.setConnectorKey(request.getConnectorKey());
            TeamService.IngestResult result = teamService.ingestExternal(team, input);
            return R.data(new TeamDtos.IngestView(result.getEventId(), result.isQueued()));
        } catch (TeamException e) {
            return fail(e);
        } catch (Exception e) {
            log.error("team event ingest failed", e);
            return R.fail("接收事件失败：" + e.getMessage());
        }
    }

    @ApiOperation("List plugin-provided event source configs")
    @GetMapping("/{teamId}/connectors")
    public R<java.util.List<TeamView.ConnectorView>> connectors(@PathVariable String teamId) {
        try {
            AgentTeamEntity team = teamService.requireOwned(tenantId(), userId(), teamId);
            return R.data(teamService.connectors(team));
        } catch (TeamException e) {
            return fail(e);
        }
    }

    @ApiOperation("Register/update a plugin-provided event source (plugin calls this)")
    @PostMapping("/{teamId}/connectors")
    public R<TeamView.ConnectorView> registerConnector(
            @PathVariable String teamId,
            @RequestBody TeamDtos.ConnectorRequest request) {
        try {
            AgentTeamEntity team = teamService.requireOwned(tenantId(), userId(), teamId);
            TeamService.ConnectorCommand cmd = new TeamService.ConnectorCommand();
            cmd.setConnectorKey(request.getConnectorKey());
            cmd.setPluginKey(request.getPluginKey());
            cmd.setName(request.getName());
            cmd.setConfig(request.getConfig());
            return R.data(teamService.registerConnector(team, cmd));
        } catch (TeamException e) {
            return fail(e);
        }
    }

    @ApiOperation("Enable or disable a plugin-provided event source")
    @PostMapping("/{teamId}/connectors/{connectorKey}/{action}")
    public R<TeamView.ConnectorView> setConnector(
            @PathVariable String teamId,
            @PathVariable String connectorKey,
            @PathVariable String action) {
        try {
            if (!"enable".equals(action) && !"disable".equals(action)) {
                throw new TeamException("TEAM_CONNECTOR_INVALID", "action 只能是 enable/disable");
            }
            AgentTeamEntity team = teamService.requireOwned(tenantId(), userId(), teamId);
            return R.data(teamService.setConnectorEnabled(team, connectorKey,
                    "enable".equals(action)));
        } catch (TeamException e) {
            return fail(e);
        }
    }

    // ==================== internals ====================

    /** JWT owner or a valid team ingest token. */
    private AgentTeamEntity authenticate(String teamId, String teamToken) {
        if (teamToken != null && !teamToken.trim().isEmpty()) {
            return teamService.requireByIngestToken(teamId, teamToken);
        }
        return teamService.requireOwned(tenantId(), userId(), teamId);
    }

    private R fail(TeamException e) {
        int code = "TEAM_NOT_FOUND".equals(e.getCode()) ? 404
                : "TEAM_CONNECTOR_NOT_FOUND".equals(e.getCode()) ? 404
                : "TEAM_UNAUTHORIZED".equals(e.getCode()) ? 401
                : "TEAM_EVENT_BACKLOG".equals(e.getCode()) ? 429
                : 400;
        return R.fail(code, e.getMessage());
    }

    private Long userId() {
        return SecurityContextUtil.getUserId();
    }

    private Long tenantId() {
        try {
            String tenantId = SecurityContextUtil.getTenantId();
            return (tenantId == null || tenantId.trim().isEmpty()) ? null : Long.parseLong(tenantId.trim());
        } catch (Exception e) {
            return null;
        }
    }
}
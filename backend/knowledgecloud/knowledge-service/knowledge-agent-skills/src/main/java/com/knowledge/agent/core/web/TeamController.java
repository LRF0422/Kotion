package com.knowledge.agent.core.web;

import com.knowledge.agent.core.entity.AgentTeamEntity;
import com.knowledge.agent.core.entity.AgentTeamEventEntity;
import com.knowledge.agent.core.entity.AgentTeamMemberEntity;
import com.knowledge.agent.core.entity.AgentTeamRunEntity;
import com.knowledge.agent.core.run.AgentRun;
import com.knowledge.agent.core.run.RunStore;
import com.knowledge.agent.core.team.TeamStore;
import com.knowledge.agent.core.team.TeamException;
import com.knowledge.agent.core.team.TeamScheduler;
import com.knowledge.agent.core.team.TeamService;
import com.knowledge.agent.core.team.TeamView;
import com.knowledge.agent.core.web.dto.TeamDtos;
import com.knowledge.core.secure.utils.SecurityContextUtil;
import com.knowledge.core.tool.api.R;
import io.swagger.annotations.Api;
import io.swagger.annotations.ApiOperation;
import lombok.extern.slf4j.Slf4j;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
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
    private final TeamScheduler scheduler;
    private final TeamStore store;
    private final RunStore runStore;

    public TeamController(TeamService teamService, TeamScheduler scheduler,
                          TeamStore store, RunStore runStore) {
        this.teamService = teamService;
        this.scheduler = scheduler;
        this.store = store;
        this.runStore = runStore;
    }

    /**
     * The three team tools, executed statelessly for the run that owns them.
     *
     * <p>The body is {@code {runId, tool, args}}. The run id is the authority:
     * the team and member are resolved from the durable binding, so a tool call
     * cannot address another team or another user's member.
     */
    @ApiOperation("Execute a team tool for a run (team_spawn / team_publish / team_inbox)")
    @PostMapping("/tools")
    public R<Map<String, Object>> tool(@RequestBody Map<String, Object> body) {
        try {
            String runId = text(body.get("runId"));
            String tool = text(body.get("tool"));
            if (runId == null || tool == null) {
                return R.fail("TEAM_TOOL_INVALID: runId and tool are required");
            }
            AgentRun run = runStore.load(runId);
            if (run == null) {
                return R.fail("TEAM_RUN_NOT_FOUND: 当前 run 不存在");
            }
            if (!userId().equals(run.getUserId()) || !tenantId().equals(run.getTenantId())) {
                return R.fail("TEAM_RUN_NOT_FOUND: 当前 run 不属于你");
            }
            AgentTeamRunEntity binding = store.runByRunId(runId);
            if (binding == null) {
                return R.fail("TEAM_RUN_NOT_FOUND: 当前 run 不属于任何团队");
            }
            AgentTeamEntity team = store.byId(binding.getTeamId());
            if (team == null) {
                return R.fail("TEAM_NOT_FOUND: 团队不存在");
            }
            AgentTeamMemberEntity from = store.member(binding.getMemberId());
            if (from == null) {
                return R.fail("TEAM_MEMBER_NOT_FOUND: 成员不存在");
            }
            @SuppressWarnings("unchecked")
            Map<String, Object> args = body.get("args") instanceof Map
                    ? (Map<String, Object>) body.get("args") : new LinkedHashMap<String, Object>();

            if ("team_spawn".equals(tool)) {
                String task = text(args.get("task"));
                if (task == null) {
                    return R.fail("TEAM_TASK_REQUIRED: team_spawn 需要 task");
                }
                String role = text(args.get("role"));
                if (role == null) role = "custom";
                String name = text(args.get("name"));
                if (name == null) name = "member-" + System.currentTimeMillis();
                Integer maxSteps = intArg(args.get("maxSteps"));
                // The member's session is parented by the session of the run
                // that spawned it, so the session tree mirrors the delegation
                // hierarchy (coordinator -> member -> nested member).
                AgentTeamMemberEntity member = teamService.ensureMember(
                        team, role, name, run.getConversationId());
                com.knowledge.agent.core.run.RunView view = teamService.startTask(
                        team, member, task, runId, 1, maxSteps);
                Map<String, Object> data = new LinkedHashMap<String, Object>();
                data.put("subRunId", view.getRunId());
                data.put("memberId", member.getMemberId());
                data.put("memberName", member.getName());
                data.put("role", member.getRole());
                return R.data(data);
            }
            if ("team_publish".equals(tool)) {
                String to = text(args.get("to"));
                if (to == null) to = "coordinator";
                String type = text(args.get("type"));
                String key = text(args.get("key"));
                TeamService.IngestResult result = teamService.publishFromTool(
                        runId, to, type, args.get("payload"), key);
                Map<String, Object> data = new LinkedHashMap<String, Object>();
                data.put("eventId", result.getEventId());
                data.put("queued", result.isQueued());
                return R.data(data);
            }
            if ("team_inbox".equals(tool)) {
                long sinceId = longArg(args.get("sinceId"), 0L);
                int limit = (int) Math.max(1, Math.min(50, longArg(args.get("limit"), 20L)));
                List<AgentTeamEventEntity> rows = store.inbox(
                        team.getTeamId(), from.getMemberId(), sinceId, limit);
                List<Map<String, Object>> events = new ArrayList<Map<String, Object>>();
                for (AgentTeamEventEntity event : rows) {
                    Map<String, Object> item = new LinkedHashMap<String, Object>();
                    item.put("eventId", event.getEventId());
                    item.put("id", event.getId());
                    item.put("fromMember", event.getFromMember());
                    item.put("toMember", event.getToMember());
                    item.put("type", event.getType());
                    item.put("payloadJson", event.getPayloadJson());
                    item.put("status", event.getStatus());
                    item.put("createdAt", event.getCreatedAt());
                    events.add(item);
                }
                Map<String, Object> data = new LinkedHashMap<String, Object>();
                data.put("events", events);
                data.put("count", events.size());
                return R.data(data);
            }
            return R.fail("TEAM_TOOL_UNKNOWN: " + tool);
        } catch (Exception e) {
            log.warn("team tool failed: {}", e.toString());
            return R.fail("TEAM_TOOL_FAILED: " + e.getMessage());
        }
    }

    private static String text(Object value) {
        if (value == null) return null;
        String text = String.valueOf(value).trim();
        return text.isEmpty() ? null : text;
    }

    private static Integer intArg(Object value) {
        if (value instanceof Number) return ((Number) value).intValue();
        if (value instanceof String) {
            try {
                return Integer.parseInt(((String) value).trim());
            } catch (NumberFormatException ignored) {
                return null;
            }
        }
        return null;
    }

    private static long longArg(Object value, long fallback) {
        if (value instanceof Number) return ((Number) value).longValue();
        if (value instanceof String) {
            try {
                return Long.parseLong(((String) value).trim());
            } catch (NumberFormatException ignored) {
                return fallback;
            }
        }
        return fallback;
    }

    @ApiOperation("Client-driven team tick: settle member runs and wake idle agents")
    @PostMapping("/tick")
    public R<Map<String, Object>> tick() {
        return R.data(scheduler.tick(userId(), tenantId(), System.currentTimeMillis()));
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

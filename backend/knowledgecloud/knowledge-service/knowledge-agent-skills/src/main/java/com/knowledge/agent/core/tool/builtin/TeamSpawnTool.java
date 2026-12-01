package com.knowledge.agent.core.tool.builtin;

import com.knowledge.agent.core.config.AgentCoreProperties;
import com.knowledge.agent.core.entity.AgentTeamEntity;
import com.knowledge.agent.core.entity.AgentTeamMemberEntity;
import com.knowledge.agent.core.entity.AgentTeamRunEntity;
import com.knowledge.agent.core.run.RunView;
import com.knowledge.agent.core.team.TeamException;
import com.knowledge.agent.core.team.TeamPrompts;
import com.knowledge.agent.core.team.TeamService;
import com.knowledge.agent.core.team.TeamStore;
import com.knowledge.agent.core.tool.BackendTool;
import com.knowledge.agent.core.tool.ToolContext;
import com.knowledge.agent.core.tool.ToolKind;
import com.knowledge.agent.core.tool.ToolSpec;
import org.springframework.stereotype.Component;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Spawn a team member run for one self-contained task. It returns immediately;
 * the member reports back through the bus ({@code team_publish}), which wakes
 * the coordinator as a new event. This is the team equivalent of "delegate",
 * but the result does not block the parent run.
 */
@Component
public class TeamSpawnTool implements BackendTool {

    private final TeamStore store;
    private final TeamService teamService;
    private final AgentCoreProperties properties;

    public TeamSpawnTool(TeamStore store, TeamService teamService,
                         AgentCoreProperties properties) {
        this.store = store;
        this.teamService = teamService;
        this.properties = properties;
    }

    @Override
    public ToolSpec spec() {
        Map<String, Object> props = new LinkedHashMap<>();
        props.put("role", Schemas.enumStr("成员角色；决定默认职责与提示。",
                "researcher", "coder", "reviewer", "custom"));
        props.put("task", Schemas.str("自包含的任务：目标、边界、输入、验收标准。"
                + "成员看不到你的对话，只看到这段任务。"));
        props.put("name", Schemas.str("成员名（可选）。同名成员会被复用；不传则用角色名。"
                + "需要并行多个同类任务时请传不同名字。"));
        props.put("maxSteps", Schemas.integer("该成员 run 的步数预算（可选，默认 50，上限 200）。"));
        ToolSpec spec = ToolSpec.of("team_spawn",
                "创建一个团队成员 run 执行任务，立即返回，不阻塞你。成员完成后会通过团队总线"
                        + "发回 agent.run.completed 事件并唤醒你。",
                Schemas.object(props, "task"), ToolKind.BACKEND, false, "builtin");
        spec.setTeamOnly(true);
        return spec;
    }

    @Override
    public Object execute(Map<String, Object> args, ToolContext context) {
        if (context == null || context.getRunId() == null) {
            throw new TeamException("TEAM_RUN_NOT_FOUND", "缺少 run 上下文");
        }
        AgentTeamRunEntity binding = store.runByRunId(context.getRunId());
        if (binding == null) {
            throw new TeamException("TEAM_RUN_NOT_FOUND",
                    "team_spawn 只能在团队 run 中使用；当前 run 没有团队绑定");
        }
        AgentTeamEntity team = store.byId(binding.getTeamId());
        if (team == null) {
            throw new TeamException("TEAM_NOT_FOUND", "团队不存在");
        }
        int maxDepth = properties.getRun().getMaxDelegateDepth();
        if (context.getDelegateDepth() >= maxDepth) {
            throw new TeamException("TEAM_DEPTH_LIMIT",
                    "团队委派深度已达上限 (" + maxDepth + ")");
        }
        String role = str(args.get("role"));
        if (role == null) {
            role = "researcher";
        }
        String normalized = TeamPrompts.normalizeRole(role);
        if ("coordinator".equals(normalized)) {
            throw new TeamException("TEAM_INVALID_ROLE", "不能通过 team_spawn 创建第二个主 Agent");
        }
        String task = str(args.get("task"));
        if (task == null) {
            throw new TeamException("TEAM_TASK_REQUIRED", "task 不能为空");
        }
        AgentTeamMemberEntity member = teamService.ensureMember(team, normalized,
                str(args.get("name")));
        Integer maxSteps = intArg(args.get("maxSteps"));
        if (maxSteps != null) {
            maxSteps = Math.max(1, Math.min(200, maxSteps));
        }
        RunView view = teamService.startTask(team, member, task, context.getRunId(),
                context.getDelegateDepth() + 1, maxSteps);
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("memberId", member.getMemberId());
        out.put("member", member.getName());
        out.put("role", member.getRole());
        out.put("runId", view.getRunId());
        out.put("status", view.getStatus());
        out.put("note", "成员会在后台执行；完成后通过团队总线发回结果并唤醒你，不要空等。");
        return out;
    }

    private static String str(Object value) {
        if (value == null) {
            return null;
        }
        String text = String.valueOf(value).trim();
        return text.isEmpty() ? null : text;
    }

    private static Integer intArg(Object value) {
        if (value instanceof Number) {
            return ((Number) value).intValue();
        }
        if (value instanceof String) {
            try {
                return Integer.parseInt(((String) value).trim());
            } catch (Exception ignored) {
                return null;
            }
        }
        return null;
    }
}
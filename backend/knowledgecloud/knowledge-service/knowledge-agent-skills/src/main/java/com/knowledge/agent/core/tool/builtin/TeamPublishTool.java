package com.knowledge.agent.core.tool.builtin;

import com.knowledge.agent.core.team.TeamService;
import com.knowledge.agent.core.tool.BackendTool;
import com.knowledge.agent.core.tool.ToolContext;
import com.knowledge.agent.core.tool.ToolKind;
import com.knowledge.agent.core.tool.ToolSpec;
import org.springframework.stereotype.Component;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Publish a message onto the team bus. Any team run can call it; the routing
 * and identity come from the run's {@code agent_team_run} binding, never from
 * model-supplied ids.
 */
@Component
public class TeamPublishTool implements BackendTool {

    private final TeamService teamService;

    public TeamPublishTool(TeamService teamService) {
        this.teamService = teamService;
    }

    @Override
    public ToolSpec spec() {
        Map<String, Object> props = new LinkedHashMap<>();
        props.put("to", Schemas.str("收件成员名 / memberId；coordinator=主 Agent，*=广播。缺省=coordinator。"));
        props.put("type", Schemas.str("事件类型，例如 agent.result / agent.question / agent.note / "
                + "agent.request。"));
        props.put("payload", Schemas.freeObject("要发送的结构化内容；会被当作数据展示给收件人。"));
        props.put("key", Schemas.str("可选：幂等/追踪 key；同一 key 在团队内只投递一次。"));
        ToolSpec spec = ToolSpec.of("team_publish",
                "向团队总线发布一条消息（结果/提问/广播）。队长和成员都用它沟通；"
                        + "完成后把结论、证据、未完成项发回 coordinator。",
                Schemas.object(props, "type"), ToolKind.BACKEND, false, "builtin");
        spec.setTeamOnly(true);
        return spec;
    }

    @Override
    public Object execute(Map<String, Object> args, ToolContext context) {
        String runId = context == null ? null : context.getRunId();
        TeamService.IngestResult result = teamService.publishAgent(
                runId,
                str(args.get("to")),
                str(args.get("type")),
                args.get("payload"),
                str(args.get("key")));
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("eventId", result.getEventId());
        out.put("queued", result.isQueued());
        return out;
    }

    private static String str(Object value) {
        if (value == null) {
            return null;
        }
        String text = String.valueOf(value).trim();
        return text.isEmpty() ? null : text;
    }
}
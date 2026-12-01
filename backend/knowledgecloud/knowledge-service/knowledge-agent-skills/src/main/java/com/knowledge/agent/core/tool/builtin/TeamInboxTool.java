package com.knowledge.agent.core.tool.builtin;

import com.knowledge.agent.core.entity.AgentTeamEntity;
import com.knowledge.agent.core.entity.AgentTeamEventEntity;
import com.knowledge.agent.core.entity.AgentTeamMemberEntity;
import com.knowledge.agent.core.entity.AgentTeamRunEntity;
import com.knowledge.agent.core.team.TeamPrompts;
import com.knowledge.agent.core.team.TeamStore;
import com.knowledge.agent.core.team.TeamException;
import com.knowledge.agent.core.tool.BackendTool;
import com.knowledge.agent.core.tool.ToolContext;
import com.knowledge.agent.core.tool.ToolKind;
import com.knowledge.agent.core.tool.ToolSpec;
import org.springframework.stereotype.Component;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Read the team bus. Dispatch already delivers pending events into a wake-up
 * prompt; this tool is for catching up / reading peer messages without waking.
 */
@Component
public class TeamInboxTool implements BackendTool {

    private final TeamStore store;

    public TeamInboxTool(TeamStore store) {
        this.store = store;
    }

    @Override
    public ToolSpec spec() {
        Map<String, Object> props = new LinkedHashMap<>();
        props.put("sinceId", Schemas.integer("只看 id 大于它的消息（可选，默认 0）。"));
        props.put("limit", Schemas.integer("最多返回多少条（默认 20，上限 50）。"));
        ToolSpec spec = ToolSpec.of("team_inbox",
                "查看团队总线中发给你的消息（结果/提问/广播）。不会改变投递状态，"
                        + "适合在回复前确认上下文。",
                Schemas.object(props), ToolKind.BACKEND, true, "builtin");
        spec.setTeamOnly(true);
        return spec;
    }

    @Override
    public Object execute(Map<String, Object> args, ToolContext context) {
        String runId = context == null ? null : context.getRunId();
        AgentTeamRunEntity binding = store.runByRunId(runId);
        if (binding == null) {
            throw new TeamException("TEAM_RUN_NOT_FOUND", "当前 run 不属于任何团队");
        }
        AgentTeamEntity team = store.byId(binding.getTeamId());
        AgentTeamMemberEntity member = store.member(binding.getMemberId());
        if (team == null || member == null) {
            throw new TeamException("TEAM_NOT_FOUND", "团队或成员不存在");
        }
        long sinceId = longArg(args.get("sinceId"), 0L);
        int limit = (int) Math.max(1, Math.min(50, longArg(args.get("limit"), 20L)));
        String inboxMember = TeamPrompts.isCoordinator(member)
                ? "coordinator" : member.getMemberId();
        List<AgentTeamEventEntity> events = store.inbox(team.getTeamId(),
                inboxMember, sinceId, limit);
        List<Map<String, Object>> out = new ArrayList<>();
        for (AgentTeamEventEntity event : events) {
            Map<String, Object> row = new LinkedHashMap<>();
            row.put("id", event.getId());
            row.put("eventId", event.getEventId());
            row.put("from", event.getFromMember());
            row.put("type", event.getType());
            row.put("status", event.getStatus());
            row.put("runId", event.getRunId());
            row.put("createdAt", event.getCreatedAt());
            row.put("payload", truncate(event.getPayloadJson(), 4000));
            out.add(row);
        }
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("member", member.getName());
        result.put("events", out);
        return result;
    }

    private static long longArg(Object value, long fallback) {
        if (value instanceof Number) {
            return ((Number) value).longValue();
        }
        if (value instanceof String) {
            try {
                return Long.parseLong(((String) value).trim());
            } catch (Exception ignored) {
                return fallback;
            }
        }
        return fallback;
    }

    private static String truncate(String value, int max) {
        if (value == null) {
            return null;
        }
        return value.length() <= max ? value : value.substring(0, max) + "…";
    }
}
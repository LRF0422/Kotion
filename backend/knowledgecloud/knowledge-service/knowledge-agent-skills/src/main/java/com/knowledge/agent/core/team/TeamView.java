package com.knowledge.agent.core.team;

import com.knowledge.agent.core.entity.AgentTeamConnectorEntity;
import com.knowledge.agent.core.entity.AgentTeamEntity;
import com.knowledge.agent.core.entity.AgentTeamEventEntity;
import com.knowledge.agent.core.entity.AgentTeamMemberEntity;
import com.knowledge.agent.core.entity.AgentTeamRunEntity;
import lombok.Data;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/** API views for the team, its mode bus and its runs. */
@Data
public class TeamView {

    private String teamId;
    private String name;
    private String status;
    private boolean paused;
    private String conversationId;
    private String coordinatorMemberId;
    private boolean hasIngestToken;
    private int pendingEvents;
    private int runningRuns;
    private int memberCount;
    private Long createTime;
    private Long updateTime;
    private List<MemberView> members = new ArrayList<>();

    public static TeamView of(AgentTeamEntity team, List<AgentTeamMemberEntity> members,
                              int pendingEvents, int runningRuns) {
        TeamView view = new TeamView();
        view.setTeamId(team.getTeamId());
        view.setName(team.getName());
        view.setStatus(team.getStatus());
        view.setPaused(team.getPaused() != null && team.getPaused() != 0);
        view.setConversationId(team.getConversationId());
        view.setCoordinatorMemberId(team.getCoordinatorMemberId());
        view.setHasIngestToken(team.getIngestTokenHash() != null);
        view.setPendingEvents(pendingEvents);
        view.setRunningRuns(runningRuns);
        view.setCreateTime(team.getCreateTime());
        view.setUpdateTime(team.getUpdateTime());
        view.setMembers(MemberView.of(members));
        view.setMemberCount(view.getMembers().size());
        return view;
    }

    @Data
    public static class MemberView {
        private String memberId;
        private String role;
        private String name;
        /** The member's own chat session (team member sessions, V56). */
        private String sessionId;
        private String status;
        private String instructions;

        public static MemberView of(AgentTeamMemberEntity member) {
            MemberView view = new MemberView();
            view.setMemberId(member.getMemberId());
            view.setRole(member.getRole());
            view.setName(member.getName());
            view.setSessionId(member.getSessionId());
            view.setStatus(member.getStatus());
            view.setInstructions(member.getInstructions());
            return view;
        }

        public static List<MemberView> of(List<AgentTeamMemberEntity> members) {
            if (members == null || members.isEmpty()) {
                return Collections.emptyList();
            }
            List<MemberView> views = new ArrayList<>();
            for (AgentTeamMemberEntity member : members) {
                views.add(of(member));
            }
            return views;
        }
    }

    /** Plugin-provided event source config; the host never implements it. */
    @Data
    public static class ConnectorView {
        private String connectorKey;
        private String pluginKey;
        private String name;
        private boolean enabled;
        private String configJson;
        private Long lastEventAt;
        private Long createTime;
        private Long updateTime;

        public static ConnectorView of(AgentTeamConnectorEntity entity) {
            ConnectorView view = new ConnectorView();
            view.setConnectorKey(entity.getConnectorKey());
            view.setPluginKey(entity.getPluginKey());
            view.setName(entity.getName());
            view.setEnabled(entity.getEnabled() != null && entity.getEnabled() != 0);
            view.setConfigJson(entity.getConfigJson());
            view.setLastEventAt(entity.getLastEventAt());
            view.setCreateTime(entity.getCreateTime());
            view.setUpdateTime(entity.getUpdateTime());
            return view;
        }

        public static List<ConnectorView> of(List<AgentTeamConnectorEntity> rows) {
            List<ConnectorView> views = new ArrayList<>();
            if (rows == null) {
                return views;
            }
            for (AgentTeamConnectorEntity row : rows) {
                views.add(of(row));
            }
            return views;
        }
    }

    @Data
    public static class EventView {
        private long id;
        private String eventId;
        private String fromMember;
        private String fromName;
        private String toMember;
        private String toName;
        private String type;
        private String status;
        private String payloadJson;
        private String runId;
        private String error;
        private int attempts;
        private Long createdAt;

        public static EventView of(AgentTeamEventEntity event, Map<String, String> names) {
            EventView view = new EventView();
            view.setId(event.getId() != null ? event.getId() : 0L);
            view.setEventId(event.getEventId());
            view.setFromMember(event.getFromMember());
            view.setFromName(nameOf(event.getFromMember(), names));
            view.setToMember(event.getToMember());
            view.setToName(nameOf(event.getToMember(), names));
            view.setType(event.getType());
            view.setStatus(event.getStatus());
            view.setPayloadJson(event.getPayloadJson());
            view.setRunId(event.getRunId());
            view.setError(event.getError());
            view.setAttempts(event.getAttempts() != null ? event.getAttempts() : 0);
            view.setCreatedAt(event.getCreatedAt());
            return view;
        }

        public static List<EventView> of(List<AgentTeamEventEntity> events,
                                         List<AgentTeamMemberEntity> members) {
            Map<String, String> names = namesOf(members);
            List<EventView> views = new ArrayList<>();
            if (events == null) {
                return views;
            }
            for (AgentTeamEventEntity event : events) {
                views.add(of(event, names));
            }
            return views;
        }
    }

    @Data
    public static class RunView {
        private String runId;
        private String memberId;
        private String memberName;
        private String role;
        private String status;
        private String summary;
        private boolean announced;
        private Long createTime;
        private Long updateTime;

        public static RunView of(AgentTeamRunEntity run, String memberName, String role) {
            RunView view = new RunView();
            view.setRunId(run.getRunId());
            view.setMemberId(run.getMemberId());
            view.setMemberName(memberName);
            view.setRole(role);
            view.setStatus(run.getStatus());
            view.setSummary(run.getSummary());
            view.setAnnounced(run.getAnnounced() != null && run.getAnnounced() != 0);
            view.setCreateTime(run.getCreateTime());
            view.setUpdateTime(run.getUpdateTime());
            return view;
        }

        public static List<RunView> of(List<AgentTeamRunEntity> runs,
                                       List<AgentTeamMemberEntity> members) {
            Map<String, AgentTeamMemberEntity> byId = new HashMap<>();
            if (members != null) {
                for (AgentTeamMemberEntity member : members) {
                    byId.put(member.getMemberId(), member);
                }
            }
            List<RunView> views = new ArrayList<>();
            if (runs == null) {
                return views;
            }
            for (AgentTeamRunEntity run : runs) {
                AgentTeamMemberEntity member = byId.get(run.getMemberId());
                views.add(of(run,
                        member == null ? run.getMemberId() : member.getName(),
                        member == null ? null : member.getRole()));
            }
            return views;
        }
    }

    /** Timeline payload: one page of events plus the current member/run state. */
    @Data
    public static class Timeline {
        private TeamView team;
        private List<MemberView> members;
        private List<EventView> events;
        private List<RunView> runs;
        private long nextSinceId;

        public Timeline(TeamView team, List<AgentTeamMemberEntity> members,
                        List<AgentTeamEventEntity> events, List<AgentTeamRunEntity> runs) {
            this.team = team;
            this.members = MemberView.of(members);
            this.events = EventView.of(events, members);
            this.runs = RunView.of(runs, members);
            long max = 0L;
            if (events != null) {
                for (AgentTeamEventEntity event : events) {
                    if (event.getId() != null && event.getId() > max) {
                        max = event.getId();
                    }
                }
            }
            this.nextSinceId = max;
        }
    }

    private static Map<String, String> namesOf(List<AgentTeamMemberEntity> members) {
        Map<String, String> names = new HashMap<>();
        names.put("coordinator", "主 Agent");
        names.put("*", "广播");
        names.put("system", "系统");
        if (members != null) {
            for (AgentTeamMemberEntity member : members) {
                names.put(member.getMemberId(), member.getName());
            }
        }
        return names;
    }

    private static String nameOf(String id, Map<String, String> names) {
        if (id == null) {
            return null;
        }
        String name = names.get(id);
        return name == null ? id : name;
    }
}

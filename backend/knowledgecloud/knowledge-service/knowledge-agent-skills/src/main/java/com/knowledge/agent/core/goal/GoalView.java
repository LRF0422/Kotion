package com.knowledge.agent.core.goal;

import com.knowledge.agent.core.entity.AgentGoalEntity;
import com.knowledge.agent.core.entity.AgentGoalEventEntity;
import com.knowledge.agent.core.entity.AgentGoalRunEntity;
import lombok.Data;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * Wire view of a goal. Kept separate from the entity so the DB shape (attempt
 * counters, claim states) can change without leaking into the UI contract.
 */
@Data
public class GoalView {

    private String goalId;
    private String conversationId;
    private String title;
    private String objective;
    /** Raw JSON — the UI may need the rubric, not just the type. */
    private String criteriaJson;
    private List<String> criteria;
    private String host;
    private String scheduleKind;
    private String scheduleExpr;
    private String eventSource;
    private String eventType;
    private String eventFilterJson;
    private Long nextRunAt;
    private Long deadlineAt;
    private String status;
    private boolean paused;
    private int attempt;
    private int maxAttempts;
    private int maxSteps;
    private String model;
    private String lastRunId;
    private String lastError;
    private Long createTime;
    private Long updateTime;

    public static GoalView of(AgentGoalEntity entity) {
        GoalView view = new GoalView();
        view.setGoalId(entity.getGoalId());
        view.setConversationId(entity.getConversationId());
        view.setTitle(entity.getTitle());
        view.setObjective(entity.getObjective());
        view.setCriteriaJson(entity.getCriteriaJson());
        view.setCriteria(GoalCriteria.typesOf(entity.getCriteriaJson()));
        view.setHost(entity.getHost());
        view.setScheduleKind(entity.getScheduleKind());
        view.setScheduleExpr(entity.getScheduleExpr());
        view.setEventSource(entity.getEventSource());
        view.setEventType(entity.getEventType());
        view.setEventFilterJson(entity.getEventFilterJson());
        view.setNextRunAt(entity.getNextRunAt());
        view.setDeadlineAt(entity.getDeadlineAt());
        view.setStatus(entity.getStatus());
        view.setPaused(entity.getPaused() != null && entity.getPaused() != 0);
        view.setAttempt(entity.getAttempt() != null ? entity.getAttempt() : 0);
        view.setMaxAttempts(entity.getMaxAttempts() != null ? entity.getMaxAttempts() : 0);
        view.setMaxSteps(entity.getMaxSteps() != null ? entity.getMaxSteps() : 0);
        view.setModel(entity.getModel());
        view.setLastRunId(entity.getLastRunId());
        view.setLastError(entity.getLastError());
        view.setCreateTime(entity.getCreateTime());
        view.setUpdateTime(entity.getUpdateTime());
        return view;
    }

    /** Event inbox row as exposed by the API. */
    @Data
    public static class EventView {
        private String eventId;
        private String source;
        private String type;
        private String eventKey;
        private String status;
        private int attempt;
        private String runId;
        private String error;
        private Long nextAttemptAt;
        private Long receivedAt;

        public static EventView of(AgentGoalEventEntity entity) {
            EventView view = new EventView();
            view.setEventId(entity.getEventId());
            view.setSource(entity.getSource());
            view.setType(entity.getType());
            view.setEventKey(entity.getEventKey());
            view.setStatus(entity.getStatus());
            view.setAttempt(entity.getAttempt() != null ? entity.getAttempt() : 1);
            view.setRunId(entity.getRunId());
            view.setError(entity.getError());
            view.setNextAttemptAt(entity.getNextAttemptAt());
            view.setReceivedAt(entity.getReceivedAt());
            return view;
        }

        public static List<EventView> of(List<AgentGoalEventEntity> rows) {
            if (rows == null || rows.isEmpty()) {
                return Collections.emptyList();
            }
            List<EventView> views = new ArrayList<>();
            for (AgentGoalEventEntity row : rows) {
                views.add(of(row));
            }
            return views;
        }
    }

    /** Run history row; verdicts are raw JSON (UI renders them lazily). */
    @Data
    public static class RunView {
        private String runId;
        private int attempt;
        private String status;
        private String verdictJson;
        private String error;
        private long promptTokens;
        private long completionTokens;
        private Long startedAt;
        private Long endedAt;

        public static RunView of(AgentGoalRunEntity entity) {
            RunView view = new RunView();
            view.setRunId(entity.getRunId());
            view.setAttempt(entity.getAttempt() != null ? entity.getAttempt() : 0);
            view.setStatus(entity.getStatus());
            view.setVerdictJson(entity.getVerdictJson());
            view.setError(entity.getError());
            view.setPromptTokens(entity.getPromptTokens() != null ? entity.getPromptTokens() : 0);
            view.setCompletionTokens(entity.getCompletionTokens() != null ? entity.getCompletionTokens() : 0);
            view.setStartedAt(entity.getStartedAt());
            view.setEndedAt(entity.getEndedAt());
            return view;
        }

        public static List<RunView> of(List<AgentGoalRunEntity> rows) {
            if (rows == null || rows.isEmpty()) {
                return Collections.emptyList();
            }
            List<RunView> views = new ArrayList<>();
            for (AgentGoalRunEntity row : rows) {
                views.add(of(row));
            }
            return views;
        }
    }
}
package com.knowledge.agent.core.web.dto;

import com.knowledge.agent.core.goal.GoalView;
import lombok.Data;

import java.util.ArrayList;
import java.util.List;

/**
 * Request/response payloads for {@code /api/agent/v1/goals}.
 *
 * <p>Criteria travel as a JSON string on purpose: their shape is owned by
 * {@code GoalCriteria}, not by a DTO that would drift from it.
 */
public final class GoalDtos {

    private GoalDtos() {
    }

    @Data
    public static class CreateRequest {
        private String conversationId;
        private String title;
        private String objective;
        private String criteriaJson;
        /** server (P0 only) — reserved for client-hosted goals. */
        private String host;
        /** once | cron | manual | event. */
        private String scheduleKind;
        private String scheduleExpr;
        /** Event goal: source filter (blank/* = any). */
        private String eventSource;
        /** Event goal: type filter (blank/* = any). */
        private String eventType;
        /** Event goal: optional flat JSON object subset-matched against payload. */
        private String eventFilterJson;
        private Long nextRunAt;
        private Long deadlineAt;
        private Integer maxAttempts;
        private Integer maxSteps;
        private String model;
    }

    /** Inbound event for {@code POST /goals/events}. */
    @Data
    public static class EventRequest {
        private String source;
        private String type;
        /** Caller key; also the default dedupe key. */
        private String key;
        /** Arbitrary JSON value (object/array/string). */
        private Object payload;
        /** Optional: only this goal, instead of every matching subscription. */
        private String goalId;
        /** Optional explicit idempotency key. */
        private String dedupeKey;
    }

    /** Ingest outcome; {@code matchedGoalIds} is what actually received it. */
    @Data
    public static class EventIngest {
        private List<String> matchedGoalIds;
        private int queued;
        private int coalesced;
        private int ignored;
        private int backlog;
    }

    @Data
    public static class Detail {
        private GoalView goal;
        private List<GoalView.RunView> runs = new ArrayList<>();

        public Detail(GoalView goal, List<GoalView.RunView> runs) {
            this.goal = goal;
            this.runs = runs;
        }
    }
}
package com.knowledge.agent.core.goal;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import lombok.Data;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * Success criteria for one goal — data, not prose.
 *
 * <p>P0 supports two kinds:
 * <ul>
 *   <li>{@code run_completed} — the run finished without a terminal error;</li>
 *   <li>{@code text} — a judge model checks the answer against a rubric.</li>
 * </ul>
 * Unknown kinds are REJECTED at creation instead of silently ignored: a goal
 * whose criteria are never evaluated is worse than no criteria at all.
 */
public final class GoalCriteria {

    public static final String DEFAULT_JSON = "[{\"type\":\"run_completed\"}]";
    public static final String TYPE_RUN_COMPLETED = "run_completed";
    public static final String TYPE_TEXT = "text";

    private static final int MAX_CRITERIA = 20;

    private static final ObjectMapper MAPPER = new ObjectMapper();

    private GoalCriteria() {
    }

    @Data
    public static class Criterion {
        private String type;
        /** Human-readable rubric for {@code text}. */
        private String rubric;
    }

    /**
     * Normalize and validate criteria. Blank → the default; invalid shapes or
     * unsupported kinds throw {@link GoalException} with a stable code.
     */
    public static String validate(String rawJson) {
        String value = rawJson == null ? "" : rawJson.trim();
        if (value.isEmpty()) {
            return DEFAULT_JSON;
        }
        JsonNode root;
        try {
            root = MAPPER.readTree(value);
        } catch (Exception e) {
            throw new GoalException("GOAL_CRITERIA_INVALID", "成功判据不是合法的 JSON 数组");
        }
        if (root == null || !root.isArray()) {
            throw new GoalException("GOAL_CRITERIA_INVALID", "成功判据必须是非空 JSON 数组");
        }
        List<Criterion> parsed = parse(value);
        if (parsed.isEmpty()) {
            throw new GoalException("GOAL_CRITERIA_INVALID", "成功判据必须至少包含一条有效项");
        }
        if (parsed.size() > MAX_CRITERIA) {
            throw new GoalException("GOAL_CRITERIA_INVALID", "成功判据最多 " + MAX_CRITERIA + " 条");
        }
        for (Criterion criterion : parsed) {
            String type = criterion.getType() == null ? "" : criterion.getType().trim();
            if (TYPE_RUN_COMPLETED.equals(type)) {
                continue;
            }
            if (TYPE_TEXT.equals(type)) {
                if (criterion.getRubric() == null || criterion.getRubric().trim().isEmpty()) {
                    throw new GoalException("GOAL_CRITERIA_INVALID", "text 判据必须提供 rubric");
                }
                continue;
            }
            throw new GoalException("GOAL_CRITERIA_UNSUPPORTED",
                    "暂不支持的判据类型：" + (type.isEmpty() ? "(空)" : type));
        }
        return value;
    }

    public static List<Criterion> parse(String rawJson) {
        String value = rawJson == null ? "" : rawJson.trim();
        if (value.isEmpty()) {
            Criterion criterion = new Criterion();
            criterion.setType(TYPE_RUN_COMPLETED);
            return Collections.singletonList(criterion);
        }
        try {
            JsonNode root = MAPPER.readTree(value);
            if (root == null || !root.isArray()) {
                return Collections.emptyList();
            }
            List<Criterion> criteria = new ArrayList<>();
            for (JsonNode node : root) {
                if (node == null || !node.isObject()) {
                    continue;
                }
                Criterion criterion = new Criterion();
                criterion.setType(text(node, "type"));
                criterion.setRubric(text(node, "rubric"));
                if (criterion.getType() != null) {
                    criteria.add(criterion);
                }
            }
            return criteria;
        } catch (Exception e) {
            return Collections.emptyList();
        }
    }

    /** Lightweight view projection: just the criterion types. */
    public static List<String> typesOf(String rawJson) {
        List<Criterion> criteria = parse(rawJson);
        List<String> types = new ArrayList<>();
        for (Criterion criterion : criteria) {
            types.add(criterion.getType());
        }
        return types;
    }

    private static String text(JsonNode node, String field) {
        JsonNode value = node.get(field);
        return value == null || value.isNull() ? null : value.asText();
    }
}
package com.knowledge.agent.core.goal;

import org.junit.jupiter.api.Test;

import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** Criteria are data: reject what P0 cannot evaluate instead of ignoring it. */
class GoalCriteriaTest {

    @Test
    void blankCriteriaFallsBackToRunCompleted() {
        assertEquals(GoalCriteria.DEFAULT_JSON, GoalCriteria.validate(null));
        assertEquals(GoalCriteria.DEFAULT_JSON, GoalCriteria.validate("  "));
        assertEquals(1, GoalCriteria.parse(null).size());
        assertEquals("run_completed", GoalCriteria.parse(null).get(0).getType());
    }

    @Test
    void acceptsRunCompletedAndTextWithRubric() {
        String json = "[{\"type\":\"run_completed\"},"
                + "{\"type\":\"text\",\"rubric\":\"列出了三条结论\"}]";
        assertEquals(json, GoalCriteria.validate(json));
        List<String> types = GoalCriteria.typesOf(json);
        assertEquals(2, types.size());
        assertEquals("text", types.get(1));
    }

    @Test
    void rejectsMalformedJson() {
        GoalException error = assertThrows(GoalException.class,
                () -> GoalCriteria.validate("{not json"));
        assertEquals("GOAL_CRITERIA_INVALID", error.getCode());
    }

    @Test
    void rejectsNonArrayJson() {
        GoalException error = assertThrows(GoalException.class,
                () -> GoalCriteria.validate("{\"type\":\"run_completed\"}"));
        assertEquals("GOAL_CRITERIA_INVALID", error.getCode());
    }

    @Test
    void rejectsUnsupportedKind() {
        GoalException error = assertThrows(GoalException.class,
                () -> GoalCriteria.validate("[{\"type\":\"artifact\"}]"));
        assertEquals("GOAL_CRITERIA_UNSUPPORTED", error.getCode());
        assertTrue(error.getMessage().contains("artifact"));
    }

    @Test
    void rejectsTextWithoutRubric() {
        GoalException error = assertThrows(GoalException.class,
                () -> GoalCriteria.validate("[{\"type\":\"text\"}]"));
        assertEquals("GOAL_CRITERIA_INVALID", error.getCode());
    }
}
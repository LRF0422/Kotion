package com.knowledge.agent.core.goal;

import org.junit.jupiter.api.Test;

import java.util.LinkedHashMap;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** Subset matching + dedupe are the parts that decide whether an event fires. */
class GoalEventFilterTest {

    @Test
    void emptyFilterMatchesEverything() {
        assertTrue(GoalEventFilter.matches(null, "{\"a\":1}"));
        assertTrue(GoalEventFilter.matches("", "{\"a\":1}"));
        assertTrue(GoalEventFilter.matches("{}", null));
    }

    @Test
    void everyFilterEntryMustMatchThePayload() {
        String filter = "{\"pageId\":\"p1\",\"spaceId\":\"s1\"}";
        assertTrue(GoalEventFilter.matches(filter, "{\"pageId\":\"p1\",\"spaceId\":\"s1\",\"rev\":2}"));
        assertFalse(GoalEventFilter.matches(filter, "{\"pageId\":\"p1\",\"spaceId\":\"s2\"}"));
        assertFalse(GoalEventFilter.matches(filter, "{\"pageId\":\"p1\"}"));
    }

    @Test
    void numbersAndBooleansCompareByValue() {
        assertTrue(GoalEventFilter.matches("{\"rev\":42}", "{\"rev\":42}"));
        assertFalse(GoalEventFilter.matches("{\"rev\":42}", "{\"rev\":43}"));
        assertTrue(GoalEventFilter.matches("{\"ok\":true}", "{\"ok\":true}"));
    }

    @Test
    void invalidPayloadNeverMatches() {
        assertFalse(GoalEventFilter.matches("{\"a\":1}", "not-json"));
        assertFalse(GoalEventFilter.matches("{\"a\":1}", null));
    }

    @Test
    void filterMustBeAJsonObject() {
        assertEquals("{\"a\":1}", GoalEventFilter.validateFilter(" {\"a\":1} "));
        assertNull(GoalEventFilter.validateFilter("  "));
        assertThrows(GoalException.class, () -> GoalEventFilter.validateFilter("[1,2]"));
        assertThrows(GoalException.class, () -> GoalEventFilter.validateFilter("not-json"));
    }

    @Test
    void dedupeIsStableForTheSameKeyAndUniqueWithoutOne() {
        String first = GoalEventFilter.dedupeKey("wiki", "page.updated", "p1:rev2", "e_1");
        String second = GoalEventFilter.dedupeKey("wiki", "page.updated", "p1:rev2", "e_2");
        assertEquals(first, second);
        assertEquals(64, first.length());
        assertFalse(first.equals(GoalEventFilter.dedupeKey("wiki", "page.updated", "p1:rev3", "e_3")));
        assertEquals("id:e_1",
                GoalEventFilter.dedupeKey("wiki", "page.updated", null, "e_1"));
    }

    @Test
    void payloadSerializationKeepsJsonAndWrapsPlainText() {
        assertEquals("{\"a\":1}", GoalEventFilter.toJson("{\"a\":1}"));
        assertNotNull(GoalEventFilter.toJson("hello"));
        assertTrue(GoalEventFilter.toJson("hello").startsWith("\""));

        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("pageId", "p1");
        assertEquals("{\"pageId\":\"p1\"}", GoalEventFilter.toJson(payload));
        assertNull(GoalEventFilter.toJson((Object) null));
    }
}
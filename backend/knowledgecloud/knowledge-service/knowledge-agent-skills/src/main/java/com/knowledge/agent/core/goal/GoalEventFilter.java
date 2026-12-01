package com.knowledge.agent.core.goal;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Iterator;
import java.util.Map;

/**
 * Event matching/identity helpers. Kept pure so the tricky bits (subset match,
 * dedupe hash) are testable without a database.
 */
public final class GoalEventFilter {

    private static final ObjectMapper MAPPER = new ObjectMapper();

    private GoalEventFilter() {
    }

    /**
     * Validate the optional payload subset filter on goal creation. It must be
     * a flat JSON object; nested values are compared by their JSON text.
     */
    public static String validateFilter(String rawJson) {
        String value = rawJson == null ? "" : rawJson.trim();
        if (value.isEmpty()) {
            return null;
        }
        try {
            JsonNode root = MAPPER.readTree(value);
            if (root == null || !root.isObject()) {
                throw new GoalException("GOAL_EVENT_FILTER_INVALID", "eventFilterJson 必须是 JSON 对象");
            }
            Iterator<Map.Entry<String, JsonNode>> fields = root.fields();
            while (fields.hasNext()) {
                Map.Entry<String, JsonNode> entry = fields.next();
                if (entry.getKey() == null || entry.getKey().trim().isEmpty()) {
                    throw new GoalException("GOAL_EVENT_FILTER_INVALID",
                            "eventFilterJson 的字段名不能为空");
                }
                if (!entry.getValue().isValueNode()) {
                    throw new GoalException("GOAL_EVENT_FILTER_INVALID",
                            "eventFilterJson 只支持扁平键值（不支持嵌套对象/数组）");
                }
            }
            return value;
        } catch (GoalException e) {
            throw e;
        } catch (Exception e) {
            throw new GoalException("GOAL_EVENT_FILTER_INVALID", "eventFilterJson 不是合法 JSON");
        }
    }

    /**
     * True when every key in {@code filterJson} has an equal value in
     * {@code payloadJson}. An absent/empty filter matches everything.
     */
    public static boolean matches(String filterJson, String payloadJson) {
        String filter = filterJson == null ? "" : filterJson.trim();
        if (filter.isEmpty() || "{}".equals(filter)) {
            return true;
        }
        try {
            JsonNode filterNode = MAPPER.readTree(filter);
            if (filterNode == null || !filterNode.isObject()) {
                return false;
            }
            JsonNode payload = (payloadJson == null || payloadJson.trim().isEmpty())
                    ? null : MAPPER.readTree(payloadJson);
            if (payload == null || !payload.isObject()) {
                return false;
            }
            Iterator<Map.Entry<String, JsonNode>> fields = filterNode.fields();
            while (fields.hasNext()) {
                Map.Entry<String, JsonNode> entry = fields.next();
                JsonNode actual = payload.get(entry.getKey());
                if (actual == null || !sameValue(entry.getValue(), actual)) {
                    return false;
                }
            }
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    /**
     * Stable per-goal idempotency key. A caller that supplies no key gets the
     * event id (i.e. no dedupe); a caller that does gets a hash so the column
     * length is independent of the input.
     */
    public static String dedupeKey(String source, String type, String eventKey, String eventId) {
        String raw = (source == null ? "" : source) + "|" + (type == null ? "" : type) + "|"
                + (eventKey == null ? "" : eventKey);
        if (eventKey == null || eventKey.trim().isEmpty()) {
            return "id:" + eventId;
        }
        return sha256(raw);
    }

    /** Serialize an inbound payload; a string is kept if it already parses as JSON. */
    public static String toJson(Object payload) {
        if (payload == null) {
            return null;
        }
        if (payload instanceof String) {
            String text = ((String) payload).trim();
            if (text.isEmpty()) {
                return null;
            }
            try {
                MAPPER.readTree(text);
                return text;
            } catch (Exception e) {
                try {
                    return MAPPER.writeValueAsString(text);
                } catch (Exception ignored) {
                    return null;
                }
            }
        }
        try {
            return MAPPER.writeValueAsString(payload);
        } catch (Exception e) {
            return null;
        }
    }

    public static String sha256(String value) {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] bytes = digest.digest(value.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(bytes.length * 2);
            for (byte b : bytes) {
                sb.append(String.format("%02x", b & 0xff));
            }
            return sb.toString();
        } catch (Exception e) {
            // SHA-256 is required by the JRE; falling back to length+hash is
            // still a stable key, just weaker.
            return "h" + Integer.toHexString(value.hashCode()) + ":" + value.length();
        }
    }

    private static boolean sameValue(JsonNode expected, JsonNode actual) {
        if (expected == null || actual == null) {
            return false;
        }
        if (expected.isNumber() && actual.isNumber()) {
            return expected.asDouble() == actual.asDouble();
        }
        if (expected.isBoolean() || actual.isBoolean()) {
            return expected.asBoolean() == actual.asBoolean();
        }
        return expected.asText().equals(actual.asText());
    }
}
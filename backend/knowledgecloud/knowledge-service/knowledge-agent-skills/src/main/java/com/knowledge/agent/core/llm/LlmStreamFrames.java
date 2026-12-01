package com.knowledge.agent.core.llm;

import com.knowledge.agent.llm.LlmResponse;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * The normalised SSE frames of the stateless LLM proxy — one factory per event
 * of {@code LlmStreamEvent} in {@code packages/common/src/ai/host/llm.ts}.
 *
 * <p>Field names are the contract; do not rename (the client switches on
 * {@code type} and reads exactly these keys).
 *
 * <p><b>Numbers must stay numbers.</b> The platform's Jackson module
 * ({@code KnowledgeJavaTimeModule}) serialises {@code Long}/{@code long} as
 * strings ({@code "1500"}), so every numeric field here is an {@code int}:
 * token counts and {@code tool_call.index} reach the client as JSON numbers.
 * Casting to {@code long} anywhere on this path silently changes the wire type.
 */
public final class LlmStreamFrames {

    /** No visible delta had been forwarded when the stream broke. */
    public static final String STAGE_BEFORE_FIRST_DELTA = "before_first_delta";
    /** At least one delta reached the client; continuation is the client's decision. */
    public static final String STAGE_AFTER_FIRST_DELTA = "after_first_delta";

    private LlmStreamFrames() {
    }

    /**
     * First frame — the server may have resolved/fallen back, so the model and
     * provider reported here are the ones actually used (and billed), not the
     * ones requested.
     */
    public static Map<String, Object> start(String requestId, String model, String provider) {
        Map<String, Object> frame = base("start");
        frame.put("requestId", requestId);
        frame.put("model", model);
        if (provider != null && !provider.trim().isEmpty()) {
            frame.put("provider", provider);
        }
        return frame;
    }

    public static Map<String, Object> textDelta(String content) {
        Map<String, Object> frame = base("text.delta");
        frame.put("content", content == null ? "" : content);
        return frame;
    }

    public static Map<String, Object> reasoningDelta(String content) {
        Map<String, Object> frame = base("reasoning.delta");
        frame.put("content", content == null ? "" : content);
        return frame;
    }

    /**
     * One tool-call fragment. {@code index} is always present and stable across
     * fragments (synthesised when the provider omits it); {@code id}/{@code name}
     * only travel on the fragment that carries them.
     */
    public static Map<String, Object> toolCallDelta(int index, String id, String name, String argumentsDelta) {
        Map<String, Object> frame = base("tool_call.delta");
        frame.put("index", index);
        if (id != null && !id.isEmpty()) {
            frame.put("id", id);
        }
        if (name != null && !name.isEmpty()) {
            frame.put("name", name);
        }
        if (argumentsDelta != null && !argumentsDelta.isEmpty()) {
            frame.put("argumentsDelta", argumentsDelta);
        }
        return frame;
    }

    /**
     * Token usage. Always emitted before {@code finish} — with zeros when the
     * provider reported none — so the client can tell "no usage reported" from
     * "the proxy forgot to send it".
     */
    public static Map<String, Object> usage(LlmResponse.Usage usage) {
        Map<String, Object> frame = base("usage");
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("promptTokens", usage == null ? 0 : usage.getPromptTokens());
        payload.put("completionTokens", usage == null ? 0 : usage.getCompletionTokens());
        payload.put("cachedPromptTokens", usage == null ? 0 : usage.getPromptCacheHitTokens());
        frame.put("usage", payload);
        return frame;
    }

    public static Map<String, Object> finish(String reason) {
        Map<String, Object> frame = base("finish");
        frame.put("reason", reason == null || reason.isEmpty() ? "stop" : reason);
        return frame;
    }

    /**
     * Terminal error frame. No partial text is returned: the client accumulated
     * the deltas it rendered, so it is the authority on "what the user saw".
     */
    public static Map<String, Object> error(String code, String message, boolean retryable, String stage) {
        Map<String, Object> frame = base("error");
        frame.put("code", code);
        frame.put("message", message == null ? "" : message);
        frame.put("retryable", retryable);
        if (stage != null && !stage.isEmpty()) {
            frame.put("stage", stage);
        }
        return frame;
    }

    private static Map<String, Object> base(String type) {
        Map<String, Object> frame = new LinkedHashMap<>();
        frame.put("type", type);
        return frame;
    }
}
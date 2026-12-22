package com.knowledge.agent.core.llm;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.knowledge.agent.api.dto.ChatMessage;
import com.knowledge.agent.llm.LlmRequest;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Component;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Turns the wire request into a provider-shaped {@link LlmRequest} — the
 * server side of contract G1/G2/G3.
 *
 * <p>Responsibilities, in order:
 * <ol>
 *   <li><b>reject what can never work</b> (no messages, no conversational
 *       message, invalid {@code toolChoice}) before any provider connection is
 *       opened, so the caller gets a 400 instead of a mid-stream failure;</li>
 *   <li><b>harden the message list</b> — drop null entries, blank/unknown roles,
 *       unusable {@code tool_calls} entries and {@code tool} messages without a
 *       {@code tool_call_id}. These are the shapes that make the existing
 *       provider serializer throw or emit {@code "role": null} → provider 400;</li>
 *   <li><b>convert tools</b> from the internal catalog shape
 *       ({@code name/description/inputSchema/kind/readOnly/source}) to OpenAI
 *       {@code {type:function, function:{name, description, parameters}}},
 *       stripping the internal fields (a strict provider rejects them);</li>
 *   <li><b>clamp sampling</b> — {@code temperature ∈ [0,2]},
 *       {@code maxTokens ∈ [1, model ceiling]}.</li>
 * </ol>
 *
 * <p>The deep provider-isation (orphan {@code tool} filtering, placeholder tool
 * results, {@code content:null} for {@code assistant+tool_calls},
 * {@code reasoning_content} pass-back, {@code contentParts} → content array) is
 * deliberately <em>not</em> reimplemented here: it lives in
 * {@code OpenAiCompatibleClient#buildRequestBody}, is the same code every
 * server-side run uses, and duplicating it would let the two paths drift.
 */
@Slf4j
@Component
@RequiredArgsConstructor
public class LlmProxyRequestFactory {

    /** Roles a provider accepts; anything else is dropped. */
    private static final Set<String> ROLES =
            new HashSet<>(Arrays.asList("system", "user", "assistant", "tool"));

    /** Tool-count ceiling — beyond this the provider request is refused outright. */
    private static final int MAX_TOOLS = 128;

    /** Byte ceiling for the serialised {@code tools} array. */
    private static final int MAX_TOOLS_BYTES = 512 * 1024;

    private static final int MAX_TOOL_NAME = 128;

    private final LlmModelResolver modelResolver;

    private final ObjectMapper objectMapper;

    /**
     * Validate + convert. Every failure is an {@link LlmProxyException} thrown
     * before the SSE response exists, i.e. it reaches the caller as a real HTTP
     * status.
     */
    public LlmPreparedCall prepare(LlmStreamRequest request, String requestId,
                                   Long userId, Long tenantId) {
        if (request == null) {
            throw LlmProxyException.badRequest("request body is required");
        }
        LlmModelResolver.ResolvedModel resolved = modelResolver.resolve(request.getModel());

        List<ChatMessage> messages = sanitizeMessages(request.getMessages());
        String toolsJson = buildToolsJson(request.getTools());
        String toolChoice = resolveToolChoice(request.getToolChoice());

        double temperature = clampTemperature(request.getTemperature(), resolved.getTemperature());
        int maxTokens = clampMaxTokens(request.getMaxTokens(), resolved.getMaxTokens());

        LlmRequest llmRequest = LlmRequest.builder()
                .model(resolved.getModel())
                .messages(messages)
                .toolsJson(toolsJson)
                .toolChoice(toolChoice)
                .temperature(temperature)
                .maxTokens(maxTokens)
                .stream(true)
                // G5: providers only report token usage when asked. Without this
                // every proxied call bills 0 tokens and the log only says
                // "prompt=0", which looks healthy.
                .includeUsage(true)
                .build();

        LlmStreamRequest.Meta meta = request.getMeta();
        LlmPreparedCall call = LlmPreparedCall.builder()
                .requestId(requestId)
                .provider(resolved.getProvider())
                .model(resolved.getModel())
                .requestedModel(resolved.getRequestedModel())
                .advanced(resolved.getAdvanced())
                .client(resolved.getClient())
                .llmRequest(llmRequest)
                .userId(userId)
                .tenantId(tenantId)
                .runId(meta == null ? null : blankToNull(meta.getRunId()))
                .conversationId(meta == null ? null : blankToNull(meta.getConversationId()))
                .purpose(meta == null ? null : blankToNull(meta.getPurpose()))
                .build();

        log.info("llm.proxy request requestId={} user={} tenant={} run={} purpose={} model={} (requested '{}') "
                        + "provider={} messages={} toolsBytes={} temperature={} maxTokens={}",
                requestId, userId, tenantId, call.getRunId(), call.getPurpose(),
                call.getModel(), resolved.getRequestedModel(), call.getProvider(),
                messages.size(), toolsJson == null ? 0 : toolsJson.length(), temperature, maxTokens);
        return call;
    }

    // ---------------------------------------------------------------- messages

    private List<ChatMessage> sanitizeMessages(List<ChatMessage> raw) {
        if (raw == null || raw.isEmpty()) {
            throw LlmProxyException.badRequest("messages is required");
        }
        List<ChatMessage> out = new ArrayList<>(raw.size());
        int dropped = 0;
        boolean hasConversational = false;
        for (ChatMessage message : raw) {
            if (message == null) {
                dropped++;
                continue;
            }
            String role = blankToNull(message.getRole());
            if (role == null || !ROLES.contains(role)) {
                dropped++;
                continue;
            }
            message.setRole(role);
            if ("tool".equals(role) && blankToNull(message.getToolCallId()) == null) {
                // A tool result nobody can attach to a call: the provider would
                // 400. The missing result is re-added as a placeholder by the
                // provider serializer's "complete the tool_call set" pass.
                dropped++;
                continue;
            }
            if ("assistant".equals(role)) {
                normalizeToolCalls(message);
            }
            if (!"tool".equals(role)) {
                hasConversational = true;
            }
            out.add(message);
        }
        if (dropped > 0) {
            log.warn("llm.proxy dropped {} unusable message(s) before the provider call "
                    + "(null/blank/unknown role, or tool result without tool_call_id)", dropped);
        }
        if (out.isEmpty()) {
            throw LlmProxyException.badRequest("messages contains no usable message (role must be "
                    + "system/user/assistant/tool)");
        }
        if (!hasConversational) {
            throw LlmProxyException.badRequest(
                    "messages must contain at least one system/user/assistant message; "
                            + "tool results alone cannot start a request");
        }
        return out;
    }

    /**
     * Keep only tool calls the provider can accept. A null {@code function} or a
     * blank name would otherwise throw inside the request serializer (or make the
     * provider reject the whole turn).
     */
    private void normalizeToolCalls(ChatMessage message) {
        List<ChatMessage.ToolCallInfo> calls = message.getToolCalls();
        if (calls == null) {
            return;
        }
        List<ChatMessage.ToolCallInfo> kept = new ArrayList<>(calls.size());
        for (ChatMessage.ToolCallInfo call : calls) {
            if (call == null || call.getFunction() == null
                    || blankToNull(call.getFunction().getName()) == null) {
                continue;
            }
            if (call.getType() == null || call.getType().trim().isEmpty()) {
                call.setType("function");
            }
            if (call.getFunction().getArguments() == null) {
                call.getFunction().setArguments("");
            }
            kept.add(call);
        }
        if (kept.size() == calls.size()) {
            return;
        }
        message.setToolCalls(kept.isEmpty() ? null : kept);
        if (kept.isEmpty() && message.getContent() == null) {
            // No calls left → this is a plain assistant message; providers reject
            // "content": null without tool_calls.
            message.setContent("");
        }
    }

    // ------------------------------------------------------------------- tools

    private String buildToolsJson(List<LlmStreamRequest.Tool> tools) {
        if (tools == null || tools.isEmpty()) {
            return null;
        }
        if (tools.size() > MAX_TOOLS) {
            throw LlmProxyException.badRequest("too many tools: " + tools.size()
                    + " (max " + MAX_TOOLS + ")");
        }
        List<Map<String, Object>> converted = new ArrayList<>(tools.size());
        Set<String> seen = new HashSet<>();
        for (LlmStreamRequest.Tool tool : tools) {
            if (tool == null) {
                continue;
            }
            String name = blankToNull(tool.getName());
            if (name == null) {
                log.warn("llm.proxy skipped a tool without a name");
                continue;
            }
            if (name.length() > MAX_TOOL_NAME) {
                throw LlmProxyException.badRequest("tool name is longer than "
                        + MAX_TOOL_NAME + " characters");
            }
            if (!seen.add(name)) {
                // Providers reject duplicate function names; first definition wins
                // (it is also the one the model already saw in the cached prefix).
                log.warn("llm.proxy skipped duplicate tool definition '{}'", name);
                continue;
            }
            Map<String, Object> function = new LinkedHashMap<>();
            function.put("name", name);
            function.put("description", tool.getDescription() == null ? "" : tool.getDescription());
            function.put("parameters", tool.getInputSchema() != null
                    ? tool.getInputSchema() : emptySchema());

            Map<String, Object> toolNode = new LinkedHashMap<>();
            toolNode.put("type", "function");
            toolNode.put("function", function);
            // Internal catalog fields (kind / readOnly / source / teamOnly) are
            // intentionally absent: a strict provider rejects unknown keys.
            converted.add(toolNode);
        }
        if (converted.isEmpty()) {
            return null;
        }
        String json;
        try {
            json = objectMapper.writeValueAsString(converted);
        } catch (Exception e) {
            throw LlmProxyException.badRequest("tools could not be serialised: " + e.getMessage());
        }
        if (json.length() > MAX_TOOLS_BYTES) {
            throw LlmProxyException.badRequest("tools exceed " + MAX_TOOLS_BYTES
                    + " bytes when serialised");
        }
        return json;
    }

    private static Map<String, Object> emptySchema() {
        Map<String, Object> schema = new LinkedHashMap<>();
        schema.put("type", "object");
        schema.put("properties", new LinkedHashMap<String, Object>());
        return schema;
    }

    

    // -------------------------------------------------------------- toolChoice

    /**
     * {@code auto | none | required | <function name>}.
     *
     * <p>{@code required} is a real provider value — the client must not invent it
     * for models that reject it, but the proxy must not drop it either (G3).
     */
    private String resolveToolChoice(JsonNode node) {
        if (node == null || node.isNull()) {
            return "auto";
        }
        if (node.isTextual()) {
            String value = node.asText().trim();
            if (value.isEmpty()) {
                return "auto";
            }
            if ("auto".equals(value) || "none".equals(value) || "required".equals(value)) {
                return value;
            }
            if (value.length() > MAX_TOOL_NAME) {
                throw LlmProxyException.badRequest("toolChoice function name is too long");
            }
            return value;
        }
        if (node.isObject()) {
            String name = textAt(node, "name");
            if (name == null) {
                name = textAt(node.get("function"), "name");
            }
            if (name == null) {
                throw LlmProxyException.badRequest("toolChoice object must carry a function name");
            }
            return name;
        }
        throw LlmProxyException.badRequest("toolChoice must be a string or an object with a name");
    }

    private static String textAt(JsonNode node, String field) {
        if (node == null || !node.has(field) || node.get(field).isNull()) {
            return null;
        }
        String value = node.get(field).asText();
        return blankToNull(value);
    }

    // --------------------------------------------------------------- sampling

    private static double clampTemperature(Double requested, double modelDefault) {
        if (requested == null) {
            return modelDefault >= 0 ? Math.min(2.0d, modelDefault) : 0.7d;
        }
        double value = requested;
        if (Double.isNaN(value) || Double.isInfinite(value)) {
            throw LlmProxyException.badRequest("temperature must be a finite number");
        }
        return Math.max(0.0d, Math.min(2.0d, value));
    }

    private static int clampMaxTokens(Integer requested, int ceiling) {
        int limit = ceiling > 0 ? ceiling : 4096;
        if (requested == null || requested <= 0) {
            return limit;
        }
        return Math.max(1, Math.min(requested, limit));
    }

    private static String blankToNull(String value) {
        if (value == null) {
            return null;
        }
        String trimmed = value.trim();
        return trimmed.isEmpty() ? null : trimmed;
    }
}

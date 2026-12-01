package com.knowledge.agent.core.llm;

import com.fasterxml.jackson.annotation.JsonIgnoreProperties;
import com.fasterxml.jackson.databind.JsonNode;
import com.knowledge.agent.api.dto.ChatMessage;
import lombok.Data;

import java.util.List;
import java.util.Map;

/**
 * Wire body of {@code POST /api/agent/v1/llm/stream}.
 *
 * <p>Mirrors {@code LlmStreamRequest} in
 * {@code packages/common/src/ai/host/llm.ts} — that TypeScript type is the
 * contract, this class only adds Jackson annotations. Unknown fields are
 * ignored so the client can add fields without a server deploy.
 *
 * <p>The proxy never rewrites {@link #messages} semantics: it forwards the
 * caller's transcript (sanitised) to the provider. Only the shape is converted
 * — see {@link LlmProxyRequestFactory}.
 */
@Data
@JsonIgnoreProperties(ignoreUnknown = true)
public class LlmStreamRequest {

    /** Server-side model id. Blank/omitted = {@code agent.default-model}. */
    private String model;

    /**
     * Full message list. The client owns the system prompt and the cacheable
     * prefix; the proxy must not rewrite it.
     */
    private List<ChatMessage> messages;

    /** Tools offered to the model; empty/omitted = a pure-text request. */
    private List<Tool> tools;

    /** {@code auto | none | required | <name> | {name}}. */
    private JsonNode toolChoice;

    private Double temperature;

    private Integer maxTokens;

    /** Attribution only — never model input. */
    private Meta meta;

    /** Client-generated idempotency key (echoed in the {@code start} frame). */
    private String requestId;

    /**
     * One offered tool. The internal catalog fields ({@code kind},
     * {@code readOnly}, {@code source}) are accepted and then dropped: the
     * provider only ever sees an OpenAI {@code function} object.
     */
    @Data
    @JsonIgnoreProperties(ignoreUnknown = true)
    public static class Tool {

        private String name;

        private String description;

        /** JSON Schema for the arguments. */
        private Map<String, Object> inputSchema;
    }

    /** Attribution and billing metadata. */
    @Data
    @JsonIgnoreProperties(ignoreUnknown = true)
    public static class Meta {

        /** Owning run; when present the proxy verifies it belongs to the caller. */
        private String runId;

        private String conversationId;

        /** {@code run | sub_run | compaction | title | profile | skill | other}. */
        private String purpose;
    }
}
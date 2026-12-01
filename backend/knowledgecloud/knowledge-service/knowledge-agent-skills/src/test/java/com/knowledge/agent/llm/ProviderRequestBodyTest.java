package com.knowledge.agent.llm;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.knowledge.agent.api.dto.ChatMessage;
import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Provider request body for the stateless LLM proxy: usage reporting must be
 * forced on (contract G5), because a provider that is not asked reports no
 * tokens and every proxied call then bills 0 while the log only says
 * {@code prompt=0}.
 */
class ProviderRequestBodyTest {

    private final ObjectMapper jsonMapper = new ObjectMapper();

    @Test
    void forcesStreamOptionsIncludeUsageWhenTheCallerAsks() throws Exception {
        JsonNode body = jsonMapper.readTree(client(null).buildRequestBody(request(true), true));

        assertTrue(body.get("stream_options").get("include_usage").asBoolean());
    }

    @Test
    void leavesStreamOptionsAloneByDefault() throws Exception {
        // Server-side runs keep the pre-existing behaviour: config decides.
        JsonNode body = jsonMapper.readTree(client(null).buildRequestBody(request(false), true));

        assertFalse(body.has("stream_options"));
    }

    @Test
    void forcedUsageWinsOverAModelExtraThatDisablesIt() throws Exception {
        Map<String, Object> streamOptions = new LinkedHashMap<>();
        streamOptions.put("include_usage", false);
        Map<String, Object> extra = new LinkedHashMap<>();
        extra.put("stream_options", streamOptions);

        JsonNode body = jsonMapper.readTree(client(extra).buildRequestBody(request(true), true));

        assertTrue(body.get("stream_options").get("include_usage").asBoolean(),
                "a stale model extra must not turn usage reporting back off");
    }

    private LlmRequest request(boolean includeUsage) {
        return LlmRequest.builder()
                .model("m1")
                .messages(Collections.singletonList(
                        ChatMessage.builder().role("user").content("hi").build()))
                .stream(true)
                .includeUsage(includeUsage)
                .build();
    }

    private OpenAiCompatibleClient client(Map<String, Object> extra) {
        ModelConfig model = ModelConfig.builder().name("m1").extra(extra).build();
        LlmClientFactory.ProviderConfig config = new LlmClientFactory.ProviderConfig();
        config.setBaseUrl("https://provider.invalid/v1");
        config.setModels(new ArrayList<>(Collections.singletonList(model)));
        return new OpenAiCompatibleClient("deepseek", config);
    }
}
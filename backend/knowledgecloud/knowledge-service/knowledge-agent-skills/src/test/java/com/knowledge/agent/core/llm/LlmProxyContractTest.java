package com.knowledge.agent.core.llm;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.module.SimpleModule;
import com.fasterxml.jackson.databind.ser.std.ToStringSerializer;
import com.knowledge.agent.api.dto.ChatMessage;
import com.knowledge.agent.core.config.AgentCoreProperties;
import com.knowledge.agent.core.mapper.AgentLlmCallMapper;
import com.knowledge.agent.core.mapper.AgentModelPriceMapper;
import com.knowledge.agent.llm.LlmClient;
import com.knowledge.agent.llm.LlmClientFactory;
import com.knowledge.agent.llm.LlmRequest;
import com.knowledge.agent.llm.LlmResponse;
import com.knowledge.agent.llm.ModelConfig;
import com.knowledge.agent.llm.StreamChunk;
import org.junit.jupiter.api.Test;
import reactor.core.publisher.Flux;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/**
 * Behavioural contract of the stateless LLM proxy, without a provider: frames,
 * ordering, retry/cancel semantics and the request conversion that must not 400.
 */
class LlmProxyContractTest {

    private final ObjectMapper jsonMapper = new ObjectMapper();

    // ------------------------------------------------------------- tool indexes

    @Test
    void synthesisesStableToolCallIndexesInFirstSeenOrder() {
        LlmProxyToolCallIndexer indexer = new LlmProxyToolCallIndexer();

        int first = indexer.assign("call_a", null);
        int second = indexer.assign(null, 1);
        int again = indexer.assign("call_a", null);
        int third = indexer.assign("call_b", null);

        assertEquals(0, first, "the first call must not be indexed 1 (or duplicated)");
        assertEquals(1, second, "an exclusive upstream index is kept verbatim");
        assertEquals(first, again, "a continuation must reuse the assigned index");
        assertEquals(2, third, "a new call gets a fresh index, never 0 and never a collision");
        assertEquals(third, indexer.assign(null, null),
                "anonymous fragments continue the most recent call instead of inventing a new one");
    }

    @Test
    void neverMergesTwoCallsThatClaimTheSameUpstreamIndex() {
        LlmProxyToolCallIndexer indexer = new LlmProxyToolCallIndexer();

        assertEquals(0, indexer.assign("call_a", null));
        int other = indexer.assign("call_b", 0);

        assertFalse(other == 0, "two different calls must not share an index");
    }

    // ----------------------------------------------------------------- requests

    @Test
    void convertsToolsAndClampsSampling() throws Exception {
        LlmProxyRequestFactory factory = requestFactory();
        LlmStreamRequest request = new LlmStreamRequest();
        request.setModel("deepseek-chat");
        request.setMessages(Collections.singletonList(message("user", "hi")));
        request.setTools(Collections.singletonList(tool("read_page", "reads a page")));
        request.setToolChoice(jsonMapper.readTree("{\"name\":\"read_page\"}"));
        request.setMaxTokens(999_999);
        request.setTemperature(5.0d);

        LlmPreparedCall call = factory.prepare(request, "req-1", 7L, 1L);

        assertEquals("deepseek", call.getProvider());
        assertEquals("deepseek-v4-flash", call.getModel(), "an alias is mapped to the vendor id");
        assertEquals("deepseek-chat", call.getRequestedModel());
        assertEquals("read_page", call.getLlmRequest().getToolChoice());
        assertEquals(8192, call.getLlmRequest().getMaxTokens(), "clamped to the model ceiling");
        assertEquals(2.0d, call.getLlmRequest().getTemperature(), 0.0001d);
        assertTrue(call.getLlmRequest().isIncludeUsage(), "usage reporting is forced on");

        JsonNode tools = jsonMapper.readTree(call.getLlmRequest().getToolsJson());
        assertEquals(1, tools.size());
        assertEquals("function", tools.get(0).get("type").asText());
        JsonNode function = tools.get(0).get("function");
        assertEquals("read_page", function.get("name").asText());
        assertEquals("reads a page", function.get("description").asText());
        assertTrue(function.get("parameters").isObject());
        // Internal catalog fields must never reach the provider.
        assertFalse(tools.get(0).has("kind"));
        assertFalse(function.has("readOnly"));
        assertFalse(function.has("source"));
    }

    @Test
    void rejectsModelsNoProviderDeclares() {
        LlmProxyRequestFactory factory = requestFactory();
        LlmStreamRequest request = new LlmStreamRequest();
        request.setModel("gpt-5-ultra");
        request.setMessages(Collections.singletonList(message("user", "hi")));

        LlmProxyException error = assertThrows(LlmProxyException.class,
                () -> factory.prepare(request, "req-1", 7L, 1L));
        assertEquals(LlmProxyException.MODEL_NOT_FOUND, error.getCode());
        assertEquals(404, error.getStatus());
    }

    @Test
    void rejectsRequestsWithoutAUsableMessage() {
        LlmProxyRequestFactory factory = requestFactory();

        LlmStreamRequest empty = new LlmStreamRequest();
        assertEquals(LlmProxyException.BAD_REQUEST, assertThrows(LlmProxyException.class,
                () -> factory.prepare(empty, "req-1", 7L, 1L)).getCode());

        LlmStreamRequest toolsOnly = new LlmStreamRequest();
        toolsOnly.setMessages(Collections.singletonList(
                ChatMessage.builder().role("tool").toolCallId("c1").content("result").build()));
        assertEquals(LlmProxyException.BAD_REQUEST, assertThrows(LlmProxyException.class,
                () -> factory.prepare(toolsOnly, "req-1", 7L, 1L)).getCode());
    }

    @Test
    void dropsUnusableMessagesInsteadOfSendingInvalidJson() {
        LlmProxyRequestFactory factory = requestFactory();
        ChatMessage orphanTool = ChatMessage.builder().role("tool").content("no id").build();
        ChatMessage blankRole = ChatMessage.builder().role("  ").content("x").build();
        ChatMessage assistant = ChatMessage.builder().role("assistant")
                .toolCalls(new ArrayList<>(Collections.singletonList(
                        new ChatMessage.ToolCallInfo("c1", "function",
                                new ChatMessage.ToolCallInfo.FunctionInfo(" ", null)))))
                .build();
        LlmStreamRequest request = new LlmStreamRequest();
        request.setMessages(Arrays.asList(null, orphanTool, blankRole, assistant,
                message("user", "next")));

        LlmPreparedCall call = factory.prepare(request, "req-1", 7L, 1L);

        assertEquals(2, call.getLlmRequest().getMessages().size(),
                "null / blank-role / orphan tool messages are dropped");
        ChatMessage kept = call.getLlmRequest().getMessages().get(0);
        assertNull(kept.getToolCalls(), "a tool call without a function name is removed");
        assertEquals("", kept.getContent());
    }

    @Test
    void acceptsRequiredToolChoice() throws Exception {
        LlmProxyRequestFactory factory = requestFactory();
        LlmStreamRequest request = new LlmStreamRequest();
        request.setMessages(Collections.singletonList(message("user", "hi")));
        request.setTools(Collections.singletonList(tool("read_page", "reads")));
        request.setToolChoice(jsonMapper.readTree("\"required\""));

        assertEquals("required",
                factory.prepare(request, "req-1", 7L, 1L).getLlmRequest().getToolChoice());
    }

    // ------------------------------------------------------------------- frames

    @Test
    void usageFrameKeepsNumbersNumericUnderThePlatformLongToStringModule() throws Exception {
        ObjectMapper platformMapper = new ObjectMapper();
        SimpleModule longAsString = new SimpleModule();
        longAsString.addSerializer(Long.class, ToStringSerializer.instance);
        longAsString.addSerializer(Long.TYPE, ToStringSerializer.instance);
        platformMapper.registerModule(longAsString);

        LlmResponse.Usage usage = LlmResponse.Usage.builder()
                .promptTokens(1523).completionTokens(220).promptCacheHitTokens(1408).build();

        JsonNode frame = platformMapper.readTree(
                platformMapper.writeValueAsString(LlmStreamFrames.usage(usage)));
        assertTrue(frame.get("usage").get("promptTokens").isNumber());
        assertEquals(1523, frame.get("usage").get("promptTokens").asInt());
        assertEquals(220, frame.get("usage").get("completionTokens").asInt());
        assertEquals(1408, frame.get("usage").get("cachedPromptTokens").asInt());

        JsonNode zero = platformMapper.readTree(
                platformMapper.writeValueAsString(LlmStreamFrames.usage(null)));
        assertEquals(0, zero.get("usage").get("promptTokens").asInt());
    }

    // ------------------------------------------------------------------- bridge

    @Test
    void streamsStartDeltasUsageAndFinishInOrder() {
        LlmClient client = mock(LlmClient.class);
        when(client.streamChat(any(LlmRequest.class))).thenReturn(Flux.just(
                StreamChunk.reasoningContent("thinking"),
                StreamChunk.content("Hel"),
                StreamChunk.content("lo"),
                StreamChunk.toolCall("c1", "read_page", "{\"id\":", null),
                StreamChunk.toolCall("c2", "search", "{}", null),
                StreamChunk.done("tool_calls"),
                StreamChunk.usage(usage(10, 5, 2))));

        RecordingSink sink = new RecordingSink();
        bridge(client, new AgentCoreProperties.Llm(), sink).run();

        assertEquals(Arrays.asList("start", "reasoning.delta", "text.delta", "text.delta",
                "tool_call.delta", "tool_call.delta", "usage", "finish"), sink.types());
        assertEquals(0, sink.frames().get(4).get("index"));
        assertEquals(1, sink.frames().get(5).get("index"),
                "the second tool call must not be indexed 0 as well");
        assertEquals("tool_calls", sink.frames().get(7).get("reason"));
        assertTrue(sink.completed);
    }

    @Test
    void alwaysSendsUsageAndFinishEvenWhenTheProviderReportsNothing() {
        LlmClient client = mock(LlmClient.class);
        when(client.streamChat(any(LlmRequest.class)))
                .thenReturn(Flux.just(StreamChunk.content("hello")));

        RecordingSink sink = new RecordingSink();
        bridge(client, new AgentCoreProperties.Llm(), sink).run();

        assertEquals(Arrays.asList("start", "text.delta", "usage", "finish"), sink.types());
        assertEquals("stop", sink.frames().get(3).get("reason"));
        assertEquals(0, ((Map<?, ?>) sink.frames().get(2).get("usage")).get("promptTokens"));
    }

    @Test
    void retriesBeforeTheFirstDelta() {
        LlmClient client = mock(LlmClient.class);
        when(client.streamChat(any(LlmRequest.class))).thenReturn(
                Flux.error(new TimeoutException("ttft")),
                Flux.just(StreamChunk.content("ok"), StreamChunk.done("stop")));

        AgentCoreProperties.Llm config = new AgentCoreProperties.Llm();
        config.setRetryBaseDelayMs(0L);
        config.setMaxAttempts(3);

        RecordingSink sink = new RecordingSink();
        bridge(client, config, sink).run();

        verify(client, times(2)).streamChat(any(LlmRequest.class));
        assertEquals("finish", sink.lastType());
        assertFalse(sink.hasErrorFrame());
    }

    @Test
    void neverRetriesAfterTheFirstDeltaAndReportsTheStage() {
        LlmClient client = mock(LlmClient.class);
        when(client.streamChat(any(LlmRequest.class))).thenReturn(
                Flux.concat(Flux.just(StreamChunk.content("partial")),
                        Flux.error(new TimeoutException("idle"))));

        AgentCoreProperties.Llm config = new AgentCoreProperties.Llm();
        config.setRetryBaseDelayMs(0L);

        RecordingSink sink = new RecordingSink();
        bridge(client, config, sink).run();

        verify(client, times(1)).streamChat(any(LlmRequest.class));
        assertEquals("error", sink.lastType());
        Map<String, Object> error = sink.frames().get(sink.frames().size() - 1);
        assertEquals(LlmProxyException.PROVIDER_TIMEOUT, error.get("code"));
        assertEquals(LlmStreamFrames.STAGE_AFTER_FIRST_DELTA, error.get("stage"));
        assertEquals(Boolean.TRUE, error.get("retryable"));
        assertTrue(sink.completed);
    }

    @Test
    void cancelDisposesTheUpstreamSubscription() throws Exception {
        AtomicBoolean upstreamCancelled = new AtomicBoolean(false);
        LlmClient client = mock(LlmClient.class);
        when(client.streamChat(any(LlmRequest.class))).thenAnswer(invocation ->
                Flux.<StreamChunk>never().doOnCancel(() -> upstreamCancelled.set(true)));

        RecordingSink sink = new RecordingSink();
        LlmStreamBridge bridge = bridge(client, new AgentCoreProperties.Llm(), sink);
        Thread worker = new Thread(bridge, "llm-proxy-test");
        worker.setDaemon(true);
        worker.start();

        long deadline = System.currentTimeMillis() + 5_000L;
        while (sink.frames().size() < 1 && System.currentTimeMillis() < deadline) {
            Thread.sleep(10L);
        }
        bridge.cancel();
        worker.join(5_000L);

        assertTrue(upstreamCancelled.get(), "the provider subscription must be cancelled explicitly");
        assertFalse(worker.isAlive(), "the stream worker must stop after cancel");
        assertTrue(sink.completed, "the response must be completed even when cancelled");
    }

    // ------------------------------------------------------------------ helpers

    private LlmStreamBridge bridge(LlmClient client, AgentCoreProperties.Llm config, RecordingSink sink) {
        return new LlmStreamBridge(sink, prepared(client), config, new LlmUsageRecorder(mock(AgentLlmCallMapper.class), mock(AgentModelPriceMapper.class)), () -> { });
    }

    private LlmPreparedCall prepared(LlmClient client) {
        LlmRequest request = LlmRequest.builder()
                .model("deepseek-v4-flash")
                .messages(Collections.singletonList(message("user", "hi")))
                .stream(true)
                .includeUsage(true)
                .build();
        return LlmPreparedCall.builder()
                .requestId("req-1")
                .provider("deepseek")
                .model("deepseek-v4-flash")
                .requestedModel("deepseek-chat")
                .client(client)
                .llmRequest(request)
                .userId(7L)
                .tenantId(1L)
                .runId("run-1")
                .purpose("run")
                .build();
    }

    private LlmProxyRequestFactory requestFactory() {
        LlmClientFactory clientFactory = new LlmClientFactory();
        clientFactory.setDefaultProvider("deepseek");
        clientFactory.setDefaultModel("deepseek-v4-flash");
        LlmClientFactory.ProviderConfig provider = new LlmClientFactory.ProviderConfig();
        provider.setBaseUrl("https://provider.invalid/v1");
        ModelConfig model = ModelConfig.builder()
                .name("deepseek-v4-flash")
                .aliases(Collections.singletonList("deepseek-chat"))
                .maxTokens(8192)
                .temperature(0.7d)
                .build();
        provider.setModels(new ArrayList<>(Collections.singletonList(model)));
        Map<String, LlmClientFactory.ProviderConfig> providers = new LinkedHashMap<>();
        providers.put("deepseek", provider);
        clientFactory.setProviders(providers);
        clientFactory.init();
        return new LlmProxyRequestFactory(new LlmModelResolver(clientFactory), jsonMapper);
    }

    private static ChatMessage message(String role, String content) {
        return ChatMessage.builder().role(role).content(content).build();
    }

    private static LlmStreamRequest.Tool tool(String name, String description) {
        LlmStreamRequest.Tool tool = new LlmStreamRequest.Tool();
        tool.setName(name);
        tool.setDescription(description);
        Map<String, Object> schema = new LinkedHashMap<>();
        schema.put("type", "object");
        schema.put("properties", new LinkedHashMap<String, Object>());
        tool.setInputSchema(schema);
        return tool;
    }

    private static LlmResponse.Usage usage(int prompt, int completion, int cached) {
        return LlmResponse.Usage.builder()
                .promptTokens(prompt)
                .completionTokens(completion)
                .promptCacheHitTokens(cached)
                .build();
    }

    /** Collects every frame the bridge emits, in order. */
    private static final class RecordingSink implements LlmStreamBridge.FrameSink {

        private final List<Map<String, Object>> frames = Collections.synchronizedList(new ArrayList<>());
        private final List<String> comments = Collections.synchronizedList(new ArrayList<>());
        private volatile boolean completed;

        @Override
        public void frame(Map<String, Object> frame) {
            frames.add(frame);
        }

        @Override
        public void comment(String text) {
            comments.add(text);
        }

        @Override
        public void complete() {
            completed = true;
        }

        private List<Map<String, Object>> frames() {
            return frames;
        }

        private List<String> types() {
            List<String> types = new ArrayList<>();
            synchronized (frames) {
                for (Map<String, Object> frame : frames) {
                    types.add(String.valueOf(frame.get("type")));
                }
            }
            return types;
        }

        private String lastType() {
            synchronized (frames) {
                return frames.isEmpty() ? null : String.valueOf(frames.get(frames.size() - 1).get("type"));
            }
        }

        private boolean hasErrorFrame() {
            return types().contains("error");
        }
    }
}
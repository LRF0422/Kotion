package com.knowledge.agent.core.web;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.knowledge.agent.core.config.AgentCoreProperties;
import com.knowledge.agent.core.llm.LlmConcurrencyGate;
import com.knowledge.agent.core.llm.LlmGateway;
import com.knowledge.agent.core.llm.LlmPreparedCall;
import com.knowledge.agent.core.llm.LlmProxyException;
import com.knowledge.agent.core.llm.LlmProxyRequestFactory;
import com.knowledge.core.entitlement.EntitlementGate;
import com.knowledge.core.entitlement.constant.EntitlementCodes;
import com.knowledge.agent.core.llm.LlmStreamBridge;
import com.knowledge.agent.core.llm.LlmStreamRequest;
import com.knowledge.agent.core.llm.LlmUsageRecorder;
import com.knowledge.agent.core.run.AgentRun;
import com.knowledge.agent.core.run.RunStore;
import com.knowledge.core.secure.utils.SecurityContextUtil;
import io.swagger.annotations.Api;
import io.swagger.annotations.ApiOperation;
import lombok.extern.slf4j.Slf4j;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

import javax.annotation.PreDestroy;
import javax.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.SynchronousQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

/**
 * Stateless LLM streaming proxy — the only server-side LLM entry point left for
 * the client-hosted agent (see {@code docs/AGENT_CLIENT_HOSTED.md} §4.7 and
 * {@code packages/common/src/ai/host/llm.ts}, which is the contract).
 *
 * <pre>
 * POST /api/agent/v1/llm/stream
 *   { model?, messages, tools?, toolChoice?, temperature?, maxTokens?, meta?, requestId? }
 *   → SSE: start | text.delta | reasoning.delta | tool_call.delta | usage | finish | error
 * </pre>
 *
 * <p>Design boundaries this class enforces:
 * <ul>
 *   <li><b>stateless</b> — it reads the caller's identity and (only to verify
 *       ownership) the existence/owner of {@code meta.runId}. It never reads or
 *       writes a transcript, checkpoint, prompt or tool result;</li>
 *   <li><b>provider credentials stay here</b> — the key, the base URL and the
 *       raw provider error body never reach the client
 *       ({@link LlmProxyException} carries sanitised messages only);</li>
 *   <li><b>errors before the first frame are HTTP errors</b> — auth, model
 *       allow-list, run ownership, request shape and the provider slot are all
 *       checked before the response is committed, so the client sees a status
 *       code and a {@code code} instead of an empty stream, and no provider
 *       connection is opened for a request that cannot work;</li>
 *   <li><b>errors after the response started are one {@code error} frame</b> —
 *       with {@code stage} ({@code before_first_delta} /
 *       {@code after_first_delta}) so the client decides between retry,
 *       continuation and failing the step. The proxy never sends the partial text
 *       back and never adds a "continue" nudge.</li>
 * </ul>
 */
@Api(tags = "Stateless LLM Proxy (client-hosted agent)")
@Slf4j
@RestController
@RequestMapping("/api/agent/v1")
public class LlmStreamController {

    /** Accepted {@code X-Agent-Protocol-Version}; absent is tolerated (older clients). */
    private static final String PROTOCOL_VERSION = "1";

    /** Retry-After hint on 429/503 pre-stream failures (seconds). */
    private static final String RETRY_AFTER_SECONDS = "5";

    private final LlmProxyRequestFactory requestFactory;
    private final LlmGateway llmGateway;
    private final LlmUsageRecorder usageRecorder;
    private final RunStore runStore;
    private final AgentCoreProperties properties;
    private final ObjectMapper objectMapper;
    private final EntitlementGate entitlementGate;

    /**
     * One thread per open stream; bounded like {@code RunStreamer} so a burst
     * cannot spawn threads without limit. Saturation is reported as 503, which the
     * client treats as "back off", not as a fatal error.
     */
    private final ExecutorService streamExecutor = new ThreadPoolExecutor(
            4, 128, 60L, TimeUnit.SECONDS, new SynchronousQueue<>(),
            runnable -> {
                Thread thread = new Thread(runnable, "agent-llm-proxy");
                thread.setDaemon(true);
                return thread;
            }, new ThreadPoolExecutor.AbortPolicy());

    public LlmStreamController(LlmProxyRequestFactory requestFactory,
                               LlmGateway llmGateway,
                               LlmUsageRecorder usageRecorder,
                               RunStore runStore,
                               AgentCoreProperties properties,
                               ObjectMapper objectMapper,
                               EntitlementGate entitlementGate) {
        this.requestFactory = requestFactory;
        this.llmGateway = llmGateway;
        this.usageRecorder = usageRecorder;
        this.runStore = runStore;
        this.properties = properties;
        this.objectMapper = objectMapper;
        this.entitlementGate = entitlementGate;
    }

    /**
     * Stream one model turn.
     *
     * <p>Every pre-stream failure is thrown as {@link LlmProxyException} and
     * answered by {@link #handleProxyFailure} with a real HTTP status.
     */
    @ApiOperation("Stream one LLM turn (SSE: start/text.delta/reasoning.delta/"
            + "tool_call.delta/usage/finish/error)")
    @PostMapping(value = "/llm/stream", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    public SseEmitter stream(
            @RequestBody(required = false) LlmStreamRequest request,
            @RequestHeader(value = "Idempotency-Key", required = false) String idempotencyKey,
            @RequestHeader(value = "X-Agent-Protocol-Version", required = false) String protocolVersion,
            HttpServletResponse response) {

        Long userId = SecurityContextUtil.getUserId();
        if (userId == null || userId.longValue() <= 0L) {
            throw LlmProxyException.authRequired();
        }
        Long tenantId = parseTenantId();
        if (protocolVersion != null && !protocolVersion.trim().isEmpty()
                && !PROTOCOL_VERSION.equals(protocolVersion.trim())) {
            throw LlmProxyException.badRequest("unsupported X-Agent-Protocol-Version '"
                    + protocolVersion.trim() + "' (this server speaks version " + PROTOCOL_VERSION + ")");
        }

        String requestId = firstNonBlank(
                request == null ? null : request.getRequestId(),
                idempotencyKey,
                UUID.randomUUID().toString());

        // Shape/allow-list validation happens here: a bad request never opens a
        // provider connection.
        LlmPreparedCall call = requestFactory.prepare(request, requestId, userId, tenantId);
        requireRunOwnership(call.getRunId(), userId, tenantId);
        if (Boolean.TRUE.equals(call.getAdvanced())) {
            entitlementGate.requireFeature(userId, EntitlementCodes.AI_ADVANCED_MODELS,
                    "高级模型需要专业版及以上");
        }

        LlmConcurrencyGate.Permit permit = acquireSlot(call.getProvider());

        response.setHeader("Cache-Control", "no-cache");
        response.setHeader("X-Accel-Buffering", "no");
        response.setHeader("X-Request-Id", call.getRequestId());
        // The model the server really used (it may have resolved a blank/alias id),
        // so "what the user saw" and "what is billed" cannot drift apart.
        response.setHeader("X-Model-Used", call.getModel());

        SseEmitter emitter = new SseEmitter(0L);
        LlmStreamBridge bridge = new LlmStreamBridge(
                sseSink(emitter), call, properties.getLlm(), usageRecorder, permit);

        // Client disconnect → cancel the provider subscription. The write failures
        // inside the worker also cancel it; these callbacks make the common case
        // immediate instead of "at the next frame".
        emitter.onCompletion(bridge::cancel);
        emitter.onTimeout(bridge::cancel);
        emitter.onError(error -> bridge.cancel());

        try {
            streamExecutor.submit(bridge);
        } catch (RejectedExecutionException e) {
            permit.close();
            log.warn("llm.proxy rejected requestId={}: stream executor saturated", requestId);
            throw LlmProxyException.saturated();
        }
        return emitter;
    }

    /** Pre-stream failures: a status code plus a stable {@code code}. */
    @ExceptionHandler(LlmProxyException.class)
    public ResponseEntity<String> handleProxyFailure(LlmProxyException e) {
        if (e.getStatus() >= 500) {
            log.error("llm.proxy failed code={} status={}: {}", e.getCode(), e.getStatus(), e.getMessage(), e);
        } else {
            log.warn("llm.proxy rejected code={} status={}: {}", e.getCode(), e.getStatus(), e.getMessage());
        }
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("code", e.getCode());
        body.put("message", e.getMessage());
        body.put("retryable", e.isRetryable());
        ResponseEntity.BodyBuilder builder = ResponseEntity.status(e.getStatus())
                // Preset content type: the request carries Accept: text/event-stream,
                // so negotiation alone would fail on a JSON error body.
                .contentType(MediaType.APPLICATION_JSON);
        if (e.isRetryable()) {
            builder.header("Retry-After", RETRY_AFTER_SECONDS);
        }
        try {
            return builder.body(objectMapper.writeValueAsString(body));
        } catch (Exception serializationFailure) {
            return builder.body("{\"code\":\"" + e.getCode() + "\",\"message\":\"request failed\","
                    + "\"retryable\":" + e.isRetryable() + "}");
        }
    }

    // ------------------------------------------------------------------ helpers

    private LlmStreamBridge.FrameSink sseSink(SseEmitter emitter) {
        return new LlmStreamBridge.FrameSink() {

            @Override
            public void frame(Map<String, Object> frame) throws IOException {
                emitter.send(SseEmitter.event()
                        .data(objectMapper.writeValueAsString(frame), MediaType.APPLICATION_JSON));
            }

            @Override
            public void comment(String text) throws IOException {
                emitter.send(SseEmitter.event().comment(text));
            }

            @Override
            public void complete() {
                try {
                    emitter.complete();
                } catch (RuntimeException ignored) {
                    // already completed by the container (client gone)
                }
            }
        };
    }

    /**
     * Verify {@code meta.runId} belongs to the caller. "Not found" and "not yours"
     * are indistinguishable, so the endpoint cannot be used to probe run ids.
     */
    private void requireRunOwnership(String runId, Long userId, Long tenantId) {
        if (runId == null) {
            return;
        }
        AgentRun run = runStore.load(runId);
        if (run == null || run.getUserId() == null || !run.getUserId().equals(userId)) {
            throw LlmProxyException.runNotOwned();
        }
        if (tenantId != null && run.getTenantId() != null && !run.getTenantId().equals(tenantId)) {
            throw LlmProxyException.runNotOwned();
        }
    }

    /** Take a shared provider slot (same gate as the server-side loop). */
    private LlmConcurrencyGate.Permit acquireSlot(String provider) {
        // Operator-tunable: `agent.llm.acquire-timeout-seconds` (default 180s).
        // A hard 15s cap silently overrode the config and made provider
        // saturation look like a client timeout; the client still backs off on
        // the 429 that `acquire` returns when the wait elapses.
        long timeout = Math.max(0L, (long) properties.getLlm().getAcquireTimeoutSeconds() * 1000L);
        try {
            LlmConcurrencyGate.Permit permit = llmGateway.getConcurrencyGate()
                    .acquire(provider, () -> false, timeout);
            if (permit == null) {
                throw LlmProxyException.saturated();
            }
            return permit;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw LlmProxyException.saturated();
        } catch (LlmConcurrencyGate.BusyException e) {
            throw LlmProxyException.providerBusy(provider);
        }
    }

    private Long parseTenantId() {
        try {
            String tenantId = SecurityContextUtil.getTenantId();
            if (tenantId == null || tenantId.trim().isEmpty()) {
                return null;
            }
            return Long.valueOf(tenantId.trim());
        } catch (Exception e) {
            return null;
        }
    }

    private static String firstNonBlank(String... values) {
        for (String value : values) {
            if (value != null && !value.trim().isEmpty()) {
                return value.trim();
            }
        }
        return null;
    }

    @PreDestroy
    public void shutdown() {
        streamExecutor.shutdownNow();
    }
}

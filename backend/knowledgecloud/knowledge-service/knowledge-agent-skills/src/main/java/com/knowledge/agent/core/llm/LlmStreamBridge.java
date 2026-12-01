package com.knowledge.agent.core.llm;

import com.knowledge.agent.core.config.AgentCoreProperties;
import com.knowledge.agent.llm.LlmResponse;
import com.knowledge.agent.llm.StreamChunk;
import lombok.extern.slf4j.Slf4j;
import org.springframework.web.reactive.function.client.WebClientResponseException;
import reactor.core.Disposable;
import reactor.netty.http.client.PrematureCloseException;

import java.io.IOException;
import java.net.ConnectException;
import java.net.SocketTimeoutException;
import java.net.UnknownHostException;
import java.util.Map;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Streams one proxied LLM call from the provider to the client.
 *
 * <p>This is the transport half of the stateless proxy (the controller owns
 * authentication, resolution and validation). What it must guarantee:
 *
 * <ul>
 *   <li><b>frame order</b> — {@code start} first, then deltas, then exactly one
 *       {@code usage} (zeros when the provider reported none) and one
 *       {@code finish}; on failure exactly one {@code error} and nothing after
 *       it;</li>
 *   <li><b>keepalive</b> — a {@code : keepalive} comment every 15s, because a
 *       reasoning model can be silent for 30–60s and CDNs/browsers kill an idle
 *       SSE response;</li>
 *   <li><b>bounded waiting</b> — a TTFT budget for the first chunk and an idle
 *       budget between chunks (both from {@code agent.llm.*}), so a stalled
 *       upstream frees its provider slot instead of parking it forever;</li>
 *   <li><b>retry only before the first delta</b> — a stream that already rendered
 *       text can only be continued by the client (it owns "what the user saw");
 *       a half-built tool call can never be retried or resumed;</li>
 *   <li><b>explicit cancellation (G9)</b> — the provider subscription is a
 *       {@link Disposable} we hold and dispose; relying on "the reactor chain will
 *       notice" is not enough, and a live upstream keeps billing after the client
 *       closed the tab.</li>
 * </ul>
 *
 * <p>Single writer: every frame is sent from this worker thread (keepalive
 * included), so frames cannot interleave. {@link #cancel()} only sets a flag and
 * disposes the subscription; it never writes to the sink.
 */
@Slf4j
public class LlmStreamBridge implements Runnable {

    /** Sink the controller supplies; throws when the client is gone. */
    public interface FrameSink {

        void frame(Map<String, Object> frame) throws IOException;

        void comment(String text) throws IOException;

        /** Finish the response (called exactly once when the worker is done). */
        void complete();
    }

    private static final long KEEPALIVE_NANOS = TimeUnit.SECONDS.toNanos(15);

    /** Poll granularity: bounds keepalive jitter and disconnect detection. */
    private static final long SLICE_MILLIS = 250L;

    /**
     * Chunks buffered between the provider subscription and this worker. Only a
     * client that stopped reading can fill this, which is a failure, not a reason
     * to buffer without bound.
     */
    private static final int QUEUE_CAPACITY = 4096;

    /** Contract §7.7: at most two internal retries, all before the first delta. */
    private static final int MAX_RETRIES = 2;

    private final FrameSink sink;
    private final LlmPreparedCall call;
    private final AgentCoreProperties.Llm config;
    private final LlmUsageRecorder recorder;
    private final LlmConcurrencyGate.Permit slot;
    private final LlmProxyToolCallIndexer toolCallIndexes = new LlmProxyToolCallIndexer();

    private final AtomicBoolean cancelled = new AtomicBoolean(false);
    private final AtomicReference<Disposable> upstream = new AtomicReference<>();

    public LlmStreamBridge(FrameSink sink, LlmPreparedCall call, AgentCoreProperties.Llm config,
                           LlmUsageRecorder recorder, LlmConcurrencyGate.Permit slot) {
        this.sink = sink;
        this.call = call;
        this.config = config;
        this.recorder = recorder;
        this.slot = slot;
    }

    /**
     * Abort the call: stop retrying and cancel the provider subscription so the
     * vendor stops generating (and stops charging). Idempotent, callable from any
     * thread (SseEmitter completion/error callbacks).
     */
    public void cancel() {
        cancelled.set(true);
        Disposable subscription = upstream.getAndSet(null);
        if (subscription != null && !subscription.isDisposed()) {
            subscription.dispose();
        }
    }

    @Override
    public void run() {
        long startedAt = System.currentTimeMillis();
        LlmUsageRecorder.Outcome outcome = new LlmUsageRecorder.Outcome();
        int attempts = 0;
        try {
            // Commit the response before the provider is contacted: a container
            // does not write headers until the first frame, so a slow upstream
            // would otherwise look like "no response" (§7.8).
            comment("open");
            frame(LlmStreamFrames.start(call.getRequestId(), call.getModel(), call.getProvider()));

            int maxAttempts = 1 + Math.min(MAX_RETRIES, Math.max(0, config.getMaxAttempts() - 1));
            while (true) {
                attempts++;
                try {
                    AttemptState state = streamOnce();
                    outcome.setUsage(state.usage);
                    outcome.setFinishReason(state.finishReason == null ? "stop" : state.finishReason);
                    outcome.setAnyDelta(state.anyDelta);
                    frame(LlmStreamFrames.usage(state.usage));
                    frame(LlmStreamFrames.finish(outcome.getFinishReason()));
                    return;
                } catch (AttemptFailed failure) {
                    outcome.setAnyDelta(failure.anyDelta);
                    outcome.setErrorCode(failure.code);
                    boolean retriable = failure.retriable
                            && !failure.anyDelta
                            && attempts < maxAttempts
                            && !cancelled.get();
                    if (retriable) {
                        long delay = retryDelayMillis(attempts, failure.getCause());
                        log.warn("llm.proxy attempt {}/{} failed before the first delta ({}): {} "
                                        + "— retrying in {}ms (requestId={})",
                                attempts, maxAttempts, failure.code, describe(failure.getCause()),
                                delay, call.getRequestId());
                        if (!sleep(delay)) {
                            throw new ClientCancelled();
                        }
                        continue;
                    }
                    String stage = failure.anyDelta
                            ? LlmStreamFrames.STAGE_AFTER_FIRST_DELTA
                            : LlmStreamFrames.STAGE_BEFORE_FIRST_DELTA;
                    frame(LlmStreamFrames.error(failure.code, failure.clientMessage,
                            failure.retriable, stage));
                    log.warn("llm.proxy gave up after {} attempt(s) code={} stage={} requestId={} cause={}",
                            attempts, failure.code, stage, call.getRequestId(),
                            describe(failure.getCause()));
                    return;
                }
            }
        } catch (ClientGone gone) {
            // The client closed the tab / aborted the fetch: nothing to report.
            log.info("llm.proxy client disconnected; upstream cancelled requestId={} run={}",
                    call.getRequestId(), call.getRunId());
            cancel();
        } catch (ClientCancelled cancelledByUs) {
            log.info("llm.proxy call cancelled requestId={} run={}",
                    call.getRequestId(), call.getRunId());
            cancel();
        } catch (RuntimeException unexpected) {
            // Defensive: an unexpected bug must end the response, not leave the
            // client waiting for a frame that never comes.
            outcome.setErrorCode(LlmProxyException.PROVIDER_ERROR);
            log.error("llm.proxy unexpected failure requestId={}", call.getRequestId(), unexpected);
            try {
                frame(LlmStreamFrames.error(LlmProxyException.PROVIDER_ERROR,
                        "internal proxy error", false,
                        outcome.isAnyDelta()
                                ? LlmStreamFrames.STAGE_AFTER_FIRST_DELTA
                                : LlmStreamFrames.STAGE_BEFORE_FIRST_DELTA));
            } catch (RuntimeException ignored) {
                cancel();
            }
        } finally {
            outcome.setAttempts(attempts);
            outcome.setDurationMs(System.currentTimeMillis() - startedAt);
            upstream.set(null);
            // Close the response even when we bailed out early: an emissive stream
            // that is never completed keeps the servlet async context (and the
            // client's reader) open until the container times it out.
            try {
                sink.complete();
            } catch (RuntimeException ignored) {
                // already closed / client gone
            }
            slot.close();
            recorder.record(call, outcome);
        }
    }

    // ------------------------------------------------------------------ attempt

    /** One provider attempt: subscribe, drain, emit deltas. */
    private AttemptState streamOnce() {
        BlockingQueue<StreamChunk> queue = new ArrayBlockingQueue<>(QUEUE_CAPACITY);
        AtomicReference<Throwable> upstreamError = new AtomicReference<>();
        AtomicBoolean upstreamComplete = new AtomicBoolean(false);
        AtomicBoolean overflow = new AtomicBoolean(false);

        Disposable subscription = call.getClient().streamChat(call.getLlmRequest())
                .subscribe(chunk -> {
                    if (chunk != null && !queue.offer(chunk)) {
                        // The client stopped reading; do not buffer without bound.
                        overflow.set(true);
                    }
                }, upstreamError::set, () -> upstreamComplete.set(true));
        upstream.set(subscription);

        AttemptState state = new AttemptState();
        long idleNanos = TimeUnit.SECONDS.toNanos(Math.max(1, config.getIdleTimeoutSeconds()));
        // Budget 1 = time to first chunk (agent.llm.timeout-seconds); after the
        // first chunk it becomes the max silence between chunks.
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(
                Math.max(1, config.getTimeoutSeconds()));
        long lastKeepalive = System.nanoTime();
        try {
            while (true) {
                if (cancelled.get()) {
                    throw new ClientCancelled();
                }
                if (overflow.get()) {
                    throw AttemptFailed.slowClient(state.anyDelta);
                }
                StreamChunk chunk;
                try {
                    chunk = queue.poll(SLICE_MILLIS, TimeUnit.MILLISECONDS);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    throw new ClientCancelled();
                }
                long now = System.nanoTime();
                if (chunk != null) {
                    handle(chunk, state);
                    deadline = System.nanoTime() + idleNanos;
                    lastKeepalive = System.nanoTime();
                    continue;
                }
                if (upstreamComplete.get()) {
                    // All chunks were queued before the completion flag, so an
                    // empty poll after it means the stream really ended.
                    return state;
                }
                Throwable error = upstreamError.get();
                if (error != null) {
                    throw AttemptFailed.from(error, state.anyDelta);
                }
                if (now >= deadline) {
                    throw AttemptFailed.timeout(call.getModel(), state.anyDelta);
                }
                if (now - lastKeepalive >= KEEPALIVE_NANOS) {
                    comment("keepalive");
                    lastKeepalive = now;
                }
            }
        } finally {
            upstream.compareAndSet(subscription, null);
            if (!subscription.isDisposed()) {
                // Explicit upstream cancel: dropping the queue reference alone
                // would leave the provider generating into a dead pipe.
                subscription.dispose();
            }
        }
    }

    private void handle(StreamChunk chunk, AttemptState state) {
        String type = chunk.getType();
        if (type == null) {
            return;
        }
        switch (type) {
            case "content":
                if (chunk.getContent() != null && !chunk.getContent().isEmpty()) {
                    frame(LlmStreamFrames.textDelta(chunk.getContent()));
                    state.anyDelta = true;
                }
                break;
            case "reasoning_content":
                if (chunk.getReasoningContent() != null && !chunk.getReasoningContent().isEmpty()) {
                    frame(LlmStreamFrames.reasoningDelta(chunk.getReasoningContent()));
                    state.anyDelta = true;
                }
                break;
            case "tool_call": {
                String arguments = chunk.getToolCallArgumentsDelta();
                String id = chunk.getToolCallId();
                String name = chunk.getToolCallName();
                boolean hasPayload = notEmpty(id) || notEmpty(name) || notEmpty(arguments);
                if (!hasPayload) {
                    break;
                }
                int index = toolCallIndexes.assign(id, chunk.getToolCallIndex());
                frame(LlmStreamFrames.toolCallDelta(index, id, name, arguments));
                // A tool fragment is a visible delta: a half-built call must never
                // be retried (its arguments JSON cannot be stitched together).
                state.anyDelta = true;
                break;
            }
            case "done":
                if (notEmpty(chunk.getFinishReason())) {
                    state.finishReason = chunk.getFinishReason();
                }
                if (chunk.getUsage() != null) {
                    state.usage = chunk.getUsage();
                }
                break;
            case "usage":
                if (chunk.getUsage() != null) {
                    state.usage = chunk.getUsage();
                }
                break;
            default:
                // Unknown chunk type: ignore rather than fail the stream.
                break;
        }
    }

    // -------------------------------------------------------------------- sink

    private void frame(Map<String, Object> frame) {
        try {
            sink.frame(frame);
        } catch (IOException | IllegalStateException e) {
            throw new ClientGone();
        }
    }

    private void comment(String text) {
        try {
            sink.comment(text);
        } catch (IOException | IllegalStateException e) {
            throw new ClientGone();
        }
    }

    // ------------------------------------------------------------------ helper

    /** Exponential backoff with jitter; {@code Retry-After} wins when present. */
    private long retryDelayMillis(int attempt, Throwable cause) {
        long base = Math.max(0L, config.getRetryBaseDelayMs());
        long cap = Math.max(base, config.getRetryMaxDelayMs());
        long retryAfter = retryAfterMillis(cause);
        if (retryAfter > 0L) {
            return Math.min(retryAfter, cap);
        }
        if (base <= 0L) {
            return 0L;
        }
        long exponential = base * (1L << Math.min(attempt - 1, 10));
        long jitter = (long) (exponential * 0.2d * Math.random());
        return Math.min(cap, exponential + jitter);
    }

    private static long retryAfterMillis(Throwable error) {
        Throwable current = error;
        while (current != null) {
            if (current instanceof WebClientResponseException) {
                String header = ((WebClientResponseException) current).getHeaders()
                        .getFirst("Retry-After");
                if (header != null && !header.trim().isEmpty()) {
                    try {
                        return Long.parseLong(header.trim()) * 1000L;
                    } catch (NumberFormatException ignored) {
                        // HTTP-date form is rare here; fall back to backoff.
                    }
                }
            }
            current = current.getCause();
        }
        return 0L;
    }

    /** Sleep, returning false when interrupted (i.e. cancelled). */
    private static boolean sleep(long millis) {
        if (millis <= 0L) {
            return true;
        }
        try {
            Thread.sleep(millis);
            return true;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return false;
        }
    }

    private static String describe(Throwable error) {
        if (error == null) {
            return "-";
        }
        String message = error.getMessage();
        return error.getClass().getSimpleName() + (message == null ? "" : (": " + message));
    }

    private static boolean notEmpty(String value) {
        return value != null && !value.isEmpty();
    }

    // ------------------------------------------------------------------ values

    private static final class AttemptState {

        private boolean anyDelta;

        private String finishReason;

        private LlmResponse.Usage usage;
    }

    /** The client is gone (write failed / container closed the emitter). */
    private static final class ClientGone extends RuntimeException {
    }

    /** The caller (or our cancellation path) stopped the call. */
    private static final class ClientCancelled extends RuntimeException {
    }

    /** One attempt failed in a way that can be classified and maybe retried. */
    private static final class AttemptFailed extends RuntimeException {

        private final String code;
        private final String clientMessage;
        private final boolean retriable;
        private final boolean anyDelta;

        private AttemptFailed(String code, String clientMessage, boolean retriable,
                              boolean anyDelta, Throwable cause) {
            super(clientMessage, cause);
            this.code = code;
            this.clientMessage = clientMessage;
            this.retriable = retriable;
            this.anyDelta = anyDelta;
        }

        private static AttemptFailed from(Throwable error, boolean anyDelta) {
            Throwable current = error;
            while (current != null) {
                if (current instanceof WebClientResponseException) {
                    int status = ((WebClientResponseException) current).getRawStatusCode();
                    if (status == 429) {
                        return new AttemptFailed(LlmProxyException.RATE_LIMITED,
                                "the provider is rate limiting; retry after a backoff",
                                true, anyDelta, error);
                    }
                    if (status >= 500) {
                        return new AttemptFailed(LlmProxyException.PROVIDER_ERROR,
                                "the provider failed (HTTP " + status + ")", true, anyDelta, error);
                    }
                    // 4xx (other than 429) is the caller's fault: never retried,
                    // and the body/URL stays in the server log.
                    return new AttemptFailed(LlmProxyException.PROVIDER_ERROR,
                            "the provider rejected the request (HTTP " + status + ")",
                            false, anyDelta, error);
                }
                if (current instanceof PrematureCloseException) {
                    return new AttemptFailed(LlmProxyException.PROVIDER_STREAM_CLOSED,
                            "the provider closed the stream unexpectedly", true, anyDelta, error);
                }
                if (current instanceof TimeoutException || current instanceof SocketTimeoutException) {
                    return new AttemptFailed(LlmProxyException.PROVIDER_TIMEOUT,
                            "the provider did not answer in time", true, anyDelta, error);
                }
                if (current instanceof ConnectException || current instanceof UnknownHostException) {
                    return new AttemptFailed(LlmProxyException.PROVIDER_ERROR,
                            "the provider is unreachable", true, anyDelta, error);
                }
                current = current.getCause();
            }
            return new AttemptFailed(LlmProxyException.PROVIDER_ERROR,
                    "the provider call failed", false, anyDelta, error);
        }

        private static AttemptFailed timeout(String model, boolean anyDelta) {
            return new AttemptFailed(LlmProxyException.PROVIDER_TIMEOUT,
                    "no data from the provider within the configured budget (model=" + model + ")",
                    true, anyDelta, null);
        }

        private static AttemptFailed slowClient(boolean anyDelta) {
            return new AttemptFailed(LlmProxyException.PROXY_SATURATED,
                    "the response could not be delivered to the client fast enough",
                    true, anyDelta, null);
        }
    }
}
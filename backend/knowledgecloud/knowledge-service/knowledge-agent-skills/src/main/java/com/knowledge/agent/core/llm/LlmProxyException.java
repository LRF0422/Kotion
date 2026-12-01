package com.knowledge.agent.core.llm;

/**
 * Client-facing failure of the stateless LLM proxy.
 *
 * <p>Two delivery channels share these codes (see
 * {@code docs/design/client-hosted-agent/llm-proxy-contract.md} §7.6):
 * <ul>
 *   <li><b>before the first frame</b> — the controller throws and the request
 *       fails with a real HTTP status, so the client can act on
 *       {@code status} + {@code code} without parsing an SSE body;</li>
 *   <li><b>after the first delta</b> — the same code travels inside an
 *       {@code error} frame with a {@code stage}, because the client owns the
 *       partial answer and must decide whether a continuation is legal.</li>
 * </ul>
 *
 * <p>Messages are deliberately free of the provider's {@code base-url} and raw
 * response body: the upstream URL is internal topology and a provider body can
 * echo key material. Full detail goes to the log, never to the client.
 */
public class LlmProxyException extends RuntimeException {

    /** Request shape is invalid (null/blank role, no usable message, bad toolChoice). */
    public static final String BAD_REQUEST = "LLM_BAD_REQUEST";
    /** No / expired platform JWT. */
    public static final String AUTH_REQUIRED = "AUTH_REQUIRED";
    /** Requested model is not declared by any configured provider (allow-list). */
    public static final String MODEL_NOT_FOUND = "MODEL_NOT_FOUND";
    /** Requested model is declared but not permitted for this caller. */
    public static final String MODEL_NOT_ALLOWED = "MODEL_NOT_ALLOWED";
    /** {@code meta.runId} exists but is not owned by the caller (or does not exist). */
    public static final String RUN_NOT_OWNED = "RUN_NOT_OWNED";
    /** Shared provider slot not granted within the (bounded) wait. */
    public static final String PROVIDER_BUSY = "PROVIDER_BUSY";
    /** Instance is out of stream threads / slots. */
    public static final String PROXY_SATURATED = "PROXY_SATURATED";
    /** Upstream 4xx/5xx or transport failure (sanitised). */
    public static final String PROVIDER_ERROR = "PROVIDER_ERROR";
    /** Upstream 429. */
    public static final String RATE_LIMITED = "RATE_LIMITED";
    /** No first chunk within the TTFT budget, or a silence longer than the idle budget. */
    public static final String PROVIDER_TIMEOUT = "PROVIDER_TIMEOUT";
    /** Upstream closed the stream in the middle (PrematureClose). */
    public static final String PROVIDER_STREAM_CLOSED = "PROVIDER_STREAM_CLOSED";

    private final String code;
    private final int status;
    private final boolean retryable;

    public LlmProxyException(String code, String message, int status, boolean retryable) {
        super(message);
        this.code = code;
        this.status = status;
        this.retryable = retryable;
    }

    public String getCode() {
        return code;
    }

    /** HTTP status to use when this failure happens before the first frame. */
    public int getStatus() {
        return status;
    }

    public boolean isRetryable() {
        return retryable;
    }

    public static LlmProxyException badRequest(String message) {
        return new LlmProxyException(BAD_REQUEST, message, 400, false);
    }

    public static LlmProxyException authRequired() {
        return new LlmProxyException(AUTH_REQUIRED,
                "authentication is required to call the LLM proxy", 401, false);
    }

    public static LlmProxyException modelNotFound(String model) {
        return new LlmProxyException(MODEL_NOT_FOUND,
                "model '" + model + "' is not available; refresh the model catalog", 404, false);
    }

    public static LlmProxyException runNotOwned() {
        // "not found" and "not yours" are indistinguishable on purpose.
        return new LlmProxyException(RUN_NOT_OWNED,
                "run not found for this caller", 403, false);
    }

    public static LlmProxyException providerBusy(String provider) {
        return new LlmProxyException(PROVIDER_BUSY,
                "the provider is saturated; retry after a short backoff (provider=" + provider + ")", 429, true);
    }

    public static LlmProxyException saturated() {
        return new LlmProxyException(PROXY_SATURATED,
                "the LLM proxy is saturated; retry after a short backoff", 503, true);
    }
}
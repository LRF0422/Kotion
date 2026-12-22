package com.knowledge.agent.core.llm;

import com.knowledge.agent.llm.LlmClient;
import com.knowledge.agent.llm.LlmRequest;
import lombok.Builder;
import lombok.Data;

/**
 * One validated proxy call, ready to be streamed.
 *
 * <p>Everything the proxy knows about a request and nothing it does not: the
 * resolved provider/model, the provider-shaped {@link LlmRequest}, and the
 * attribution keys used for usage accounting. No run state, no transcript, no
 * checkpoint — the proxy is stateless by design.
 */
@Data
@Builder
public class LlmPreparedCall {

    /** Client idempotency key, echoed in the {@code start} frame. */
    private String requestId;

    private String provider;

    /** Vendor model id actually sent upstream. */
    private String model;

    /** Model id the caller asked for (alias preserved for diagnostics). */
    private String requestedModel;

    /** Whether the resolved model requires the paid advanced-models entitlement. */
    private Boolean advanced;

    private LlmClient client;

    /** Provider-shaped request (messages normalised, tools converted). */
    private LlmRequest llmRequest;

    private Long userId;

    private Long tenantId;

    /** Owning run for usage attribution; ownership already verified. */
    private String runId;

    private String conversationId;

    /** {@code run | sub_run | compaction | title | profile | skill | other}. */
    private String purpose;
}

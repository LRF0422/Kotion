package com.knowledge.agent.core.llm;

import com.knowledge.agent.llm.LlmResponse;
import lombok.Data;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Component;

/**
 * Usage accounting for proxied calls.
 *
 * <p>The proxy is the only trustworthy meter ("client-reported tokens are never
 * believed"), so every call — success or failure — is recorded here once, from
 * what the proxy itself saw on the provider stream.
 *
 * <p><b>Current state:</b> one structured log line per call. Billing is still
 * computed by {@code CreditUsageService}, which sums
 * {@code agent_run.prompt_tokens/completion_tokens/cached_prompt_tokens} per
 * model. A client-hosted run has no such row (the server no longer drives the
 * loop), so these tokens reach the log only — that gap is deliberate and
 * tracked below rather than half-implemented against the wrong table.
 *
 * <p>TODO(billing) — the missing piece, in order:
 * <ol>
 *   <li>new table {@code agent_llm_call} (migration): {@code request_id} UNIQUE
 *       (idempotency), {@code user_id}/{@code tenant_id}/{@code run_id}/
 *       {@code conversation_id}, {@code purpose}, {@code model} (requested),
 *       {@code used_model} (vendor id actually called), {@code prompt_tokens},
 *       {@code cached_prompt_tokens}, {@code completion_tokens},
 *       {@code finish_reason}, {@code error_code}, {@code price_snapshot_id},
 *       {@code created_at};</li>
 *   <li>{@code agent_model_price} gains {@code effective_from} so a price change
 *       cannot rewrite history, and {@code price_snapshot_id} points at the row
 *       used;</li>
 *   <li>{@code CreditUsageService.monthlyCreditsUsed} sums {@code agent_llm_call}
 *       instead of {@code agent_run} (keep the run columns as a derived value for
 *       the admin pages);</li>
 *   <li>insert here, keyed by {@code request_id} so a client retry with the same
 *       key dedupes instead of double-billing;</li>
 *   <li>run-level hard caps ({@code max_llm_calls_per_run} /
 *       {@code max_tokens_per_run}) enforced from the same rows, so a client loop
 *       cannot outspend the server-side step limit.</li>
 * </ol>
 */
@Slf4j
@Component
@RequiredArgsConstructor
public class LlmUsageRecorder {

    /**
     * Record one proxied call.
     *
     * @param call      the prepared call (attribution keys + provider/model)
     * @param outcome   tokens/finish/error as observed on the provider stream
     */
    public void record(LlmPreparedCall call, Outcome outcome) {
        if (call == null) {
            return;
        }
        boolean usageReported = outcome != null && outcome.getUsage() != null;
        LlmResponse.Usage usage = usageReported ? outcome.getUsage() : null;

        // One line, greppable by requestId; deliberately no message text and no
        // provider URL (log-only diagnostics must not become a data leak either
        // way, and this line is what billing reconciliation will be built from).
        log.info("llm.proxy usage requestId={} user={} tenant={} run={} conversation={} purpose={} "
                        + "provider={} model={} requestedModel={} prompt={} cached={} completion={} "
                        + "usageReported={} finish={} error={} attempts={} anyDelta={} durationMs={}",
                call.getRequestId(), call.getUserId(), call.getTenantId(), call.getRunId(),
                call.getConversationId(), call.getPurpose(), call.getProvider(), call.getModel(),
                call.getRequestedModel(),
                usage == null ? 0 : usage.getPromptTokens(),
                usage == null ? 0 : usage.getPromptCacheHitTokens(),
                usage == null ? 0 : usage.getCompletionTokens(),
                usageReported,
                outcome == null ? null : outcome.getFinishReason(),
                outcome == null ? null : outcome.getErrorCode(),
                outcome == null ? 0 : outcome.getAttempts(),
                outcome != null && outcome.isAnyDelta(),
                outcome == null ? 0L : outcome.getDurationMs());

        if (!usageReported) {
            // Not an error: some providers ignore stream_options. Worth one warn
            // because it means this call is invisible to billing until the
            // ledger above exists.
            log.warn("llm.proxy: provider '{}' reported no token usage for requestId={} "
                            + "(model={}); check that stream_options.include_usage is honoured",
                    call.getProvider(), call.getRequestId(), call.getModel());
        }
    }

    /** What one proxied call produced, as the proxy observed it. */
    @Data
    public static class Outcome {

        private LlmResponse.Usage usage;

        /** Upstream {@code finish_reason}; {@code null} when the stream broke. */
        private String finishReason;

        /** One of the {@code LlmProxyException} codes when the call failed. */
        private String errorCode;

        private int attempts;

        /** Whether at least one visible delta reached the client. */
        private boolean anyDelta;

        private long durationMs;
    }
}
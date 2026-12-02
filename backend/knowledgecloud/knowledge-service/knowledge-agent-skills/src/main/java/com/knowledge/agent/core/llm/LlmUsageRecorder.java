package com.knowledge.agent.core.llm;

import com.knowledge.agent.core.entity.AgentLlmCallEntity;
import com.knowledge.agent.core.entity.AgentModelPriceEntity;
import com.knowledge.agent.core.mapper.AgentLlmCallMapper;
import com.knowledge.agent.core.mapper.AgentModelPriceMapper;
import com.knowledge.agent.llm.LlmResponse;
import lombok.Data;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Component;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Usage accounting for proxied calls.
 *
 * <p>The proxy is the only trustworthy meter ("client-reported tokens are never
 * believed"), so every call — success or failure — is recorded here once, from
 * what the proxy itself saw on the provider stream.
 *
 * <p><b>Billing:</b> each call also writes one row to {@code agent_llm_call}
 * (V54) with the observed tokens, the unit prices that were in effect at call
 * time, and the derived credits. {@code CreditUsageService} sums those snapshots
 * for the monthly quota; client-hosted runs therefore bill without needing the
 * legacy {@code agent_run} token columns.
 *
 * <p><b>Price snapshot:</b> prices are copied into the row instead of being
 * joined at read time, so an admin price change never rewrites history and a
 * billing row can be re-derived exactly. Lookup order is the vendor model
 * actually called ({@code call.getModel()}), then the requested alias. A model
 * without a configured price bills zero (it does not penalise the user).
 *
 * <p><b>Idempotency:</b> the unique key is {@code (user_id, request_id)} — the
 * client retries a call with the same requestId, and the mapper's
 * {@code ON DUPLICATE KEY UPDATE} keeps one row with monotonically growing
 * tokens/credits. Usership identity is part of the key because a client-chosen
 * requestId is only unique within that client, never across users.
 *
 * <p>Persistence is best-effort: nothing in here may break the proxy, so the
 * whole DB write is guarded by {@code catch (RuntimeException)} and degrades to
 * one warning. The structured log line stays the reconciliation fallback.
 */
@Slf4j
@Component
@RequiredArgsConstructor
public class LlmUsageRecorder {

    /** A price is cached for 60s: one query per model per minute at most. */
    private static final long PRICE_CACHE_TTL_MS = 60_000L;

    private static final BigDecimal THOUSAND = BigDecimal.valueOf(1000L);

    private static final int CREDITS_SCALE = 6;

    private final AgentLlmCallMapper llmCallMapper;

    private final AgentModelPriceMapper modelPriceMapper;

    /** Per-model price cache; cleared wholesale when {@link #priceCacheExpiresAt} passes. */
    private final Map<String, AgentModelPriceEntity> priceCache = new ConcurrentHashMap<>();

    private volatile long priceCacheExpiresAt;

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
        // way, and this line is what billing reconciliation falls back to).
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
            // because it means this call bills zero tokens.
            log.warn("llm.proxy: provider '{}' reported no token usage for requestId={} "
                            + "(model={}); check that stream_options.include_usage is honoured",
                    call.getProvider(), call.getRequestId(), call.getModel());
        }

        persist(call, outcome, usage, usageReported);
    }

    /**
     * Insert-or-refresh the ledger row. Any failure here is swallowed: a
     * database hiccup must never take down a streaming response or turn a
     * successful model call into an error visible to the client.
     */
    private void persist(LlmPreparedCall call, Outcome outcome, LlmResponse.Usage usage,
                         boolean usageReported) {
        if (call.getRequestId() == null || call.getUserId() == null || call.getTenantId() == null) {
            // Attribution keys are NOT NULL and part of the idempotency key; a
            // row without them would be unattributable. The structured log line
            // above still exists for reconciliation.
            log.warn("llm.proxy: usage not persisted requestId={} (missing user/tenant attribution)",
                    call.getRequestId());
            return;
        }
        try {
            AgentModelPriceEntity price = resolvePrice(call.getModel(), call.getRequestedModel());
            llmCallMapper.insertIgnore(buildRow(call, outcome, usage, usageReported, price));
        } catch (RuntimeException e) {
            log.warn("llm.proxy: failed to persist usage requestId={} (proxy unaffected)",
                    call.getRequestId(), e);
        }
    }

    private AgentLlmCallEntity buildRow(LlmPreparedCall call, Outcome outcome, LlmResponse.Usage usage,
                                        boolean usageReported, AgentModelPriceEntity price) {
        long prompt = usage == null ? 0L : usage.getPromptTokens();
        // A provider quirk can report more cache hits than prompt tokens; billing
        // the excess at the cached price would over-charge, so clamp to the prompt.
        long cached = usage == null ? 0L : Math.min(usage.getPromptCacheHitTokens(), prompt);
        long completion = usage == null ? 0L : usage.getCompletionTokens();

        BigDecimal promptPrice = amount(price == null ? null : price.getPromptPrice());
        BigDecimal cachePrice = price == null ? null : price.getCachePromptPrice();
        if (cachePrice == null || cachePrice.signum() <= 0) {
            cachePrice = promptPrice;
        }
        BigDecimal completionPrice = amount(price == null ? null : price.getCompletionPrice());

        // Cached prompt tokens are billed at the discounted unit price; the rest
        // at the full price. Mirrors CreditUsageService's legacy run to the cent.
        long freshPrompt = Math.max(0L, prompt - cached);
        BigDecimal credits = BigDecimal.valueOf(freshPrompt).multiply(promptPrice)
                .add(BigDecimal.valueOf(cached).multiply(cachePrice))
                .add(BigDecimal.valueOf(completion).multiply(completionPrice))
                .divide(THOUSAND, CREDITS_SCALE, RoundingMode.HALF_UP);

        AgentLlmCallEntity row = new AgentLlmCallEntity();
        row.setRequestId(call.getRequestId());
        row.setUserId(call.getUserId());
        row.setTenantId(call.getTenantId());
        row.setRunId(call.getRunId());
        row.setConversationId(call.getConversationId());
        row.setPurpose(call.getPurpose());
        row.setProvider(call.getProvider());
        row.setRequestedModel(call.getRequestedModel());
        row.setUsedModel(call.getModel());
        row.setPromptTokens(prompt);
        row.setCachedPromptTokens(cached);
        row.setCompletionTokens(completion);
        row.setPromptPrice(promptPrice);
        row.setCachePromptPrice(cachePrice);
        row.setCompletionPrice(completionPrice);
        row.setCredits(credits);
        row.setUsageReported(usageReported);
        row.setFinishReason(outcome == null ? null : outcome.getFinishReason());
        row.setErrorCode(outcome == null ? null : outcome.getErrorCode());
        row.setAttempts(outcome == null ? 0 : outcome.getAttempts());
        row.setAnyDelta(outcome != null && outcome.isAnyDelta());
        row.setDurationMs(outcome == null ? 0L : outcome.getDurationMs());
        row.setCreatedAt(System.currentTimeMillis());
        return row;
    }

    /**
     * Price for the call: the vendor model first, then the requested alias.
     *
     * @return {@code null} when the model has no configured price
     */
    private AgentModelPriceEntity resolvePrice(String usedModel, String requestedModel) {
        AgentModelPriceEntity price = priceFor(usedModel);
        if (price == null && requestedModel != null && !requestedModel.equals(usedModel)) {
            price = priceFor(requestedModel);
        }
        return price;
    }

    /**
     * Cached price lookup. The whole map expires together after 60s, which is
     * plenty fresh for admin-maintained prices and keeps one LLM call from
     * costing an extra SELECT.
     */
    private AgentModelPriceEntity priceFor(String model) {
        if (model == null || model.isEmpty()) {
            return null;
        }
        long now = System.currentTimeMillis();
        if (now >= priceCacheExpiresAt) {
            priceCache.clear();
            priceCacheExpiresAt = now + PRICE_CACHE_TTL_MS;
        }
        AgentModelPriceEntity cached = priceCache.get(model);
        if (cached != null) {
            return cached;
        }
        AgentModelPriceEntity price = modelPriceMapper.selectByModelName(model);
        if (price != null) {
            priceCache.put(model, price);
        }
        return price;
    }

    /** Drop the price cache (tests, or after an admin price update). */
    void clearPriceCache() {
        priceCache.clear();
        priceCacheExpiresAt = 0L;
    }

    private BigDecimal amount(BigDecimal value) {
        return value == null ? BigDecimal.ZERO : value;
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

package com.knowledge.agent.core.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import lombok.Data;

import java.io.Serializable;
import java.math.BigDecimal;

/**
 * MyBatis-Plus entity for the {@code agent_llm_call} ledger — one row per
 * proxied LLM call (V54).
 *
 * <p>The proxy is the only trustworthy meter, so the row is written from what
 * the proxy itself observed on the provider stream. Prices are a snapshot taken
 * at call time; {@link #credits} is the billed value derived from that
 * snapshot. {@code (user_id, request_id)} is the idempotency key.
 */
@Data
@TableName("agent_llm_call")
public class AgentLlmCallEntity implements Serializable {

    @TableId(type = IdType.AUTO)
    private Long id;

    /** Client idempotency key, unique per user (not per tenant). */
    private String requestId;

    private Long userId;

    private Long tenantId;

    /** Owning run; null for calls made outside a run (title/profile...). */
    private String runId;

    private String conversationId;

    /** run | sub_run | compaction | title | profile | skill | other. */
    private String purpose;

    private String provider;

    /** Model id the caller asked for (alias preserved for diagnostics). */
    private String requestedModel;

    /** Vendor model id actually sent upstream (used for pricing first). */
    private String usedModel;

    private Long promptTokens;

    private Long cachedPromptTokens;

    private Long completionTokens;

    /** Price snapshot: unit price per 1K prompt tokens. */
    private BigDecimal promptPrice;

    /** Price snapshot: unit price per 1K cached prompt tokens. */
    private BigDecimal cachePromptPrice;

    /** Price snapshot: unit price per 1K completion tokens. */
    private BigDecimal completionPrice;

    /** Billed credits for this call, computed from the snapshot above. */
    private BigDecimal credits;

    /** Whether the provider reported token usage at all. */
    private Boolean usageReported;

    private String finishReason;

    /** Failure code from the proxy; cleared when a retry reports usage. */
    private String errorCode;

    private Integer attempts;

    /** Whether at least one visible delta reached the client. */
    private Boolean anyDelta;

    private Long durationMs;

    /** First write time, epoch millis (never moved by an upsert). */
    private Long createdAt;
}

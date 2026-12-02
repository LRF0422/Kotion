package com.knowledge.agent.core.mapper;

import com.baomidou.mybatisplus.annotation.InterceptorIgnore;
import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import com.knowledge.agent.core.entity.AgentLlmCallEntity;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;

import java.math.BigDecimal;

/**
 * MyBatis-Plus mapper for the {@code agent_llm_call} billing ledger (V54).
 *
 * <p>Bypasses the tenant-line interceptor: the proxy already resolved and
 * verified {@code tenant_id}, and usage rows must be writable even when the
 * tenant context is absent at stream-teardown time.
 */
@InterceptorIgnore(tenantLine = "true")
public interface AgentLlmCallMapper extends BaseMapper<AgentLlmCallEntity> {

    /**
     * Idempotent insert keyed by {@code (user_id, request_id)}.
     *
     * <p>The client may retry the same requestId (lost response, reconnect,
     * duplicate finalize); the unique key turns that into one row. Billing
     * counters only move up ({@code GREATEST}) so a later, poorer attempt can
     * never erase usage/credits already observed, and the price snapshot is
     * likewise never lowered. Diagnostic columns (finish/error/attempts/...)
     * take the newest attempt, and {@code error_code} is cleared once the call
     * eventually reports usage. Written with {@code VALUES(col)} so it runs on
     * MySQL 5.7 as well as 8.x.
     *
     * @return affected rows (1 insert / 2 update)
     */
    @Insert("INSERT INTO agent_llm_call "
            + "(request_id, user_id, tenant_id, run_id, conversation_id, purpose, provider, "
            + "requested_model, used_model, prompt_tokens, cached_prompt_tokens, completion_tokens, "
            + "prompt_price, cache_prompt_price, completion_price, credits, usage_reported, "
            + "finish_reason, error_code, attempts, any_delta, duration_ms, created_at) "
            + "VALUES (#{requestId}, #{userId}, #{tenantId}, #{runId,jdbcType=VARCHAR}, "
            + "#{conversationId,jdbcType=VARCHAR}, #{purpose,jdbcType=VARCHAR}, "
            + "#{provider,jdbcType=VARCHAR}, #{requestedModel,jdbcType=VARCHAR}, "
            + "#{usedModel,jdbcType=VARCHAR}, #{promptTokens}, #{cachedPromptTokens}, "
            + "#{completionTokens}, #{promptPrice}, #{cachePromptPrice}, #{completionPrice}, "
            + "#{credits}, #{usageReported}, #{finishReason,jdbcType=VARCHAR}, "
            + "#{errorCode,jdbcType=VARCHAR}, #{attempts}, #{anyDelta}, #{durationMs}, #{createdAt}) "
            + "ON DUPLICATE KEY UPDATE "
            + "run_id = VALUES(run_id), "
            + "conversation_id = VALUES(conversation_id), "
            + "purpose = VALUES(purpose), "
            + "provider = VALUES(provider), "
            + "requested_model = VALUES(requested_model), "
            + "used_model = VALUES(used_model), "
            + "prompt_tokens = GREATEST(COALESCE(prompt_tokens, 0), VALUES(prompt_tokens)), "
            + "cached_prompt_tokens = GREATEST(COALESCE(cached_prompt_tokens, 0), VALUES(cached_prompt_tokens)), "
            + "completion_tokens = GREATEST(COALESCE(completion_tokens, 0), VALUES(completion_tokens)), "
            + "prompt_price = GREATEST(COALESCE(prompt_price, 0), VALUES(prompt_price)), "
            + "cache_prompt_price = GREATEST(COALESCE(cache_prompt_price, 0), VALUES(cache_prompt_price)), "
            + "completion_price = GREATEST(COALESCE(completion_price, 0), VALUES(completion_price)), "
            + "credits = GREATEST(COALESCE(credits, 0), VALUES(credits)), "
            + "usage_reported = GREATEST(COALESCE(usage_reported, 0), VALUES(usage_reported)), "
            + "finish_reason = VALUES(finish_reason), "
            + "error_code = IF(VALUES(usage_reported) = 1, NULL, VALUES(error_code)), "
            + "attempts = VALUES(attempts), "
            + "any_delta = VALUES(any_delta), "
            + "duration_ms = VALUES(duration_ms)")
    int insertIgnore(AgentLlmCallEntity row);

    /** Billed credits for one user since {@code startMs} (epoch millis). */
    @Select("SELECT COALESCE(SUM(credits), 0) FROM agent_llm_call "
            + "WHERE user_id = #{userId} AND created_at >= #{startMs}")
    BigDecimal sumCreditsByUserSince(@Param("userId") Long userId, @Param("startMs") long startMs);
}

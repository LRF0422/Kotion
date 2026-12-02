package com.knowledge.agent.core.llm;

import com.knowledge.agent.core.entity.AgentLlmCallEntity;
import com.knowledge.agent.core.entity.AgentModelPriceEntity;
import com.knowledge.agent.core.mapper.AgentLlmCallMapper;
import com.knowledge.agent.core.mapper.AgentModelPriceMapper;
import com.knowledge.agent.llm.LlmResponse;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

import java.math.BigDecimal;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/**
 * Unit tests for the LLM usage ledger: pricing, price-missing degradation,
 * failed-call rows, swallowed DB errors and requestId idempotency. No Spring
 * context — the two mappers are Mockito mocks.
 */
class LlmUsageRecorderTest {

    @Test
    void pricesUsageWithCacheDiscountAndSixDecimalCredits() {
        AgentLlmCallMapper callMapper = mock(AgentLlmCallMapper.class);
        AgentModelPriceMapper priceMapper = mock(AgentModelPriceMapper.class);
        LlmUsageRecorder recorder = new LlmUsageRecorder(callMapper, priceMapper);
        when(priceMapper.selectByModelName("vendor-model"))
                .thenReturn(price("0.5", "0.1", "1.0"));

        LlmPreparedCall call = call("req-1", "vendor-model", "alias-model");
        LlmUsageRecorder.Outcome outcome = outcome(usage(1000, 400, 200));
        outcome.setFinishReason("stop");
        outcome.setAttempts(1);
        outcome.setAnyDelta(true);
        outcome.setDurationMs(123L);

        recorder.record(call, outcome);

        AgentLlmCallEntity row = capture(callMapper, 1);
        assertEquals("req-1", row.getRequestId());
        assertEquals(Long.valueOf(7L), row.getUserId());
        assertEquals(Long.valueOf(1L), row.getTenantId());
        assertEquals("run-1", row.getRunId());
        assertEquals("run", row.getPurpose());
        assertEquals("deepseek", row.getProvider());
        assertEquals("vendor-model", row.getUsedModel());
        assertEquals("alias-model", row.getRequestedModel());
        assertEquals(Long.valueOf(1000L), row.getPromptTokens());
        assertEquals(Long.valueOf(400L), row.getCachedPromptTokens());
        assertEquals(Long.valueOf(200L), row.getCompletionTokens());
        assertEquals(0, new BigDecimal("0.5").compareTo(row.getPromptPrice()));
        assertEquals(0, new BigDecimal("0.1").compareTo(row.getCachePromptPrice()));
        assertEquals(0, new BigDecimal("1.0").compareTo(row.getCompletionPrice()));

        // fresh = 1000 - 400 = 600: (600*0.5 + 400*0.1 + 200*1.0) / 1000 = 0.54
        assertEquals(0, new BigDecimal("0.540000").compareTo(row.getCredits()));
        assertEquals(6, row.getCredits().scale());

        assertTrue(row.getUsageReported());
        assertTrue(row.getAnyDelta());
        assertEquals("stop", row.getFinishReason());
        assertNotNull(row.getCreatedAt());
        assertEquals(1, row.getAttempts().intValue());
        assertEquals(Long.valueOf(123L), row.getDurationMs());

        // Resolved by the vendor model; the alias is only a fallback.
        verify(priceMapper, never()).selectByModelName("alias-model");
    }

    @Test
    void missingPriceBillsZeroCredits() {
        AgentLlmCallMapper callMapper = mock(AgentLlmCallMapper.class);
        AgentModelPriceMapper priceMapper = mock(AgentModelPriceMapper.class);
        LlmUsageRecorder recorder = new LlmUsageRecorder(callMapper, priceMapper);
        when(priceMapper.selectByModelName(anyString())).thenReturn(null);

        recorder.record(call("req-2", "unpriced-model", "alias-model"),
                outcome(usage(1000, 200, 300)));

        AgentLlmCallEntity row = capture(callMapper, 1);
        assertEquals(0, BigDecimal.ZERO.compareTo(row.getCredits()));
        assertEquals(0, BigDecimal.ZERO.compareTo(row.getPromptPrice()));
        assertEquals(0, BigDecimal.ZERO.compareTo(row.getCachePromptPrice()));
        assertEquals(0, BigDecimal.ZERO.compareTo(row.getCompletionPrice()));
        assertTrue(row.getUsageReported());
    }

    @Test
    void failedCallWithNullUsageStillInsertsARow() {
        AgentLlmCallMapper callMapper = mock(AgentLlmCallMapper.class);
        AgentModelPriceMapper priceMapper = mock(AgentModelPriceMapper.class);
        LlmUsageRecorder recorder = new LlmUsageRecorder(callMapper, priceMapper);
        when(priceMapper.selectByModelName(anyString())).thenReturn(price("0.5", "0.1", "1.0"));

        LlmUsageRecorder.Outcome failed = new LlmUsageRecorder.Outcome();
        failed.setErrorCode("UPSTREAM_TIMEOUT");
        failed.setAttempts(2);
        failed.setDurationMs(900L);

        recorder.record(call("req-3", "vendor-model", "alias-model"), failed);

        AgentLlmCallEntity row = capture(callMapper, 1);
        assertFalse(row.getUsageReported());
        assertEquals(Long.valueOf(0L), row.getPromptTokens());
        assertEquals(Long.valueOf(0L), row.getCachedPromptTokens());
        assertEquals(Long.valueOf(0L), row.getCompletionTokens());
        assertEquals(0, BigDecimal.ZERO.compareTo(row.getCredits()));
        assertEquals("UPSTREAM_TIMEOUT", row.getErrorCode());
        assertEquals(2, row.getAttempts().intValue());
    }

    @Test
    void databaseFailureIsSwallowed() {
        AgentLlmCallMapper callMapper = mock(AgentLlmCallMapper.class);
        AgentModelPriceMapper priceMapper = mock(AgentModelPriceMapper.class);
        LlmUsageRecorder recorder = new LlmUsageRecorder(callMapper, priceMapper);
        when(priceMapper.selectByModelName(anyString())).thenReturn(price("0.5", "0.1", "1.0"));
        when(callMapper.insertIgnore(any(AgentLlmCallEntity.class)))
                .thenThrow(new IllegalStateException("db down"));

        assertDoesNotThrow(() -> recorder.record(
                call("req-4", "vendor-model", "alias-model"),
                outcome(usage(10, 0, 5))));
    }

    @Test
    void duplicateRequestIdUpsertsTwiceWithoutFailure() {
        AgentLlmCallMapper callMapper = mock(AgentLlmCallMapper.class);
        AgentModelPriceMapper priceMapper = mock(AgentModelPriceMapper.class);
        LlmUsageRecorder recorder = new LlmUsageRecorder(callMapper, priceMapper);
        when(priceMapper.selectByModelName("vendor-model")).thenReturn(price("0.5", "0.1", "1.0"));

        LlmPreparedCall call = call("req-5", "vendor-model", "alias-model");
        recorder.record(call, outcome(usage(100, 0, 50)));
        recorder.record(call, outcome(usage(100, 0, 50)));

        // The mapper owns dedupe (ON DUPLICATE KEY UPDATE); the recorder must
        // simply route every attempt through the same idempotent statement.
        verify(callMapper, times(2)).insertIgnore(any(AgentLlmCallEntity.class));
    }

    private AgentLlmCallEntity capture(AgentLlmCallMapper mapper, int times) {
        ArgumentCaptor<AgentLlmCallEntity> captor = ArgumentCaptor.forClass(AgentLlmCallEntity.class);
        verify(mapper, times(times)).insertIgnore(captor.capture());
        return captor.getValue();
    }

    private LlmPreparedCall call(String requestId, String model, String requestedModel) {
        return LlmPreparedCall.builder()
                .requestId(requestId)
                .provider("deepseek")
                .model(model)
                .requestedModel(requestedModel)
                .userId(7L)
                .tenantId(1L)
                .runId("run-1")
                .conversationId("conv-1")
                .purpose("run")
                .build();
    }

    private LlmUsageRecorder.Outcome outcome(LlmResponse.Usage usage) {
        LlmUsageRecorder.Outcome outcome = new LlmUsageRecorder.Outcome();
        outcome.setUsage(usage);
        return outcome;
    }

    private LlmResponse.Usage usage(int prompt, int cached, int completion) {
        return LlmResponse.Usage.builder()
                .promptTokens(prompt)
                .promptCacheHitTokens(cached)
                .completionTokens(completion)
                .build();
    }

    private AgentModelPriceEntity price(String prompt, String cached, String completion) {
        AgentModelPriceEntity price = new AgentModelPriceEntity();
        price.setModelName("vendor-model");
        price.setPromptPrice(new BigDecimal(prompt));
        price.setCachePromptPrice(new BigDecimal(cached));
        price.setCompletionPrice(new BigDecimal(completion));
        return price;
    }
}

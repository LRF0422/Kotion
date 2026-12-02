package com.knowledge.agent.core.usage;

import com.knowledge.agent.core.entity.AgentModelPriceEntity;
import com.knowledge.agent.core.mapper.AgentLlmCallMapper;
import com.knowledge.agent.core.mapper.AgentModelPriceMapper;
import com.knowledge.agent.core.mapper.AgentRunMapper;
import org.junit.jupiter.api.Test;

import java.math.BigDecimal;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/**
 * Monthly credits = agent_llm_call snapshot credits + legacy server-hosted run
 * token conversion, rounded up. Mappers are Mockito mocks (no Spring).
 */
class CreditUsageServiceTest {

    @Test
    void addsLlmCallCreditsToLegacyRunConversionAndCeils() {
        AgentRunMapper runMapper = mock(AgentRunMapper.class);
        AgentModelPriceMapper priceMapper = mock(AgentModelPriceMapper.class);
        AgentLlmCallMapper llmCallMapper = mock(AgentLlmCallMapper.class);
        CreditUsageService service = new CreditUsageService(runMapper, priceMapper, llmCallMapper);

        when(priceMapper.selectList(null))
                .thenReturn(Collections.singletonList(price("deepseek", "0.2", null, "0.3")));
        when(llmCallMapper.sumCreditsByUserSince(eq(7L), anyLong()))
                .thenReturn(new BigDecimal("3.400000"));
        // 1000 prompt + 1000 completion at 0.2 / 0.3 per 1K = 0.5 legacy credits.
        when(runMapper.selectLegacyTokenRowsByUser(eq(7L), anyLong()))
                .thenReturn(Collections.singletonList(tokenRow("deepseek", 1000, 0, 1000)));

        // 3.4 + 0.5 = 3.9 -> ceil 4
        assertEquals(4L, service.monthlyCreditsUsed(7L));

        verify(runMapper).selectLegacyTokenRowsByUser(eq(7L), anyLong());
        verify(runMapper, never()).selectTokenRowsByUser(eq(7L), anyLong());
    }

    @Test
    void ceilsFractionalSnapshotCreditsEvenWithoutLegacyRows() {
        AgentRunMapper runMapper = mock(AgentRunMapper.class);
        AgentModelPriceMapper priceMapper = mock(AgentModelPriceMapper.class);
        AgentLlmCallMapper llmCallMapper = mock(AgentLlmCallMapper.class);
        CreditUsageService service = new CreditUsageService(runMapper, priceMapper, llmCallMapper);

        when(priceMapper.selectList(null)).thenReturn(Collections.<AgentModelPriceEntity>emptyList());
        when(llmCallMapper.sumCreditsByUserSince(eq(7L), anyLong()))
                .thenReturn(new BigDecimal("2.000001"));
        when(runMapper.selectLegacyTokenRowsByUser(eq(7L), anyLong()))
                .thenReturn(Collections.<Map<String, Object>>emptyList());

        assertEquals(3L, service.monthlyCreditsUsed(7L));
    }

    @Test
    void nullSnapshotSumIsTreatedAsZero() {
        AgentRunMapper runMapper = mock(AgentRunMapper.class);
        AgentModelPriceMapper priceMapper = mock(AgentModelPriceMapper.class);
        AgentLlmCallMapper llmCallMapper = mock(AgentLlmCallMapper.class);
        CreditUsageService service = new CreditUsageService(runMapper, priceMapper, llmCallMapper);

        when(priceMapper.selectList(null))
                .thenReturn(Collections.singletonList(price("deepseek", "0.2", null, "0.3")));
        when(llmCallMapper.sumCreditsByUserSince(eq(7L), anyLong())).thenReturn(null);
        when(runMapper.selectLegacyTokenRowsByUser(eq(7L), anyLong()))
                .thenReturn(Collections.singletonList(tokenRow("deepseek", 1000, 0, 1000)));

        assertEquals(1L, service.monthlyCreditsUsed(7L));
    }

    @Test
    void nullUserShortCircuitsWithoutTouchingTheDatabase() {
        AgentRunMapper runMapper = mock(AgentRunMapper.class);
        AgentModelPriceMapper priceMapper = mock(AgentModelPriceMapper.class);
        AgentLlmCallMapper llmCallMapper = mock(AgentLlmCallMapper.class);
        CreditUsageService service = new CreditUsageService(runMapper, priceMapper, llmCallMapper);

        assertEquals(0L, service.monthlyCreditsUsed(null));
        verify(llmCallMapper, never()).sumCreditsByUserSince(anyLong(), anyLong());
        verify(runMapper, never()).selectLegacyTokenRowsByUser(anyLong(), anyLong());
    }

    private Map<String, Object> tokenRow(String model, long prompt, long cached, long completion) {
        Map<String, Object> row = new HashMap<>();
        row.put("model", model);
        row.put("promptTokens", Long.valueOf(prompt));
        row.put("cachedPromptTokens", Long.valueOf(cached));
        row.put("completionTokens", Long.valueOf(completion));
        return row;
    }

    private AgentModelPriceEntity price(String model, String prompt, String cached, String completion) {
        AgentModelPriceEntity price = new AgentModelPriceEntity();
        price.setModelName(model);
        price.setPromptPrice(new BigDecimal(prompt));
        price.setCachePromptPrice(cached == null ? null : new BigDecimal(cached));
        price.setCompletionPrice(new BigDecimal(completion));
        return price;
    }
}

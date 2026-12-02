package com.knowledge.agent.core.usage;

import com.knowledge.agent.core.entity.AgentModelPriceEntity;
import com.knowledge.agent.core.mapper.AgentLlmCallMapper;
import com.knowledge.agent.core.mapper.AgentModelPriceMapper;
import com.knowledge.agent.core.mapper.AgentRunMapper;
import lombok.RequiredArgsConstructor;
import org.springframework.stereotype.Service;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.time.LocalDate;
import java.time.ZoneId;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * AI 用量口径：每日次数（面向用户）与月度积分（按模型单价折算成本）。
 *
 * <p>本月积分 = {@code agent_llm_call.credits} 合计（客户端宿主化后的逐次调用账本，
 * 单价是调用时快照）+ 旧 server-hosted 根 run 的 token 折算。后者只统计
 * {@code host = 'server' OR host IS NULL} 的根 run，client-hosted run 的 token
 * 已逐次落账，不能再按 run 汇总一次，否则会双计。</p>
 *
 * <p>旧口径积分 = Σ(有效输入 token × 输入单价 + 缓存输入 token × 缓存单价
 * + 输出 token × 输出单价) / 1000。未配置单价的模型按 0 计（不惩罚用户），
 * 由管理端在「AI 用量」页维护模型单价后积分才会消耗。两部分相加后向上取整。</p>
 *
 * @author Kotion
 */
@Service
@RequiredArgsConstructor
public class CreditUsageService {

    private final AgentRunMapper runMapper;
    private final AgentModelPriceMapper modelPriceMapper;
    private final AgentLlmCallMapper llmCallMapper;

    /** 本月（自然月）已消耗积分。 */
    public long monthlyCreditsUsed(Long userId) {
        if (userId == null) {
            return 0L;
        }
        Map<String, AgentModelPriceEntity> prices = new HashMap<>();
        for (AgentModelPriceEntity price : modelPriceMapper.selectList(null)) {
            if (price.getModelName() != null) {
                prices.put(price.getModelName(), price);
            }
        }
        long startMs = firstDayOfMonthMillis();

        // 新账本：每次代理调用的积分（价格快照已算好）。
        BigDecimal billed = llmCallMapper.sumCreditsByUserSince(userId, startMs);
        if (billed == null) {
            billed = BigDecimal.ZERO;
        }

        // 旧账本：只有 server-hosted（或历史 host 为空）的根 run 还需要折算。
        List<Map<String, Object>> rows = runMapper.selectLegacyTokenRowsByUser(userId, startMs);
        double legacyCredits = 0.0;
        for (Map<String, Object> row : rows) {
            String model = row.get("model") == null ? null : String.valueOf(row.get("model"));
            long prompt = number(row.get("promptTokens"));
            long cached = number(row.get("cachedPromptTokens"));
            long completion = number(row.get("completionTokens"));
            AgentModelPriceEntity price = model == null ? null : prices.get(model);
            double promptPrice = decimal(price == null ? null : price.getPromptPrice());
            double cachePrice = price == null || price.getCachePromptPrice() == null
                    ? promptPrice : price.getCachePromptPrice().doubleValue();
            double completionPrice = decimal(price == null ? null : price.getCompletionPrice());
            long freshPrompt = Math.max(0L, prompt - cached);
            legacyCredits += (freshPrompt * promptPrice + cached * cachePrice + completion * completionPrice) / 1000.0;
        }

        // BigDecimal 相加避免浮点误差把整数边界抬过 ceil。
        return billed.add(BigDecimal.valueOf(legacyCredits))
                .setScale(0, RoundingMode.CEILING)
                .longValue();
    }

    /** 今日根 run 数（一次用户消息触发的完整 run 算一次，子 agent 不计）。 */
    public long todayRootRuns(Long userId) {
        if (userId == null) {
            return 0L;
        }
        return runMapper.countDailyRootRunsByUser(userId, startOfDayMillis());
    }

    private long number(Object value) {
        return value == null ? 0L : ((Number) value).longValue();
    }

    private double decimal(java.math.BigDecimal value) {
        return value == null ? 0.0 : value.doubleValue();
    }

    private long startOfDayMillis() {
        return LocalDate.now().atStartOfDay(ZoneId.systemDefault()).toInstant().toEpochMilli();
    }

    private long firstDayOfMonthMillis() {
        return LocalDate.now().withDayOfMonth(1).atStartOfDay(ZoneId.systemDefault()).toInstant().toEpochMilli();
    }
}

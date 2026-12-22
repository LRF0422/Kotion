package com.knowledge.system.job;

import com.baomidou.mybatisplus.core.conditions.update.LambdaUpdateWrapper;
import com.knowledge.system.domain.UserSubscription;
import com.knowledge.system.domain.enums.SubscriptionStatus;
import com.knowledge.system.mapper.UserSubscriptionMapper;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.time.LocalDateTime;

/**
 * 订阅到期任务：把已过期订阅标记为 EXPIRED，便于报表统计。
 *
 * <p>权益解析本身已按 end_time 动态判定过期，因此本任务只维护状态列。</p>
 *
 * @author Kotion
 */
@Slf4j
@Component
@RequiredArgsConstructor
public class SubscriptionExpiryJob {

	private final UserSubscriptionMapper userSubscriptionMapper;

	@Scheduled(cron = "0 10 0 * * ?")
	public void expire() {
		// 单条条件更新：并发/多实例重复执行时也只会真正命中一次，不会逐行写。
		int affected = userSubscriptionMapper.update(null, new LambdaUpdateWrapper<UserSubscription>()
				.eq(UserSubscription::getStatus, SubscriptionStatus.ACTIVE.getCode())
				.isNotNull(UserSubscription::getEndTime)
				.lt(UserSubscription::getEndTime, LocalDateTime.now())
				.set(UserSubscription::getStatus, SubscriptionStatus.EXPIRED.getCode()));
		if (affected > 0) {
			log.info("Subscription expiry job marked {} subscriptions expired", affected);
		}
	}
}

package com.knowledge.system.service.impl;

import com.knowledge.system.domain.UserSubscription;
import com.knowledge.system.domain.vo.PlanEntitlementsVO;
import com.knowledge.system.mapper.UserSubscriptionMapper;
import com.knowledge.system.service.ISubscriptionPlanService;
import org.junit.jupiter.api.Test;

import java.time.LocalDateTime;
import java.util.Collections;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class EntitlementServiceImplTest {

	@Test
	void activeSubscriptionCarriesExpiryTimestamp() {
		ISubscriptionPlanService planService = mock(ISubscriptionPlanService.class);
		UserSubscriptionMapper mapper = mock(UserSubscriptionMapper.class);
		UserSubscription subscription = subscription("PRO", LocalDateTime.now().plusDays(10));
		when(mapper.selectOne(any())).thenReturn(subscription);
		when(planService.getFeatures("PRO")).thenReturn(Collections.singletonMap("demo.feature", true));
		when(planService.getQuotas("PRO")).thenReturn(Collections.singletonMap("demo.quota", 5L));

		PlanEntitlementsVO vo = new EntitlementServiceImpl(planService, mapper).resolve(1L);

		assertEquals("PRO", vo.getPlanCode());
		assertNotNull(vo.getExpiresAt());
		assertEquals(Boolean.TRUE, vo.getFeatures().get("demo.feature"));
		assertEquals(Long.valueOf(5L), vo.getQuotas().get("demo.quota"));
	}

	@Test
	void expiredSubscriptionResolvesToFreeWithoutExpiry() {
		ISubscriptionPlanService planService = mock(ISubscriptionPlanService.class);
		UserSubscriptionMapper mapper = mock(UserSubscriptionMapper.class);
		when(mapper.selectOne(any()))
			.thenReturn(subscription("PRO", LocalDateTime.now().minusMinutes(1)));

		PlanEntitlementsVO vo = new EntitlementServiceImpl(planService, mapper).resolve(1L);

		assertEquals("FREE", vo.getPlanCode());
		assertNull(vo.getExpiresAt());
	}

	private UserSubscription subscription(String planCode, LocalDateTime endTime) {
		UserSubscription subscription = new UserSubscription();
		subscription.setUserId(1L);
		subscription.setPlanCode(planCode);
		subscription.setEndTime(endTime);
		return subscription;
	}
}

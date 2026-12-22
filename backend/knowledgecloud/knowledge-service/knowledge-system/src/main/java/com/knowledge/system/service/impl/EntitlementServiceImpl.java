package com.knowledge.system.service.impl;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.knowledge.system.domain.SubscriptionPlan;
import com.knowledge.system.domain.UserSubscription;
import com.knowledge.system.domain.enums.PlanCode;
import com.knowledge.system.domain.vo.PlanEntitlementsVO;
import com.knowledge.system.mapper.UserSubscriptionMapper;
import com.knowledge.system.service.IEntitlementService;
import com.knowledge.system.service.ISubscriptionPlanService;
import lombok.RequiredArgsConstructor;
import org.springframework.stereotype.Service;

import java.time.LocalDateTime;
import java.time.ZoneId;
import java.util.Map;

/**
 * 权益解析实现。
 *
 * <p>这里只读权威数据，不保留进程内缓存：缓存由 {@code EntitlementGate}
 * 统一负责，并通过 Redis 版本号跨实例失效。若在这里再缓存一层，授权变更时
 * 其他实例即使拿到新版本号，仍可能读到本层的旧快照。</p>
 *
 * @author Kotion
 */
@Service
@RequiredArgsConstructor
public class EntitlementServiceImpl implements IEntitlementService {

	private final ISubscriptionPlanService planService;
	private final UserSubscriptionMapper userSubscriptionMapper;

	@Override
	public PlanEntitlementsVO resolve(Long userId) {
		if (userId == null) {
			return build(null, PlanCode.FREE);
		}
		UserSubscription subscription = findSubscription(userId);
		PlanCode code = resolvePlanCode(subscription);
		PlanEntitlementsVO value = build(userId, code);
		if (code != PlanCode.FREE) {
			value.setExpiresAt(expiryEpoch(subscription));
		}
		return value;
	}

	private UserSubscription findSubscription(Long userId) {
		return userSubscriptionMapper.selectOne(new LambdaQueryWrapper<UserSubscription>()
			.eq(UserSubscription::getUserId, userId)
			.orderByDesc(UserSubscription::getUpdateTime)
			.last("limit 1"));
	}

	private PlanCode resolvePlanCode(UserSubscription subscription) {
		if (subscription == null || subscription.getPlanCode() == null) {
			return PlanCode.FREE;
		}
		if (subscription.getEndTime() != null && subscription.getEndTime().isBefore(LocalDateTime.now())) {
			return PlanCode.FREE;
		}
		return PlanCode.fromCode(subscription.getPlanCode());
	}

	private Long expiryEpoch(UserSubscription subscription) {
		if (subscription == null || subscription.getEndTime() == null) {
			return null;
		}
		return subscription.getEndTime().atZone(ZoneId.systemDefault()).toInstant().toEpochMilli();
	}

	private PlanEntitlementsVO build(Long userId, PlanCode code) {
		SubscriptionPlan plan = planService.getByCode(code.getCode());
		PlanEntitlementsVO vo = new PlanEntitlementsVO();
		vo.setUserId(userId);
		vo.setPlanCode(code.getCode());
		vo.setPlanName(plan != null ? plan.getPlanName() : code.getLabel());
		vo.setTier(code.getTier());
		Map<String, Boolean> features = planService.getFeatures(code.getCode());
		Map<String, Long> quotas = planService.getQuotas(code.getCode());
		vo.setFeatures(features);
		vo.setQuotas(quotas);
		vo.setResolvedAt(System.currentTimeMillis());
		return vo;
	}

	@Override
	public boolean hasFeature(Long userId, String entCode) {
		return Boolean.TRUE.equals(resolve(userId).getFeatures().get(entCode));
	}

	@Override
	public Long getQuota(Long userId, String entCode) {
		Long value = resolve(userId).getQuotas().get(entCode);
		return value == null ? 0L : value;
	}
}

package com.knowledge.system.service.impl;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.baomidou.mybatisplus.core.metadata.IPage;
import com.baomidou.mybatisplus.extension.plugins.pagination.Page;
import com.baomidou.mybatisplus.extension.service.impl.ServiceImpl;
import com.knowledge.system.domain.SubscriptionGrantLog;
import com.knowledge.system.domain.SubscriptionPlan;
import com.knowledge.system.domain.User;
import com.knowledge.system.domain.UserSubscription;
import com.knowledge.system.domain.dto.SubscriptionGrantDTO;
import com.knowledge.system.domain.enums.PlanCode;
import com.knowledge.system.domain.enums.SubscriptionSource;
import com.knowledge.system.domain.enums.SubscriptionStatus;
import com.knowledge.system.domain.vo.AdminUserSubscriptionVO;
import com.knowledge.system.domain.vo.SubscriptionGrantVO;
import com.knowledge.system.domain.vo.UserSubscriptionVO;
import com.knowledge.system.mapper.SubscriptionGrantLogMapper;
import com.knowledge.system.mapper.SubscriptionTrialClaimMapper;
import com.knowledge.system.mapper.UserMapper;
import com.knowledge.system.mapper.UserSubscriptionMapper;
import com.knowledge.system.service.ISubscriptionPlanService;
import com.knowledge.system.service.IUserSubscriptionService;
import com.knowledge.core.entitlement.EntitlementGate;
import lombok.AllArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.util.StringUtils;

import java.time.Duration;
import java.time.LocalDateTime;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.stream.Collectors;

/**
 * 用户订阅状态服务实现。
 *
 * @author Kotion
 */
@Slf4j
@Service
@AllArgsConstructor
public class UserSubscriptionServiceImpl extends ServiceImpl<UserSubscriptionMapper, UserSubscription>
	implements IUserSubscriptionService {

	private final ISubscriptionPlanService planService;
	private final SubscriptionGrantLogMapper grantLogMapper;
	private final SubscriptionTrialClaimMapper trialClaimMapper;
	private final UserMapper userMapper;
	private final ObjectProvider<EntitlementGate> entitlementGateProvider;
	private final ObjectProvider<StringRedisTemplate> redisProvider;

	@Override
	public UserSubscriptionVO getEffective(Long userId) {
		UserSubscription subscription = findRow(userId);
		PlanCode code = effectiveCode(subscription);
		SubscriptionPlan plan = planService.getByCode(code.getCode());
		boolean expired = subscription != null && subscription.getEndTime() != null
			&& subscription.getEndTime().isBefore(LocalDateTime.now());

		UserSubscriptionVO vo = new UserSubscriptionVO();
		vo.setUserId(userId);
		vo.setPlanCode(code.getCode());
		vo.setPlanName(plan != null ? plan.getPlanName() : code.getLabel());
		vo.setTier(code.getTier());
		vo.setStatus(expired ? SubscriptionStatus.EXPIRED.getCode() : SubscriptionStatus.ACTIVE.getCode());
		vo.setStartTime(subscription != null ? subscription.getStartTime() : null);
		vo.setEndTime(subscription != null ? subscription.getEndTime() : null);
		vo.setPermanent(subscription == null || subscription.getEndTime() == null);
		if (subscription != null && subscription.getEndTime() != null && !expired) {
			long days = Duration.between(LocalDateTime.now(), subscription.getEndTime()).toDays();
			vo.setRemainingDays((int) Math.max(0, days));
		}
		vo.setSource(subscription != null ? subscription.getSource() : SubscriptionSource.SYSTEM.getCode());
		return vo;
	}

	@Override
	@Transactional(rollbackFor = Exception.class)
	public void grant(SubscriptionGrantDTO dto, Long operatorId) {
		if (dto == null || dto.getUserId() == null) {
			throw new IllegalArgumentException("userId 不能为空");
		}
		grant(dto.getUserId(), dto.getPlanCode(), dto.getDays(), SubscriptionSource.ADMIN, operatorId, dto.getRemark());
	}

	@Override
	@Transactional(rollbackFor = Exception.class)
	public void grant(Long userId, String planCode, Integer days, SubscriptionSource source, Long operatorId, String remark) {
		if (userId == null) {
			throw new IllegalArgumentException("userId 不能为空");
		}
		if (userMapper.selectById(userId) == null) {
			throw new IllegalArgumentException("用户不存在：" + userId);
		}
		SubscriptionPlan plan = planService.getByCode(planCode);
		if (plan == null) {
			throw new IllegalArgumentException("方案不存在：" + planCode);
		}
		if (days != null && days <= 0) {
			throw new IllegalArgumentException("有效天数必须大于 0；留空表示永久");
		}
		PlanCode code = PlanCode.fromCode(plan.getPlanCode());
		LocalDateTime now = LocalDateTime.now();

		UserSubscription subscription = findRow(userId);
		PlanCode from = effectiveCode(subscription);
		if (subscription == null) {
			subscription = new UserSubscription();
			subscription.setUserId(userId);
		}
		boolean sameActivePlan = subscription.getId() != null
			&& code.getCode().equalsIgnoreCase(subscription.getPlanCode())
			&& !isExpired(subscription, now);
		LocalDateTime start;
		LocalDateTime end;
		if (days == null) {
			// 留空表示永久：同方案延永久，换方案从现在开始永久。
			start = sameActivePlan && subscription.getStartTime() != null ? subscription.getStartTime() : now;
			end = null;
		} else if (sameActivePlan) {
			// 续期从原到期时间顺延，避免吞掉尚未用完的时长；
			// 原本永久的订阅再授予天数不应被缩短为限时。
			start = subscription.getStartTime() != null ? subscription.getStartTime() : now;
			end = subscription.getEndTime() == null ? null : subscription.getEndTime().plusDays(days);
		} else {
			start = now;
			end = now.plusDays(days);
		}
		subscription.setPlanCode(code.getCode());
		subscription.setStatus(SubscriptionStatus.ACTIVE.getCode());
		subscription.setStartTime(start);
		subscription.setEndTime(end);
		subscription.setSource(source.getCode());
		subscription.setOperatorId(operatorId);
		subscription.setRemark(remark);
		saveOrUpdate(subscription);

		writeLog(userId, from, code, source, operatorId, start, end, remark);
		invalidateAfterCommit(userId);
	}

	@Override
	@Transactional(rollbackFor = Exception.class)
	public boolean startTrial(Long userId, int days) {
		if (userId == null || days <= 0) {
			return false;
		}
		Long existingTrials = grantLogMapper.selectCount(new LambdaQueryWrapper<SubscriptionGrantLog>()
				.eq(SubscriptionGrantLog::getUserId, userId)
				.eq(SubscriptionGrantLog::getSource, SubscriptionSource.TRIAL.getCode()));
		if (existingTrials != null && existingTrials > 0) {
			return false;
		}
		if (effectiveCode(findRow(userId)) != PlanCode.FREE) {
			return false;
		}
		SubscriptionPlan pro = planService.getByCode(PlanCode.PRO.getCode());
		if (pro == null) {
			throw new IllegalArgumentException("专业版方案未配置");
		}
		// 唯一主键原子领取，避免并发请求同时通过上面的日志计数检查。
		if (trialClaimMapper.claim(userId) != 1) {
			return false;
		}
		grant(userId, PlanCode.PRO.getCode(), days, SubscriptionSource.TRIAL, null, "试用 " + days + " 天");
		return true;
	}

	@Override
	@Transactional(rollbackFor = Exception.class)
	public void revoke(Long userId, String remark, Long operatorId) {
		if (userId == null) {
			throw new IllegalArgumentException("userId 不能为空");
		}
		UserSubscription subscription = findRow(userId);
		if (subscription == null) {
			return;
		}
		PlanCode from = effectiveCode(subscription);
		LocalDateTime now = LocalDateTime.now();
		subscription.setPlanCode(PlanCode.FREE.getCode());
		subscription.setStatus(SubscriptionStatus.ACTIVE.getCode());
		subscription.setStartTime(now);
		subscription.setEndTime(null);
		subscription.setSource(SubscriptionSource.ADMIN.getCode());
		subscription.setOperatorId(operatorId);
		subscription.setRemark(remark);
		saveOrUpdate(subscription);

		writeLog(userId, from, PlanCode.FREE, SubscriptionSource.ADMIN, operatorId, now, null, remark);
		invalidateAfterCommit(userId);
	}

	@Override
	public IPage<AdminUserSubscriptionVO> adminList(long current, long size, String keyword, String planCode) {
		Page<AdminUserSubscriptionVO> page = new Page<>(current, size);
		IPage<AdminUserSubscriptionVO> result = baseMapper.selectAdminUserSubscriptions(page, keyword, planCode);
		Map<String, SubscriptionPlan> byCode = new HashMap<>();
		for (SubscriptionPlan plan : planService.list()) {
			byCode.put(plan.getPlanCode(), plan);
		}
		for (AdminUserSubscriptionVO row : result.getRecords()) {
			SubscriptionPlan plan = byCode.get(row.getPlanCode());
			PlanCode code = PlanCode.fromCode(row.getPlanCode());
			row.setPlanName(plan != null ? plan.getPlanName() : code.getLabel());
			row.setTier(plan != null ? plan.getTier() : code.getTier());
		}
		return result;
	}

	@Override
	public List<SubscriptionGrantVO> listGrants(Long userId, int limit) {
		int safeLimit = Math.max(1, Math.min(limit, 200));
		List<SubscriptionGrantLog> logs = grantLogMapper.selectList(new LambdaQueryWrapper<SubscriptionGrantLog>()
			.eq(userId != null, SubscriptionGrantLog::getUserId, userId)
			.orderByDesc(SubscriptionGrantLog::getCreateTime)
			.last("limit " + safeLimit));
		return enrich(logs);
	}

	private List<SubscriptionGrantVO> enrich(List<SubscriptionGrantLog> logs) {
		List<SubscriptionGrantVO> result = new ArrayList<>();
		if (logs.isEmpty()) {
			return result;
		}
		Set<Long> userIds = logs.stream()
			.map(SubscriptionGrantLog::getUserId)
			.filter(Objects::nonNull)
			.collect(Collectors.toSet());
		Map<Long, User> users = new HashMap<>();
		if (!userIds.isEmpty()) {
			for (User user : userMapper.selectBatchIds(userIds)) {
				users.put(user.getId(), user);
			}
		}
		for (SubscriptionGrantLog log : logs) {
			SubscriptionGrantVO vo = new SubscriptionGrantVO();
			vo.setId(log.getId());
			vo.setUserId(log.getUserId());
			User user = users.get(log.getUserId());
			if (user != null) {
				vo.setAccount(user.getAccount());
				vo.setUserName(user.getName());
			}
			vo.setFromPlan(log.getFromPlan());
			vo.setToPlan(log.getToPlan());
			vo.setSource(log.getSource());
			vo.setOperatorId(log.getOperatorId());
			vo.setStartTime(log.getStartTime());
			vo.setEndTime(log.getEndTime());
			vo.setRemark(log.getRemark());
			vo.setCreateTime(log.getCreateTime());
			result.add(vo);
		}
		return result;
	}

	private void writeLog(Long userId, PlanCode from, PlanCode to, SubscriptionSource source, Long operatorId,
			LocalDateTime start, LocalDateTime end, String remark) {
		SubscriptionGrantLog log = new SubscriptionGrantLog();
		log.setUserId(userId);
		log.setFromPlan(from == null ? null : from.getCode());
		log.setToPlan(to == null ? null : to.getCode());
		log.setSource(source.getCode());
		log.setOperatorId(operatorId);
		log.setStartTime(start);
		log.setEndTime(end);
		log.setRemark(remark);
		grantLogMapper.insert(log);
	}

	private void evictGate(Long userId) {
		EntitlementGate gate = entitlementGateProvider.getIfAvailable();
		if (gate != null) {
			gate.evict(userId);
		}
	}

	/**
	 * 等事务提交后再失效缓存：若在提交前递增版本号，其他实例可能读到尚未提交的旧订阅，
	 * 并用新版本号把旧快照缓存下来，直到 TTL 过期。
	 */
	private void invalidateAfterCommit(Long userId) {
		if (TransactionSynchronizationManager.isSynchronizationActive()) {
			TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
				@Override
				public void afterCommit() {
					evictGate(userId);
					bumpVersion(userId);
				}
			});
			return;
		}
		evictGate(userId);
		bumpVersion(userId);
	}

	/** 递增 Redis 版本号，让其它实例的 EntitlementGate 缓存秒级失效。 */
	private void bumpVersion(Long userId) {
		if (userId == null) {
			return;
		}
		StringRedisTemplate redis = redisProvider == null ? null : redisProvider.getIfAvailable();
		if (redis == null) {
			return;
		}
		try {
			redis.opsForValue().increment(com.knowledge.core.entitlement.EntitlementCacheKeys.VERSION_PREFIX + userId);
		} catch (Exception e) {
			log.warn("Failed to bump entitlement version for user {}: {}", userId, e.getMessage());
		}
	}

	private UserSubscription findRow(Long userId) {
		if (userId == null) {
			return null;
		}
		return getOne(new LambdaQueryWrapper<UserSubscription>()
			.eq(UserSubscription::getUserId, userId)
			.last("limit 1"));
	}

	private PlanCode effectiveCode(UserSubscription subscription) {
		if (subscription == null || !StringUtils.hasText(subscription.getPlanCode())) {
			return PlanCode.FREE;
		}
		if (isExpired(subscription, LocalDateTime.now())) {
			return PlanCode.FREE;
		}
		return PlanCode.fromCode(subscription.getPlanCode());
	}

	private boolean isExpired(UserSubscription subscription, LocalDateTime now) {
		return subscription != null && subscription.getEndTime() != null && subscription.getEndTime().isBefore(now);
	}
}

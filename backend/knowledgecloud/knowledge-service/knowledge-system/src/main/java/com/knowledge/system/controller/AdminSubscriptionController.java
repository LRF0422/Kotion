package com.knowledge.system.controller;

import com.baomidou.mybatisplus.core.metadata.IPage;
import com.knowledge.core.secure.utils.SecurityContextUtil;
import com.knowledge.core.tool.api.R;
import com.knowledge.core.tool.constant.RoleConstant;
import com.knowledge.core.entitlement.EntitlementCacheKeys;
import com.knowledge.system.domain.SubscriptionRedeemCode;
import com.knowledge.system.domain.dto.SubscriptionBatchGrantDTO;
import com.knowledge.system.domain.dto.SubscriptionBatchRevokeDTO;
import com.knowledge.system.domain.dto.SubscriptionGrantDTO;
import com.knowledge.system.domain.dto.SubscriptionPlanEntitlementsDTO;
import com.knowledge.system.domain.dto.SubscriptionRedeemCreateDTO;
import com.knowledge.system.domain.dto.SubscriptionRedeemStatusDTO;
import com.knowledge.system.domain.dto.SubscriptionPlanSaveDTO;
import com.knowledge.system.domain.dto.SubscriptionRevokeDTO;
import com.knowledge.system.domain.vo.AdminUserSubscriptionVO;
import com.knowledge.system.domain.vo.SubscriptionCatalogVO;
import com.knowledge.system.domain.vo.SubscriptionGrantVO;
import com.knowledge.system.domain.vo.SubscriptionOverviewVO;
import com.knowledge.system.domain.vo.SubscriptionPlanVO;
import com.knowledge.system.service.ISubscriptionOpsService;
import com.knowledge.system.service.ISubscriptionPlanService;
import com.knowledge.system.service.ISubscriptionRedeemService;
import com.knowledge.system.service.IUserSubscriptionService;
import io.swagger.annotations.Api;
import io.swagger.annotations.ApiOperation;
import lombok.AllArgsConstructor;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;

/**
 * 平台端订阅管理。本期用管理员授予替代支付。
 *
 * @author Kotion
 */
@Api(tags = "订阅管理（平台）")
@RestController
@RequestMapping("/subscription/admin")
@AllArgsConstructor
public class AdminSubscriptionController {

	private static final String PLATFORM_ADMIN = " and principal.clientId == 'kotion-platform-admin'";

	/** 只读接口：订阅运营看板、列表、日志可由平台仪表盘读权限访问。 */
	private static final String READ_AUTH = "(hasRole('platform.subscription.manage') or hasRole('platform.dashboard.read') or "
		+ RoleConstant.HAS_ROLE_ADMIN + ")" + PLATFORM_ADMIN;

	/** 写接口：授予/撤销/改方案/建兑换码必须持有订阅管理权限。 */
	private static final String MANAGE_AUTH = "(hasRole('platform.subscription.manage') or "
		+ RoleConstant.HAS_ROLE_ADMIN + ")" + PLATFORM_ADMIN;

	private final IUserSubscriptionService userSubscriptionService;
	private final ISubscriptionPlanService planService;
	private final ISubscriptionRedeemService subscriptionRedeemService;
	private final ISubscriptionOpsService subscriptionOpsService;
	private final ObjectProvider<StringRedisTemplate> redisProvider;

	@ApiOperation("用户订阅列表")
	@GetMapping("/users")
	@PreAuthorize(READ_AUTH)
	public R<IPage<AdminUserSubscriptionVO>> users(@RequestParam(value = "current", defaultValue = "1") long current,
			@RequestParam(value = "size", defaultValue = "20") long size,
			@RequestParam(value = "keyword", required = false) String keyword,
			@RequestParam(value = "planCode", required = false) String planCode) {
		return R.data(userSubscriptionService.adminList(current, size, keyword, planCode));
	}

	@ApiOperation("授予/调整方案")
	@PostMapping("/grant")
	@PreAuthorize(MANAGE_AUTH)
	public R<Void> grant(@RequestBody SubscriptionGrantDTO dto) {
		try {
			userSubscriptionService.grant(dto, SecurityContextUtil.getUserId());
			return R.success("已更新订阅");
		} catch (IllegalArgumentException e) {
			return R.fail(e.getMessage());
		}
	}

	@ApiOperation("撤销订阅（降回免费版）")
	@PostMapping("/revoke")
	@PreAuthorize(MANAGE_AUTH)
	public R<Void> revoke(@RequestBody SubscriptionRevokeDTO dto) {
		try {
			userSubscriptionService.revoke(dto.getUserId(), dto.getRemark(), SecurityContextUtil.getUserId());
			return R.success("已撤销");
		} catch (IllegalArgumentException e) {
			return R.fail(e.getMessage());
		}
	}

	@ApiOperation("授予日志")
	@GetMapping("/grants")
	@PreAuthorize(READ_AUTH)
	public R<List<SubscriptionGrantVO>> grants(@RequestParam(value = "userId", required = false) Long userId,
			@RequestParam(value = "limit", defaultValue = "50") int limit) {
		return R.data(userSubscriptionService.listGrants(userId, limit));
	}

	@ApiOperation("方案目录（含停用方案）")
	@GetMapping("/catalog")
	@PreAuthorize(READ_AUTH)
	public R<SubscriptionCatalogVO> catalog() {
		return R.data(planService.getAdminCatalog());
	}

	@ApiOperation("方案详情（含权益）")
	@GetMapping("/plan/{planCode}")
	@PreAuthorize(READ_AUTH)
	public R<SubscriptionPlanVO> planDetail(@PathVariable("planCode") String planCode) {
		SubscriptionPlanVO detail = planService.getPlanDetail(planCode);
		return detail == null ? R.fail("方案不存在：" + planCode) : R.data(detail);
	}

	@ApiOperation("保存方案信息")
	@PostMapping("/plan/save")
	@PreAuthorize(MANAGE_AUTH)
	public R<Void> savePlan(@RequestBody SubscriptionPlanSaveDTO dto) {
		try {
			planService.savePlan(dto);
			bumpGlobalVersion();
			return R.success("已保存方案信息");
		} catch (IllegalArgumentException e) {
			return R.fail(e.getMessage());
		}
	}

	@ApiOperation("保存方案权益")
	@PostMapping("/plan/{planCode}/entitlements")
	@PreAuthorize(MANAGE_AUTH)
	public R<Void> savePlanEntitlements(@PathVariable("planCode") String planCode,
			@RequestBody SubscriptionPlanEntitlementsDTO dto) {
		try {
			planService.saveEntitlements(planCode, dto.getFeatures(), dto.getQuotas());
			bumpGlobalVersion();
			return R.success("已保存方案权益");
		} catch (IllegalArgumentException e) {
			return R.fail(e.getMessage());
		}
	}

	@ApiOperation("兑换码列表")
	@GetMapping("/redeem/list")
	@PreAuthorize(READ_AUTH)
	public R<List<SubscriptionRedeemCode>> redeemList() {
		return R.data(subscriptionRedeemService.list());
	}

	@ApiOperation("创建兑换码")
	@PostMapping("/redeem/create")
	@PreAuthorize(MANAGE_AUTH)
	public R<SubscriptionRedeemCode> createRedeem(@RequestBody SubscriptionRedeemCreateDTO input) {
		try {
			return R.data(subscriptionRedeemService.create(input, SecurityContextUtil.getUserId()));
		} catch (IllegalArgumentException e) {
			return R.fail(e.getMessage());
		}
	}

	@ApiOperation("启用/停用兑换码")
	@PostMapping("/redeem/{id}/status")
	@PreAuthorize(MANAGE_AUTH)
	public R<SubscriptionRedeemCode> updateRedeemStatus(@PathVariable("id") Long id,
			@RequestBody SubscriptionRedeemStatusDTO dto) {
		try {
			return R.data(subscriptionRedeemService.updateStatus(id, dto == null ? null : dto.getStatus()));
		} catch (IllegalArgumentException e) {
			return R.fail(e.getMessage());
		}
	}

	@ApiOperation("订阅运营看板")
	@GetMapping("/overview")
	@PreAuthorize(READ_AUTH)
	public R<SubscriptionOverviewVO> overview() {
		return R.data(subscriptionOpsService.overview());
	}

	@ApiOperation("临期订阅列表")
	@GetMapping("/expiring")
	@PreAuthorize(READ_AUTH)
	public R<List<AdminUserSubscriptionVO>> expiring(@RequestParam(value = "days", defaultValue = "7") int days,
			@RequestParam(value = "limit", defaultValue = "100") int limit) {
		return R.data(subscriptionOpsService.expiring(days, limit));
	}

	@ApiOperation("批量授予")
	@PostMapping("/batch-grant")
	@PreAuthorize(MANAGE_AUTH)
	public R<Void> batchGrant(@RequestBody SubscriptionBatchGrantDTO dto) {
		try {
			subscriptionOpsService.batchGrant(dto.getUserIds(), dto.getPlanCode(), dto.getDays(),
					SecurityContextUtil.getUserId(), dto.getRemark());
			return R.success("已批量授予");
		} catch (IllegalArgumentException e) {
			return R.fail(e.getMessage());
		}
	}

	@ApiOperation("批量撤销")
	@PostMapping("/batch-revoke")
	@PreAuthorize(MANAGE_AUTH)
	public R<Void> batchRevoke(@RequestBody SubscriptionBatchRevokeDTO dto) {
		try {
			subscriptionOpsService.batchRevoke(dto.getUserIds(), dto.getRemark(), SecurityContextUtil.getUserId());
			return R.success("已批量撤销");
		} catch (IllegalArgumentException e) {
			return R.fail(e.getMessage());
		}
	}

	@ApiOperation("操作审计")
	@GetMapping("/audit")
	@PreAuthorize(READ_AUTH)
	public R<List<SubscriptionGrantVO>> audit(@RequestParam(value = "operatorId", required = false) Long operatorId,
			@RequestParam(value = "userId", required = false) Long userId,
			@RequestParam(value = "limit", defaultValue = "100") int limit) {
		return R.data(subscriptionOpsService.audit(operatorId, userId, limit));
	}

	/** 递增全局版本号，让所有实例的权益缓存失效。 */
	private void bumpGlobalVersion() {
		StringRedisTemplate redis = redisProvider == null ? null : redisProvider.getIfAvailable();
		if (redis == null) {
			return;
		}
		try {
			redis.opsForValue().increment(EntitlementCacheKeys.GLOBAL_VERSION);
		} catch (Exception ignored) {
			// best-effort invalidation; TTL still bounds staleness
		}
	}
}

package com.knowledge.system.mapper;

import com.baomidou.mybatisplus.annotation.InterceptorIgnore;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Param;

/**
 * 试用领取记录 Mapper。
 *
 * @author Kotion
 */
@InterceptorIgnore(tenantLine = "true")
public interface SubscriptionTrialClaimMapper {

	/**
	 * 原子领取试用资格：主键 user_id 保证每个用户只有一次插入成功。
	 *
	 * @return 1 表示本次领取成功；0 表示该用户已经领取过
	 */
	@InterceptorIgnore(tenantLine = "true")
	@Insert("INSERT IGNORE INTO subscription_trial_claim (user_id) VALUES (#{userId})")
	int claim(@Param("userId") Long userId);
}

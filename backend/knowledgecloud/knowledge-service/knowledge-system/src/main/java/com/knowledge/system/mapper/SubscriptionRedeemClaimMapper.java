package com.knowledge.system.mapper;

import com.baomidou.mybatisplus.annotation.InterceptorIgnore;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Param;

/**
 * 兑换码按用户核销记录 Mapper。
 *
 * @author Kotion
 */
@InterceptorIgnore(tenantLine = "true")
public interface SubscriptionRedeemClaimMapper {

	/**
	 * 原子记录某用户已经使用某兑换码。
	 *
	 * @return 1 表示首次核销；0 表示该用户已经使用过该兑换码
	 */
	@InterceptorIgnore(tenantLine = "true")
	@Insert("INSERT IGNORE INTO subscription_redeem_claim (redeem_code_id, user_id) "
			+ "VALUES (#{redeemCodeId}, #{userId})")
	int claim(@Param("redeemCodeId") Long redeemCodeId, @Param("userId") Long userId);
}

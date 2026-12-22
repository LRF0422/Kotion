package com.knowledge.system.mapper;

import com.baomidou.mybatisplus.annotation.InterceptorIgnore;
import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import com.baomidou.mybatisplus.core.metadata.IPage;
import com.knowledge.system.domain.UserSubscription;
import com.knowledge.system.domain.vo.AdminUserSubscriptionVO;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;

import java.util.List;
import java.util.Map;

/**
 * 用户订阅 Mapper。
 *
 * @author Kotion
 */
@InterceptorIgnore(tenantLine = "true")
public interface UserSubscriptionMapper extends BaseMapper<UserSubscription> {

	/**
	 * 管理端列表：以用户为主表左连订阅，未订阅用户按免费版呈现。
	 */
	@Select("<script>" +
		"SELECT u.id AS userId, u.account AS account, u.name AS userName, u.avatar AS avatar, " +
		"CASE WHEN s.end_time IS NOT NULL AND s.end_time &lt; NOW() THEN 'FREE' " +
		"ELSE COALESCE(s.plan_code, 'FREE') END AS planCode, " +
		"CASE WHEN s.end_time IS NOT NULL AND s.end_time &lt; NOW() THEN 'EXPIRED' " +
		"ELSE COALESCE(s.status, 'ACTIVE') END AS status, s.end_time AS endTime, s.source AS source " +
		"FROM knowledge_user u " +
		"LEFT JOIN user_subscription s ON s.user_id = u.id AND s.is_deleted = 0 " +
		"WHERE u.is_deleted = 0 " +
		"<if test='keyword != null and keyword.length() > 0'> " +
		"AND (u.account LIKE CONCAT('%', #{keyword}, '%') OR u.name LIKE CONCAT('%', #{keyword}, '%')) " +
		"</if> " +
		"<if test='planCode != null and planCode.length() > 0'> " +
		"AND (CASE WHEN s.end_time IS NOT NULL AND s.end_time &lt; NOW() THEN 'FREE' " +
		"ELSE COALESCE(s.plan_code, 'FREE') END) = #{planCode} " +
		"</if> " +
		"ORDER BY u.id DESC" +
		"</script>")
	IPage<AdminUserSubscriptionVO> selectAdminUserSubscriptions(IPage<AdminUserSubscriptionVO> page,
		@Param("keyword") String keyword, @Param("planCode") String planCode);

	/** 各方案人数（看板用）。 */
	@InterceptorIgnore(tenantLine = "true")
	@Select("SELECT CASE WHEN end_time IS NOT NULL AND end_time < NOW() THEN 'FREE' ELSE plan_code END AS planCode, "
			+ "COUNT(*) AS total FROM user_subscription WHERE is_deleted = 0 "
			+ "GROUP BY CASE WHEN end_time IS NOT NULL AND end_time < NOW() THEN 'FREE' ELSE plan_code END")
	List<Map<String, Object>> selectPlanCounts();
}

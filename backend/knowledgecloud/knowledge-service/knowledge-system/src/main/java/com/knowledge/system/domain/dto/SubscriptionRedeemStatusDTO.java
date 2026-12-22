package com.knowledge.system.domain.dto;

import io.swagger.annotations.ApiModelProperty;
import lombok.Data;

import java.io.Serializable;

/**
 * 管理端启用/停用兑换码入参。
 *
 * @author Kotion
 */
@Data
public class SubscriptionRedeemStatusDTO implements Serializable {

	private static final long serialVersionUID = 1L;

	@ApiModelProperty(value = "1启用 0停用", required = true)
	private Integer status;
}

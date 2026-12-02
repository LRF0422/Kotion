package com.knowledge.agent.core.mapper;

import com.baomidou.mybatisplus.annotation.InterceptorIgnore;
import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import com.knowledge.agent.core.entity.AgentModelPriceEntity;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;

/**
 * MyBatis-Plus mapper for {@link AgentModelPriceEntity} (admin model pricing).
 */
@InterceptorIgnore(tenantLine = "true")
public interface AgentModelPriceMapper extends BaseMapper<AgentModelPriceEntity> {

    /** 按模型名取当前单价（每 1K token）；未配置返回 {@code null}。 */
    @Select("SELECT * FROM agent_model_price WHERE model_name = #{modelName} LIMIT 1")
    AgentModelPriceEntity selectByModelName(@Param("modelName") String modelName);
}
